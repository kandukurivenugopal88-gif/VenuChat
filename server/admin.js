const bcrypt = require("bcryptjs");

const USERNAME_PATTERN = /^[a-zA-Z0-9_]{3,24}$/;

async function provisionAdmin(db, rawUsername, password) {
  const username = typeof rawUsername === "string" ? rawUsername.trim().toLowerCase() : "";
  if (!USERNAME_PATTERN.test(username)) {
    throw new Error("ADMIN_USERNAME must be 3-24 letters, numbers, or underscores.");
  }
  if (typeof password !== "string" || password.length < 10 || Buffer.byteLength(password, "utf8") > 72) {
    throw new Error("ADMIN_PASSWORD must be at least 10 characters and no more than 72 bytes.");
  }

  const existing = db.prepare("SELECT id FROM users WHERE username = ?").get(username);
  if (existing) {
    const promote = db.transaction(() => {
      db.prepare("UPDATE users SET role = 'admin', is_active = 1 WHERE id = ?").run(existing.id);
      db.prepare("DELETE FROM sessions WHERE user_id = ?").run(existing.id);
    });
    promote();
    return { userId: existing.id, created: false };
  }

  const passwordHash = await bcrypt.hash(password, 12);
  const result = db.prepare(`
    INSERT INTO users (username, display_name, password_hash, role)
    VALUES (?, ?, ?, 'admin')
  `).run(username, username, passwordHash);
  return { userId: Number(result.lastInsertRowid), created: true };
}

async function bootstrapAdmin(db) {
  const username = process.env.ADMIN_USERNAME;
  const password = process.env.ADMIN_PASSWORD;
  if (!username && !password) return null;
  if (!username || !password) {
    throw new Error("Set both ADMIN_USERNAME and ADMIN_PASSWORD to provision the initial admin.");
  }

  const result = await provisionAdmin(db, username, password);
  console.log(`Admin account ${result.created ? "created" : "enabled"}: ${username.trim().toLowerCase()}`);
  return result;
}

module.exports = { bootstrapAdmin, provisionAdmin };
