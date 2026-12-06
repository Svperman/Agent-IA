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
// files : [{ name, previewUrl? }] — seules les vignettes de la session en cours
// sont affichées ; l'historique sauvegardé ne garde que les noms.
function addMessage(role, text, save = true, files = []) {
  const row = document.createElement("article");
  row.className = `message ${role}`;
  const avatar = role === "user" ? "S" : "⌘";
  const label = role === "user" ? "TOI" : "ATELIER IA";
  const filesHtml = files.length
    ? `<div class="message-files">${files.map((f) => f.previewUrl
        ? `<img src="${escapeHtml(f.previewUrl)}" alt="${escapeHtml(f.name)}" />`
        : `<span>📎 ${escapeHtml(f.name)}</span>`).join("")}</div>`
    : "";
  row.innerHTML = `<div class="avatar">${avatar}</div><div class="message-body"><div class="message-label">${label}</div><div class="message-content">${formatText(text)}</div>${filesHtml}</div>`;
  conversation.append(row);
  conversation.scrollTop = conversation.scrollHeight;
  welcome.classList.add("hidden");
  conversation.classList.remove("hidden");
  if (save) {
    history.push({ role, text, files: files.map((f) => ({ name: f.name })) });
    history = history.slice(-80);
    localStorage.setItem(key("history"), JSON.stringify(history));
  }
}
function renderHistory() {
  history.forEach((item) => addMessage(item.role, item.text, false, item.files || []));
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
  const files = pending.slice();
  if (locked || (!text.trim() && files.length === 0)) return;
  locked = true; sendButton.disabled = true; hideNotice();
  addMessage("user", text.trim(), true, files);
  pending = []; renderPending();
  showTyping();
  try {
    const result = await request("/api/chat", {
      sessionId, message: text.trim(), mode,
      attachments: files.map(({ name, mimeType, data }) => ({ name, mimeType, data })),
    });
    finishTyping();
    handleResult(result);
  } catch (error) { finishTyping(); showNotice(error.message); }
  finally { locked = false; sendButton.disabled = false; input.focus(); }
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
document.addEventListener("keydown", (event) => { if (event.key === "Escape") toggleMenu(false); });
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
    if (!response.ok) throw new Error("Code incorrect. Le code est affiché dans le terminal du serveur.");
    sessionStorage.setItem(key("token"), token); gate.classList.add("hidden");
    if (!data.configured) showNotice("Ajoute GEMINI_API_KEY dans le fichier .env pour activer le modèle IA.");
  } catch (error) { $("#pinError").textContent = error.message; }
});
$("#pinInput").addEventListener("input", () => { $("#pinError").textContent = ""; });

renderHistory();
// Sur le PC, le serveur n'exige pas de code : l'écran d'accès n'apparaît
// que depuis un autre appareil (téléphone sur le Wi-Fi).
fetch("/api/status").then((response) => response.json()).then((status) => {
  if (!status.configured) showNotice("Ajoute GEMINI_API_KEY dans le fichier .env pour activer le modèle IA.");
  if (status.needsCode && !token) gate.classList.remove("hidden");
}).catch(() => showNotice("Le serveur ne répond pas. Relance l’application sur ton ordinateur."));
if (token) $("#pinInput").value = token;
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
