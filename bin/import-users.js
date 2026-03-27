#!/usr/bin/env node

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const mongoose = require("mongoose");
const exceljs = require("exceljs");

const userModel = require("../schemas/users");
const roleModel = require("../schemas/roles");
const { sendPasswordMail } = require("../utils/senMailHandler");

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        args[key] = next;
        i++;
      } else {
        args[key] = true;
      }
    }
  }
  return args;
}

// If true: only send 3 emails (user02 -> user04) then stop.
// Used for Mailtrap testing to avoid hitting sandbox limits too fast.
const TEST_MODE = true;
const INITIAL_COOLDOWN_MS = 10000; // before first email
const INTERVAL_MS = 2100; // start-to-start between email sends
const TEST_USERNAMES = new Set(["user02", "user03", "user04"]);

function randomPassword16() {
  // 8 bytes => 16 hex chars (0-9a-f), length exactly 16.
  return crypto.randomBytes(8).toString("hex");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeHeader(v) {
  return String(v || "").trim().toLowerCase();
}

function parseCsvLine(line) {
  // Minimal CSV parser supporting quotes and escaped quotes.
  const out = [];
  let cur = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];

    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }

    if (ch === "," && !inQuotes) {
      out.push(cur.trim());
      cur = "";
      continue;
    }

    cur += ch;
  }

  out.push(cur.trim());
  return out;
}

async function readCsvUsers(filePath) {
  const text = fs.readFileSync(filePath, "utf8");
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return [];

  const header = parseCsvLine(lines[0]).map(normalizeHeader);
  let usernameIdx = header.indexOf("username");
  let emailIdx = header.indexOf("email");
  if (usernameIdx === -1) usernameIdx = 0;
  if (emailIdx === -1) emailIdx = 1;

  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    const username = (cols[usernameIdx] || "").trim();
    const email = (cols[emailIdx] || "").trim().toLowerCase();
    if (!username || !email) continue;
    rows.push({ username, email });
  }
  return rows;
}

async function readXlsxUsers(filePath) {
  const workbook = new exceljs.Workbook();
  await workbook.xlsx.readFile(filePath);
  const ws = workbook.worksheets[0];
  if (!ws) return [];

  const headerRow = ws.getRow(1);
  const header = headerRow.values.slice(1).map(normalizeHeader); // exceljs: values[1..]

  let usernameIdx = header.indexOf("username");
  let emailIdx = header.indexOf("email");
  if (usernameIdx === -1) usernameIdx = 0;
  if (emailIdx === -1) emailIdx = 1;

  const users = [];
  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const username = String(row.getCell(usernameIdx + 1).value || "").trim();
    const email = String(row.getCell(emailIdx + 1).value || "").trim().toLowerCase();
    if (!username || !email) continue;
    users.push({ username, email });
  }
  return users;
}

async function getRoleIdByNameOrFallback(roleName) {
  const found = await roleModel
    .findOne({ name: { $regex: `^${roleName}$`, $options: "i" }, isDeleted: false })
    .select("_id");
  if (found?._id) return found._id;

  // Fallback to the role id hardcoded in current codebase (/api/v1/auth/register).
  return "69aa8360450df994c1ce6c4c";
}

