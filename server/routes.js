const bcrypt = require("bcryptjs");
const express = require("express");
const { createUserSession, requireAdmin, requireAuthentication } = require("./auth");
const { createEmailService } = require("./email");

const USERNAME_PATTERN = /^[a-zA-Z0-9_]{3,24}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_MESSAGES_PER_PAGE = 100;
const MAX_MESSAGE_LENGTH = 4000;

function isUniqueViolation(error) {
  return error?.code === "23505";
}

function createRouter(pool, mailer = createEmailService()) {
  const router = express.Router();
  const authenticated = requireAuthentication(pool);
  const administrator = requireAdmin(pool);

  async function getSetting(key, client = pool) {
    const { rows } = await client.query(
      "SELECT setting_value FROM app_settings WHERE setting_key = $1",
      [key]
    );
    return rows[0]?.setting_value;
  }

  async function getMessageLimit(client = pool) {
    return Number(await getSetting("max_message_length", client)) || MAX_MESSAGE_LENGTH;
  }

  async function updateSetting(key, value, client = pool) {
    await client.query(
      `
        INSERT INTO app_settings (setting_key, setting_value)
        VALUES ($1, $2)
        ON CONFLICT (setting_key) DO UPDATE SET
          setting_value = EXCLUDED.setting_value,
          updated_at = NOW()
      `,
      [key, String(value)]
    );
  }

  async function withTransaction(fn) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  router.use((req, res, next) => {
    const appOrigin = process.env.APP_ORIGIN;
    const requestOrigin = req.get("origin");

    if (appOrigin && requestOrigin && requestOrigin !== appOrigin) {
      res.status(403).json({ error: "This request origin is not allowed." });
      return;
    }

    next();
  });

  router.get("/config", async (req, res, next) => {
    try {
      const adsenseClientId = process.env.ADSENSE_CLIENT_ID || "";
      const adsenseSlotId = process.env.ADSENSE_SLOT_ID || "";
      const registrationEnabled = (await getSetting("registration_enabled")) !== "false";
      const maxMessageLength = await getMessageLimit();
      const hasValidAdSense = /^ca-pub-\d+$/.test(adsenseClientId) && /^\d+$/.test(adsenseSlotId);

      res.json({
        registrationEnabled,
        maxMessageLength,
        adsenseClientId: hasValidAdSense ? adsenseClientId : "",
        adsenseSlotId: hasValidAdSense ? adsenseSlotId : "",
      });
    } catch (error) {
      next(error);
    }
  });

  router.post("/auth/register", async (req, res, next) => {
    try {
      if ((await getSetting("registration_enabled")) === "false") {
        res.status(403).json({ error: "New registrations are currently closed." });
        return;
      }

      const body = req.body && typeof req.body === "object" ? req.body : {};
      const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
      const displayName = typeof body.displayName === "string" ? body.displayName.trim() : username;
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";

      if (!USERNAME_PATTERN.test(username)) {
        res.status(400).json({ error: "Username must be 3-24 letters, numbers, or underscores." });
        return;
      }
      if (email.length > 254 || !EMAIL_PATTERN.test(email)) {
        res.status(400).json({ error: "Enter a valid email address." });
        return;
      }
      if (!displayName || displayName.length > 40) {
        res.status(400).json({ error: "Display name must be between 1 and 40 characters." });
        return;
      }
      if (password.length < 10 || Buffer.byteLength(password, "utf8") > 72) {
        res.status(400).json({ error: "Password must be at least 10 characters and no more than 72 bytes." });
        return;
      }

      const existingUsername = await pool.query(
        "SELECT 1 FROM users WHERE LOWER(username) = $1",
        [username]
      );
      if (existingUsername.rows.length > 0) {
        res.status(409).json({ error: "That username is already in use." });
        return;
      }

      const existingEmail = await pool.query(
        "SELECT 1 FROM users WHERE LOWER(email) = $1",
        [email]
      );
      if (existingEmail.rows.length > 0) {
        res.status(409).json({ error: "That email address is already in use." });
        return;
      }

      const passwordHash = await bcrypt.hash(password, 12);
      let inserted;
      try {
        inserted = await pool.query(
          `
            INSERT INTO users (username, display_name, password_hash, email, email_verified)
            VALUES ($1, $2, $3, $4, 1)
            RETURNING id
          `,
          [username, displayName, passwordHash, email]
        );
      } catch (error) {
        if (isUniqueViolation(error)) {
          const duplicateEmail = await pool.query(
            "SELECT 1 FROM users WHERE LOWER(email) = $1",
            [email]
          );
          res.status(409).json({
            error: duplicateEmail.rows.length > 0
              ? "That email address is already in use."
              : "That username is already in use.",
          });
          return;
        }
        throw error;
      }

      const userId = Number(inserted.rows[0].id);
      await createUserSession(req, userId);

      let welcomeEmailSent = null;
      if (mailer.configured) {
        try {
          await mailer.sendWelcomeEmail(email, displayName);
          welcomeEmailSent = true;
        } catch (error) {
          welcomeEmailSent = false;
          console.error("Could not send account welcome email:", error.message);
        }
      }

      res.status(201).json({
        user: { id: userId, username, email, displayName, role: "user" },
        welcomeEmailSent,
      });
    } catch (error) {
      next(error);
    }
  });

  router.post("/auth/login", async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const identifierValue = typeof body.identifier === "string" ? body.identifier : body.username;
      const identifier = typeof identifierValue === "string" ? identifierValue.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";

      if ((!USERNAME_PATTERN.test(identifier) && (identifier.length > 254 || !EMAIL_PATTERN.test(identifier))) || !password) {
        res.status(400).json({ error: "Enter a valid username or email address and password." });
        return;
      }

      const { rows } = await pool.query(
        `
          SELECT id, username, email, display_name AS "displayName", password_hash, role
          FROM users
          WHERE (LOWER(username) = $1 OR LOWER(email) = $1) AND is_active = 1
        `,
        [identifier]
      );
      const user = rows[0];

      if (!user || !(await bcrypt.compare(password, user.password_hash))) {
        res.status(401).json({ error: "Invalid username/email or password." });
        return;
      }
      if (user.role === "admin") {
        res.status(403).json({ error: "Administrator accounts must sign in at /admin." });
        return;
      }

      await createUserSession(req, user.id);
      res.json({
        user: {
          id: user.id,
          username: user.username,
          email: user.email,
          displayName: user.displayName,
          role: user.role,
        },
      });
    } catch (error) {
      next(error);
    }
  });

  router.post("/admin/auth/login", async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (!USERNAME_PATTERN.test(username) || !password) {
        res.status(400).json({ error: "Enter a valid admin username and password." });
        return;
      }

      const { rows } = await pool.query(
        `
          SELECT id, username, display_name AS "displayName", password_hash, role
          FROM users
          WHERE LOWER(username) = $1 AND is_active = 1
        `,
        [username]
      );
      const user = rows[0];

      if (!user || !(await bcrypt.compare(password, user.password_hash))) {
        res.status(401).json({ error: "Invalid admin username or password." });
        return;
      }
      if (user.role !== "admin") {
        res.status(403).json({ error: "This account does not have administrator access." });
        return;
      }

      await createUserSession(req, user.id, "admin");
      res.json({
        user: { id: user.id, username: user.username, displayName: user.displayName, role: user.role },
      });
    } catch (error) {
      next(error);
    }
  });

  router.post("/auth/logout", (req, res, next) => {
    req.session.destroy((error) => {
      if (error) {
        next(error);
        return;
      }

      res.clearCookie("venuchat.sid", { httpOnly: true, sameSite: "lax", path: "/" });
      res.status(204).end();
    });
  });

  router.get("/me", authenticated, (req, res) => {
    const { id, username, email, displayName, role } = req.user;
    res.json({ user: { id, username, email, displayName, role } });
  });

  router.patch("/me/email", authenticated, async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (email.length > 254 || !EMAIL_PATTERN.test(email)) {
        res.status(400).json({ error: "Enter a valid email address." });
        return;
      }

      const { rows } = await pool.query(
        'SELECT password_hash AS "passwordHash" FROM users WHERE id = $1',
        [req.user.id]
      );
      const account = rows[0];
      if (!account || !password || !(await bcrypt.compare(password, account.passwordHash))) {
        res.status(401).json({ error: "Enter your current password to change your email." });
        return;
      }

      const duplicate = await pool.query(
        "SELECT 1 FROM users WHERE LOWER(email) = $1 AND id != $2",
        [email, req.user.id]
      );
      if (duplicate.rows.length > 0) {
        res.status(409).json({ error: "That email address is already in use." });
        return;
      }

      try {
        await pool.query("UPDATE users SET email = $1 WHERE id = $2", [email, req.user.id]);
      } catch (error) {
        if (isUniqueViolation(error)) {
          res.status(409).json({ error: "That email address is already in use." });
          return;
        }
        throw error;
      }
      res.json({ email });
    } catch (error) {
      next(error);
    }
  });

  router.get("/admin/me", administrator, (req, res) => {
    const { id, username, displayName, role } = req.user;
    res.json({ user: { id, username, displayName, role } });
  });

  router.get("/users", authenticated, async (req, res, next) => {
    try {
      const query = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 64) : "";
      const pattern = `%${query.toLowerCase()}%`;
      const { rows: users } = await pool.query(
        `
          SELECT id, username, display_name AS "displayName"
          FROM users
          WHERE id != $1
            AND is_active = 1
            AND ($2 = '' OR LOWER(username) LIKE $3 OR LOWER(display_name) LIKE $3)
          ORDER BY LOWER(display_name), LOWER(username)
          LIMIT 50
        `,
        [req.user.id, query, pattern]
      );

      res.json({ users });
    } catch (error) {
      next(error);
    }
  });

  router.get("/conversations", authenticated, async (req, res, next) => {
    try {
      const { rows: conversations } = await pool.query(
        `
          SELECT
            c.id,
            u.id AS "userId",
            u.username,
            u.display_name AS "displayName",
            last_msg.body AS "lastMessage",
            last_msg.created_at AS "lastMessageAt"
          FROM conversations c
          JOIN conversation_members own ON own.conversation_id = c.id AND own.user_id = $1
          JOIN conversation_members peer ON peer.conversation_id = c.id AND peer.user_id != $1
          JOIN users u ON u.id = peer.user_id
          LEFT JOIN LATERAL (
            SELECT m.body, m.created_at
            FROM messages m
            WHERE m.conversation_id = c.id
            ORDER BY m.id DESC
            LIMIT 1
          ) last_msg ON true
          WHERE (
            SELECT COUNT(*)
            FROM conversation_members all_members
            WHERE all_members.conversation_id = c.id
          ) = 2
          ORDER BY COALESCE(last_msg.created_at, c.created_at) DESC
        `,
        [req.user.id]
      );

      res.json({ conversations });
    } catch (error) {
      next(error);
    }
  });

  router.post("/conversations/:userId", authenticated, async (req, res, next) => {
    try {
      const otherUserId = Number(req.params.userId);
      if (!Number.isSafeInteger(otherUserId) || otherUserId <= 0 || otherUserId === req.user.id) {
        res.status(400).json({ error: "Choose a valid user to start a conversation." });
        return;
      }

      const otherUser = await pool.query(
        "SELECT id FROM users WHERE id = $1 AND is_active = 1",
        [otherUserId]
      );
      if (otherUser.rows.length === 0) {
        res.status(404).json({ error: "That user could not be found." });
        return;
      }

      const conversationId = await withTransaction(async (client) => {
        const existing = await client.query(
          `
            SELECT first.conversation_id AS id
            FROM conversation_members first
            JOIN conversation_members second ON second.conversation_id = first.conversation_id
            WHERE first.user_id = $1 AND second.user_id = $2
              AND (
                SELECT COUNT(*)
                FROM conversation_members all_members
                WHERE all_members.conversation_id = first.conversation_id
              ) = 2
            LIMIT 1
          `,
          [req.user.id, otherUserId]
        );
        if (existing.rows.length > 0) {
          return Number(existing.rows[0].id);
        }

        const inserted = await client.query(
          "INSERT INTO conversations DEFAULT VALUES RETURNING id"
        );
        const newId = Number(inserted.rows[0].id);
        await client.query(
          "INSERT INTO conversation_members (conversation_id, user_id) VALUES ($1, $2), ($1, $3)",
          [newId, req.user.id, otherUserId]
        );
        return newId;
      });

      res.status(200).json({ conversationId });
    } catch (error) {
      next(error);
    }
  });

  router.get("/conversations/:conversationId/messages", authenticated, async (req, res, next) => {
    try {
      const conversationId = Number(req.params.conversationId);
      if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
        res.status(400).json({ error: "Choose a valid conversation." });
        return;
      }

      const member = await pool.query(
        "SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2",
        [conversationId, req.user.id]
      );
      if (member.rows.length === 0) {
        res.status(404).json({ error: "That conversation could not be found." });
        return;
      }

      const { rows: messages } = await pool.query(
        `
          SELECT * FROM (
            SELECT
              m.id,
              m.conversation_id AS "conversationId",
              m.sender_id AS "senderId",
              u.display_name AS "senderName",
              m.body,
              m.created_at AS "createdAt"
            FROM messages m
            JOIN users u ON u.id = m.sender_id
            WHERE m.conversation_id = $1
            ORDER BY m.id DESC
            LIMIT $2
          ) recent_messages
          ORDER BY id ASC
        `,
        [conversationId, MAX_MESSAGES_PER_PAGE]
      );

      res.json({ messages });
    } catch (error) {
      next(error);
    }
  });

  router.post("/messages/:messageId/report", authenticated, async (req, res, next) => {
    try {
      const messageId = Number(req.params.messageId);
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const reason = typeof body.reason === "string" ? body.reason.trim() : "";
      if (!Number.isSafeInteger(messageId) || messageId <= 0) {
        res.status(400).json({ error: "Choose a valid message to report." });
        return;
      }
      if (!reason || reason.length > 500) {
        res.status(400).json({ error: "Report reason must be between 1 and 500 characters." });
        return;
      }

      const { rows } = await pool.query(
        `
          SELECT m.sender_id AS "senderId"
          FROM messages m
          JOIN conversation_members cm ON cm.conversation_id = m.conversation_id
          WHERE m.id = $1 AND cm.user_id = $2
        `,
        [messageId, req.user.id]
      );
      const message = rows[0];
      if (!message) {
        res.status(404).json({ error: "That message could not be found." });
        return;
      }
      if (message.senderId === req.user.id) {
        res.status(400).json({ error: "You cannot report your own message." });
        return;
      }

      try {
        const inserted = await pool.query(
          `
            INSERT INTO message_reports (message_id, reporter_id, reason)
            VALUES ($1, $2, $3)
            RETURNING id
          `,
          [messageId, req.user.id, reason]
        );
        res.status(201).json({ reportId: Number(inserted.rows[0].id) });
      } catch (error) {
        if (isUniqueViolation(error)) {
          res.status(409).json({ error: "You have already reported that message." });
          return;
        }
        throw error;
      }
    } catch (error) {
      next(error);
    }
  });

  router.get("/admin/metrics", administrator, async (req, res, next) => {
    try {
      const [usersRes, convRes, msgRes, reportsRes] = await Promise.all([
        pool.query(`
          SELECT
            COUNT(*)::int AS total,
            COALESCE(SUM(is_active), 0)::int AS enabled,
            COALESCE(SUM(CASE WHEN created_at >= NOW() - INTERVAL '7 days' THEN 1 ELSE 0 END), 0)::int AS "newThisWeek"
          FROM users
        `),
        pool.query("SELECT COUNT(*)::int AS count FROM conversations"),
        pool.query("SELECT COUNT(*)::int AS count FROM messages"),
        pool.query("SELECT COUNT(*)::int AS count FROM message_reports WHERE status = 'open'"),
      ]);

      const users = usersRes.rows[0];
      res.json({
        metrics: {
          users: { total: users.total, enabled: users.enabled, newThisWeek: users.newThisWeek },
          conversations: convRes.rows[0].count,
          messages: msgRes.rows[0].count,
          openReports: reportsRes.rows[0].count,
          onlineUsers: req.app.locals.getOnlineUserCount?.() || 0,
        },
      });
    } catch (error) {
      next(error);
    }
  });

  router.get("/admin/users", administrator, async (req, res, next) => {
    try {
      const query = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 64) : "";
      const pattern = `%${query.toLowerCase()}%`;
      const { rows } = await pool.query(
        `
          SELECT
            id,
            username,
            email,
            display_name AS "displayName",
            role,
            is_active AS "isActive",
            created_at AS "createdAt"
          FROM users
          WHERE $1 = ''
             OR LOWER(username) LIKE $2
             OR LOWER(display_name) LIKE $2
             OR LOWER(COALESCE(email, '')) LIKE $2
          ORDER BY created_at DESC, id DESC
          LIMIT 100
        `,
        [query, pattern]
      );
      const users = rows.map((user) => ({ ...user, isActive: Boolean(user.isActive) }));
      res.json({ users });
    } catch (error) {
      next(error);
    }
  });

  router.post("/admin/users", administrator, async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
      const displayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password = typeof body.password === "string" ? body.password : "";

      if (!USERNAME_PATTERN.test(username)) {
        res.status(400).json({ error: "Username must be 3-24 letters, numbers, or underscores." });
        return;
      }
      if (email.length > 254 || !EMAIL_PATTERN.test(email)) {
        res.status(400).json({ error: "Enter a valid email address." });
        return;
      }
      if (!displayName || displayName.length > 40) {
        res.status(400).json({ error: "Display name must be between 1 and 40 characters." });
        return;
      }
      if (password.length < 10 || Buffer.byteLength(password, "utf8") > 72) {
        res.status(400).json({ error: "Password must be at least 10 characters and no more than 72 bytes." });
        return;
      }

      const existingUsername = await pool.query(
        "SELECT 1 FROM users WHERE LOWER(username) = $1",
        [username]
      );
      if (existingUsername.rows.length > 0) {
        res.status(409).json({ error: "That username is already in use." });
        return;
      }

      const existingEmail = await pool.query(
        "SELECT 1 FROM users WHERE LOWER(email) = $1",
        [email]
      );
      if (existingEmail.rows.length > 0) {
        res.status(409).json({ error: "That email address is already in use." });
        return;
      }

      const passwordHash = await bcrypt.hash(password, 12);
      try {
        const inserted = await pool.query(
          `
            INSERT INTO users (username, display_name, password_hash, email)
            VALUES ($1, $2, $3, $4)
            RETURNING id
          `,
          [username, displayName, passwordHash, email]
        );
        res.status(201).json({
          user: {
            id: Number(inserted.rows[0].id),
            username,
            displayName,
            email,
            role: "user",
            isActive: true,
          },
        });
      } catch (error) {
        if (isUniqueViolation(error)) {
          const duplicateEmail = await pool.query(
            "SELECT 1 FROM users WHERE LOWER(email) = $1",
            [email]
          );
          res.status(409).json({
            error: duplicateEmail.rows.length > 0
              ? "That email address is already in use."
              : "That username is already in use.",
          });
          return;
        }
        throw error;
      }
    } catch (error) {
      next(error);
    }
  });

  router.patch("/admin/users/:userId", administrator, async (req, res, next) => {
    try {
      const userId = Number(req.params.userId);
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const action = body.action;
      if (!Number.isSafeInteger(userId) || userId <= 0 || !["enable", "disable", "delete"].includes(action)) {
        res.status(400).json({ error: "Choose a valid account action." });
        return;
      }

      const { rows } = await pool.query(
        'SELECT id, role, is_active AS "isActive" FROM users WHERE id = $1',
        [userId]
      );
      const target = rows[0];
      if (!target) {
        res.status(404).json({ error: "That account could not be found." });
        return;
      }
      if (userId === req.user.id && action !== "enable") {
        res.status(400).json({ error: "You cannot disable or delete your own admin account." });
        return;
      }
      if (target.role === "admin" && target.isActive && action !== "enable") {
        const adminCount = await pool.query(
          "SELECT COUNT(*)::int AS count FROM users WHERE role = 'admin' AND is_active = 1"
        );
        if (adminCount.rows[0].count <= 1) {
          res.status(409).json({ error: "The last active admin account cannot be disabled or deleted." });
          return;
        }
      }

      if (action === "enable") {
        await pool.query("UPDATE users SET is_active = 1 WHERE id = $1", [userId]);
      } else if (action === "disable") {
        await withTransaction(async (client) => {
          await client.query("UPDATE users SET is_active = 0 WHERE id = $1", [userId]);
          await client.query("DELETE FROM sessions WHERE user_id = $1", [userId]);
        });
        req.app.locals.disconnectUser?.(userId);
      } else {
        const memberRows = await pool.query(
          "SELECT conversation_id AS id FROM conversation_members WHERE user_id = $1",
          [userId]
        );
        const conversationIds = memberRows.rows.map((row) => Number(row.id));

        await withTransaction(async (client) => {
          await client.query(
            `
              DELETE FROM conversations
              WHERE id IN (
                SELECT conversation_id
                FROM conversation_members
                WHERE user_id = $1
              )
            `,
            [userId]
          );
          await client.query("DELETE FROM users WHERE id = $1", [userId]);
        });
        conversationIds.forEach((conversationId) => req.app.locals.deleteConversation?.(conversationId));
        req.app.locals.disconnectUser?.(userId);
      }

      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  router.get("/admin/reports", administrator, async (req, res, next) => {
    try {
      const status = typeof req.query.status === "string" ? req.query.status : "open";
      if (!["open", "dismissed", "all"].includes(status)) {
        res.status(400).json({ error: "Choose a valid report status." });
        return;
      }
      const { rows: reports } = await pool.query(
        `
          SELECT
            r.id,
            r.message_id AS "messageId",
            m.conversation_id AS "conversationId",
            r.reason,
            r.status,
            r.created_at AS "createdAt",
            reporter.display_name AS "reporterName",
            sender.display_name AS "senderName"
          FROM message_reports r
          JOIN messages m ON m.id = r.message_id
          JOIN users reporter ON reporter.id = r.reporter_id
          JOIN users sender ON sender.id = m.sender_id
          WHERE ($1 = 'all' OR r.status = $1)
          ORDER BY r.created_at DESC
          LIMIT 100
        `,
        [status]
      );
      res.json({ reports });
    } catch (error) {
      next(error);
    }
  });

  router.patch("/admin/reports/:reportId", administrator, async (req, res, next) => {
    try {
      const reportId = Number(req.params.reportId);
      const body = req.body && typeof req.body === "object" ? req.body : {};
      if (!Number.isSafeInteger(reportId) || reportId <= 0 || !["dismiss", "delete"].includes(body.action)) {
        res.status(400).json({ error: "Choose a valid report action." });
        return;
      }

      const { rows } = await pool.query(
        `
          SELECT m.id AS "messageId", m.conversation_id AS "conversationId"
          FROM message_reports r
          JOIN messages m ON m.id = r.message_id
          WHERE r.id = $1
        `,
        [reportId]
      );
      const report = rows[0];
      if (!report) {
        res.status(404).json({ error: "That report could not be found." });
        return;
      }

      if (body.action === "dismiss") {
        await pool.query(
          `
            UPDATE message_reports
            SET status = 'dismissed', reviewed_at = NOW(), reviewed_by = $1
            WHERE id = $2
          `,
          [req.user.id, reportId]
        );
      } else {
        await pool.query("DELETE FROM messages WHERE id = $1", [report.messageId]);
        req.app.locals.deleteMessage?.(report.messageId, report.conversationId);
      }
      res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  router.get("/admin/settings", administrator, async (req, res, next) => {
    try {
      const registrationEnabled = (await getSetting("registration_enabled")) !== "false";
      const maxMessageLength = await getMessageLimit();
      res.json({
        settings: {
          registrationEnabled,
          maxMessageLength,
        },
      });
    } catch (error) {
      next(error);
    }
  });

  router.put("/admin/settings", administrator, async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      if (typeof body.registrationEnabled !== "boolean") {
        res.status(400).json({ error: "Choose whether public registration is enabled." });
        return;
      }
      if (
        !Number.isSafeInteger(body.maxMessageLength) ||
        body.maxMessageLength < 1 ||
        body.maxMessageLength > MAX_MESSAGE_LENGTH
      ) {
        res.status(400).json({ error: `Maximum message length must be between 1 and ${MAX_MESSAGE_LENGTH}.` });
        return;
      }

      await withTransaction(async (client) => {
        await updateSetting("registration_enabled", body.registrationEnabled, client);
        await updateSetting("max_message_length", body.maxMessageLength, client);
      });

      res.json({
        settings: {
          registrationEnabled: body.registrationEnabled,
          maxMessageLength: body.maxMessageLength,
        },
      });
    } catch (error) {
      next(error);
    }
  });

  router.use((error, req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }

    if (error.type === "entity.too.large") {
      res.status(413).json({ error: "The request is too large." });
      return;
    }

    if (error.type === "entity.parse.failed") {
      res.status(400).json({ error: "The request body must be valid JSON." });
      return;
    }

    console.error("API request failed:", error);
    res.status(500).json({ error: "An unexpected server error occurred." });
  });

  return router;
}

module.exports = { createRouter };
