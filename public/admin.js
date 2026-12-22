(() => {
  const root = document.querySelector("#admin-app");
  const state = { user: null, section: "dashboard", searchTimer: null };
  const sections = {
    dashboard: ["Overview", "Usage and account activity at a glance."],
    users: ["Accounts", "Create, disable, enable, and remove user accounts."],
    reports: ["Report queue", "Review user reports without exposing private message text."],
    settings: ["App settings", "Control public registration and the maximum message size."],
  };

  function node(tag, className, text) {
    const result = document.createElement(tag);
    if (className) result.className = className;
    if (text !== undefined) result.textContent = text;
    return result;
  }

  function createCopyright() {
    return node("footer", "copyright-footer", "© 2026 VenuChat. All rights reserved.");
  }

  async function api(url, options = {}) {
    const response = await fetch(url, {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", ...options.headers },
      ...options,
    });
    if (response.status === 204) return null;
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error || "The request could not be completed.");
      error.status = response.status;
      throw error;
    }
    return data;
  }

  function showGate(title, description, linkText, href) {
    root.className = "admin-gate";
    root.replaceChildren();
    const card = node("section", "admin-gate-card");
    card.append(node("h1", "", title), node("p", "", description));
    const link = node("a", "", linkText);
    link.href = href;
    card.append(link);
    root.append(card);
  }

  function showAdminLogin(message = "") {
    root.className = "admin-gate";
    root.replaceChildren();
    const card = node("section", "admin-gate-card");
    const brand = node("div", "admin-login-brand");
    brand.append(node("div", "admin-brand-mark", "V"));
    const brandCopy = node("div");
    brandCopy.append(node("strong", "", "VenuChat"), node("span", "", "Administrator access"));
    brand.append(brandCopy);
    const title = node("h1", "", "Admin sign in");
    const description = node("p", "", "Sign in with your administrator username and password to manage VenuChat.");
    const form = node("form", "admin-login-form");
    const usernameLabel = node("label", "admin-field", "Username");
    const username = document.createElement("input");
    username.name = "username";
    username.autocomplete = "username";
    username.required = true;
    usernameLabel.append(username);
    const passwordLabel = node("label", "admin-field", "Password");
    const password = document.createElement("input");
    password.name = "password";
    password.type = "password";
    password.autocomplete = "current-password";
    password.required = true;
    passwordLabel.append(password);
    const error = node("p", "admin-login-error", message);
    error.setAttribute("role", "alert");
    const submit = node("button", "admin-button", "Sign in to admin");
    submit.type = "submit";
    form.append(usernameLabel, passwordLabel, error, submit);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      error.textContent = "";
      submit.disabled = true;
      try {
        const result = await api("/api/admin/auth/login", {
          method: "POST",
          body: JSON.stringify({ username: username.value, password: password.value }),
        });
        if (result.user.role !== "admin") {
          await api("/api/auth/logout", { method: "POST" });
          error.textContent = "This account does not have administrator access.";
          return;
        }
        state.user = result.user;
        await loadSection("dashboard");
      } catch (loginError) {
        error.textContent = loginError.message;
      } finally {
        submit.disabled = false;
      }
    });
    const chatLink = node("a", "admin-login-back", "Back to VenuChat");
    chatLink.href = "/";
    card.append(brand, title, description, form, chatLink);
    root.append(card, createCopyright());
    username.focus();
  }

  function showNotice(message, isError = false) {
    const previous = root.querySelector(".admin-notice");
    previous?.remove();
    const notice = node("div", `admin-notice${isError ? " error" : ""}`, message);
    notice.setAttribute("role", isError ? "alert" : "status");
    root.querySelector(".admin-content")?.prepend(notice);
  }

  function renderShell() {
    root.className = "";
    root.replaceChildren();
    const layout = node("div", "admin-layout");
    const sidebar = node("aside", "admin-sidebar");
    const brand = node("div", "admin-brand");
    brand.append(node("div", "admin-brand-mark", "V"));
    const brandCopy = node("div");
    brandCopy.append(node("strong", "", "VenuChat"), node("span", "", "Administrator"));
    brand.append(brandCopy);

    const nav = node("nav", "admin-nav");
    nav.setAttribute("aria-label", "Admin sections");
    for (const [section, [title]] of Object.entries(sections)) {
      const button = node("button", "", title);
      button.type = "button";
      button.dataset.section = section;
      button.setAttribute("aria-current", String(state.section === section));
      button.addEventListener("click", () => loadSection(section));
      nav.append(button);
    }

    const footer = node("div", "admin-sidebar-footer");
    const chatLink = node("a", "", "Back to chat");
    chatLink.href = "/";
    const signOut = node("button", "", "Sign out");
    signOut.type = "button";
    signOut.addEventListener("click", logout);
    footer.append(chatLink, signOut);
    sidebar.append(brand, nav, footer);
    sidebar.append(createCopyright());

    const content = node("section", "admin-content");
    const topbar = node("header", "admin-topbar");
    const title = node("div");
    title.append(node("h1", "", sections[state.section][0]), node("p", "", sections[state.section][1]));
    topbar.append(title, node("span", "admin-current-user", `Signed in as @${state.user.username}`));
    content.append(topbar);
    const panel = node("div", "");
    panel.id = "admin-section";
    content.append(panel);
    layout.append(sidebar, content);
    root.append(layout);
    return panel;
  }

  function addTable(headers, rows, emptyMessage) {
    const wrap = node("div", "admin-table-wrap");
    if (!rows.length) {
      wrap.append(node("div", "admin-empty", emptyMessage));
      return wrap;
    }
    const table = node("table", "admin-table");
    const head = node("thead");
    const headerRow = node("tr");
    headers.forEach((header) => headerRow.append(node("th", "", header)));
    head.append(headerRow);
    const body = node("tbody");
    rows.forEach((row) => body.append(row));
    table.append(head, body);
    wrap.append(table);
    return wrap;
  }

  async function loadDashboard(panel) {
    const { metrics } = await api("/api/admin/metrics");
    const cards = [
      ["Accounts", metrics.users.total, `${metrics.users.enabled} enabled · ${metrics.users.newThisWeek} new this week`],
      ["Online now", metrics.onlineUsers, "Connected users"],
      ["Conversations", metrics.conversations, "One-to-one chats"],
      ["Messages", metrics.messages, `${metrics.openReports} open reports`],
    ];
    const grid = node("div", "admin-metrics");
    cards.forEach(([label, count, detail]) => {
      const card = node("article", "metric-card");
      card.append(node("span", "", label), node("strong", "", String(count)), node("small", "", detail));
      grid.append(card);
    });
    const privacy = node("section", "admin-panel");
    privacy.append(
      node("h2", "", "Privacy by design"),
      node("p", "", "Private conversation text is not available in any admin screen or report API. Moderators can review the reason and participants on a report, then dismiss it or remove the reported message.")
    );
    panel.append(grid, privacy);
  }

  async function loadUsers(panel, query = "") {
    panel.replaceChildren();
    const section = node("section", "admin-panel");
    const toolbar = node("div", "admin-toolbar");
    toolbar.append(node("h2", "", "User accounts"));
    const search = document.createElement("input");
    search.className = "admin-search";
    search.type = "search";
    search.placeholder = "Search accounts";
    search.setAttribute("aria-label", "Search accounts");
    search.value = query;
    toolbar.append(search);
    section.append(toolbar);

    const createPanel = node("section", "admin-panel");
    createPanel.append(
      node("h2", "", "Create an account"),
      node("p", "", "New accounts receive standard user access. Admin privileges must be granted through a server-side setup method.")
    );
    const form = node("form", "admin-form");
    const fields = [
      ["Display name", "displayName", "text", 40],
      ["Email address", "email", "email", 254],
      ["Username", "username", "text", 24],
      ["Temporary password", "password", "password", 72],
    ];
    for (const [labelText, name, type, maxLength] of fields) {
      const label = node("label", "admin-field", labelText);
      const input = document.createElement("input");
      input.name = name;
      input.type = type;
      input.maxLength = maxLength;
      input.required = true;
      if (name === "email") input.autocomplete = "email";
      if (name === "username") input.autocomplete = "username";
      if (name === "password") input.minLength = 10;
      label.append(input);
      form.append(label);
    }
    const create = node("button", "admin-button", "Create user");
    create.type = "submit";
    form.append(create);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      create.disabled = true;
      const values = new FormData(form);
      try {
        await api("/api/admin/users", {
          method: "POST",
          body: JSON.stringify({
            displayName: values.get("displayName"),
            email: values.get("email"),
            username: values.get("username"),
            password: values.get("password"),
          }),
        });
        showNotice("User account created.");
        await loadSection("users");
      } catch (error) {
        showNotice(error.message, true);
        create.disabled = false;
      }
    });
    createPanel.append(form);

    const accounts = await api(`/api/admin/users?q=${encodeURIComponent(query)}`);
    const rows = accounts.users.map((user) => {
      const row = node("tr");
      const account = node("td");
      account.append(
        node("strong", "", user.displayName),
        node("small", "", `@${user.username}${user.email ? ` · ${user.email}` : ""}`)
      );
      const role = node("td", "", user.role === "admin" ? "Administrator" : "User");
      const status = node("td", "", user.isActive ? "Enabled" : "Disabled");
      const actions = node("td");
      const actionGroup = node("div", "admin-actions");
      const toggle = node("button", "admin-button-secondary", user.isActive ? "Disable" : "Enable");
      toggle.type = "button";
      toggle.disabled = user.id === state.user.id;
      toggle.title = toggle.disabled ? "You cannot disable your own admin account." : "";
      toggle.addEventListener("click", async () => {
        try {
          await api(`/api/admin/users/${user.id}`, {
            method: "PATCH",
            body: JSON.stringify({ action: user.isActive ? "disable" : "enable" }),
          });
          showNotice(`@${user.username} ${user.isActive ? "disabled" : "enabled"}.`);
          await loadSection("users");
        } catch (error) {
          showNotice(error.message, true);
        }
      });
      const remove = node("button", "admin-danger-button", "Delete");
      remove.type = "button";
      remove.disabled = user.id === state.user.id;
      remove.title = remove.disabled ? "You cannot delete your own admin account." : "";
      remove.addEventListener("click", async () => {
        if (!window.confirm(`Delete @${user.username}? Their account and one-to-one conversation history will be permanently removed.`)) return;
        try {
          await api(`/api/admin/users/${user.id}`, {
            method: "PATCH",
            body: JSON.stringify({ action: "delete" }),
          });
          showNotice(`@${user.username} deleted.`);
          await loadSection("users");
        } catch (error) {
          showNotice(error.message, true);
        }
      });
      actionGroup.append(toggle, remove);
      actions.append(actionGroup);
      row.append(account, role, status, actions);
      return row;
    });
    section.append(addTable(["Account", "Role", "Status", "Actions"], rows, "No matching accounts."));
    panel.append(createPanel, section);

    search.addEventListener("input", () => {
      window.clearTimeout(state.searchTimer);
      state.searchTimer = window.setTimeout(() => loadUsers(panel, search.value.trim()), 180);
    });
  }

  async function loadReports(panel) {
    const { reports } = await api("/api/admin/reports");
    const section = node("section", "admin-panel");
    section.append(
      node("h2", "", "Open reports"),
      node("p", "", "Message text is intentionally hidden. Resolve reports by dismissing them or deleting the reported message.")
    );
    const rows = reports.map((report) => {
      const row = node("tr");
      const reportCell = node("td");
      reportCell.append(node("strong", "", `Report #${report.id}`), node("small", "", `Message #${report.messageId}`));
      const people = node("td");
      people.append(node("strong", "", `From ${report.senderName}`), node("small", "", `Reported by ${report.reporterName}`));
      const reason = node("td", "", report.reason);
      const date = node("td", "", new Date(report.createdAt).toLocaleString());
      const actionCell = node("td");
      const actions = node("div", "admin-actions");
      const dismiss = node("button", "admin-button-secondary", "Dismiss");
      dismiss.type = "button";
      dismiss.addEventListener("click", () => resolveReport(report.id, "dismiss"));
      const remove = node("button", "admin-danger-button", "Delete message");
      remove.type = "button";
      remove.addEventListener("click", () => resolveReport(report.id, "delete"));
      actions.append(dismiss, remove);
      actionCell.append(actions);
      row.append(reportCell, people, reason, date, actionCell);
      return row;
    });
    section.append(addTable(["Report", "Participants", "Reason", "Reported", "Actions"], rows, "There are no open reports."));
    panel.append(section);
  }

  async function resolveReport(reportId, action) {
    if (action === "delete" && !window.confirm("Delete the reported message? The message will be removed for both participants.")) return;
    try {
      await api(`/api/admin/reports/${reportId}`, {
        method: "PATCH",
        body: JSON.stringify({ action }),
      });
      showNotice(action === "delete" ? "Reported message deleted." : "Report dismissed.");
      await loadSection("reports");
    } catch (error) {
      showNotice(error.message, true);
    }
  }

  async function loadSettings(panel) {
    const { settings } = await api("/api/admin/settings");
    const section = node("section", "admin-panel");
    section.append(
      node("h2", "", "Application settings"),
      node("p", "", "Settings are saved to SQLite and take effect immediately.")
    );
    const form = node("form", "admin-settings-form");

    const registrationRow = node("label", "admin-setting-row");
    const registrationCopy = node("span");
    registrationCopy.append(node("strong", "", "Public registration"), node("span", "", "Allow new users to sign up on the welcome screen."));
    const registration = document.createElement("input");
    registration.type = "checkbox";
    registration.name = "registrationEnabled";
    registration.checked = settings.registrationEnabled;
    registrationRow.append(registrationCopy, registration);

    const messageRow = node("label", "admin-setting-row");
    const messageCopy = node("span");
    messageCopy.append(node("strong", "", "Maximum message length"), node("span", "", "Limit chat messages from 1 to 4,000 characters."));
    const messageLimit = document.createElement("input");
    messageLimit.type = "number";
    messageLimit.name = "maxMessageLength";
    messageLimit.min = "1";
    messageLimit.max = "4000";
    messageLimit.required = true;
    messageLimit.value = String(settings.maxMessageLength);
    messageRow.append(messageCopy, messageLimit);

    const submit = node("button", "admin-button", "Save settings");
    submit.type = "submit";
    form.append(registrationRow, messageRow, submit);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      submit.disabled = true;
      try {
        await api("/api/admin/settings", {
          method: "PUT",
          body: JSON.stringify({
            registrationEnabled: registration.checked,
            maxMessageLength: Number(messageLimit.value),
          }),
        });
        showNotice("Settings saved.");
      } catch (error) {
        showNotice(error.message, true);
      } finally {
        submit.disabled = false;
      }
    });
    section.append(form);
    panel.append(section);
  }

  async function loadSection(sectionName) {
    state.section = sectionName;
    const panel = renderShell();
    try {
      if (sectionName === "dashboard") await loadDashboard(panel);
      else if (sectionName === "users") await loadUsers(panel);
      else if (sectionName === "reports") await loadReports(panel);
      else await loadSettings(panel);
    } catch (error) {
      showNotice(error.message, true);
    }
  }

  async function logout() {
    try {
      await api("/api/auth/logout", { method: "POST" });
      location.assign("/");
    } catch (error) {
      showNotice(error.message, true);
    }
  }

  async function initialize() {
    try {
      const { user } = await api("/api/admin/me");
      if (user.role !== "admin") {
        showGate("Admin access only", "Your account does not have administrator access.", "Back to VenuChat", "/");
        return;
      }
      state.user = user;
      await loadSection("dashboard");
    } catch (error) {
      if (error.status === 401) {
        showAdminLogin();
        return;
      }
      showGate("Admin tools unavailable", error.message, "Back to VenuChat", "/");
    }
  }

  initialize();
})();
