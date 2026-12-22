const bcrypt = require("bcryptjs");
const express = require("express");
const { createUserSession, requireAdmin, requireAuthentication } = require("./auth");
const { createEmailService } = require("./email");

const USERNAME_PATTERN = /^[a-zA-Z0-9_]{3,24}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_MESSAGES_PER_PAGE = 100;
const MAX_MESSAGE_LENGTH = 4000;

function createRouter(db, mailer = createEmailService()) {
  const router = express.Router();
  const authenticated = requireAuthentication(db);
  const administrator = requireAdmin(db);

  function getSetting(key) {
    return db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = ?").get(key)?.setting_value;
  }

  function getMessageLimit() {
    return Number(getSetting("max_message_length")) || MAX_MESSAGE_LENGTH;
  }

  function updateSetting(key, value) {
    db.prepare(`
      INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?)
      ON CONFLICT(setting_key) DO UPDATE SET
        setting_value = excluded.setting_value,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    `).run(key, String(value));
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

  router.get("/config", (req, res) => {
    const adsenseClientId = process.env.ADSENSE_CLIENT_ID || "";
    const adsenseSlotId = process.env.ADSENSE_SLOT_ID || "";
    res.json({
      registrationEnabled: getSetting("registration_enabled") !== "false",
      maxMessageLength: getMessageLimit(),
      adsenseClientId: /^ca-pub-\d+$/.test(adsenseClientId) && /^\d+$/.test(adsenseSlotId)
        ? adsenseClientId
        : "",
      adsenseSlotId: /^ca-pub-\d+$/.test(adsenseClientId) && /^\d+$/.test(adsenseSlotId)
        ? adsenseSlotId
        : "",
    });
  });

  router.post("/auth/register", async (req, res) => {
    if (getSetting("registration_enabled") === "false") {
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

    if (db.prepare("SELECT 1 FROM users WHERE username = ?").get(username)) {
      res.status(409).json({ error: "That username is already in use." });
      return;
    }
    if (db.prepare("SELECT 1 FROM users WHERE email = ? COLLATE NOCASE").get(email)) {
      res.status(409).json({ error: "That email address is already in use." });
      return;
    }
    const passwordHash = await bcrypt.hash(password, 12);
    let result;
    try {
      result = db.prepare(`
        INSERT INTO users (username, display_name, password_hash, email, email_verified)
        VALUES (?, ?, ?, ?, 1)
      `).run(username, displayName, passwordHash, email);
    } catch (error) {
      if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
        const duplicateEmail = db.prepare("SELECT 1 FROM users WHERE email = ? COLLATE NOCASE").get(email);
        res.status(409).json({ error: duplicateEmail ? "That email address is already in use." : "That username is already in use." });
        return;
      }
      throw error;
    }

    const userId = Number(result.lastInsertRowid);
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
  });

  router.post("/auth/login", async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const identifierValue = typeof body.identifier === "string" ? body.identifier : body.username;
    const identifier = typeof identifierValue === "string" ? identifierValue.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";

    if ((!USERNAME_PATTERN.test(identifier) && (identifier.length > 254 || !EMAIL_PATTERN.test(identifier))) || !password) {
      res.status(400).json({ error: "Enter a valid username or email address and password." });
      return;
    }

    const user = db.prepare(`
      SELECT id, username, email, display_name AS displayName, password_hash, role
      FROM users
      WHERE (username = ? OR email = ? COLLATE NOCASE) AND is_active = 1
    `).get(identifier, identifier);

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
      user: { id: user.id, username: user.username, email: user.email, displayName: user.displayName, role: user.role },
    });
  });

  router.post("/admin/auth/login", async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (!USERNAME_PATTERN.test(username) || !password) {
      res.status(400).json({ error: "Enter a valid admin username and password." });
      return;
    }

    const user = db.prepare(`
      SELECT id, username, display_name AS displayName, password_hash, role
      FROM users
      WHERE username = ? AND is_active = 1
    `).get(username);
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

  router.patch("/me/email", authenticated, async (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (email.length > 254 || !EMAIL_PATTERN.test(email)) {
      res.status(400).json({ error: "Enter a valid email address." });
      return;
    }

    const account = db.prepare("SELECT password_hash AS passwordHash FROM users WHERE id = ?").get(req.user.id);
    if (!account || !password || !(await bcrypt.compare(password, account.passwordHash))) {
      res.status(401).json({ error: "Enter your current password to change your email." });
      return;
    }

    if (db.prepare("SELECT 1 FROM users WHERE email = ? COLLATE NOCASE AND id != ?").get(email, req.user.id)) {
      res.status(409).json({ error: "That email address is already in use." });
      return;
    }

    try {
      db.transaction(() => {
        db.prepare("UPDATE users SET email = ? WHERE id = ?").run(email, req.user.id);
      })();
    } catch (error) {
      if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
        res.status(409).json({ error: "That email address is already in use." });
        return;
      }
      throw error;
    }
    res.json({ email });
  });

  router.get("/admin/me", administrator, (req, res) => {
    const { id, username, displayName, role } = req.user;
    res.json({ user: { id, username, displayName, role } });
  });

  router.get("/users", authenticated, (req, res) => {
    const query = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 64) : "";
    const users = db.prepare(`
      SELECT id, username, display_name AS displayName
      FROM users
      WHERE id != ? AND is_active = 1
        AND (? = '' OR instr(lower(username), lower(?)) > 0 OR instr(lower(display_name), lower(?)) > 0)
      ORDER BY display_name COLLATE NOCASE, username COLLATE NOCASE
      LIMIT 50
    `).all(req.user.id, query, query, query);

    res.json({ users });
  });

  router.get("/conversations", authenticated, (req, res) => {
    const conversations = db.prepare(`
      SELECT
        c.id,
        u.id AS userId,
        u.username,
        u.display_name AS displayName,
        (SELECT m.body FROM messages m WHERE m.conversation_id = c.id ORDER BY m.id DESC LIMIT 1) AS lastMessage,
        (SELECT m.created_at FROM messages m WHERE m.conversation_id = c.id ORDER BY m.id DESC LIMIT 1) AS lastMessageAt
      FROM conversations c
      JOIN conversation_members own ON own.conversation_id = c.id AND own.user_id = ?
      JOIN conversation_members peer ON peer.conversation_id = c.id AND peer.user_id != ?
      JOIN users u ON u.id = peer.user_id
      WHERE (SELECT COUNT(*) FROM conversation_members all_members WHERE all_members.conversation_id = c.id) = 2
      ORDER BY COALESCE(lastMessageAt, c.created_at) DESC
    `).all(req.user.id, req.user.id);

    res.json({ conversations });
  });

  router.post("/conversations/:userId", authenticated, (req, res) => {
    const otherUserId = Number(req.params.userId);
    if (!Number.isSafeInteger(otherUserId) || otherUserId <= 0 || otherUserId === req.user.id) {
      res.status(400).json({ error: "Choose a valid user to start a conversation." });
      return;
    }

    const otherUser = db.prepare("SELECT id FROM users WHERE id = ? AND is_active = 1").get(otherUserId);
    if (!otherUser) {
      res.status(404).json({ error: "That user could not be found." });
      return;
    }

    const findConversation = db.prepare(`
      SELECT first.conversation_id AS id
      FROM conversation_members first
      JOIN conversation_members second ON second.conversation_id = first.conversation_id
      WHERE first.user_id = ? AND second.user_id = ?
        AND (SELECT COUNT(*) FROM conversation_members all_members
             WHERE all_members.conversation_id = first.conversation_id) = 2
      LIMIT 1
    `);

    const createConversation = db.transaction(() => {
      const existing = findConversation.get(req.user.id, otherUserId);
      if (existing) {
        return existing.id;
      }

      const result = db.prepare("INSERT INTO conversations DEFAULT VALUES").run();
      const conversationId = Number(result.lastInsertRowid);
      const addMember = db.prepare(
        "INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?)"
      );
      addMember.run(conversationId, req.user.id);
      addMember.run(conversationId, otherUserId);
      return conversationId;
    });

    res.status(200).json({ conversationId: createConversation() });
  });

  router.get("/conversations/:conversationId/messages", authenticated, (req, res) => {
    const conversationId = Number(req.params.conversationId);
    if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
      res.status(400).json({ error: "Choose a valid conversation." });
      return;
    }

    const member = db.prepare(
      "SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?"
    ).get(conversationId, req.user.id);

    if (!member) {
      res.status(404).json({ error: "That conversation could not be found." });
      return;
    }

    const messages = db.prepare(`
      SELECT * FROM (
        SELECT
          m.id,
          m.conversation_id AS conversationId,
          m.sender_id AS senderId,
          u.display_name AS senderName,
          m.body,
          m.created_at AS createdAt
        FROM messages m
        JOIN users u ON u.id = m.sender_id
        WHERE m.conversation_id = ?
        ORDER BY m.id DESC
        LIMIT ?
      ) recent_messages
      ORDER BY id ASC
    `).all(conversationId, MAX_MESSAGES_PER_PAGE);

    res.json({ messages });
  });

  router.post("/messages/:messageId/report", authenticated, (req, res) => {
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

    const message = db.prepare(`
      SELECT m.sender_id AS senderId
      FROM messages m
      JOIN conversation_members cm ON cm.conversation_id = m.conversation_id
      WHERE m.id = ? AND cm.user_id = ?
    `).get(messageId, req.user.id);
    if (!message) {
      res.status(404).json({ error: "That message could not be found." });
      return;
    }
    if (message.senderId === req.user.id) {
      res.status(400).json({ error: "You cannot report your own message." });
      return;
    }

    try {
      const result = db.prepare(
        "INSERT INTO message_reports (message_id, reporter_id, reason) VALUES (?, ?, ?)"
      ).run(messageId, req.user.id, reason);
      res.status(201).json({ reportId: Number(result.lastInsertRowid) });
    } catch (error) {
      if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
        res.status(409).json({ error: "You have already reported that message." });
        return;
      }
      throw error;
    }
  });

  router.get("/admin/metrics", administrator, (req, res) => {
    const users = db.prepare(`
      SELECT
        COUNT(*) AS total,
        COALESCE(SUM(is_active), 0) AS enabled,
        COALESCE(SUM(CASE WHEN created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')
                          THEN 1 ELSE 0 END), 0) AS newThisWeek
      FROM users
    `).get();
    res.json({
      metrics: {
        users: { total: users.total, enabled: users.enabled, newThisWeek: users.newThisWeek },
        conversations: db.prepare("SELECT COUNT(*) AS count FROM conversations").get().count,
        messages: db.prepare("SELECT COUNT(*) AS count FROM messages").get().count,
        openReports: db.prepare("SELECT COUNT(*) AS count FROM message_reports WHERE status = 'open'").get().count,
        onlineUsers: req.app.locals.getOnlineUserCount?.() || 0,
      },
    });
  });

  router.get("/admin/users", administrator, (req, res) => {
    const query = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 64) : "";
    const users = db.prepare(`
      SELECT id, username, email, display_name AS displayName, role, is_active AS isActive, created_at AS createdAt
      FROM users
      WHERE (? = '' OR instr(lower(username), lower(?)) > 0 OR instr(lower(display_name), lower(?)) > 0 OR instr(lower(coalesce(email, '')), lower(?)) > 0)
      ORDER BY created_at DESC, id DESC
      LIMIT 100
    `).all(query, query, query, query).map((user) => ({ ...user, isActive: Boolean(user.isActive) }));
    res.json({ users });
  });

  router.post("/admin/users", administrator, async (req, res) => {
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
    if (db.prepare("SELECT 1 FROM users WHERE username = ?").get(username)) {
      res.status(409).json({ error: "That username is already in use." });
      return;
    }
    if (db.prepare("SELECT 1 FROM users WHERE email = ? COLLATE NOCASE").get(email)) {
      res.status(409).json({ error: "That email address is already in use." });
      return;
    }

    const passwordHash = await bcrypt.hash(password, 12);
    try {
      const result = db.prepare(`
        INSERT INTO users (username, display_name, password_hash, email)
        VALUES (?, ?, ?, ?)
      `).run(username, displayName, passwordHash, email);
      res.status(201).json({
        user: { id: Number(result.lastInsertRowid), username, displayName, email, role: "user", isActive: true },
      });
    } catch (error) {
      if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
        const duplicateEmail = db.prepare("SELECT 1 FROM users WHERE email = ? COLLATE NOCASE").get(email);
        res.status(409).json({ error: duplicateEmail ? "That email address is already in use." : "That username is already in use." });
        return;
      }
      throw error;
    }
  });

  router.patch("/admin/users/:userId", administrator, (req, res) => {
    const userId = Number(req.params.userId);
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const action = body.action;
    if (!Number.isSafeInteger(userId) || userId <= 0 || !["enable", "disable", "delete"].includes(action)) {
      res.status(400).json({ error: "Choose a valid account action." });
      return;
    }

    const target = db.prepare("SELECT id, role, is_active AS isActive FROM users WHERE id = ?").get(userId);
    if (!target) {
      res.status(404).json({ error: "That account could not be found." });
      return;
    }
    if (userId === req.user.id && action !== "enable") {
      res.status(400).json({ error: "You cannot disable or delete your own admin account." });
      return;
    }
    if (target.role === "admin" && target.isActive && action !== "enable") {
      const activeAdmins = db.prepare(
        "SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND is_active = 1"
      ).get().count;
      if (activeAdmins <= 1) {
        res.status(409).json({ error: "The last active admin account cannot be disabled or deleted." });
        return;
      }
    }

    if (action === "enable") {
      db.prepare("UPDATE users SET is_active = 1 WHERE id = ?").run(userId);
    } else if (action === "disable") {
      const disableAccount = db.transaction(() => {
        db.prepare("UPDATE users SET is_active = 0 WHERE id = ?").run(userId);
        db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
      });
      disableAccount();
      req.app.locals.disconnectUser?.(userId);
    } else {
      const conversationIds = db.prepare(
        "SELECT conversation_id AS id FROM conversation_members WHERE user_id = ?"
      ).all(userId).map((conversation) => conversation.id);
      const deleteAccount = db.transaction(() => {
        db.prepare(`
          DELETE FROM conversations
          WHERE id IN (SELECT conversation_id FROM conversation_members WHERE user_id = ?)
        `).run(userId);
        db.prepare("DELETE FROM users WHERE id = ?").run(userId);
      });
      deleteAccount();
      conversationIds.forEach((conversationId) => req.app.locals.deleteConversation?.(conversationId));
      req.app.locals.disconnectUser?.(userId);
    }

    res.status(204).end();
  });

  router.get("/admin/reports", administrator, (req, res) => {
    const status = typeof req.query.status === "string" ? req.query.status : "open";
    if (!["open", "dismissed", "all"].includes(status)) {
      res.status(400).json({ error: "Choose a valid report status." });
      return;
    }
    const reports = db.prepare(`
      SELECT
        r.id,
        r.message_id AS messageId,
        m.conversation_id AS conversationId,
        r.reason,
        r.status,
        r.created_at AS createdAt,
        reporter.display_name AS reporterName,
        sender.display_name AS senderName
      FROM message_reports r
      JOIN messages m ON m.id = r.message_id
      JOIN users reporter ON reporter.id = r.reporter_id
      JOIN users sender ON sender.id = m.sender_id
      WHERE (? = 'all' OR r.status = ?)
      ORDER BY r.created_at DESC
      LIMIT 100
    `).all(status, status);
    res.json({ reports });
  });

  router.patch("/admin/reports/:reportId", administrator, (req, res) => {
    const reportId = Number(req.params.reportId);
    const body = req.body && typeof req.body === "object" ? req.body : {};
    if (!Number.isSafeInteger(reportId) || reportId <= 0 || !["dismiss", "delete"].includes(body.action)) {
      res.status(400).json({ error: "Choose a valid report action." });
      return;
    }
    const report = db.prepare(`
      SELECT m.id AS messageId, m.conversation_id AS conversationId
      FROM message_reports r
      JOIN messages m ON m.id = r.message_id
      WHERE r.id = ?
    `).get(reportId);
    if (!report) {
      res.status(404).json({ error: "That report could not be found." });
      return;
    }
    if (body.action === "dismiss") {
      db.prepare(`
        UPDATE message_reports
        SET status = 'dismissed', reviewed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), reviewed_by = ?
        WHERE id = ?
      `).run(req.user.id, reportId);
    } else {
      db.prepare("DELETE FROM messages WHERE id = ?").run(report.messageId);
      req.app.locals.deleteMessage?.(report.messageId, report.conversationId);
    }
    res.status(204).end();
  });

  router.get("/admin/settings", administrator, (req, res) => {
    res.json({
      settings: {
        registrationEnabled: getSetting("registration_enabled") !== "false",
        maxMessageLength: getMessageLimit(),
      },
    });
  });

  router.put("/admin/settings", administrator, (req, res) => {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    if (typeof body.registrationEnabled !== "boolean") {
      res.status(400).json({ error: "Choose whether public registration is enabled." });
      return;
    }
    if (!Number.isSafeInteger(body.maxMessageLength) || body.maxMessageLength < 1 ||
        body.maxMessageLength > MAX_MESSAGE_LENGTH) {
      res.status(400).json({ error: `Maximum message length must be between 1 and ${MAX_MESSAGE_LENGTH}.` });
      return;
    }
    const saveSettings = db.transaction(() => {
      updateSetting("registration_enabled", body.registrationEnabled);
      updateSetting("max_message_length", body.maxMessageLength);
    });
    saveSettings();
    res.json({
      settings: {
        registrationEnabled: body.registrationEnabled,
        maxMessageLength: body.maxMessageLength,
      },
    });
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
