const assert = require("node:assert/strict");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");
const { after, test } = require("node:test");
const Database = require("better-sqlite3");
const { io: connectSocket } = require("socket.io-client");
const { createApp } = require("../server/app");
const { createDatabase } = require("../server/db");
const { provisionAdmin } = require("../server/admin");
const { createSocketServer } = require("../server/socket");

const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "venuchat-test-"));
const db = createDatabase(path.join(temporaryDirectory, "test.sqlite"));
const sentWelcomeEmails = [];
const testMailer = {
  configured: false,
  async sendWelcomeEmail(email, displayName) {
    sentWelcomeEmails.push({ email, displayName });
  },
};
const { app, sessionMiddleware } = createApp(db, { mailer: testMailer });
const server = http.createServer(app);
const io = createSocketServer(server, db, sessionMiddleware);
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
let baseUrl;
const sockets = [];

const ready = new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    resolve();
  });
});

after(async () => {
  sockets.forEach((socket) => socket.disconnect());
  await new Promise((resolve) => io.close(resolve));
  if (server.listening) await new Promise((resolve) => server.close(resolve));
  db.close();
  fs.rmSync(temporaryDirectory, { recursive: true, force: true });
});

async function postJson(url, body, cookie) {
  const headers = { "Content-Type": "application/json" };
  if (cookie) headers.Cookie = cookie;
  const response = await fetch(`${baseUrl}${url}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const setCookies = response.headers.getSetCookie();
  const responseCookie = setCookies.map((value) => value.split(";")[0]).join("; ");
  return { response, data: response.status === 204 ? null : await response.json(), cookie: responseCookie || cookie };
}

async function register(username, displayName, password = "correct horse battery", email = `${username}@example.test`) {
  const result = await postJson("/api/auth/register", { username, displayName, email, password });
  assert.equal(result.response.status, 201, JSON.stringify(result.data));
  assert.ok(result.cookie, "Registration should create an authenticated session.");
  const signedIn = await fetch(`${baseUrl}/api/me`, { headers: { Cookie: result.cookie } });
  assert.equal(signedIn.status, 200, "Registration should sign the user in immediately.");
  return { ...result.data.user, cookie: result.cookie };
}

function openAuthenticatedSocket(cookie) {
  const socket = connectSocket(baseUrl, {
    transports: ["websocket"],
    reconnection: false,
    extraHeaders: { Cookie: cookie },
  });
  sockets.push(socket);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.disconnect();
      reject(new Error("Timed out connecting to the chat server."));
    }, 5000);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("connect_error", (error) => {
      clearTimeout(timer);
      socket.disconnect();
      reject(error);
    });
  });
}

function emitWithAck(socket, event, payload) {
  return new Promise((resolve) => {
    socket.timeout(3000).emit(event, payload, (error, response) => resolve({ error, response }));
  });
}

function waitForPresence(socket, userId, online) {
  return new Promise((resolve) => {
    const handler = (presence) => {
      if (presence.userId === userId && presence.online === online) {
        socket.off("presence:changed", handler);
        resolve(presence);
      }
    };
    socket.on("presence:changed", handler);
  });
}

test("migrates an existing Phase 1 SQLite database without losing users or sessions", () => {
  const legacyPath = path.join(temporaryDirectory, "legacy.sqlite");
  const legacyDb = new Database(legacyPath);
  legacyDb.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE TABLE sessions (sid TEXT PRIMARY KEY, sess TEXT NOT NULL, expires INTEGER NOT NULL);
    INSERT INTO users (username, display_name, password_hash) VALUES ('legacy_user', 'Legacy User', 'hash');
    INSERT INTO sessions (sid, sess, expires) VALUES ('legacy-session', '{"userId":1}', 9999999999999);
  `);
  legacyDb.close();

  const migrated = createDatabase(legacyPath);
  assert.deepEqual(
    migrated.pragma("table_info(users)").map((column) => column.name),
    ["id", "username", "display_name", "password_hash", "created_at", "role", "is_active", "email", "email_verified"]
  );
  assert.deepEqual(
    migrated.pragma("table_info(sessions)").map((column) => column.name),
    ["sid", "sess", "expires", "user_id"]
  );
  assert.equal(migrated.prepare("SELECT role, is_active FROM users WHERE username = 'legacy_user'").get().role, "user");
  assert.equal(migrated.prepare("SELECT user_id FROM sessions WHERE sid = 'legacy-session'").get().user_id, 1);
  migrated.close();
});

