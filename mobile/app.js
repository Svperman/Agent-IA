const $ = (selector) => document.querySelector(selector);
const conversation = $("#conversation");
const welcome = $("#welcome");
const form = $("#composer");
const input = $("#message");
const sendButton = $("#send");
const computerModeSelect = $("#computerMode");
const stopControlButton = $("#stopControl");
const gate = $("#pinGate");
const approvalBox = $("#approval");
const notice = $("#notice");
const appLayout = $("#appLayout");
const accountMenu = $("#accountMenu");
const modes = [...document.querySelectorAll(".mode")];
let mode = "assistant";
let locked = false;
let autoControlActive = false;
let autoControlRunId = "";
const key = (name) => `atelier:${name}`;
const newSessionId = () => `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
function conversationTitle(messages) {
  const firstQuestion = messages.find((item) => item.role === "user" && item.text?.trim());
  return firstQuestion ? firstQuestion.text.trim().replace(/\s+/g, " ").slice(0, 64) : "Nouvelle conversation";
}
let token = sessionStorage.getItem(key("token")) || "";
const savedComputerMode = localStorage.getItem(key("computer-mode"));
computerModeSelect.value = savedComputerMode === "auto" ? "auto" : "manual";
let sessionId = localStorage.getItem(key("session")) || newSessionId();
const legacyHistory = JSON.parse(localStorage.getItem(key("history")) || "[]");
let conversations = JSON.parse(localStorage.getItem(key("conversations")) || "[]");
if (!Array.isArray(conversations)) conversations = [];
const savedConversation = conversations.find((item) => item.id === sessionId && Array.isArray(item.messages));
let history = savedConversation ? savedConversation.messages : legacyHistory;
let historyFilter = "active";
if (!savedConversation && history.length) {
  conversations.push({
    id: sessionId,
    title: conversationTitle(history),
    updatedAt: Date.now(),
    archived: false,
    messages: history,
  });
  localStorage.setItem(key("conversations"), JSON.stringify(conversations));
}
localStorage.setItem(key("session"), sessionId);
localStorage.setItem(key("history"), JSON.stringify(history));

function showNotice(message) {
  notice.textContent = message;
  notice.classList.remove("hidden");
}
function hideNotice() { notice.classList.add("hidden"); }
function setAutoControlActive(active, runId = "") {
  autoControlActive = active;
  autoControlRunId = active ? runId : "";
  stopControlButton.classList.toggle("hidden", !active);
  stopControlButton.disabled = false;
  sendButton.disabled = active || locked;
}
async function stopAutoControl() {
  if (!autoControlActive || stopControlButton.disabled) return;
  const runId = autoControlRunId;
  stopControlButton.disabled = true;
  try {
    await request("/api/control/stop", { runId });
    setAutoControlActive(false);
    showNotice("Contrôle automatique arrêté. Le geste déjà en cours a pu se terminer.");
  } catch (error) {
    stopControlButton.disabled = false;
    showNotice(error.message);
  }
}
function setAccountState(authenticated) {
  $("#accountSummaryStatus").textContent = authenticated ? "Connecté" : "Non connecté";
  $("#accountStatus").textContent = authenticated
    ? "Ton compte est connecté à cet appareil."
    : "Connecte-toi pour accéder à ton compte.";
  $("#accountLoginButton").classList.toggle("hidden", authenticated);
  $("#logoutButton").classList.toggle("hidden", !authenticated);
}
function setSidebarOpen(open) {
  appLayout.classList.toggle("sidebar-open", open);
  $("#sidebarToggle").setAttribute("aria-expanded", String(open));
  $("#sidebarBackdrop").classList.toggle("hidden", !open);
}
function persistCurrentConversation(messageRole) {
  let item = conversations.find((entry) => entry.id === sessionId);
  if (!item) {
    item = {
      id: sessionId,
      title: conversationTitle(history),
      updatedAt: Date.now(),
      archived: false,
      messages: [],
    };
    conversations.unshift(item);
  }
  if (messageRole === "user") {
    if (!item.title || item.title === "Nouvelle conversation") item.title = conversationTitle(history);
    item.archived = false;
  }
  item.messages = history.slice();
  item.updatedAt = Date.now();
  localStorage.setItem(key("history"), JSON.stringify(history));
  localStorage.setItem(key("conversations"), JSON.stringify(conversations));
}
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
function formatText(text) {
  const chunks = String(text).split(/```([\w+-]*)\n([\s\S]*?)```/g);
  let html = "";
  for (let i = 0; i < chunks.length; i++) {
    if (i % 3 === 0) {
      html += escapeHtml(chunks[i])
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*\n][^*]*?)\*\*/g, "<strong>$1</strong>");
    }
    else if (i % 3 === 2) html += `<pre><code>${escapeHtml(chunks[i])}</code></pre>`;
  }
  return html;
}
// files : [{ name, previewUrl? }] — seules les vignettes de la session en cours
// sont affichées ; l'historique sauvegardé ne garde que les noms.
function addMessage(role, text, save = true, files = [], messageMode = mode) {
  const row = document.createElement("article");
  row.className = `message ${role}`;
  row.dataset.message = text;
  row.dataset.mode = messageMode;
  const avatar = role === "user" ? "S" : "⌘";
  const label = role === "user" ? "TOI" : "ATELIER IA";
  const filesHtml = files.length
    ? `<div class="message-files">${files.map((f) => f.previewUrl
        ? `<img src="${escapeHtml(f.previewUrl)}" alt="${escapeHtml(f.name)}" />`
        : `<span>📎 ${escapeHtml(f.name)}</span>`).join("")}</div>`
    : "";
  row.innerHTML = `<div class="avatar">${avatar}</div><div class="message-body"><div class="message-header"><div class="message-label">${label}</div>${role === "user" ? '<div class="message-actions"></div>' : ""}</div><div class="message-content">${formatText(text)}</div>${filesHtml}</div>`;
  if (role === "user") {
    const actions = row.querySelector(".message-actions");
    const copyButton = document.createElement("button");
    copyButton.type = "button";
    copyButton.className = "message-action";
    copyButton.dataset.action = "copy";
    copyButton.textContent = "Copier";
    copyButton.title = "Copier la question";
    copyButton.setAttribute("aria-label", "Copier la question");
    copyButton.disabled = !text;
    copyButton.addEventListener("click", async () => {
      try {
        await copyToClipboard(text);
        copyButton.textContent = "Copié";
        setTimeout(() => { copyButton.textContent = "Copier"; }, 1500);
      } catch (error) {
        showNotice(error.message || "Impossible de copier la question dans le presse-papiers.");
      }
    });

    const refreshButton = document.createElement("button");
    refreshButton.type = "button";
    refreshButton.className = "message-action";
    refreshButton.dataset.action = "regenerate";
    refreshButton.textContent = "↻";
    refreshButton.title = files.length
      ? "La régénération n’est pas disponible pour les questions avec fichier joint."
      : "Régénérer la réponse";
    refreshButton.setAttribute("aria-label", "Régénérer la réponse");
    refreshButton.disabled = !text || files.length > 0;
    refreshButton.addEventListener("click", () => regenerateMessage(row));
    actions.append(copyButton, refreshButton);
  }
  conversation.append(row);
  conversation.scrollTop = conversation.scrollHeight;
  welcome.classList.add("hidden");
  conversation.classList.remove("hidden");
  if (save) {
    history.push({
      role,
      text,
      files: files.map((f) => ({ name: f.name })),
      ...(role === "user" ? { mode: messageMode } : {}),
    });
    history = history.slice(-80);
    persistCurrentConversation(role);
  }
}
function renderHistory() {
  history.forEach((item) => addMessage(item.role, item.text, false, item.files || [], item.mode || "assistant"));
  if (history.length) {
    welcome.classList.add("hidden");
    conversation.classList.remove("hidden");
  }
}
function renderConversationList() {
  const list = $("#conversationList");
  const empty = $("#historyEmpty");
  const archived = historyFilter === "archived";
  const visible = conversations
    .filter((item) => Boolean(item.archived) === archived)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  list.replaceChildren();
  empty.classList.toggle("hidden", visible.length > 0);
  empty.textContent = archived ? "Aucune conversation archivée." : "Aucune conversation enregistrée.";
  visible.forEach((item) => {
    const row = document.createElement("article");
    row.className = "history-item";
    const open = document.createElement("button");
    open.type = "button";
    open.className = "history-open";
    const title = document.createElement("strong");
    title.textContent = item.title || "Nouvelle conversation";
    const details = document.createElement("small");
    details.textContent = new Date(item.updatedAt).toLocaleString("fr-FR");
    open.append(title, details);
    open.addEventListener("click", () => openConversation(item.id));

    const action = document.createElement("button");
    action.type = "button";
    action.className = "history-action";
    action.textContent = archived ? "Restaurer" : "Archiver";
    action.setAttribute("aria-label", `${archived ? "Restaurer" : "Archiver"} « ${item.title || "Nouvelle conversation"} »`);
    action.addEventListener("click", () => toggleArchived(item.id));
    row.append(open, action);
    list.append(row);
  });
}
function openConversation(id) {
  if (locked) {
    showNotice("Attends la fin de la réponse avant de changer de conversation.");
    return;
  }
  const item = conversations.find((entry) => entry.id === id);
  if (!item) return;
  sessionId = item.id;
  history = item.messages.slice();
  localStorage.setItem(key("session"), sessionId);
  localStorage.setItem(key("history"), JSON.stringify(history));
  conversation.replaceChildren();
  renderHistory();
  const lastQuestion = [...history].reverse().find((entry) => entry.role === "user");
  setMode(lastQuestion?.mode || "assistant");
  setSidebarOpen(false);
  approvalBox.classList.add("hidden");
  hideNotice();
}
function toggleArchived(id) {
  if (locked) {
    showNotice("Attends la fin de la réponse avant de modifier l’historique.");
    return;
  }
  const item = conversations.find((entry) => entry.id === id);
  if (!item) return;
  if (!item.archived && item.id === sessionId && pending.length
    && !confirm("Archiver cette conversation et abandonner ses pièces jointes non envoyées ?")) return;
  item.archived = !item.archived;
  localStorage.setItem(key("conversations"), JSON.stringify(conversations));
  if (item.archived && item.id === sessionId) startNewConversation();
  renderConversationList();
}
function startNewConversation() {
  if (locked) return;
  sessionId = newSessionId();
  history = [];
  mode = "assistant";
  localStorage.setItem(key("history"), "[]");
  localStorage.setItem(key("session"), sessionId);
  setMode(mode);
  conversation.replaceChildren();
  conversation.classList.add("hidden");
  welcome.classList.remove("hidden");
  approvalBox.classList.add("hidden");
  hideNotice();
  pending = [];
  renderPending();
  setSidebarOpen(false);
}
function showHome() {
  if (locked) return;
  welcome.classList.remove("hidden");
  conversation.classList.add("hidden");
  approvalBox.classList.add("hidden");
  hideNotice();
  setSidebarOpen(false);
}
function setHistoryFilter(filter) {
  historyFilter = filter;
  document.querySelectorAll(".history-tab").forEach((button) => {
    button.classList.toggle("active", button.dataset.historyFilter === filter);
    button.setAttribute("aria-selected", String(button.dataset.historyFilter === filter));
  });
  renderConversationList();
}
async function copyToClipboard(text) {
  let clipboardError;
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch (error) {
      clipboardError = error;
    }
  }
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.position = "fixed";
  field.style.opacity = "0";
  document.body.append(field);
  let copied;
  try {
    field.select();
    copied = document.execCommand("copy");
  } finally {
    field.remove();
  }
  if (!copied) throw clipboardError || new Error("Le navigateur n’a pas autorisé la copie.");
}
function setMode(next) {
  mode = next;
  modes.forEach((button) => button.classList.toggle("active", button.dataset.mode === mode));
}
async function request(path, payload) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-app-token": token },
    body: JSON.stringify(payload),
  });
  const data = await response.json();
  if (response.status === 401) {
    sessionStorage.removeItem(key("token")); token = "";
    showNotice("Accès refusé par le serveur.");
    throw new Error("Accès refusé par le serveur.");
  }
  if (!response.ok) throw new Error(data.error || "La requête a échoué.");
  return data;
}
function showTyping() {
  const row = document.createElement("article");
  row.id = "typing";
  row.className = "message";
  row.innerHTML = '<div class="avatar">⌘</div><div class="message-body"><div class="message-label">ATELIER IA</div><div class="typing"><i></i><i></i><i></i></div></div>';
  conversation.append(row);
  conversation.classList.remove("hidden");
  welcome.classList.add("hidden");
  row.scrollIntoView({ block: "nearest" });
}
function finishTyping() { $("#typing")?.remove(); }
function showApproval(data) {
  const preview = data.preview
    ? `<pre>${escapeHtml(data.preview)}</pre>`
    : "";
  approvalBox.innerHTML = `<strong>Action à autoriser</strong><p>${escapeHtml(data.label)}<br />Vérifie l’aperçu avant de répondre.</p>${preview}<div class="approval-actions"><button class="approve" id="approveAction">Autoriser</button><button id="denyAction">Refuser</button></div>`;
  approvalBox.classList.remove("hidden");
  $("#approveAction").addEventListener("click", () => decide(data.approvalId, true));
  $("#denyAction").addEventListener("click", () => decide(data.approvalId, false));
}
function handleResult(result) {
  // Étapes d'exécution de l'agent (outils, plug-ins) : voir panels.js.
  if (Array.isArray(result.steps) && result.steps.length) window.showAgentSteps?.(result.steps);
  if (result.type === "approval") showApproval(result);
  else {
    setAutoControlActive(false);
    if (result.type === "error") showNotice(result.error);
    else if (result.text) addMessage("assistant", result.text);
  }
}
async function regenerateMessage(row) {
  if (locked || autoControlActive) return;
  const text = row.dataset.message || "";
  if (!text.trim() || row.querySelector(".message-files")) return;
  locked = true;
  sendButton.disabled = true;
  const controlMode = computerModeSelect.value;
  const controlRunId = controlMode === "auto" ? newSessionId() : "";
  if (controlRunId) setAutoControlActive(true, controlRunId);
  document.querySelectorAll(".message-action").forEach((button) => { button.disabled = true; });
  hideNotice();
  showTyping();
  try {
    const result = await request("/api/chat", {
      sessionId,
      message: text,
      mode: row.dataset.mode || "assistant",
      controlMode,
      controlRunId,
      attachments: [],
    });
    finishTyping();
    handleResult(result);
  } catch (error) {
    finishTyping();
    if (autoControlActive) await stopAutoControl();
    showNotice(error.message);
  } finally {
    locked = false;
    sendButton.disabled = autoControlActive;
    document.querySelectorAll(".message-action").forEach((button) => {
      const message = button.closest(".message");
      button.disabled = !message?.dataset.message?.trim()
        || (button.dataset.action === "regenerate" && Boolean(message.querySelector(".message-files")));
    });
  }
}
async function decide(approvalId, approve) {
  approvalBox.classList.add("hidden");
  showTyping();
  try {
    const result = await request("/api/approval", { approvalId, approve });
    finishTyping();
    handleResult(result);
  } catch (error) {
    finishTyping();
    showNotice(error.message);
  }
}
async function sendMessage(text) {
  const files = pending.slice();
  if (locked || autoControlActive || (!text.trim() && files.length === 0)) {
    if (autoControlActive) showNotice("Arrête le contrôle automatique avant d’envoyer un autre message.");
    return;
  }
  locked = true; sendButton.disabled = true; hideNotice();
  const controlMode = computerModeSelect.value;
  const controlRunId = controlMode === "auto" ? newSessionId() : "";
  if (controlRunId) setAutoControlActive(true, controlRunId);
  addMessage("user", text.trim(), true, files);
  pending = []; renderPending();
  showTyping();
  try {
    const result = await request("/api/chat", {
      sessionId, message: text.trim(), mode, controlMode, controlRunId,
      attachments: files.map(({ name, mimeType, data }) => ({ name, mimeType, data })),
    });
    finishTyping();
    handleResult(result);
  } catch (error) {
    finishTyping();
    if (autoControlActive) await stopAutoControl();
    showNotice(error.message);
  }
  finally {
    locked = false; sendButton.disabled = autoControlActive; input.focus();
  }
}

// --- Pièces jointes (bouton +, coller, glisser-déposer) -----------------
const MAX_FILES = 5;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 15 * 1024 * 1024;
let pending = []; // { id, name, mimeType, size, data (base64), previewUrl? }
const attachmentsBox = $("#attachments");
const attachButton = $("#attachButton");
const attachMenu = $("#attachMenu");

function formatSize(bytes) {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} Ko` : `${(bytes / 1024 / 1024).toFixed(1)} Mo`;
}
function guessMime(file) {
  if (file.type) return file.type;
  const ext = file.name.split(".").pop().toLowerCase();
  return { heic: "image/heic", heif: "image/heif", pdf: "application/pdf", md: "text/markdown" }[ext] || "text/plain";
}
function readAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",", 2)[1] || "");
    reader.onerror = () => reject(new Error(`Impossible de lire « ${file.name} ».`));
    reader.readAsDataURL(file);
  });
}
async function addFiles(fileList) {
  hideNotice();
  for (const file of [...fileList]) {
    const total = pending.reduce((sum, f) => sum + f.size, 0);
    if (pending.length >= MAX_FILES) { showNotice(`Maximum ${MAX_FILES} pièces jointes par message.`); break; }
    if (file.size > MAX_FILE_BYTES) { showNotice(`« ${file.name} » dépasse 10 Mo.`); continue; }
    if (total + file.size > MAX_TOTAL_BYTES) { showNotice("Les pièces jointes dépassent 15 Mo au total."); break; }
    try {
      const mimeType = guessMime(file);
      pending.push({
        // Pas de crypto.randomUUID : indisponible en HTTP sur le Wi-Fi.
        id: `${Date.now()}-${Math.random()}`, name: file.name || "image.png", mimeType, size: file.size,
        data: await readAsBase64(file),
        previewUrl: mimeType.startsWith("image/") ? URL.createObjectURL(file) : null,
      });
    } catch (error) { showNotice(error.message); }
  }
  renderPending();
}
function renderPending() {
  attachmentsBox.replaceChildren(...pending.map((f) => {
    const chip = document.createElement("div");
    chip.className = "chip";
    const ext = (f.name.split(".").pop() || "").slice(0, 4);
    chip.innerHTML = `${f.previewUrl ? `<img src="${escapeHtml(f.previewUrl)}" alt="" />` : `<span class="file-badge">${escapeHtml(ext)}</span>`}<span class="chip-text"><span>${escapeHtml(f.name)}</span><small>${formatSize(f.size)}</small></span><button type="button" class="chip-remove" aria-label="Retirer ${escapeHtml(f.name)}">×</button>`;
    chip.querySelector(".chip-remove").addEventListener("click", () => {
      pending = pending.filter((p) => p.id !== f.id);
      renderPending();
    });
    return chip;
  }));
  attachmentsBox.classList.toggle("hidden", pending.length === 0);
}
function toggleMenu(open = attachMenu.classList.contains("hidden")) {
  attachMenu.classList.toggle("hidden", !open);
  attachButton.setAttribute("aria-expanded", String(open));
  if (open) attachMenu.querySelector("button").focus();
}
attachButton.addEventListener("click", () => toggleMenu());
document.addEventListener("click", (event) => {
  if (!event.target.closest(".attach-wrap")) toggleMenu(false);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    toggleMenu(false);
    setSidebarOpen(false);
  }
});
const pickers = { images: $("#pickImages"), camera: $("#pickCamera"), files: $("#pickFiles") };
attachMenu.querySelectorAll("[data-pick]").forEach((button) => button.addEventListener("click", () => {
  toggleMenu(false);
  pickers[button.dataset.pick].click();
}));
Object.values(pickers).forEach((picker) => picker.addEventListener("change", async () => {
  await addFiles(picker.files);
  picker.value = "";
  input.focus();
}));
input.addEventListener("paste", (event) => {
  const files = [...(event.clipboardData?.files || [])];
  if (files.length) { event.preventDefault(); addFiles(files); }
});
form.addEventListener("dragover", (event) => { event.preventDefault(); form.classList.add("dragging"); });
form.addEventListener("dragleave", () => form.classList.remove("dragging"));
form.addEventListener("drop", (event) => {
  event.preventDefault(); form.classList.remove("dragging");
  if (event.dataTransfer?.files?.length) addFiles(event.dataTransfer.files);
});

