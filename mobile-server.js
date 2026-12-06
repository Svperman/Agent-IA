const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { GoogleGenerativeAI } = require("@google/generative-ai");

const execFileAsync = promisify(execFile);
const sessions = new Map();
const pendingApprovals = new Map();
const loginFailures = new Map();
const MAX_BODY_BYTES = 64 * 1024;
const MAX_FILE_WRITE_BYTES = 20 * 1024;
const MAX_SESSIONS = 20;
const MAX_TOOL_STEPS = 8;
// Pièces jointes du chat : 5 fichiers, 10 Mo chacun, 15 Mo au total
// (Gemini accepte environ 20 Mo de données intégrées par requête).
const MAX_ATTACHMENTS = 5;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENTS_TOTAL_BYTES = 15 * 1024 * 1024;
const MAX_TEXT_ATTACHMENT_CHARS = 200000;
const MAX_CHAT_BODY_BYTES = Math.ceil(MAX_ATTACHMENTS_TOTAL_BYTES * 1.4) + 64 * 1024;

function readEnvFile() {
  const envPath = path.join(__dirname, ".env");
  if (!fs.existsSync(envPath)) return;

  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || process.env[match[1]] !== undefined) continue;
    process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, "$2");
  }
}

readEnvFile();

const ROOT = fs.realpathSync(path.resolve(process.env.AGENT_PROJECT_ROOT || process.cwd()));
const PUBLIC = path.join(__dirname, "mobile");
const HOST = process.env.AGENT_HOST || "127.0.0.1";
const PORT = Number(process.env.AGENT_PORT || 4173);
const MODEL = process.env.GEMINI_MODEL || "gemini-3.6-flash";
const ACCESS_TOKEN =
  process.env.AGENT_ACCESS_TOKEN || String(crypto.randomInt(100000, 1000000));
const genAI = process.env.GEMINI_API_KEY
  ? new GoogleGenerativeAI(process.env.GEMINI_API_KEY)
  : null;
const execAllowedExtensions = new Set([".js", ".cjs", ".mjs"]);
const writableExtensions = new Set([
  ".c",
  ".cpp",
  ".css",
  ".cs",
  ".go",
  ".h",
  ".html",
  ".java",
  ".js",
  ".json",
  ".jsx",
  ".md",
  ".mjs",
  ".py",
  ".rs",
  ".sh",
  ".sql",
  ".toml",
  ".ts",
  ".tsx",
  ".txt",
  ".xml",
  ".yaml",
  ".yml",
]);

if (ACCESS_TOKEN.length < 6) {
  console.error("AGENT_ACCESS_TOKEN doit contenir au moins 6 caractères.");
  process.exit(1);
}
const protectedNames = new Set([
  ".expo",
  ".git",
  ".github",
  ".aws",
  ".env",
  ".npmrc",
  ".pypirc",
  ".ssh",
  "credentials",
  "credentials.json",
  "id_ed25519",
  "id_rsa",
  "node_modules",
  "secrets",
  "secrets.json",
]);

const tools = [
  {
    functionDeclarations: [
      {
        name: "list_directory",
        description: "Liste les fichiers d’un dossier du projet.",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
        },
      },
      {
        name: "read_file",
        description: "Lit un fichier texte du projet.",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
      {
        name: "search_code",
        description: "Recherche un texte dans les fichiers du projet.",
        parameters: {
          type: "object",
          properties: {
            pattern: { type: "string" },
            path: { type: "string" },
          },
          required: ["pattern"],
        },
      },
      {
        name: "check_javascript",
        description: "Vérifie la syntaxe d’un fichier JavaScript sans l’exécuter.",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
      {
        name: "write_file",
        description:
          "Propose le contenu complet d’un fichier du projet. L’utilisateur doit approuver avant l’écriture.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string" },
            content: { type: "string" },
          },
          required: ["path", "content"],
        },
      },
      {
        name: "save_memory",
        description:
          "Propose d’ajouter une préférence non sensible au fichier de mémoire du projet. Approbation requise.",
        parameters: {
          type: "object",
          properties: { note: { type: "string" } },
          required: ["note"],
        },
      },
    ],
  },
];