async function main() {
  // Monitoring: print PID first line.
  console.log(`PID=${process.pid}`);

  const args = parseArgs(process.argv.slice(2));

  const fileArg = args.file || args.f;
  const roleName = args.role || args.r || "user";
  const emailOnly = Boolean(args["email-only"] || args.emailonly || args.noDb || args.nodb);
  const dryRun = Boolean(args["dry-run"] || args.dryrun);
  const limit = args.limit ? Number(args.limit) : null; // not used in TEST_MODE mode
  const offset = args.offset ? Number(args.offset) : 0; // not used in TEST_MODE mode

  if (!fileArg) {
    console.error("Usage: node bin/import-users.js --file <path-to-csv-or-xlsx> [--role user] [--dry-run]");
    process.exit(1);
  }

  const filePath = path.isAbsolute(fileArg) ? fileArg : path.join(process.cwd(), fileArg);
  if (!fs.existsSync(filePath)) {
    console.error("File not found:", filePath);
    process.exit(1);
  }

  const ext = path.extname(filePath).toLowerCase();
  let inputUsers;
  if (ext === ".csv") {
    inputUsers = await readCsvUsers(filePath);
  } else if (ext === ".xlsx" || ext === ".xlsm") {
    inputUsers = await readXlsxUsers(filePath);
  } else {
    console.error("Unsupported file extension:", ext, "(only .csv or .xlsx)");
    process.exit(1);
  }

  if (inputUsers.length === 0) {
    console.error("No users found in input file.");
    process.exit(1);
  }

  let roleId = null;
  if (!emailOnly) {
    const mongoUri = process.env.MONGODB_URI || "mongodb://localhost:27017/NNPTUD-C6";
    await mongoose.connect(mongoUri);
    roleId = await getRoleIdByNameOrFallback(roleName);
  }

  const summary = { created: 0, skippedDuplicate: 0, errors: 0 };

  const totalUsers = inputUsers.length;
  if (totalUsers === 0) {
    console.error("No users found in input file.");
    process.exit(1);
  }

  // Pick send list. TEST_MODE=true => only user02-user04.
  let sendItems = [];
  for (let i = 0; i < inputUsers.length; i++) {
    const u = inputUsers[i];
    if (!TEST_MODE) {
      sendItems.push({ u, absoluteIndex: i + 1 });
      continue;
    }
    if (TEST_USERNAMES.has(u.username)) {
      sendItems.push({ u, absoluteIndex: i + 1 });
    }
  }

  // Fallback: if usernames not found, send slice user02-user04 by position.
  if (TEST_MODE && sendItems.length !== 3) {
    const fallback = inputUsers.slice(1, 4);
    sendItems = fallback.map((u, idx) => ({ u, absoluteIndex: 2 + idx }));
  }

  // Progress bar (simple).
  function renderProgressBar(current, total, width = 30) {
    const safeTotal = total || 1;
    const ratio = current / safeTotal;
    const filled = Math.max(0, Math.min(width, Math.round(width * ratio)));
    return `[${"#".repeat(filled)}${"-".repeat(width - filled)}]`;
  }

  // Initial Cooldown: wait exactly 10s before first email send.
  if (!dryRun) {
    await sleep(INITIAL_COOLDOWN_MS);
  }

  let nextSendStartAt = Date.now(); // first send start after cooldown

  for (let idx = 0; idx < sendItems.length; idx++) {
    const { u, absoluteIndex } = sendItems[idx];
    const emailNo = absoluteIndex; // for "[Email X/99]"

    let rawPassword = randomPassword16();
    let status = "OK";
    let errMsg = "";
    let timeTakenMs = 0;
    let sendStartAt = null;

    // DB operations (if enabled) happen before the actual email send.
    try {
      if (!emailOnly) {
        const existing = await userModel.findOne({
          isDeleted: false,
          $or: [{ username: u.username }, { email: u.email }],
        });

        if (existing) {
          summary.skippedDuplicate++;
          status = "SKIPPED";
          errMsg = "duplicate username/email";
        } else {
          const newUser = new userModel({
            username: u.username,
            email: u.email,
            password: rawPassword,
            role: roleId,
            loginCount: 0,
          });
          if (!dryRun) {
            await newUser.save();
          }
        }
      }
    } catch (err) {
      summary.errors++;
      status = "ERR";
      errMsg = err.message || String(err);
    }

    try {
      if (!dryRun) {
        const waitMs = nextSendStartAt - Date.now();
        if (waitMs > 0) await sleep(waitMs);

        sendStartAt = Date.now();
        await sendPasswordMail(u.email, u.username, rawPassword);
        timeTakenMs = Date.now() - sendStartAt;
      }
    } catch (err) {
      summary.errors++;
      status = "ERR";
      errMsg = err.message || String(err);
      if (sendStartAt) timeTakenMs = Date.now() - sendStartAt;
      else timeTakenMs = 0;
    }

    if (status === "OK") {
      summary.created++;
    }

    const bar = renderProgressBar(emailNo, totalUsers);
    console.log(
      `[Email ${emailNo}/${totalUsers}] [${status}] [Time taken: ${timeTakenMs} ms] ${bar}` +
        (errMsg ? ` ${errMsg}` : "")
    );

    // Start-to-start interval: always compute next from email start time,
    // regardless of success/error.
    if (!dryRun) {
      const effectiveSendStartAt = sendStartAt || nextSendStartAt;
      nextSendStartAt = effectiveSendStartAt + INTERVAL_MS;
    }

    // TEST_MODE: stop after sending 3 emails.
    if (TEST_MODE && idx >= 2) break;
  }

  if (!emailOnly) {
    await mongoose.disconnect();
  }

  console.log("=== Import summary ===");
  console.log(summary);
}

main().catch(async (e) => {
  console.error("Fatal error:", e.message);
  try {
    await mongoose.disconnect();
  } catch (_) {}
  process.exit(1);
});

