const { Server } = require("socket.io");

function createSocketServer(httpServer, db, sessionMiddleware) {
  const io = new Server(httpServer, {
    serveClient: true,
    cors: { origin: false },
  });

  io.engine.use(sessionMiddleware);
  io.use((socket, next) => {
    const origin = socket.handshake.headers.origin;
    const appOrigin = process.env.APP_ORIGIN;
    const host = socket.handshake.headers.host;

    if (appOrigin && origin && origin !== appOrigin) {
      next(new Error("This connection origin is not allowed."));
      return;
    }

    if (!appOrigin && origin && host) {
      try {
        if (new URL(origin).host !== host) {
          next(new Error("This connection origin is not allowed."));
          return;
        }
      } catch {
        next(new Error("This connection origin is not allowed."));
        return;
      }
    }

    const userId = socket.request.session?.userId;
    const user = userId ? db.prepare(
      "SELECT role, is_active AS isActive FROM users WHERE id = ?"
    ).get(userId) : null;
    if (!user || !user.isActive || user.role === "admin") {
      next(new Error("Authentication required."));
      return;
    }

    socket.data.userId = userId;
    next();
  });

  const onlineUsers = new Map();
  const isConversationMember = db.prepare(
    "SELECT 1 FROM conversation_members WHERE conversation_id = ? AND user_id = ?"
  );
  const insertMessage = db.prepare(`
    INSERT INTO messages (conversation_id, sender_id, body) VALUES (?, ?, ?)
  `);
  const isUserActive = db.prepare("SELECT is_active AS isActive FROM users WHERE id = ?");
  const getMessageLimit = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'max_message_length'"
  );
  const readMessage = db.prepare(`
    SELECT
      m.id,
      m.conversation_id AS conversationId,
      m.sender_id AS senderId,
      u.display_name AS senderName,
      m.body,
      m.created_at AS createdAt
    FROM messages m
    JOIN users u ON u.id = m.sender_id
    WHERE m.id = ?
  `);

  io.on("connection", (socket) => {
    const userId = socket.data.userId;
    const hasActiveAccount = (acknowledge) => {
      if (isUserActive.get(userId)?.isActive) return true;
      acknowledge?.({ error: "Your account is unavailable. Please contact an administrator." });
      socket.emit("auth:revoked");
      socket.disconnect(true);
      return false;
    };

    socket.join(`user:${userId}`);
    onlineUsers.set(userId, (onlineUsers.get(userId) || 0) + 1);
    socket.emit("presence:onlineUsers", Array.from(onlineUsers.keys()));
    io.emit("presence:changed", { userId, online: true });

    socket.on("conversation:join", (payload, acknowledge) => {
      if (!hasActiveAccount(acknowledge)) return;
      const conversationId = Number(payload?.conversationId);
      if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
        acknowledge?.({ error: "Choose a valid conversation." });
        return;
      }

      if (!isConversationMember.get(conversationId, userId)) {
        acknowledge?.({ error: "You do not have access to that conversation." });
        return;
      }

      socket.join(`conversation:${conversationId}`);
      acknowledge?.({ ok: true });
    });

    socket.on("message:send", (payload, acknowledge) => {
      if (!hasActiveAccount(acknowledge)) return;
      const conversationId = Number(payload?.conversationId);
      const body = typeof payload?.body === "string" ? payload.body.trim() : "";

      if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
        acknowledge?.({ error: "Choose a valid conversation." });
        return;
      }

      const maxMessageLength = Number(getMessageLimit.get()?.setting_value) || 4000;
      if (!body || body.length > maxMessageLength) {
        acknowledge?.({ error: `Messages must be between 1 and ${maxMessageLength} characters.` });
        return;
      }

      if (!isConversationMember.get(conversationId, userId)) {
        acknowledge?.({ error: "You do not have access to that conversation." });
        return;
      }

      const result = insertMessage.run(conversationId, userId, body);
      const message = readMessage.get(Number(result.lastInsertRowid));
      io.to(`conversation:${conversationId}`).emit("message:new", message);
      acknowledge?.({ ok: true, message });
    });

    socket.on("disconnect", () => {
      const remainingConnections = (onlineUsers.get(userId) || 1) - 1;
      if (remainingConnections > 0) {
        onlineUsers.set(userId, remainingConnections);
        return;
      }

      onlineUsers.delete(userId);
      io.emit("presence:changed", { userId, online: false });
    });
  });

  io.getOnlineUserCount = () => onlineUsers.size;
  return io;
}

module.exports = { createSocketServer };