form.addEventListener("submit", (event) => {
  event.preventDefault();
  if (autoControlActive) {
    showNotice("Arrête le contrôle automatique avant d’envoyer un autre message.");
    return;
  }
  const value = input.value;
  input.value = ""; input.style.height = "auto";
  sendMessage(value);
});
computerModeSelect.addEventListener("change", () => {
  localStorage.setItem(key("computer-mode"), computerModeSelect.value);
  if (computerModeSelect.value === "manual") stopAutoControl();
});
stopControlButton.addEventListener("click", stopAutoControl);
input.addEventListener("input", () => { input.style.height = "auto"; input.style.height = `${Math.min(input.scrollHeight, 140)}px`; });
input.addEventListener("keydown", (event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); form.requestSubmit(); } });
modes.forEach((button) => button.addEventListener("click", () => setMode(button.dataset.mode)));
document.querySelectorAll(".quick-card").forEach((button) => button.addEventListener("click", () => {
  setMode(button.dataset.mode);
  sendMessage(button.dataset.prompt);
}));
$("#newChat").addEventListener("click", () => {
  if (locked) return;
  if ((!history.length && !pending.length) || confirm("Commencer une nouvelle conversation ?")) {
    startNewConversation();
  }
});
$("#homeButton").addEventListener("click", showHome);
$("#sidebarToggle").addEventListener("click", () => {
  setSidebarOpen(!appLayout.classList.contains("sidebar-open"));
});
$("#sidebarBackdrop").addEventListener("click", () => setSidebarOpen(false));
$("#accountLoginButton").addEventListener("click", () => {
  accountMenu.open = false;
  setSidebarOpen(false);
  gate.classList.remove("hidden");
});
document.querySelectorAll(".history-tab").forEach((button) => {
  button.addEventListener("click", () => setHistoryFilter(button.dataset.historyFilter));
});
// Code d'accès du serveur (affiché dans le terminal du PC) pour les autres appareils.
$("#pinForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  const code = $("#pinInput").value.trim();
  if (!code) return;
  try {
    const response = await fetch("/api/auth", { method: "POST", headers: { "content-type": "application/json", "x-app-token": code }, body: "{}" });
    const data = await response.json().catch(() => ({}));
    if (response.status === 429) throw new Error(data.error || "Trop d’essais. Réessaie dans 15 minutes.");
    if (!response.ok) throw new Error("Code incorrect. Le code est affiché dans le terminal du serveur, sur le PC.");
    token = code;
    sessionStorage.setItem(key("token"), token);
    gate.classList.add("hidden");
    $("#accountSummaryStatus").textContent = "Connecté par code";
    $("#accountStatus").textContent = "Cet appareil est connecté avec le code du serveur.";
    $("#accountLoginButton").classList.add("hidden");
    if (!data.configured) showNotice("Ajoute GEMINI_API_KEY dans le fichier .env pour activer le modèle IA.");
  } catch (error) { showAuthMessage(error.message); }
});
$("#pinInput").addEventListener("input", () => { showAuthMessage(""); });
$("#gateClose").addEventListener("click", () => gate.classList.add("hidden"));