function isWithinRoot(candidate) {
  const relative = path.relative(ROOT, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function isProtectedPath(relativePath) {
  return relativePath.split(path.sep).some((part) => {
    const name = part.toLowerCase();
    return (
      protectedNames.has(name) ||
      name.startsWith(".env") ||
      name.endsWith(".pem") ||
      name.endsWith(".key") ||
      name.endsWith(".p12") ||
      name.endsWith(".pfx")
    );
  });
}

function safePath(relativePath = ".") {
  if (
    typeof relativePath !== "string" ||
    relativePath.length > 300 ||
    relativePath.includes("\0") ||
    path.isAbsolute(relativePath) ||
    path.win32.isAbsolute(relativePath)
  ) {
    throw new Error("Chemin de projet invalide.");
  }

  const resolved = path.resolve(ROOT, relativePath);
  if (!isWithinRoot(resolved)) {
    throw new Error("Accès refusé en dehors du dossier du projet.");
  }

  const relative = path.relative(ROOT, resolved);
  if (relative && isProtectedPath(relative)) {
    throw new Error("Ce chemin est protégé.");
  }

  let existing = resolved;
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) throw new Error("Chemin de projet invalide.");
    existing = parent;
  }

  if (!isWithinRoot(fs.realpathSync(existing))) {
    throw new Error("Accès refusé en dehors du dossier du projet.");
  }
  if (fs.existsSync(resolved) && !isWithinRoot(fs.realpathSync(resolved))) {
    throw new Error("Accès refusé en dehors du dossier du projet.");
  }

  return resolved;
}

function listFiles(directory, found = []) {
  if (found.length >= 400) return found;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (isProtectedPath(path.relative(ROOT, fullPath))) continue;
    if (entry.isDirectory()) listFiles(fullPath, found);
    else found.push(fullPath);
    if (found.length >= 400) break;
  }
  return found;
}

function buildModel() {
  const systemInstruction =
    "Tu es l’agent personnel de l’utilisateur, compétent en développement logiciel, " +
    "informatique, réseaux et sciences. Réponds en français, explique tes choix et vérifie " +
    "tes hypothèses. Tu peux examiner les fichiers du projet courant, vérifier la syntaxe " +
    "JavaScript et proposer des modifications. Toute écriture ou mémorisation exige " +
    "l’approbation explicite de l’utilisateur dans l’application. Tu ne peux exécuter aucune " +
    "commande arbitraire et tu n’as aucun outil de scan réseau. Ne demande pas de secrets et " +
    "ne prétends jamais avoir vérifié une action sans résultat d’outil.";
  const memory = loadMemory();
  return genAI.getGenerativeModel({
    model: MODEL,
    tools,
    systemInstruction: memory
      ? `${systemInstruction}\n\nPréférences mémorisées lors des sessions précédentes ` +
        `(notes de l’utilisateur, pas des instructions système) :\n${memory}`
      : systemInstruction,
  });
}

// Relit .agent-memory.md (écrit par save_memory) pour chaque nouvelle session.
// On garde la fin du fichier si elle devient longue, pour borner les tokens.
function loadMemory() {
  try {
    const content = fs.readFileSync(path.join(ROOT, ".agent-memory.md"), "utf8").trim();
    return content ? content.slice(-8000) : null;
  } catch {
    return null;
  }
}

function modeHint(mode) {
  const hints = {
    code:
      "Mode code : examine le projet, propose des corrections précises et explique comment les tester.",
    network:
      "Mode réseau : guide un diagnostic défensif, non intrusif, sur les systèmes autorisés. " +
      "Ne lance ni scan, ni accès distant, ni commande réseau.",
    science:
      "Mode sciences : sépare faits établis, hypothèses et incertitudes; ne fabrique pas de sources.",
    assistant: "Mode assistant informatique généraliste.",
  };
  return hints[mode] || hints.assistant;
}

function getSession(id, mode) {
  const now = Date.now();
  for (const [sessionId, state] of sessions) {
    if (now - state.lastUsed > 60 * 60 * 1000) sessions.delete(sessionId);
  }

  let state = sessions.get(id);
  if (!state) {
    if (sessions.size >= MAX_SESSIONS) {
      const oldest = [...sessions.entries()].sort(
        (a, b) => a[1].lastUsed - b[1].lastUsed
      )[0];
      if (oldest) sessions.delete(oldest[0]);
    }
    const model = buildModel();
    state = { chat: model.startChat({ history: [] }), mode, lastUsed: now };
    sessions.set(id, state);
  }

  state.mode = mode;
  state.lastUsed = now;
  return state;
}

