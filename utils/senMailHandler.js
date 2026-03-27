require("dotenv").config({ quiet: true });

const nodemailer = require("nodemailer");

const transporter = nodemailer.createTransport({
    host: process.env.MAILTRAP_HOST || "sandbox.smtp.mailtrap.io",
    port: Number(process.env.MAILTRAP_PORT || 25),
    secure: false, // Use true for port 465, false for port 587
    auth: {
        user: process.env.MAILTRAP_USER || "",
        pass: process.env.MAILTRAP_PASS || "",
    },
});

function requireMailtrapAuth() {
    if (!process.env.MAILTRAP_USER || !process.env.MAILTRAP_PASS) {
        throw new Error("Missing MAILTRAP_USER / MAILTRAP_PASS in environment variables");
    }
}

module.exports = {
    // Used by forgot/reset password flow.
    sendMail: async function (to, url) {
        requireMailtrapAuth();
        return await transporter.sendMail({
            from: process.env.MAILTRAP_FROM || "admin@hehehe.com",
            to: to,
            subject: "reset pass",
            text: "click vo day de doi pass",
            html: "click vo <a href=" + url + ">day</a> de doi pass",
        });
    },

    // Used by import-users: send generated raw password to the new user.
    sendPasswordMail: async function (to, username, password) {
        requireMailtrapAuth();
        return await transporter.sendMail({
            from: process.env.MAILTRAP_FROM || "admin@hehehe.com",
            to,
            subject: "Your account password",
            text:
                `Xin chao ${username}.\n\n` +
                `Mat khau cua ban: ${password}\n\n` +
                `Vui long doi mat khau sau khi dang nhap.`,
            html:
                `Xin chao <b>${username}</b><br/><br/>` +
                `Mat khau cua ban: <b>${password}</b><br/><br/>` +
                `Vui long doi mat khau sau khi dang nhap.`,
        });
    }
};