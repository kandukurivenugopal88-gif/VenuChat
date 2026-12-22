require("dotenv").config();

const http = require("node:http");
const { createApp } = require("./app");
const { bootstrapAdmin } = require("./admin");
const { createDatabase, initDatabase } = require("./db");
const { createSocketServer } = require("./socket");

const port = Number(process.env.PORT || 3000);

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be a valid TCP port.");
}

if (process.env.NODE_ENV === "production" && !process.env.SESSION_SECRET) {
  throw new Error("Set SESSION_SECRET before starting VenuChat in production.");
}

const pool = createDatabase(process.env.DATABASE_URL);
let httpServer;
let io;
let cleanupTimer;

async function start() {
  await initDatabase(pool);

  const { app, sessionMiddleware, sessionStore } = createApp(pool);
  app.set("trust proxy", 1);

  httpServer = http.createServer(app);
  io = createSocketServer(httpServer, pool, sessionMiddleware);

  app.locals.getOnlineUserCount = io.getOnlineUserCount;
  app.locals.disconnectUser = (userId) => {
    const room = `user:${userId}`;
    io.to(room).emit("auth:revoked");
    io.in(room).disconnectSockets(true);
  };
  app.locals.deleteMessage = (messageId, conversationId) => {
    io.to(`conversation:${conversationId}`).emit("message:deleted", { messageId });
  };
  app.locals.deleteConversation = (conversationId) => {
    io.to(`conversation:${conversationId}`).emit("conversation:deleted", { conversationId });
  };

  cleanupTimer = setInterval(() => {
    Promise.resolve(sessionStore.clearExpiredSessions()).catch((err) => {
      console.error("Failed to clear expired sessions:", err);
    });
  }, 60 * 60 * 1000);
  cleanupTimer.unref();

  await bootstrapAdmin(pool);

  httpServer.listen(port, () => {
    console.log(`VenuChat is running at http://localhost:${port}`);
  });
}

start().catch(async (error) => {
  console.error("Failed to start VenuChat:", error.message);
  if (cleanupTimer) clearInterval(cleanupTimer);
  try {
    await pool.end();
  } catch (poolErr) {
    console.error("Failed to close PostgreSQL pool:", poolErr);
  }
  process.exitCode = 1;
});

async function shutdown() {
  if (cleanupTimer) clearInterval(cleanupTimer);

  if (io) {
    await new Promise((resolve) => io.close(resolve));
  } else if (httpServer) {
    await new Promise((resolve) => httpServer.close(resolve));
  }

  try {
    await pool.end();
  } catch (err) {
    console.error("Error closing PostgreSQL pool:", err);
  }
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
