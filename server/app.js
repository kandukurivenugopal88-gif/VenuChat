const path = require("node:path");
const { randomBytes } = require("node:crypto");
const express = require("express");
const session = require("express-session");
const helmet = require("helmet");
const { SQLiteSessionStore } = require("./db");
const { createRouter } = require("./routes");

function createApp(db, options = {}) {
  const app = express();
  const sessionStore = new SQLiteSessionStore(db);
  const cspDirectives = helmet.contentSecurityPolicy.getDefaultDirectives();
  cspDirectives["connect-src"] = [
    "'self'",
    "ws:",
    "wss:",
    "https://pagead2.googlesyndication.com",
    "https://googleads.g.doubleclick.net",
  ];
  cspDirectives["script-src"] = [
    "'self'",
    "https://pagead2.googlesyndication.com",
  ];
  cspDirectives["frame-src"] = [
    "https://googleads.g.doubleclick.net",
    "https://tpc.googlesyndication.com",
    "https://www.google.com",
  ];
  cspDirectives["img-src"] = [
    "'self'",
    "data:",
    "https://*.google.com",
    "https://*.googlesyndication.com",
    "https://*.doubleclick.net",
  ];
  const sessionMiddleware = session({
    name: "venuchat.sid",
    secret: process.env.SESSION_SECRET || randomBytes(32).toString("hex"),
    store: sessionStore,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      maxAge: 7 * 24 * 60 * 60 * 1000,
    },
  });

  app.disable("x-powered-by");
  app.use(helmet({
    contentSecurityPolicy: {
      directives: cspDirectives,
    },
  }));
  app.use(express.json({ limit: "16kb" }));
  app.use(sessionMiddleware);
  app.use("/api", createRouter(db, options.mailer));
  app.get(["/admin", "/admin/"], (req, res) => {
    res.sendFile(path.resolve(__dirname, "..", "public", "admin.html"));
  });
  app.use(express.static(path.resolve(__dirname, "..", "public")));
  app.get("*path", (req, res, next) => {
    if (req.path.startsWith("/api/") || req.path.startsWith("/socket.io/")) {
      next();
      return;
    }
    res.sendFile(path.resolve(__dirname, "..", "public", "index.html"));
  });
  app.use((error, req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    console.error("Request failed:", error);
    res.status(500).json({ error: "An unexpected server error occurred." });
  });

  return { app, sessionMiddleware, sessionStore };
}

module.exports = { createApp };
