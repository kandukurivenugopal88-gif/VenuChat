# VenuChat

A responsive real-time one-to-one chat app built with Node.js, Express, Socket.IO, and SQLite.

## Project structure

```text
VenuChat/
├── server/
│   ├── app.js
│   ├── admin.js
│   ├── auth.js
│   ├── db.js
│   ├── email.js
│   ├── index.js
│   ├── promote-admin.js
│   ├── routes.js
│   └── socket.js
├── public/
│   ├── app.js
│   ├── admin.css
│   ├── admin.html
│   ├── admin.js
│   ├── index.html
│   ├── privacy.html
│   ├── styles.css
│   └── VenuChat.jpeg
├── test/
│   └── chat.test.js
├── data/                 # Created automatically; SQLite files are Git-ignored
├── .env.example
├── .gitignore
├── package.json
└── README.md
```

## Database schema

- `users`: unique username and email, display name, bcrypt password hash, `user`/`admin` role, active status, and account creation time. Existing accounts migrate without an email and can still sign in using their username.
- `conversations`: one-to-one conversation records.
- `conversation_members`: user-to-conversation memberships; the pair is the primary key.
- `messages`: persistent message body, sender, conversation, and UTC timestamp. Messages are indexed by conversation and insertion order.
- `sessions`: persistent Express sessions linked to users, with expiry timestamps.
- `message_reports`: report reason, reporter, status, and message reference. Admin report responses deliberately omit message text.
- `app_settings`: persisted registration and message-length settings.

Foreign keys protect memberships and messages. Message history is loaded newest-first from SQLite and returned in chronological order, with a 100-message window.
Startup migrations add the admin role and account status to existing VenuChat databases without removing existing users or sessions.

## Run locally

Requirements: Node.js 20 or newer and npm.

```powershell
npm install
Copy-Item .env.example .env
npm start
```

Open [http://localhost:3000](http://localhost:3000) and create an account. Open a second browser or private window to create another user and try live messaging. The database is created at `data/venuchat.sqlite` on first start.

When `SESSION_SECRET` is unset, development uses a temporary random secret, so sessions will not survive a server restart. For production, set a persistent, strong `SESSION_SECRET`, set `NODE_ENV=production`, and serve the app over HTTPS.

## Admin access

The admin sign-in and dashboard are available at [http://localhost:3000/admin](http://localhost:3000/admin). Admin credentials are accepted only on that page; admin accounts cannot sign in through the regular viewer page, and viewer accounts cannot sign in through the admin page. A regular account cannot grant itself admin privileges.

Viewer registration requires a unique email address. Accounts are created immediately and the user is signed in; email OTP verification is not used. Viewers can sign in with either their username or email address. The account footer includes a password-protected email change option for existing accounts. Forgot-password and password reset have been removed; users who forget a password cannot recover it through the app.

An optional signup confirmation email can be sent with Gmail SMTP:

1. Enable 2-Step Verification for the Gmail account that will send VenuChat emails.
2. Create a Google App Password for that account. Do not use the regular Gmail password.
3. Copy `.env.example` to `.env`, then set `MAIL_USER` to the sender's Gmail address, `MAIL_PASSWORD` to its App Password, and `MAIL_FROM` to a matching sender such as `VenuChat <sender@gmail.com>`. The example already sets Gmail SMTP host, port, and TLS mode.
4. Save `.env` and restart VenuChat.

The `.env` file is Git-ignored. Never share the App Password in chat or commit it to source control. Signup does not depend on SMTP; confirmation email delivery is optional.

## Google AdSense

Responsive ad placements appear in the signed-in viewer chat sidebar only when valid `ADSENSE_CLIENT_ID` (`ca-pub-...`) and `ADSENSE_SLOT_ID` values are set in `.env`. The ad script is not loaded on sign-in or registration forms. Create the IDs in an approved AdSense account; the application does not guarantee account approval or revenue. The app includes a basic privacy disclosure at `/privacy.html`. Before serving ads publicly, complete that disclosure with operator contact details, configure any Google-certified consent management platform required for your audience, and comply with AdSense policies.

Choose either setup method:

1. Set `ADMIN_USERNAME` and `ADMIN_PASSWORD` in your ignored `.env` file and start the server. On first startup, VenuChat creates that admin account. If the username already exists, startup promotes and enables that account without changing its existing password.
2. Register and sign in to a regular account, then run `npm run admin:promote -- <username>` from the project directory.

The dashboard supports account creation, enabling/disabling/deleting accounts, usage metrics, report review, and settings for registration and maximum message length. Disabling an account revokes its sessions and live sockets. Deleting an account also deletes its one-to-one conversation history. Reports show the reporter, the sender, and the report reason, but **never include private message text**. Admin accounts cannot disable or delete themselves or the last active admin. New admin roles are assigned only through initial server setup or the manual promotion command.

The regular chat remains split-pane on desktop and switches to a single-conversation mobile layout at narrow screen sizes. The admin dashboard also adapts its navigation and tables for mobile.

## Verify

```powershell
npm test
```

## Included in Phase 1

- Registration, login, logout, hashed passwords, and persistent server-side sessions.
- Real-time one-to-one chat with server-validated room membership.
- Persistent message history, user search, and connection-aware online status.
- Responsive interface using the supplied VenuChat logo, deep teal and gold branding, and light/dark color-scheme support.
- Admin dashboard with server-enforced roles, account controls, usage metrics, privacy-preserving report moderation, and persisted app settings.

Group conversations, typing indicators, read receipts, profile customization, message editing/deletion/replies, unread counts, uploads, reactions, persistent theme controls, and browser notifications are intentionally left for Phase 2 and Phase 3.
