require("dotenv").config();

const { createDatabase, initDatabase } = require("./db");

const username = process.argv[2]?.trim().toLowerCase();

async function promoteAdmin() {
  if (!username) {
    console.error("Usage: npm run admin:promote -- <username>");
    process.exitCode = 1;
    return;
  }

  const pool = createDatabase(process.env.DATABASE_URL);
  const client = await pool.connect();

  try {
    await initDatabase(pool);

    const { rows } = await pool.query(
      "SELECT id, username, role FROM users WHERE LOWER(username) = $1",
      [username]
    );
    const user = rows[0];
    if (!user) {
      throw new Error(`No VenuChat account was found for ${username}.`);
    }

    await client.query("BEGIN");
    await client.query(
      "UPDATE users SET role = 'admin', is_active = 1 WHERE id = $1",
      [user.id]
    );
    await client.query("DELETE FROM sessions WHERE user_id = $1", [user.id]);
    await client.query("COMMIT");

    console.log(`${user.username} now has admin access.`);
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Ignore rollback failure if no transaction was open.
    }
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

promoteAdmin();