test("Phase 1 supports secure auth, private realtime messaging, and persisted history", async () => {
  await ready;

  const invalidRegistration = await postJson("/api/auth/register", {
    username: "short",
    displayName: "Short",
    email: "not-an-email",
    password: "tiny",
  });
  assert.equal(invalidRegistration.response.status, 400);

  const alice = await register("alice_chat", "Alice");
  assert.equal(alice.email, "alice_chat@example.test");
  assert.equal(db.prepare("SELECT email_verified FROM users WHERE id = ?").get(alice.id).email_verified, 1);
  assert.equal(sentWelcomeEmails.length, 0);
  const duplicateEmail = await postJson("/api/auth/register", {
    username: "alice_alt",
    displayName: "Alice Alt",
    email: "ALICE_CHAT@example.test",
    password: "another strong password",
  });
  assert.equal(duplicateEmail.response.status, 409);
  const bob = await register("bob_chat", "Bob");
  const incorrectEmailChange = await fetch(`${baseUrl}/api/me/email`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Cookie: alice.cookie },
    body: JSON.stringify({ email: "alice.updated@example.test", password: "wrong password" }),
  });
  assert.equal(incorrectEmailChange.status, 401);
  const duplicateEmailChange = await fetch(`${baseUrl}/api/me/email`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Cookie: alice.cookie },
    body: JSON.stringify({ email: bob.email, password: "correct horse battery" }),
  });
  assert.equal(duplicateEmailChange.status, 409);
  const emailChange = await fetch(`${baseUrl}/api/me/email`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Cookie: alice.cookie },
    body: JSON.stringify({ email: "alice.updated@example.test", password: "correct horse battery" }),
  });
  assert.equal(emailChange.status, 200);
  const savedAliceEmail = (await emailChange.json()).email;
  assert.equal(savedAliceEmail, "alice.updated@example.test");
  const outsider = await register("outsider", "Outsider");
  assert.equal(alice.role, "user");
  const adminProvision = await provisionAdmin(db, "root_admin", "root admin password");
  assert.equal(adminProvision.created, true);
  const adminLogin = await postJson("/api/admin/auth/login", {
    username: "ROOT_ADMIN",
    password: "root admin password",
  });
  assert.equal(adminLogin.response.status, 200);
  assert.equal(adminLogin.data.user.role, "admin");
  const admin = { ...adminLogin.data.user, cookie: adminLogin.cookie };
  const addSearchUser = db.prepare(
    "INSERT INTO users (username, display_name, password_hash) VALUES (?, ?, ?)"
  );
  const addBulkSearchUsers = db.transaction(() => {
    for (let index = 0; index < 55; index += 1) {
      const username = `bulk_${String(index).padStart(2, "0")}`;
      addSearchUser.run(username, `Bulk ${index}`, "test-only-hash");
    }
    addSearchUser.run("needle_beyond_limit", "Needle Beyond Limit", "test-only-hash");
  });
  addBulkSearchUsers();
  assert.notEqual(
    db.prepare("SELECT password_hash FROM users WHERE id = ?").get(alice.id).password_hash,
    "correct horse battery"
  );

  const currentUser = await fetch(`${baseUrl}/api/me`, { headers: { Cookie: alice.cookie } });
  assert.equal(currentUser.status, 200);
  const authenticatedViewer = await currentUser.json();
  assert.equal(authenticatedViewer.user.username, "alice_chat");
  assert.equal(authenticatedViewer.user.role, "user");

  const invalidViewerLogin = await postJson("/api/auth/login", {
    username: "alice_chat",
    password: "incorrect password",
  });
  assert.equal(invalidViewerLogin.response.status, 401);
  const viewerLoginWithAdminCredentials = await postJson("/api/auth/login", {
    username: "root_admin",
    password: "root admin password",
  });
  assert.equal(viewerLoginWithAdminCredentials.response.status, 403);
  assert.equal(viewerLoginWithAdminCredentials.cookie, undefined);
  const adminLoginWithViewerCredentials = await postJson("/api/admin/auth/login", {
    username: "alice_chat",
    password: "correct horse battery",
  });
  assert.equal(adminLoginWithViewerCredentials.response.status, 403);
  assert.equal(adminLoginWithViewerCredentials.cookie, undefined);
  const viewerSessionOnAdminEndpoint = await fetch(`${baseUrl}/api/admin/metrics`, {
    headers: { Cookie: alice.cookie },
  });
  assert.equal(viewerSessionOnAdminEndpoint.status, 403);
  const adminSessionOnViewerEndpoint = await fetch(`${baseUrl}/api/me`, {
    headers: { Cookie: admin.cookie },
  });
  assert.equal(adminSessionOnViewerEndpoint.status, 403);
  const adminSocket = connectSocket(baseUrl, {
    transports: ["websocket"],
    reconnection: false,
    extraHeaders: { Cookie: admin.cookie },
  });
  await new Promise((resolve) => {
    adminSocket.once("connect_error", (error) => {
      assert.equal(error.message, "Authentication required.");
      adminSocket.disconnect();
      resolve();
    });
  });

  const login = await postJson("/api/auth/login", {
    identifier: savedAliceEmail.toUpperCase(),
    password: "correct horse battery",
  });
  assert.equal(login.response.status, 200);
  assert.equal(login.data.user.id, alice.id);
  const usernameLogin = await postJson("/api/auth/login", {
    identifier: "ALICE_CHAT",
    password: "correct horse battery",
  });
  assert.equal(usernameLogin.response.status, 200);

  const search = await fetch(`${baseUrl}/api/users?q=BOB`, { headers: { Cookie: alice.cookie } });
  assert.deepEqual((await search.json()).users.map((user) => user.username), ["bob_chat"]);
  const searchBeyondDefaultPage = await fetch(`${baseUrl}/api/users?q=needle_beyond_limit`, {
    headers: { Cookie: alice.cookie },
  });
  assert.deepEqual(
    (await searchBeyondDefaultPage.json()).users.map((user) => user.username),
    ["needle_beyond_limit"]
  );

  const adminMetrics = await fetch(`${baseUrl}/api/admin/metrics`, { headers: { Cookie: alice.cookie } });
  assert.equal(adminMetrics.status, 403);
  const authenticatedAdminMetrics = await fetch(`${baseUrl}/api/admin/metrics`, { headers: { Cookie: admin.cookie } });
  assert.equal(authenticatedAdminMetrics.status, 200);
  const ordinaryUserAdminRequest = await fetch(`${baseUrl}/api/admin/metrics`, { headers: { Cookie: bob.cookie } });
  assert.equal(ordinaryUserAdminRequest.status, 403);
  const adminUsers = await fetch(`${baseUrl}/api/admin/users`, { headers: { Cookie: admin.cookie } });
  const adminUsersData = await adminUsers.json();
  assert.equal(adminUsers.status, 200);
  assert.equal("password_hash" in adminUsersData.users[0], false);
  const selfDisableRequest = await fetch(`${baseUrl}/api/admin/users/${admin.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Cookie: admin.cookie },
    body: JSON.stringify({ action: "disable" }),
  });
  assert.equal(selfDisableRequest.status, 400);

  const createdAccount = await postJson("/api/admin/users", {
    username: "managed_user",
    displayName: "Managed User",
    email: "managed@example.test",
    password: "managed user password",
  }, admin.cookie);
  assert.equal(createdAccount.response.status, 201);
  const managedLogin = await postJson("/api/auth/login", {
    username: "managed_user",
    password: "managed user password",
  });
  assert.equal(managedLogin.response.status, 200);
  const managedSocket = await openAuthenticatedSocket(managedLogin.cookie);
  const managedRevoked = new Promise((resolve) => managedSocket.once("auth:revoked", resolve));
  const managedDisconnected = new Promise((resolve) => managedSocket.once("disconnect", resolve));
  const disabledAccount = await fetch(`${baseUrl}/api/admin/users/${createdAccount.data.user.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Cookie: admin.cookie },
    body: JSON.stringify({ action: "disable" }),
  });
  assert.equal(disabledAccount.status, 204);
  await managedRevoked;
  await managedDisconnected;
  assert.equal(managedSocket.connected, false);
  const disabledSession = await fetch(`${baseUrl}/api/me`, { headers: { Cookie: managedLogin.cookie } });
  assert.equal(disabledSession.status, 401);
  const reenabledAccount = await fetch(`${baseUrl}/api/admin/users/${createdAccount.data.user.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Cookie: admin.cookie },
    body: JSON.stringify({ action: "enable" }),
  });
  assert.equal(reenabledAccount.status, 204);
  const managedConversation = await postJson(
    `/api/conversations/${createdAccount.data.user.id}`,
    {},
    alice.cookie
  );
  assert.equal(managedConversation.response.status, 200);
  db.prepare("INSERT INTO messages (conversation_id, sender_id, body) VALUES (?, ?, ?)")
    .run(managedConversation.data.conversationId, alice.id, "Account deletion cleanup");
  const deletedAccount = await fetch(`${baseUrl}/api/admin/users/${createdAccount.data.user.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Cookie: admin.cookie },
    body: JSON.stringify({ action: "delete" }),
  });
  assert.equal(deletedAccount.status, 204);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS count FROM messages WHERE body = 'Account deletion cleanup'").get().count,
    0
  );

  const changedSettings = await fetch(`${baseUrl}/api/admin/settings`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: admin.cookie },
    body: JSON.stringify({ registrationEnabled: false, maxMessageLength: 2000 }),
  });
  assert.equal(changedSettings.status, 200);
  const closedRegistration = await postJson("/api/auth/register", {
    username: "registration_closed",
    displayName: "Not Created",
    password: "registration closed password",
  });
  assert.equal(closedRegistration.response.status, 403);
  await fetch(`${baseUrl}/api/admin/settings`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: admin.cookie },
    body: JSON.stringify({ registrationEnabled: true, maxMessageLength: 4000 }),
  });

  const started = await postJson(`/api/conversations/${bob.id}`, {}, alice.cookie);
  assert.equal(started.response.status, 200);
  const conversationId = started.data.conversationId;
  const sameConversation = await postJson(`/api/conversations/${bob.id}`, {}, alice.cookie);
  assert.equal(sameConversation.data.conversationId, conversationId);

  const aliceSocket = await openAuthenticatedSocket(alice.cookie);
  const bobOnline = waitForPresence(aliceSocket, bob.id, true);
  const bobSocket = await openAuthenticatedSocket(bob.cookie);
  assert.equal((await bobOnline).online, true);
  for (const socket of [aliceSocket, bobSocket]) {
    const joined = await emitWithAck(socket, "conversation:join", { conversationId });
    assert.equal(joined.error, null);
    assert.equal(joined.response.ok, true);
  }

  const incomingMessage = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Timed out waiting for a real-time message.")), 3000);
    bobSocket.once("message:new", (message) => {
      clearTimeout(timeout);
      resolve(message);
    });
  });
  const sent = await emitWithAck(aliceSocket, "message:send", {
    conversationId,
    body: "Hello in real time",
  });
  assert.equal(sent.error, null);
  assert.equal(sent.response.ok, true);
  assert.equal(sent.response.message.body, "Hello in real time");
  assert.equal((await incomingMessage).id, sent.response.message.id);

  const reportedMessage = await emitWithAck(aliceSocket, "message:send", {
    conversationId,
    body: "Message hidden from administrators",
  });
  assert.equal(reportedMessage.response.ok, true);
  const report = await postJson(`/api/messages/${reportedMessage.response.message.id}/report`, {
    reason: "Please review this message",
  }, bob.cookie);
  assert.equal(report.response.status, 201);
  const duplicateReport = await postJson(`/api/messages/${reportedMessage.response.message.id}/report`, {
    reason: "Duplicate report",
  }, bob.cookie);
  assert.equal(duplicateReport.response.status, 409);
  const reportsResponse = await fetch(`${baseUrl}/api/admin/reports`, { headers: { Cookie: admin.cookie } });
  const reportsData = await reportsResponse.json();
  assert.equal(reportsResponse.status, 200);
  assert.equal(reportsData.reports.length, 1);
  assert.equal(reportsData.reports[0].reason, "Please review this message");
  assert.equal("body" in reportsData.reports[0], false);
  assert.equal(JSON.stringify(reportsData).includes("Message hidden from administrators"), false);
  const messageDeleted = new Promise((resolve) => bobSocket.once("message:deleted", resolve));
  const deletedReportedMessage = await fetch(`${baseUrl}/api/admin/reports/${report.data.reportId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Cookie: admin.cookie },
    body: JSON.stringify({ action: "delete" }),
  });
  assert.equal(deletedReportedMessage.status, 204);
  assert.deepEqual(await messageDeleted, { messageId: reportedMessage.response.message.id });

  const forbiddenHistory = await fetch(`${baseUrl}/api/conversations/${conversationId}/messages`, {
    headers: { Cookie: outsider.cookie },
  });
  assert.equal(forbiddenHistory.status, 404);
  const outsiderSocket = await openAuthenticatedSocket(outsider.cookie);
  const forbiddenJoin = await emitWithAck(outsiderSocket, "conversation:join", { conversationId });
  assert.equal(forbiddenJoin.response.error, "You do not have access to that conversation.");
  const forbiddenSend = await emitWithAck(outsiderSocket, "message:send", {
    conversationId,
    body: "This must not be delivered",
  });
  assert.equal(forbiddenSend.response.error, "You do not have access to that conversation.");

  const bobOffline = waitForPresence(aliceSocket, bob.id, false);
  bobSocket.disconnect();
  assert.equal((await bobOffline).online, false);
  aliceSocket.disconnect();
  outsiderSocket.disconnect();

  const history = await fetch(`${baseUrl}/api/conversations/${conversationId}/messages`, {
    headers: { Cookie: alice.cookie },
  });
  assert.equal(history.status, 200);
  const messages = (await history.json()).messages;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].body, "Hello in real time");
  assert.equal(messages[0].senderName, "Alice");

  const logout = await postJson("/api/auth/logout", {}, alice.cookie);
  assert.equal(logout.response.status, 204);
  const signedOut = await fetch(`${baseUrl}/api/me`, { headers: { Cookie: alice.cookie } });
  assert.equal(signedOut.status, 401);

  const removedForgotPassword = await fetch(`${baseUrl}/api/auth/forgot-password`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: savedAliceEmail }),
  });
  assert.equal(removedForgotPassword.status, 404);
  const removedPasswordReset = await fetch(`${baseUrl}/api/auth/reset-password`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: savedAliceEmail, password: "new secure password" }),
  });
  assert.equal(removedPasswordReset.status, 404);
  const registeredAccountCanSignIn = await postJson("/api/auth/login", {
    identifier: savedAliceEmail,
    password: "correct horse battery",
  });
  assert.equal(registeredAccountCanSignIn.response.status, 200);
});
