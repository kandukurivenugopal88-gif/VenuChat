require("dotenv").config();

const http = require("node:http");
const path = require("node:path");
const { createApp } = require("./app");
const { bootstrapAdmin } = require("./admin");
const { createDatabase } = require("./db");
const { createSocketServer } = require("./socket");

const port = Number(process.env.PORT || 3000);
const databasePath = process.env.DB_PATH || path.resolve(__dirname, "..", "data", "venuchat.sqlite");

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("PORT must be a valid TCP port.");
}

if (process.env.NODE_ENV === "production" && !process.env.SESSION_SECRET) {
  throw new Error("Set SESSION_SECRET before starting VenuChat in production.");
}

const db = createDatabase(databasePath);
const { app, sessionMiddleware, sessionStore } = createApp(db);
app.set("trust proxy", 1);
const httpServer = http.createServer(app);
const io = createSocketServer(httpServer, db, sessionMiddleware);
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
const cleanupTimer = setInterval(() => sessionStore.clearExpiredSessions(), 60 * 60 * 1000);
cleanupTimer.unref();

bootstrapAdmin(db).then(() => {
  httpServer.listen(port, () => {
    console.log(`VenuChat is running at http://localhost:${port}`);
  });
}).catch((error) => {
  console.error("Could not provision the admin account:", error.message);
  db.close();
  process.exitCode = 1;
});

function shutdown() {
  io.close(() => {
    db.close();
    process.exit(0);
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