function showAuthMessage(message, success = false) {
  const error = $("#authError");
  error.textContent = message;
  error.classList.toggle("auth-error-success", success);
  error.classList.toggle("auth-error-failure", !success);
}
function showAuthForm(formId) {
  document.querySelectorAll(".auth-form").forEach((authForm) => authForm.classList.add("hidden"));
  if (formId) $(`#${formId}`).classList.remove("hidden");
  showAuthMessage("");
}
async function submitAuthRequest(path, payload) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "La demande a échoué.");
  return data;
}
async function authenticateWithEmail(event) {
  event.preventDefault();
  const formId = event.currentTarget.id;
  const email = formId === "emailLoginForm" ? $("#loginEmail").value : $("#signupEmail").value;
  const password = formId === "emailLoginForm" ? $("#loginPassword").value : $("#signupPassword").value;
  const path = formId === "emailLoginForm" ? "/api/login" : "/api/register";
  try {
    const data = await submitAuthRequest(path, { email, password });
    if (formId === "emailSignupForm") {
      showAuthMessage(data.message, true);
      return;
    }
    sessionStorage.removeItem(key("token"));
    token = "";
    setAccountState(true);
    accountMenu.open = false;
    gate.classList.add("hidden");
    if (!data.configured) showNotice("Ajoute GEMINI_API_KEY dans le fichier .env pour activer le modèle IA.");
    finishNativeLoginIfNeeded();
  } catch (error) {
    showAuthMessage(error.message);
  }
}
$("#emailLoginForm").addEventListener("submit", authenticateWithEmail);
$("#emailSignupForm").addEventListener("submit", authenticateWithEmail);
$("#showSignup").addEventListener("click", () => {
  if (!emailAuthEnabled) {
    showAuthMessage("Configure SMTP dans .env pour activer l’inscription par e-mail.");
    return;
  }
  showAuthForm("emailSignupForm");
});
$("#showForgot").addEventListener("click", () => showAuthForm("forgotPasswordForm"));
document.querySelectorAll(".backToLogin").forEach((button) => {
  button.addEventListener("click", () => showAuthForm("emailLoginForm"));
});
$("#forgotPasswordForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const data = await submitAuthRequest("/api/password/forgot", {
      email: $("#forgotEmail").value,
    });
    showAuthMessage(data.message, true);
  } catch (error) {
    showAuthMessage(error.message);
  }
});
let resetToken = "";
$("#resetPasswordForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const data = await submitAuthRequest("/api/password/reset", {
      token: resetToken,
      password: $("#resetPassword").value,
    });
    resetToken = "";
    window.history.replaceState(null, "", location.pathname);
    showAuthForm("emailLoginForm");
    showAuthMessage(data.message, true);
  } catch (error) {
    showAuthMessage(error.message);
  }
});
document.querySelectorAll("[data-password-toggle]").forEach((button) => {
  button.addEventListener("click", () => {
    const inputElement = $(`#${button.dataset.passwordToggle}`);
    const visible = inputElement.type === "password";
    inputElement.type = visible ? "text" : "password";
    button.setAttribute("aria-label", visible ? "Masquer le mot de passe" : "Afficher le mot de passe");
    button.title = visible ? "Masquer le mot de passe" : "Afficher le mot de passe";
  });
});
$("#logoutButton").addEventListener("click", async () => {
  try {
    const response = await fetch("/api/logout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    if (!response.ok) throw new Error("La déconnexion a échoué.");
    sessionStorage.removeItem(key("token"));
    token = "";
    location.reload();
  } catch (error) {
    showNotice(error.message);
  }
});

const lastQuestion = [...history].reverse().find((item) => item.role === "user");
setMode(lastQuestion?.mode || "assistant");
renderHistory();
renderConversationList();
let emailAuthEnabled = false;
let nativeTicketPending = false;
const authErrors = {
  state: "La connexion a expiré ou n’est pas valide. Réessaie.",
  notAllowed: "Cette adresse n’est pas autorisée à accéder à l’application.",
  provider: "La connexion au fournisseur a échoué. Réessaie.",
  unavailable: "Ce fournisseur de connexion n’est pas configuré.",
  verification: "Le lien de vérification est invalide ou a expiré.",
  redirect: "Le retour vers l’application native est invalide.",
};
const query = new URLSearchParams(location.search);
const nativeRedirectUri = query.get("native") === "1" ? query.get("redirect_uri") || "" : "";
async function finishNativeLoginIfNeeded() {
  if (!nativeRedirectUri || nativeTicketPending) return;
  if (nativeRedirectUri !== "atelieria://oauth") {
    showAuthMessage(authErrors.redirect);
    return;
  }
  nativeTicketPending = true;
  try {
    const data = await submitAuthRequest("/api/auth/native/ticket", {
      redirectUri: nativeRedirectUri,
    });
    location.assign(data.redirectUrl);
  } catch (error) {
    nativeTicketPending = false;
    showAuthMessage(error.message);
  }
}
if (query.has("reset")) {
  resetToken = query.get("reset") || "";
  showAuthForm("resetPasswordForm");
  gate.classList.remove("hidden");
  window.history.replaceState(null, "", location.pathname);
} else if (query.has("authError")) {
  showAuthMessage(authErrors[query.get("authError")] || "La connexion a échoué.");
  gate.classList.remove("hidden");
  window.history.replaceState(null, "", location.pathname);
} else if (query.has("verified")) {
  showAuthMessage("Adresse vérifiée. Tu peux te connecter.", true);
  gate.classList.remove("hidden");
  window.history.replaceState(null, "", location.pathname);
}
fetch("/api/status", {
  headers: token ? { "x-app-token": token } : {},
}).then((response) => response.json()).then((status) => {
  if (!status.configured) showNotice("Ajoute GEMINI_API_KEY dans le fichier .env pour activer le modèle IA.");
  emailAuthEnabled = status.emailAuthEnabled;
  const enabledProviders = status.oauthProviders || [];
  document.querySelectorAll("[data-provider]").forEach((link) => {
    link.classList.toggle("hidden", !enabledProviders.includes(link.dataset.provider));
    if (nativeRedirectUri && enabledProviders.includes(link.dataset.provider)) {
      link.href = `${link.pathname}?flow=native&redirect_uri=${encodeURIComponent(nativeRedirectUri)}`;
    }
  });
  const hasProviders = enabledProviders.length > 0;
  const resetMode = query.has("reset");
  $("#oauthOptions").classList.toggle("hidden", !hasProviders || resetMode);
  $("#authDivider").classList.toggle("hidden", !hasProviders || !emailAuthEnabled || resetMode);
  $("#emailLoginForm").classList.toggle("hidden", !emailAuthEnabled || resetMode);
  // Sans comptes configurés (Google, GitHub, e-mail), l'accès se fait par le code du serveur.
  $("#pinForm").classList.toggle("hidden", status.authRequired || resetMode);
  $("#gateClose").classList.toggle("hidden", !status.authenticated);
  setAccountState(status.accountAuthenticated);
  if (status.authenticated && !status.authRequired) {
    $("#accountSummaryStatus").textContent = status.needsCode ? "Connecté par code" : "Connecté sur ce PC";
    $("#accountStatus").textContent = status.needsCode
      ? "Cet appareil est connecté avec le code du serveur."
      : "Sur ce PC, tu as accès à tout sans code ni compte.";
    $("#accountLoginButton").classList.add("hidden");
  }
  if (status.authenticated && nativeRedirectUri) finishNativeLoginIfNeeded();
  if (status.requiresLogin || query.has("reset") || query.has("authError") || query.has("verified")) {
    sessionStorage.removeItem(key("token"));
    token = "";
    gate.classList.remove("hidden");
  } else {
    gate.classList.add("hidden");
  }
}).catch(() => showNotice("Le serveur ne répond pas. Relance l’application sur ton ordinateur."));
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