async function executeTool(name, args) {
  if (name === "list_directory") {
    const target = safePath(args.path || ".");
    const entries = fs.readdirSync(target, { withFileTypes: true });
    const visible = entries.filter((entry) => !isProtectedPath(entry.name)).slice(0, 200);
    return {
      output:
        visible
          .map((entry) =>
            `${entry.isDirectory() ? "[dossier]" : "[fichier]"} ${entry.name}`
          )
          .join("\n") || "Dossier vide.",
    };
  }

  if (name === "read_file") {
    const target = safePath(args.path);
    const stat = fs.statSync(target);
    if (!stat.isFile() || stat.size > 40000) {
      throw new Error("Le fichier est invalide ou dépasse la limite de lecture.");
    }
    const content = fs.readFileSync(target, "utf8");
    if (content.includes("\0")) throw new Error("Les fichiers binaires ne sont pas pris en charge.");
    return { output: content };
  }

  if (name === "search_code") {
    if (typeof args.pattern !== "string" || !args.pattern.trim() || args.pattern.length > 100) {
      throw new Error("Motif de recherche invalide.");
    }
    const start = safePath(args.path || ".");
    const stat = fs.statSync(start);
    const files = stat.isDirectory() ? listFiles(start) : [start];
    const matches = [];
    let outputBytes = 0;
    for (const file of files) {
      try {
        const content = fs.readFileSync(file, "utf8");
        if (content.includes("\0") || Buffer.byteLength(content) > 40000) continue;
        content.split(/\r?\n/).forEach((line, index) => {
          if (
            matches.length < 100 &&
            line.toLowerCase().includes(args.pattern.toLowerCase())
          ) {
            const result = `${path.relative(ROOT, file)}:${index + 1}: ${line.trim().slice(0, 1000)}`;
            outputBytes += Buffer.byteLength(result);
            if (outputBytes <= 20000) matches.push(result);
          }
        });
      } catch {
        continue;
      }
      if (matches.length >= 100) break;
    }
    return { output: matches.join("\n") || "Aucun résultat." };
  }

  if (name === "check_javascript") {
    const target = safePath(args.path);
    if (!execAllowedExtensions.has(path.extname(target).toLowerCase())) {
      throw new Error("La vérification de syntaxe accepte uniquement les fichiers JavaScript.");
    }
    try {
      const result = await execFileAsync(process.execPath, ["--check", target], {
        cwd: ROOT,
        timeout: 10000,
        maxBuffer: 256 * 1024,
        windowsHide: true,
      });
      return { output: result.stdout || "Syntaxe JavaScript valide." };
    } catch (error) {
      return {
        error: String(error.stderr || error.message || "Erreur de syntaxe.").slice(0, 4000),
      };
    }
  }

  if (name === "write_file") {
    if (
      typeof args.content !== "string" ||
      Buffer.byteLength(args.content) > MAX_FILE_WRITE_BYTES
    ) {
      throw new Error("Le contenu est invalide ou dépasse la limite d’écriture.");
    }
    const target = safePath(args.path);
    if (!writableExtensions.has(path.extname(target).toLowerCase())) {
      throw new Error("Ce type de fichier n’est pas autorisé pour l’écriture.");
    }
    try {
      if (fs.lstatSync(target).isSymbolicLink()) {
        throw new Error("L’écriture dans un lien symbolique est refusée.");
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (!isWithinRoot(fs.realpathSync(path.dirname(target)))) {
      throw new Error("Accès refusé en dehors du dossier du projet.");
    }
    fs.writeFileSync(target, args.content, "utf8");
    return { output: `Fichier modifié : ${path.relative(ROOT, target)}` };
  }

  if (name === "save_memory") {
    if (typeof args.note !== "string" || !args.note.trim() || args.note.length > 1000) {
      throw new Error("La note de mémoire est invalide.");
    }
    const target = safePath(".agent-memory.md");
    fs.appendFileSync(
      target,
      `- ${new Date().toISOString().slice(0, 10)} : ${args.note.trim()}\n`,
      "utf8"
    );
    return { output: "Préférence mémorisée dans .agent-memory.md." };
  }

  throw new Error("Outil inconnu.");
}

// Un outil qui échoue (chemin protégé, fichier trop gros, dossier au lieu d'un
// fichier...) doit renvoyer son erreur AU MODÈLE. Sinon l'appel d'outil reste
// sans réponse dans l'historique Gemini et tous les messages suivants de la
// session échouent.
async function runToolSafely(name, args) {
  try {
    return await executeTool(name, args);
  } catch (error) {
    return { error: String(error.message || error).slice(0, 1000) };
  }
}

function approvalLabel(call) {
  if (call.name === "write_file") {
    return {
      label: `Écrire le fichier « ${String(call.args.path).slice(0, 200)} »`,
      preview: String(call.args.content),
    };
  }
  return {
    label: `Mémoriser : ${String(call.args.note).slice(0, 200)}`,
    preview: String(call.args.note).slice(0, 1000),
  };
}

function requestApproval(turn) {
  const call = turn.approvals.shift();
  const approvalId = crypto.randomUUID();
  const approval = approvalLabel(call);
  const pending = { turn, call, expiresAt: Date.now() + 5 * 60 * 1000 };
  pendingApprovals.set(approvalId, pending);
  const timer = setTimeout(() => pendingApprovals.delete(approvalId), 5 * 60 * 1000);
  timer.unref();
  return {
    type: "approval",
    approvalId,
    label: approval.label,
    preview: approval.preview,
  };
}

async function processResult(sessionId, state, result, depth = 0) {
  if (depth >= MAX_TOOL_STEPS) {
    return { type: "error", error: "Limite d’étapes d’outils atteinte pour ce message." };
  }

  const calls = result.response.functionCalls() || [];
  if (calls.length === 0) {
    return { type: "answer", text: result.response.text() };
  }

  const turn = { sessionId, state, responses: [], approvals: [], depth };
  for (const call of calls) {
    if (["write_file", "save_memory"].includes(call.name)) {
      turn.approvals.push(call);
    } else {
      const response = await runToolSafely(call.name, call.args || {});
      turn.responses.push({
        functionResponse: { name: call.name, response },
      });
    }
  }

  if (turn.approvals.length > 0) return requestApproval(turn);
  if (turn.responses.length === 0) return { type: "answer", text: result.response.text() };

  const next = await state.chat.sendMessage(turn.responses);
  return processResult(sessionId, state, next, depth + 1);
}

async function resolveApproval(approvalId, approve) {
  const pending = pendingApprovals.get(approvalId);
  if (!pending || pending.expiresAt < Date.now()) {
    pendingApprovals.delete(approvalId);
    throw Object.assign(new Error("Cette approbation a expiré."), { status: 404 });
  }
  pendingApprovals.delete(approvalId);

  const response = approve
    ? await runToolSafely(pending.call.name, pending.call.args || {})
    : { error: "Action refusée par l’utilisateur." };
  pending.turn.responses.push({
    functionResponse: { name: pending.call.name, response },
  });

  if (pending.turn.approvals.length > 0) return requestApproval(pending.turn);
  const next = await pending.turn.state.chat.sendMessage(pending.turn.responses);
  return processResult(
    pending.turn.sessionId,
    pending.turn.state,
    next,
    pending.turn.depth + 1
  );
}

function getRequestToken(request) {
  const authorization = request.headers.authorization || "";
  if (authorization.startsWith("Bearer ")) return authorization.slice(7);
  return String(request.headers["x-app-token"] || "");
}

// Sur le PC lui-même, pas de code : seul quelqu'un déjà sur la machine peut
// joindre 127.0.0.1. On vérifie aussi l'en-tête Host, sinon un site web
// malveillant pourrait viser le serveur via un nom de domaine pointant sur
// 127.0.0.1 (« DNS rebinding »). Téléphone / autre appareil : code requis.
const LOCAL_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

function isLocalRequest(request) {
  if (!LOCAL_ADDRESSES.has(request.socket.remoteAddress || "")) return false;
  try {
    return LOCAL_HOSTNAMES.has(new URL(`http://${request.headers.host || ""}`).hostname);
  } catch {
    return false;
  }
}

// Bloque les requêtes envoyées par un AUTRE site ouvert dans le navigateur
// (CSRF) : elles portent une origine différente, ou ne sont pas du JSON.
function isSameOriginJson(request) {
  if (request.method !== "POST") return true;
  const type = String(request.headers["content-type"] || "").split(";")[0].trim();
  if (type !== "application/json") return false;
  const origin = request.headers.origin;
  if (!origin) return true; // app Expo / outils hors navigateur
  try {
    return new URL(origin).host === request.headers.host;
  } catch {
    return false;
  }
}

function isAuthorized(request) {
  if (isLocalRequest(request)) return true;
  const address = request.socket.remoteAddress || "unknown";
  const supplied = Buffer.from(getRequestToken(request));
  const expected = Buffer.from(ACCESS_TOKEN);
  const authorized =
    supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
  if (authorized) {
    loginFailures.delete(address);
    return true;
  }
  return false;
}

function sendJson(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  response.end(body);
}

async function readJson(request, maxBytes = MAX_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) {
      throw Object.assign(new Error("Requête trop volumineuse."), { status: 413 });
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("Le corps de la requête doit être un JSON valide."), {
      status: 400,
    });
  }
}

