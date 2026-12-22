const { Pool } = require("pg");
const session = require("express-session");

function createDatabase(connectionString = process.env.DATABASE_URL) {
  if (!connectionString) {
    throw new Error("DATABASE_URL is required to connect to PostgreSQL.");
  }

  const useSsl =
    !/localhost|127\.0\.0\.1/.test(connectionString) ||
    /sslmode=require/i.test(connectionString);

  const pool = new Pool({
    connectionString,
    ssl: useSsl ? { rejectUnauthorized: false } : false,
  });

  pool.on("error", (err) => {
    console.error("Unexpected PostgreSQL pool error:", err);
  });

  return pool;
}

async function initDatabase(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username TEXT NOT NULL,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      email TEXT,
      email_verified INTEGER NOT NULL DEFAULT 1 CHECK (email_verified IN (0, 1))
    );

    CREATE UNIQUE INDEX IF NOT EXISTS users_by_username_lower
      ON users (LOWER(username));

    CREATE UNIQUE INDEX IF NOT EXISTS users_by_email_lower
      ON users (LOWER(email))
      WHERE email IS NOT NULL;

    CREATE TABLE IF NOT EXISTS conversations (
      id SERIAL PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS conversation_members (
      conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (conversation_id, user_id)
    );

    CREATE INDEX IF NOT EXISTS conversation_members_by_user
      ON conversation_members (user_id, conversation_id);

    CREATE TABLE IF NOT EXISTS messages (
      id SERIAL PRIMARY KEY,
      conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS messages_by_conversation
      ON messages (conversation_id, id);

    CREATE TABLE IF NOT EXISTS sessions (
      sid TEXT PRIMARY KEY,
      sess TEXT NOT NULL,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      expires BIGINT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS sessions_by_expiry ON sessions (expires);
    CREATE INDEX IF NOT EXISTS sessions_by_user ON sessions (user_id);

    CREATE TABLE IF NOT EXISTS app_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS message_reports (
      id SERIAL PRIMARY KEY,
      message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      reporter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reason TEXT NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'dismissed')),
      reviewed_at TIMESTAMPTZ,
      reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (message_id, reporter_id)
    );

    CREATE INDEX IF NOT EXISTS reports_by_status ON message_reports (status, created_at);
  `);

  await pool.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'user';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE sessions ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;
  `);

  await pool.query(`
    INSERT INTO app_settings (setting_key, setting_value)
    VALUES
      ('registration_enabled', 'true'),
      ('max_message_length', '4000')
    ON CONFLICT (setting_key) DO NOTHING;
  `);
}

class PgSessionStore extends session.Store {
  constructor(pool) {
    super();
    this.pool = pool;
  }

  async get(sid, callback) {
    try {
      const { rows } = await this.pool.query(
        "SELECT sess, expires FROM sessions WHERE sid = $1",
        [sid]
      );
      const row = rows[0];
      if (!row || Number(row.expires) <= Date.now()) {
        await this.pool.query("DELETE FROM sessions WHERE sid = $1", [sid]);
        callback(null, null);
        return;
      }
      callback(null, JSON.parse(row.sess));
    } catch (error) {
      callback(error);
    }
  }

  async set(sid, sessionData, callback) {
    try {
      const expires = sessionData.cookie?.expires
        ? new Date(sessionData.cookie.expires).getTime()
        : Date.now() + 7 * 24 * 60 * 60 * 1000;

      await this.pool.query(
        `
          INSERT INTO sessions (sid, sess, user_id, expires)
          VALUES ($1, $2, $3, $4)
          ON CONFLICT (sid) DO UPDATE SET
            sess = EXCLUDED.sess,
            user_id = EXCLUDED.user_id,
            expires = EXCLUDED.expires
        `,
        [sid, JSON.stringify(sessionData), sessionData.userId || null, expires]
      );
      callback?.(null);
    } catch (error) {
      callback?.(error);
    }
  }

  async touch(sid, sessionData, callback) {
    try {
      const expires = sessionData.cookie?.expires
        ? new Date(sessionData.cookie.expires).getTime()
        : Date.now() + 7 * 24 * 60 * 60 * 1000;

      await this.pool.query(
        "UPDATE sessions SET user_id = $1, expires = $2 WHERE sid = $3",
        [sessionData.userId || null, expires, sid]
      );
      callback?.(null);
    } catch (error) {
      callback?.(error);
    }
  }

  async destroy(sid, callback) {
    try {
      await this.pool.query("DELETE FROM sessions WHERE sid = $1", [sid]);
      callback?.(null);
    } catch (error) {
      callback?.(error);
    }
  }

  async clearExpiredSessions() {
    await this.pool.query("DELETE FROM sessions WHERE expires <= $1", [Date.now()]);
  }
}

module.exports = { createDatabase, initDatabase, PgSessionStore };
