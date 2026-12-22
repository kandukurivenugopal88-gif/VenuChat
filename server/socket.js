const { Server } = require("socket.io");

function createSocketServer(httpServer, pool, sessionMiddleware) {
  const io = new Server(httpServer, {
    serveClient: true,
    cors: { origin: false },
  });

  io.engine.use(sessionMiddleware);
  io.use(async (socket, next) => {
    try {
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
      if (!userId) {
        next(new Error("Authentication required."));
        return;
      }

      const { rows } = await pool.query(
        'SELECT role, is_active AS "isActive" FROM users WHERE id = $1',
        [userId]
      );
      const user = rows[0];
      if (!user || !user.isActive || user.role === "admin") {
        next(new Error("Authentication required."));
        return;
      }

      socket.data.userId = userId;
      next();
    } catch (error) {
      next(error);
    }
  });

  const onlineUsers = new Map();

  async function isConversationMember(conversationId, userId) {
    const { rows } = await pool.query(
      "SELECT 1 FROM conversation_members WHERE conversation_id = $1 AND user_id = $2",
      [conversationId, userId]
    );
    return rows.length > 0;
  }

  async function isUserActive(userId) {
    const { rows } = await pool.query(
      'SELECT is_active AS "isActive" FROM users WHERE id = $1',
      [userId]
    );
    return Boolean(rows[0]?.isActive);
  }

  async function getMessageLimit() {
    const { rows } = await pool.query(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'max_message_length'"
    );
    return Number(rows[0]?.setting_value) || 4000;
  }

  io.on("connection", (socket) => {
    const userId = socket.data.userId;
    const hasActiveAccount = async (acknowledge) => {
      try {
        if (await isUserActive(userId)) return true;
        acknowledge?.({ error: "Your account is unavailable. Please contact an administrator." });
        socket.emit("auth:revoked");
        socket.disconnect(true);
        return false;
      } catch (error) {
        console.error("Failed to verify active account:", error);
        acknowledge?.({ error: "Could not verify your account right now." });
        return false;
      }
    };

    socket.join(`user:${userId}`);
    onlineUsers.set(userId, (onlineUsers.get(userId) || 0) + 1);
    socket.emit("presence:onlineUsers", Array.from(onlineUsers.keys()));
    io.emit("presence:changed", { userId, online: true });

    socket.on("conversation:join", async (payload, acknowledge) => {
      if (!(await hasActiveAccount(acknowledge))) return;
      const conversationId = Number(payload?.conversationId);
      if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
        acknowledge?.({ error: "Choose a valid conversation." });
        return;
      }

      try {
        if (!(await isConversationMember(conversationId, userId))) {
          acknowledge?.({ error: "You do not have access to that conversation." });
          return;
        }

        socket.join(`conversation:${conversationId}`);
        acknowledge?.({ ok: true });
      } catch (error) {
        console.error("Failed to join conversation:", error);
        acknowledge?.({ error: "Could not join that conversation." });
      }
    });

    socket.on("message:send", async (payload, acknowledge) => {
      if (!(await hasActiveAccount(acknowledge))) return;
      const conversationId = Number(payload?.conversationId);
      const body = typeof payload?.body === "string" ? payload.body.trim() : "";

      if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
        acknowledge?.({ error: "Choose a valid conversation." });
        return;
      }

      try {
        const maxMessageLength = await getMessageLimit();
        if (!body || body.length > maxMessageLength) {
          acknowledge?.({ error: `Messages must be between 1 and ${maxMessageLength} characters.` });
          return;
        }

        if (!(await isConversationMember(conversationId, userId))) {
          acknowledge?.({ error: "You do not have access to that conversation." });
          return;
        }

        const inserted = await pool.query(
          `
            INSERT INTO messages (conversation_id, sender_id, body)
            VALUES ($1, $2, $3)
            RETURNING id
          `,
          [conversationId, userId, body]
        );
        const messageId = Number(inserted.rows[0].id);

        const { rows } = await pool.query(
          `
            SELECT
              m.id,
              m.conversation_id AS "conversationId",
              m.sender_id AS "senderId",
              u.display_name AS "senderName",
              m.body,
              m.created_at AS "createdAt"
            FROM messages m
            JOIN users u ON u.id = m.sender_id
            WHERE m.id = $1
          `,
          [messageId]
        );
        const message = rows[0];

        io.to(`conversation:${conversationId}`).emit("message:new", message);
        acknowledge?.({ ok: true, message });
      } catch (error) {
        console.error("Failed to send message:", error);
        acknowledge?.({ error: "Could not send your message." });
      }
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