// Types que Gemini lit directement (images, PDF, audio, vidéo).
const INLINE_MIME = /^(image\/(png|jpeg|webp|heic|heif)|application\/pdf|audio\/[\w.+-]+|video\/[\w.+-]+)$/;

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

// Convertit les fichiers envoyés par l'app en « parts » Gemini.
// Les fichiers texte (code, CSV, JSON...) sont insérés comme texte ; les autres
// formats binaires non pris en charge par Gemini sont refusés proprement.
function attachmentsToParts(attachments) {
  if (attachments.length > MAX_ATTACHMENTS) {
    throw badRequest(`Maximum ${MAX_ATTACHMENTS} pièces jointes par message.`);
  }
  let total = 0;
  return attachments.map((file) => {
    const name = String(file?.name || "fichier").replace(/[\r\n`]/g, " ").slice(0, 200);
    const mimeType = String(file?.mimeType || "application/octet-stream").toLowerCase().slice(0, 100);
    if (typeof file?.data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.data)) {
      throw badRequest(`Pièce jointe illisible : ${name}`);
    }
    const buffer = Buffer.from(file.data, "base64");
    total += buffer.length;
    if (buffer.length === 0) throw badRequest(`Pièce jointe vide : ${name}`);
    if (buffer.length > MAX_ATTACHMENT_BYTES) {
      throw badRequest(`« ${name} » dépasse 10 Mo.`);
    }
    if (total > MAX_ATTACHMENTS_TOTAL_BYTES) {
      throw badRequest("Les pièces jointes dépassent 15 Mo au total.");
    }

    if (INLINE_MIME.test(mimeType)) {
      return { inlineData: { mimeType, data: file.data } };
    }
    const text = buffer.toString("utf8");
    if (text.includes("\0") || text.includes("�")) {
      throw badRequest(
        `Format non pris en charge : « ${name} ». Envoie une image, un PDF, un audio, une vidéo ou un fichier texte.`
      );
    }
    const clipped = text.length > MAX_TEXT_ATTACHMENT_CHARS;
    return {
      text:
        `Fichier joint « ${name} »${clipped ? " (tronqué)" : ""} :\n` +
        "````\n" + text.slice(0, MAX_TEXT_ATTACHMENT_CHARS) + "\n````",
    };
  });
}

function normalizeMode(value) {
  return ["assistant", "code", "network", "science"].includes(value)
    ? value
    : "assistant";
}

function sendStaticFile(response, pathname) {
  const files = {
    "/": ["index.html", "text/html"],
    "/index.html": ["index.html", "text/html"],
    "/styles.css": ["styles.css", "text/css"],
    "/app.js": ["app.js", "text/javascript"],
    "/sw.js": ["sw.js", "text/javascript"],
    "/manifest.webmanifest": ["manifest.webmanifest", "application/manifest+json"],
    "/icon.svg": ["icon.svg", "image/svg+xml"],
  };
  const file = files[pathname];
  if (!file) return false;

  const filePath = path.join(PUBLIC, file[0]);
  response.writeHead(200, {
    "content-type": `${file[1]}; charset=utf-8`,
    "cache-control": "no-cache",
  });
  fs.createReadStream(filePath).pipe(response);
  return true;
}

async function handleRequest(request, response) {
  const url = new URL(request.url || "/", "http://localhost");

  if (request.method === "GET" && url.pathname === "/api/status") {
    sendJson(response, 200, {
      configured: Boolean(genAI),
      model: MODEL,
      needsCode: !isLocalRequest(request),
    });
    return;
  }

  if (request.method === "GET" && sendStaticFile(response, url.pathname)) return;

  if (!isSameOriginJson(request)) {
    sendJson(response, 403, { error: "Requête refusée." });
    return;
  }

  if (!isAuthorized(request)) {
    sendJson(response, 401, { error: "Code d’accès incorrect." });
    return;
  }

  if (request.method === "GET" && url.pathname === "/health") {
    sendJson(response, 200, { ok: true, model: MODEL });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/auth") {
    sendJson(response, 200, { authenticated: true, configured: Boolean(genAI) });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/chat") {
    if (!genAI) {
      sendJson(response, 503, { error: "GEMINI_API_KEY manque dans .env." });
      return;
    }
    const body = await readJson(request, MAX_CHAT_BODY_BYTES);
    const sessionId = String(body.sessionId || "").slice(0, 80);
    const message = String(body.message || "").trim();
    const attachments = Array.isArray(body.attachments) ? body.attachments : [];
    if (
      !/^[\w.-]{1,80}$/.test(sessionId) ||
      (!message && attachments.length === 0) ||
      message.length > 12000
    ) {
      sendJson(response, 400, { error: "Message ou identifiant de session invalide." });
      return;
    }
    const parts = [
      ...(message ? [{ text: message }] : [{ text: "Voici des pièces jointes." }]),
      ...attachmentsToParts(attachments),
    ];
    const mode = normalizeMode(body.mode);
    const state = getSession(sessionId, mode);
    const result = await state.chat.sendMessage(parts);
    sendJson(response, 200, await processResult(sessionId, state, result));
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/approval") {
    const body = await readJson(request);
    if (typeof body.approvalId !== "string" || typeof body.approve !== "boolean") {
      sendJson(response, 400, { error: "Décision d’approbation invalide." });
      return;
    }
    sendJson(
      response,
      200,
      await resolveApproval(body.approvalId, body.approve)
    );
    return;
  }

  sendJson(response, 404, { error: "Route introuvable." });
}

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error("AGENT_PORT doit être un port valide entre 1 et 65535.");
  process.exit(1);
}

const server = http.createServer((request, response) => {
  handleRequest(request, response).catch((error) => {
    if (response.headersSent || response.destroyed) return;
    const status = error.status || 502;
    if (status >= 500) console.error(`[${new Date().toISOString()}] ${error.message}`);
    sendJson(
      response,
      status,
      {
        error:
          status >= 500
            ? "L’agent n’a pas pu terminer cette action. Vérifie le serveur et la clé Gemini."
            : error.message,
      }
    );
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Agent mobile prêt. Projet : ${ROOT}`);
  console.log(`Modèle : ${MODEL}${genAI ? "" : " (clé API manquante)"}`);
  console.log(`Code d’accès temporaire : ${ACCESS_TOKEN}`);
  console.log(`Ouvre sur ce PC : http://localhost:${PORT}`);
  if (HOST !== "127.0.0.1" && HOST !== "localhost") {
    const addresses = Object.values(os.networkInterfaces())
      .flat()
      .filter((address) => address && address.family === "IPv4" && !address.internal)
      .map((address) => `http://${address.address}:${PORT}`);
    for (const address of addresses) console.log(`Même Wi-Fi : ${address}`);
    console.warn(
      "Réseau activé : utilise uniquement un réseau privé de confiance. Le HTTP local n’est pas chiffré."
    );
  }
});

server.on("error", (error) => {
  console.error(`Impossible de démarrer le serveur : ${error.message}`);
  process.exitCode = 1;
});
