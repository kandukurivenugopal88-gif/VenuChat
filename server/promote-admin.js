require("dotenv").config();

const path = require("node:path");
const { createDatabase } = require("./db");

const username = process.argv[2]?.trim().toLowerCase();
if (!username) {
  console.error("Usage: npm run admin:promote -- <username>");
  process.exitCode = 1;
} else {
  const databasePath = process.env.DB_PATH || path.resolve(__dirname, "..", "data", "venuchat.sqlite");
  const db = createDatabase(databasePath);
  try {
    const user = db.prepare("SELECT id, username, role FROM users WHERE username = ?").get(username);
    if (!user) {
      throw new Error(`No VenuChat account was found for ${username}.`);
    }

    const promote = db.transaction(() => {
      db.prepare("UPDATE users SET role = 'admin', is_active = 1 WHERE id = ?").run(user.id);
      db.prepare("DELETE FROM sessions WHERE user_id = ?").run(user.id);
    });
    promote();
    console.log(`${user.username} now has admin access.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    db.close();
  }
}
