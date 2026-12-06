const $ = (selector) => document.querySelector(selector);
const conversation = $("#conversation");
const welcome = $("#welcome");
const form = $("#composer");
const input = $("#message");
const sendButton = $("#send");
const gate = $("#pinGate");
const approvalBox = $("#approval");
const notice = $("#notice");
const modes = [...document.querySelectorAll(".mode")];
let mode = "assistant";
let locked = false;
const key = (name) => `atelier:${name}`;
const newSessionId = () => `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
let token = sessionStorage.getItem(key("token")) || "";
let sessionId = localStorage.getItem(key("session")) || newSessionId();
let history = JSON.parse(localStorage.getItem(key("history")) || "[]");
localStorage.setItem(key("session"), sessionId);

function showNotice(message) {
  notice.textContent = message;
  notice.classList.remove("hidden");
}
function hideNotice() { notice.classList.add("hidden"); }
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
function formatText(text) {
  const chunks = String(text).split(/```([\w+-]*)\n([\s\S]*?)```/g);
  let html = "";
  for (let i = 0; i < chunks.length; i++) {
    if (i % 3 === 0) html += escapeHtml(chunks[i]).replace(/`([^`]+)`/g, "<code>$1</code>");
    else if (i % 3 === 2) html += `<pre><code>${escapeHtml(chunks[i])}</code></pre>`;
  }
  return html;
}
function addMessage(role, text, save = true) {
  const row = document.createElement("article");
  row.className = `message ${role}`;
  const avatar = role === "user" ? "S" : "⌘";
  const label = role === "user" ? "TOI" : "ATELIER IA";
  row.innerHTML = `<div class="avatar">${avatar}</div><div class="message-body"><div class="message-label">${label}</div><div class="message-content">${formatText(text)}</div></div>`;
  conversation.append(row);
  conversation.scrollTop = conversation.scrollHeight;
  welcome.classList.add("hidden");
  conversation.classList.remove("hidden");
  if (save) {
    history.push({ role, text });
    history = history.slice(-80);
    localStorage.setItem(key("history"), JSON.stringify(history));
  }
}
function renderHistory() {
  history.forEach((item) => addMessage(item.role, item.text, false));
  if (history.length) {
    welcome.classList.add("hidden");
    conversation.classList.remove("hidden");
  }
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
    sessionStorage.removeItem(key("token")); token = ""; gate.classList.remove("hidden");
    throw new Error("Code d’accès refusé. Essaie à nouveau.");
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
  if (result.type === "approval") showApproval(result);
  else if (result.type === "error") showNotice(result.error);
  else if (result.text) addMessage("assistant", result.text);
}
async function decide(approvalId, approve) {
  approvalBox.classList.add("hidden");
  showTyping();
  try {
    const result = await request("/api/approval", { approvalId, approve });
    finishTyping();
    handleResult(result);
  } catch (error) { finishTyping(); showNotice(error.message); }
}
async function sendMessage(text) {
  if (locked || !text.trim()) return;
  locked = true; sendButton.disabled = true; hideNotice();
  addMessage("user", text.trim());
  showTyping();
  try {
    const result = await request("/api/chat", { sessionId, message: text.trim(), mode });
    finishTyping();
    handleResult(result);
  } catch (error) { finishTyping(); showNotice(error.message); }
  finally { locked = false; sendButton.disabled = false; input.focus(); }
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const value = input.value;
  input.value = ""; input.style.height = "auto";
  sendMessage(value);
});
input.addEventListener("input", () => { input.style.height = "auto"; input.style.height = `${Math.min(input.scrollHeight, 140)}px`; });
input.addEventListener("keydown", (event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); form.requestSubmit(); } });
modes.forEach((button) => button.addEventListener("click", () => setMode(button.dataset.mode)));
document.querySelectorAll(".quick-card").forEach((button) => button.addEventListener("click", () => {
  setMode(button.dataset.mode);
  sendMessage(button.dataset.prompt);
}));
$("#newChat").addEventListener("click", () => {
  if (!history.length || confirm("Commencer une nouvelle conversation ?")) {
    history = []; sessionId = newSessionId();
    localStorage.setItem(key("history"), "[]"); localStorage.setItem(key("session"), sessionId);
    conversation.replaceChildren(); conversation.classList.add("hidden"); welcome.classList.remove("hidden"); approvalBox.classList.add("hidden"); hideNotice();
  }
});
$("#pinForm").addEventListener("submit", async (event) => {
  event.preventDefault();
  token = $("#pinInput").value.trim();
  try {
    const response = await fetch("/api/auth", { method: "POST", headers: { "content-type": "application/json", "x-app-token": token }, body: "{}" });
    const data = await response.json();
    if (!response.ok) throw new Error(response.status === 429
      ? "Trop de codes incorrects. Réessaie dans 15 minutes."
      : "Code incorrect. Le code est affiché dans le terminal du serveur.");
    sessionStorage.setItem(key("token"), token); gate.classList.add("hidden");
    if (!data.configured) showNotice("Ajoute GEMINI_API_KEY dans le fichier .env pour activer le modèle IA.");
  } catch (error) { $("#pinError").textContent = error.message; }
});
$("#pinInput").addEventListener("input", () => { $("#pinError").textContent = ""; });

renderHistory();
fetch("/api/status").then((response) => response.json()).then((status) => {
  if (!status.configured) showNotice("Ajoute GEMINI_API_KEY dans le fichier .env pour activer le modèle IA.");
}).catch(() => showNotice("Le serveur ne répond pas. Relance l’application sur ton ordinateur."));
if (!token) gate.classList.remove("hidden");
else $("#pinInput").value = token;
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
