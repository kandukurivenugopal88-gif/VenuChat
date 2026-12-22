(() => {
  const app = document.querySelector("#app");
  const state = {
    user: null,
    socket: null,
    conversations: [],
    users: [],
    onlineUsers: new Set(),
    activeConversation: null,
    authMode: "login",
    searchQuery: "",
    searchTimer: null,
    searchRequestId: 0,
    registrationEnabled: true,
    maxMessageLength: 4000,
    adsenseClientId: "",
    adsenseSlotId: "",
    adsReady: false,
  };

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function escapeInitials(name) {
    return name.trim().split(/\s+/).slice(0, 2).map((part) => part[0] || "").join("").toUpperCase();
  }

  function formatTime(value) {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    const now = new Date();
    if (date.toDateString() === now.toDateString()) {
      return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(date);
    }
    return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(date);
  }

  async function request(url, options = {}) {
    const response = await fetch(url, {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", ...options.headers },
      ...options,
    });

    if (response.status === 204) return null;
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error || "Something went wrong. Please try again.");
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function showNotice(message) {
    document.querySelector(".notice")?.remove();
    const notice = element("div", "notice", message);
    notice.setAttribute("role", "status");
    document.body.append(notice);
    window.setTimeout(() => notice.remove(), 3500);
  }

  function createCopyright() {
    return element("footer", "copyright-footer", "© 2026 VenuChat. All rights reserved.");
  }

  function configureAds(config) {
    state.adsenseClientId = config.adsenseClientId || "";
    state.adsenseSlotId = config.adsenseSlotId || "";
    if (!state.adsenseClientId || !state.adsenseSlotId) return;
    if (document.querySelector("script[data-adsense-client]")) return;

    const script = document.createElement("script");
    script.async = true;
    script.crossOrigin = "anonymous";
    script.dataset.adsenseClient = state.adsenseClientId;
    script.src = `https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${encodeURIComponent(state.adsenseClientId)}`;
    script.onload = () => {
      state.adsReady = true;
      app.querySelectorAll(".adsbygoogle").forEach(activateAd);
    };
    script.onerror = () => showNotice("Google ads could not be loaded.");
    document.head.append(script);
  }

  function activateAd(ad) {
    if (!state.adsReady || ad.dataset.requested) return;
    window.adsbygoogle = window.adsbygoogle || [];
    window.adsbygoogle.push({});
    ad.dataset.requested = "true";
  }

  function createAdSlot() {
    if (!state.adsenseClientId || !state.adsenseSlotId) return null;
    const slot = element("aside", "ad-slot");
    const label = element("span", "ad-label", "Advertisement");
    const privacy = element("a", "ad-privacy", "Privacy");
    privacy.href = "/privacy.html";
    const heading = element("div", "ad-heading");
    heading.append(label, privacy);
    const ad = document.createElement("ins");
    ad.className = "adsbygoogle";
    ad.style.display = "block";
    ad.dataset.adClient = state.adsenseClientId;
    ad.dataset.adSlot = state.adsenseSlotId;
    ad.dataset.adFormat = "auto";
    ad.dataset.fullWidthResponsive = "true";
    slot.append(heading, ad);
    if (state.adsReady) queueMicrotask(() => activateAd(ad));
    return slot;
  }

  function showAuth(mode = "login", message = "") {
    state.authMode = mode;
    state.socket?.disconnect();
    state.user = null;
    state.activeConversation = null;
    app.className = "app-shell";
    app.replaceChildren();

    const card = element("section", "auth-card");
    const art = element("div", "auth-art");
    const logo = element("img");
    logo.src = "/VenuChat.jpeg";
    logo.alt = "VenuChat logo";
    const tagline = element("h1", "", "Every conversation, closer.");
    const description = element("p", "", "A quieter, warmer space to stay connected with the people who matter.");
    art.append(logo, tagline, description);

    const panel = element("div", "auth-panel");
    const title = element("h2", "", mode === "login" ? "Welcome back" : "Create your account");
    const subtitle = element("p", "auth-subtitle", mode === "login"
      ? "Sign in to pick up where you left off."
      : "Join VenuChat and start a conversation.");
    const tabs = element("div", "auth-tabs");
    tabs.setAttribute("role", "tablist");
    const availableTabs = mode === "login" || mode === "register"
      ? [["login", "Sign in"]]
      : [];
    if (state.registrationEnabled && (mode === "login" || mode === "register")) {
      availableTabs.push(["register", "Create account"]);
    }
    for (const [tabMode, label] of availableTabs) {
      const tab = element("button", "", label);
      tab.type = "button";
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-selected", String(tabMode === mode));
      tab.addEventListener("click", () => showAuth(tabMode));
      tabs.append(tab);
    }

    tabs.hidden = availableTabs.length === 0;
    const form = element("form", "form-stack");
    form.autocomplete = "on";
    if (mode === "register") {
      form.append(createField("Display name", "displayName", "Your name", "text", 40).label);
      const email = createField("Email address", "email", "you@example.com", "email", 254);
      email.input.autocomplete = "email";
      form.append(email.label);
    }
    if (mode === "login" || mode === "register") {
      const identifier = createField(
        mode === "login" ? "Username or email" : "Username",
        mode === "login" ? "identifier" : "username",
        mode === "login" ? "Username or email address" : "e.g. venu_user",
        "text",
        mode === "login" ? 254 : 24
      );
      identifier.input.autocapitalize = "none";
      identifier.input.autocomplete = "username";
      if (mode === "register") identifier.input.pattern = "[A-Za-z0-9_]{3,24}";
      form.append(identifier.label);
    }
    if (mode === "login" || mode === "register") {
      const password = createField(
        "Password",
        "password",
        mode === "login" ? "Your password" : "At least 10 characters",
        "password",
        128
      );
      password.input.autocomplete = mode === "login" ? "current-password" : "new-password";
      if (mode !== "login") password.input.minLength = 10;
      form.append(password.label);
    }

    const error = element("p", "form-error");
    error.textContent = message;
    error.setAttribute("role", "alert");
    const submit = element("button", "primary-button", mode === "login" ? "Sign in" : "Create account");
    submit.type = "submit";
    form.append(error, submit);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      error.textContent = "";
      submit.disabled = true;
      const formData = new FormData(form);
      const payload = {};
      if (mode === "login") {
        payload.identifier = formData.get("identifier");
        payload.password = formData.get("password");
      } else if (mode === "register") {
        payload.username = formData.get("username");
        payload.email = formData.get("email");
        payload.displayName = formData.get("displayName");
        payload.password = formData.get("password");
      }

      try {
        const result = await request(`/api/auth/${mode}`, {
          method: "POST",
          body: JSON.stringify(payload),
        });
        state.user = result.user;
        await openChatApp();
        if (mode === "register" && result.welcomeEmailSent === true) {
          showNotice("Your account is ready. A signup confirmation email has been sent.");
        } else if (mode === "register" && result.welcomeEmailSent === false) {
          showNotice("Your account is ready, but the signup confirmation email could not be sent.");
        }
      } catch (submitError) {
        error.textContent = submitError.message;
      } finally {
        submit.disabled = false;
      }
    });
    panel.append(title, subtitle, tabs, form);
    if (mode === "login") {
      panel.append(element("p", "auth-hint", "Password recovery is unavailable. Keep your password safe."));
    }
    const privacyLink = element("a", "auth-privacy-link", "Privacy policy");
    privacyLink.href = "/privacy.html";
    panel.append(privacyLink);
    card.append(art, panel);
    app.classList.add("auth-shell");
    app.append(card, createCopyright());
  }

  function createField(labelText, name, placeholder, type, maxLength) {
    const label = element("label", "field", labelText);
    const input = document.createElement("input");
    input.name = name;
    input.type = type;
    input.placeholder = placeholder;
    input.maxLength = maxLength;
    input.required = true;
    label.append(input);
    return { label, input };
  }

  function showEmailDialog() {
    const dialog = element("dialog", "report-dialog");
    const form = element("form", "form-stack");
    form.append(
      element("h2", "", "Change email address"),
      element("p", "auth-subtitle", state.user.email
        ? `Current email: ${state.user.email}`
        : "Add an email address so you can recover your account.")
    );
    const email = createField("New email address", "email", "you@example.com", "email", 254);
    email.input.autocomplete = "email";
    const password = createField("Current password", "password", "Confirm your password", "password", 128);
    password.input.autocomplete = "current-password";
    const error = element("p", "form-error");
    error.setAttribute("role", "alert");
    const actions = element("div", "report-actions");
    const cancel = element("button", "icon-button", "Cancel");
    cancel.type = "button";
    cancel.addEventListener("click", () => dialog.close());
    const save = element("button", "primary-button", "Save email");
    save.type = "submit";
    actions.append(cancel, save);
    form.append(email.label, password.label, error, actions);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      error.textContent = "";
      save.disabled = true;
      const values = new FormData(form);
      try {
        const result = await request("/api/me/email", {
          method: "PATCH",
          body: JSON.stringify({ email: values.get("email"), password: values.get("password") }),
        });
        state.user.email = result.email;
        dialog.close();
        showNotice("Your email address has been updated.");
      } catch (requestError) {
        error.textContent = requestError.message;
      } finally {
        save.disabled = false;
      }
    });
    dialog.append(form);
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    document.body.append(dialog);
    dialog.showModal();
  }

  async function openChatApp() {
    const [conversationData, userData, config] = await Promise.all([
      request("/api/conversations"),
      request("/api/users"),
      request("/api/config"),
    ]);
    state.conversations = conversationData.conversations;
    state.users = userData.users;
    state.registrationEnabled = config.registrationEnabled;
    state.maxMessageLength = config.maxMessageLength;
    configureAds(config);
    state.searchQuery = "";
    renderChatApp();
    connectSocket();
  }

  function createAvatar(name, isOnline) {
    const avatar = element("div", "avatar", escapeInitials(name));
    avatar.setAttribute("aria-hidden", "true");
    const dot = element("span", `avatar-dot${isOnline ? " online" : ""}`);
    avatar.append(dot);
    return avatar;
  }

  function createConversationItem(person) {
    const item = element("button", "conversation-item");
    item.type = "button";
    const userId = person.userId || person.id;
    item.setAttribute("aria-current", String(state.activeConversation?.userId === userId));
    item.setAttribute("aria-label", `Open conversation with ${person.displayName}`);
    const online = state.onlineUsers.has(userId);
    item.append(createAvatar(person.displayName, online));
    const copy = element("span", "conversation-copy");
    const top = element("span", "conversation-topline");
    top.append(element("span", "conversation-name", person.displayName));
    if (person.lastMessageAt) top.append(element("span", "conversation-time", formatTime(person.lastMessageAt)));
    copy.append(top, element("span", "conversation-preview", person.lastMessage || (online ? "Online now" : `@${person.username}`)));
    item.append(copy);
    item.addEventListener("click", () => startConversation({ ...person, userId }));
    return item;
  }

  function renderChatApp() {
    app.className = "app-shell";
    app.replaceChildren();
    const shell = element("section", `chat-app${state.activeConversation ? " has-active-chat" : ""}`);
    shell.setAttribute("aria-label", "VenuChat");
    const sidebar = element("aside", "sidebar");
    const sidebarHeader = element("div", "sidebar-header");
    const brandRow = element("div", "brand-row");
    brandRow.append(element("div", "brand-mark", "V"));
    const brandCopy = element("div", "brand-copy");
    brandCopy.append(element("h1", "", "VenuChat"), element("p", "", "A little closer, every day."));
    brandRow.append(brandCopy);
    const searchButton = element("button", "icon-button", "⌕");
    searchButton.type = "button";
    searchButton.setAttribute("aria-label", "Focus search");
    brandRow.append(searchButton);
    const searchWrap = element("label", "sidebar-search");
    searchWrap.append(element("span", "search-icon", "⌕"));
    const search = document.createElement("input");
    search.className = "search-input";
    search.type = "search";
    search.placeholder = "Search people or chats";
    search.setAttribute("aria-label", "Search people or chats");
    search.value = state.searchQuery;
    searchWrap.append(search);
    sidebarHeader.append(brandRow, searchWrap);

    const heading = element("div", "list-heading");
    const headingTitle = element("span", "", state.searchQuery ? "People" : "Messages");
    const headingCount = element("span", "", state.searchQuery ? "" : `${state.conversations.length}`);
    heading.append(headingTitle, headingCount);
    const list = element("div", "conversation-list");
    const source = state.searchQuery
      ? state.users.filter((person) => `${person.displayName} ${person.username}`.toLowerCase().includes(state.searchQuery.toLowerCase()))
      : state.conversations;
    if (source.length) {
      source.forEach((person) => list.append(createConversationItem(person)));
    } else {
      list.append(element(
        "p",
        "empty-list",
        state.searchQuery
          ? "No people found. Try another name or username."
          : "No conversations yet. Search for someone to say hello."
      ));
    }

    search.addEventListener("input", () => {
      state.searchQuery = search.value.trimStart();
      const requestId = ++state.searchRequestId;
      window.clearTimeout(state.searchTimer);
      renderChatApp();
      const nextSearch = document.querySelector(".search-input");
      nextSearch?.focus();
      nextSearch?.setSelectionRange(nextSearch.value.length, nextSearch.value.length);
      state.searchTimer = window.setTimeout(async () => {
        try {
          const result = await request(`/api/users?q=${encodeURIComponent(state.searchQuery)}`);
          if (requestId !== state.searchRequestId) return;
          state.users = result.users;
          renderChatApp();
          const refreshedSearch = document.querySelector(".search-input");
          refreshedSearch?.focus();
          refreshedSearch?.setSelectionRange(refreshedSearch.value.length, refreshedSearch.value.length);
        } catch (error) {
          showNotice(error.message);
        }
      }, 220);
    });
    searchButton.addEventListener("click", () => search.focus());

    const footer = element("div", "sidebar-footer");
    footer.append(createAvatar(state.user.displayName, true));
    const userCopy = element("div", "footer-user");
    userCopy.append(element("strong", "", state.user.displayName), element("span", "", `@${state.user.username}`));
    footer.append(userCopy);
    const emailButton = element("button", "icon-button", "@");
    emailButton.type = "button";
    emailButton.setAttribute("aria-label", "Change email address");
    emailButton.title = "Change email address";
    emailButton.addEventListener("click", showEmailDialog);
    footer.append(emailButton);
    if (state.user.role === "admin") {
      const adminLink = element("a", "admin-shortcut", "Admin");
      adminLink.href = "/admin";
      footer.append(adminLink);
    }
    const logout = element("button", "logout-button", "Logout");
    logout.type = "button";
    logout.setAttribute("aria-label", "Sign out");
    logout.addEventListener("click", logoutUser);
    footer.append(logout);
    const adSlot = createAdSlot();
    sidebar.append(sidebarHeader, heading, list);
    if (adSlot) sidebar.append(adSlot);
    sidebar.append(footer, createCopyright());

    const main = element("main", "chat-main");
    if (state.activeConversation) {
      main.append(renderActiveChat(state.activeConversation));
      main.append(createCopyright());
    } else {
      const welcome = element("div", "welcome-state");
      welcome.append(
        element("span", "welcome-symbol", "✦"),
        element("h2", "", "Your conversations live here"),
        element("p", "", "Pick someone from the list to start chatting. Your messages stay safe and right where you left them.")
      );
      main.append(welcome);
    }

    shell.append(sidebar, main);
    app.append(shell);
  }

  function renderActiveChat(person) {
    const fragment = document.createDocumentFragment();
    const header = element("header", "chat-header");
    const back = element("button", "icon-button chat-header-back", "←");
    back.type = "button";
    back.setAttribute("aria-label", "Back to conversations");
    back.addEventListener("click", () => {
      state.activeConversation = null;
      renderChatApp();
    });
    header.append(back, createAvatar(person.displayName, state.onlineUsers.has(person.userId)));
    const contact = element("div", "conversation-copy");
    contact.append(
      element("div", "conversation-name", person.displayName),
      element("div", "conversation-preview", state.onlineUsers.has(person.userId) ? "Online" : `@${person.username}`)
    );
    header.append(contact);

    const messages = element("section", "messages");
    messages.setAttribute("aria-label", `Messages with ${person.displayName}`);
    messages.setAttribute("aria-live", "polite");
    messages.id = "messages";
    const compose = element("form", "chat-compose");
    const input = document.createElement("textarea");
    input.className = "message-input";
    input.name = "message";
    input.rows = 1;
    input.maxLength = state.maxMessageLength;
    input.placeholder = "Write a message…";
    input.setAttribute("aria-label", "Write a message");
    input.required = true;
    const send = element("button", "primary-button send-button", "Send");
    send.type = "submit";
    compose.append(input, send);
    compose.addEventListener("submit", (event) => {
      event.preventDefault();
      sendMessage(input, send, person.id);
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        compose.requestSubmit();
      }
    });
    fragment.append(header, messages, compose);
    loadMessages(person.id, messages);
    return fragment;
  }

  function renderMessage(message) {
    const mine = message.senderId === state.user.id;
    const row = element("article", `message-row${mine ? " mine" : ""}`);
    row.dataset.messageId = String(message.id);
    const bubble = element("div", "message-bubble", message.body);
    const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" })
      .format(new Date(message.createdAt));
    row.append(bubble, element("span", "message-meta", `${mine ? "You" : message.senderName} · ${time}`));
    if (!mine) {
      const report = element("button", "report-message", "Report");
      report.type = "button";
      report.setAttribute("aria-label", `Report message from ${message.senderName}`);
      report.addEventListener("click", () => reportMessage(message));
      row.append(report);
    }
    return row;
  }

  function reportMessage(message) {
    const dialog = element("dialog", "report-dialog");
    const form = element("form", "form-stack");
    const heading = element("h2", "", "Report this message");
    const description = element("p", "auth-subtitle", "Admins will see your reason, but will not see the message text.");
    const reason = document.createElement("textarea");
    reason.className = "message-input";
    reason.name = "reason";
    reason.maxLength = 500;
    reason.required = true;
    reason.placeholder = "Tell us why you are reporting this message";
    reason.setAttribute("aria-label", "Report reason");
    const error = element("p", "form-error");
    error.setAttribute("role", "alert");
    const actions = element("div", "report-actions");
    const cancel = element("button", "icon-button", "Cancel");
    cancel.type = "button";
    cancel.addEventListener("click", () => dialog.close());
    const submit = element("button", "primary-button", "Send report");
    submit.type = "submit";
    actions.append(cancel, submit);
    form.append(heading, description, reason, error, actions);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      submit.disabled = true;
      try {
        await request(`/api/messages/${message.id}/report`, {
          method: "POST",
          body: JSON.stringify({ reason: reason.value }),
        });
        dialog.close();
        showNotice("Thanks. Your report was sent to the moderation queue.");
      } catch (reportError) {
        error.textContent = reportError.message;
      } finally {
        submit.disabled = false;
      }
    });
    dialog.append(form);
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    document.body.append(dialog);
    dialog.showModal();
    reason.focus();
  }

  function appendMessage(message) {
    const list = document.querySelector("#messages");
    if (!list || message.conversationId !== state.activeConversation?.id) return;
    if (list.querySelector(`[data-message-id="${message.id}"]`)) return;
    list.append(renderMessage(message));
    list.scrollTop = list.scrollHeight;
  }

  async function loadMessages(conversationId, list) {
    try {
      const result = await request(`/api/conversations/${conversationId}/messages`);
      if (state.activeConversation?.id !== conversationId || !list.isConnected) return;
      list.replaceChildren();
      if (!result.messages.length) {
        list.append(element("p", "empty-list", "This is the beginning of a lovely conversation."));
      } else {
        result.messages.forEach((message) => list.append(renderMessage(message)));
      }
      list.scrollTop = list.scrollHeight;
      state.socket?.emit("conversation:join", { conversationId }, (reply) => {
        if (reply?.error) showNotice(reply.error);
      });
    } catch (error) {
      if (list.isConnected) list.append(element("p", "form-error", error.message));
    }
  }

  function connectSocket() {
    state.socket?.disconnect();
    state.socket = window.io({ autoConnect: true, reconnection: true });
    state.socket.on("connect_error", () => {
      showNotice("Live chat is reconnecting. Your messages will still be saved.");
    });
    state.socket.on("auth:revoked", () => {
      state.socket.disconnect();
      window.location.replace("/");
    });
    state.socket.on("connect", () => {
      if (state.activeConversation) {
        state.socket.emit("conversation:join", { conversationId: state.activeConversation.id });
      }
    });
    state.socket.on("presence:onlineUsers", (userIds) => {
      state.onlineUsers = new Set(userIds);
      renderChatApp();
    });
    state.socket.on("presence:changed", ({ userId, online }) => {
      if (online) state.onlineUsers.add(userId);
      else state.onlineUsers.delete(userId);
      renderChatApp();
    });
    state.socket.on("message:new", (message) => {
      appendMessage(message);
      refreshConversations();
    });
    state.socket.on("message:deleted", ({ messageId }) => {
      document.querySelector(`[data-message-id="${Number(messageId)}"]`)?.remove();
      refreshConversations();
    });
    state.socket.on("conversation:deleted", ({ conversationId }) => {
      state.conversations = state.conversations.filter((conversation) => conversation.id !== conversationId);
      if (state.activeConversation?.id === conversationId) state.activeConversation = null;
      renderChatApp();
    });
  }

  async function refreshConversations() {
    try {
      const result = await request("/api/conversations");
      state.conversations = result.conversations;
      renderChatApp();
    } catch (error) {
      showNotice(error.message);
    }
  }

  async function startConversation(person) {
    try {
      const userId = person.userId || person.id;
      const result = await request(`/api/conversations/${userId}`, { method: "POST" });
      const latest = state.conversations.find((conversation) => conversation.userId === userId);
      const contact = latest || { ...person, userId, id: result.conversationId, lastMessage: null, lastMessageAt: null };
      contact.id = result.conversationId;
      state.activeConversation = contact;
      await refreshConversationListWithoutRendering();
      renderChatApp();
      state.socket?.emit("conversation:join", { conversationId: result.conversationId }, (reply) => {
        if (reply?.error) showNotice(reply.error);
      });
    } catch (error) {
      showNotice(error.message);
    }
  }

  async function refreshConversationListWithoutRendering() {
    const result = await request("/api/conversations");
    state.conversations = result.conversations;
  }

  function sendMessage(input, button, conversationId) {
    const body = input.value.trim();
    if (!body || !state.socket?.connected) {
      showNotice(state.socket?.connected ? "Write a message first." : "Connecting to live chat. Please try again.");
      return;
    }

    button.disabled = true;
    state.socket.timeout(5000).emit("message:send", { conversationId, body }, (timeoutError, reply) => {
      button.disabled = false;
      if (timeoutError) {
        showNotice("The message could not be sent. Check your connection and try again.");
        return;
      }
      if (reply?.error) {
        showNotice(reply.error);
        return;
      }

      appendMessage(reply.message);
      input.value = "";
      input.focus();
      refreshConversations();
    });
  }

  async function logoutUser() {
    try {
      await request("/api/auth/logout", { method: "POST" });
      window.location.replace("/");
    } catch (error) {
      showNotice(error.message);
    }
  }

  async function initialize() {
    try {
      const config = await request("/api/config");
      state.registrationEnabled = config.registrationEnabled;
      state.maxMessageLength = config.maxMessageLength;
      const result = await request("/api/me");
      state.user = result.user;
      await openChatApp();
    } catch (error) {
      if (error.status === 403 && error.message.includes("Administrator accounts")) {
        window.location.replace("/admin");
        return;
      }
      if (error.message !== "Please sign in to continue.") showNotice(error.message);
      showAuth("login");
    }
  }

  initialize();
})();
