const nodemailer = require("nodemailer");

function createEmailService(env = process.env) {
  const port = Number(env.MAIL_PORT || 587);
  const configured = Boolean(
    env.MAIL_HOST
    && env.MAIL_USER
    && env.MAIL_PASSWORD
    && env.MAIL_FROM
    && Number.isInteger(port)
    && port > 0
    && port <= 65535
  );

  function createTransport() {
    if (!configured) {
      throw new Error("Email delivery is not configured.");
    }

    return nodemailer.createTransport({
      host: env.MAIL_HOST,
      port,
      secure: env.MAIL_SECURE === "true" || port === 465,
      auth: {
        user: env.MAIL_USER,
        pass: env.MAIL_PASSWORD,
      },
    });
  }

  function escapeHtml(value) {
    return value.replace(/[&<>"']/g, (character) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      "\"": "&quot;",
      "'": "&#39;",
    })[character]);
  }

  async function sendWelcomeEmail(email, displayName) {
    const transport = createTransport();
    const safeDisplayName = escapeHtml(displayName);
    await transport.sendMail({
      from: env.MAIL_FROM,
      to: email,
      subject: "Your VenuChat account is ready",
      text: `Hi ${displayName}, your VenuChat account sign-up is complete. Welcome to VenuChat!`,
      html: `<p>Hi ${safeDisplayName},</p><p>Your VenuChat account sign-up is complete. Welcome to VenuChat!</p>`,
    });
  }

  return { configured, sendWelcomeEmail };
}

module.exports = { createEmailService };
