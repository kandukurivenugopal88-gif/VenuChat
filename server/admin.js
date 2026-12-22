const bcrypt = require("bcryptjs");

const USERNAME_PATTERN = /^[a-zA-Z0-9_]{3,24}$/;

async function provisionAdmin(pool, rawUsername, password) {
  const username = typeof rawUsername === "string" ? rawUsername.trim().toLowerCase() : "";
  if (!USERNAME_PATTERN.test(username)) {
    throw new Error("ADMIN_USERNAME must be 3-24 letters, numbers, or underscores.");
  }
  if (typeof password !== "string" || password.length < 10 || Buffer.byteLength(password, "utf8") > 72) {
    throw new Error("ADMIN_PASSWORD must be at least 10 characters and no more than 72 bytes.");
  }

  const { rows: existingRows } = await pool.query(
    "SELECT id FROM users WHERE LOWER(username) = $1",
    [username]
  );

  if (existingRows.length > 0) {
    const userId = existingRows[0].id;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "UPDATE users SET role = 'admin', is_active = 1 WHERE id = $1",
        [userId]
      );
      await client.query("DELETE FROM sessions WHERE user_id = $1", [userId]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    return { userId, created: false };
  }

  const passwordHash = await bcrypt.hash(password, 12);
  const { rows: insertedRows } = await pool.query(
    `
      INSERT INTO users (username, display_name, password_hash, role)
      VALUES ($1, $2, $3, 'admin')
      RETURNING id
    `,
    [username, username, passwordHash]
  );
  return { userId: Number(insertedRows[0].id), created: true };
}

async function bootstrapAdmin(pool) {
  const username = process.env.ADMIN_USERNAME;
  const password = process.env.ADMIN_PASSWORD;
  if (!username && !password) return null;
  if (!username || !password) {
    throw new Error("Set both ADMIN_USERNAME and ADMIN_PASSWORD to provision the initial admin.");
  }

  const result = await provisionAdmin(pool, username, password);
  console.log(`Admin account ${result.created ? "created" : "enabled"}: ${username.trim().toLowerCase()}`);
  return result;
}

module.exports = { bootstrapAdmin, provisionAdmin };
