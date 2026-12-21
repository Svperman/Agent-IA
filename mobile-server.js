const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { GoogleGenerativeAI } = require("@google/generative-ai");
const nodemailer = require("nodemailer");
const { createWorkspace } = require("./workspace");
const { runShell } = require("./plugins/terminal");

const execFileAsync = promisify(execFile);
const scryptAsync = promisify(crypto.scrypt);
const sessions = new Map();
const pendingApprovals = new Map();
const activeAutoControlSessions = new Map();
const cancelledAutoControlRuns = new Map();
const loginFailures = new Map();
const emailRequestLimits = new Map();
const oauthSessions = new Map();
const pendingOAuthStates = new Map();
const nativeAuthTickets = new Map();
const nativeAuthTokens = new Map();
const MAX_BODY_BYTES = 64 * 1024;
const MAX_FILE_WRITE_BYTES = 20 * 1024;
const MAX_SESSIONS = 20;
const MAX_TOOL_STEPS = 8;
const MAX_AUTO_CONTROL_STEPS = 24;
const AUTO_CONTROL_TTL_MS = 5 * 60 * 1000;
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

function createNativeAuthTicket(email, provider) {
  const ticket = crypto.randomBytes(32).toString("hex");
  nativeAuthTickets.set(ticket, {
    email,
    provider,
    expiresAt: Date.now() + NATIVE_TICKET_TTL_MS,
  });
  return ticket;
}

function createNativeAuthToken(email, provider) {
  const token = crypto.randomBytes(32).toString("hex");
  nativeAuthTokens.set(token, {
    email,
    provider,
    expiresAt: Date.now() + OAUTH_SESSION_TTL_MS,
  });
  return token;
}

readEnvFile();

const ROOT = fs.realpathSync(path.resolve(process.env.AGENT_PROJECT_ROOT || process.cwd()));
const PUBLIC = path.join(__dirname, "mobile");
const HOST = process.env.AGENT_HOST || "127.0.0.1";
const PORT = Number(process.env.AGENT_PORT || 4173);
const MODEL = process.env.GEMINI_MODEL || "gemini-3.6-flash";
// Modèles essayés dans l'ordre quand le précédent a épuisé son quota gratuit
// ou est surchargé. Chaque modèle a son propre quota journalier.
const MODELS = [...new Set([
  MODEL,
  ...(process.env.GEMINI_FALLBACK_MODELS ||
    "gemini-3.8-flash,gemini-3.7-flash,gemini-3-flash-preview,gemini-flash-latest,gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-flash-lite-latest")
    .split(",").map((name) => name.trim()).filter(Boolean),
])];
// Modèle -> date (ms) jusqu'à laquelle il est mis de côté (quota épuisé ou surcharge).
const modelCooldowns = new Map();
// Code d'accès des appareils distants. Sans AGENT_ACCESS_TOKEN, il est créé une
// fois puis gardé dans .agent-access-code (ignoré par git) : il ne change plus à
// chaque redémarrage du serveur. Supprime ce fichier pour en générer un nouveau.
function loadAccessCode() {
  if (process.env.AGENT_ACCESS_TOKEN) return process.env.AGENT_ACCESS_TOKEN;
  const file = path.join(__dirname, ".agent-access-code");
  try {
    const saved = fs.readFileSync(file, "utf8").trim();
    if (/^\d{6,}$/.test(saved)) return saved;
  } catch {}
  const code = String(crypto.randomInt(100000, 1000000));
  try {
    fs.writeFileSync(file, `${code}\n`, { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    console.error(`Code d’accès non enregistré (${error.message}) : il changera au prochain démarrage.`);
  }
  return code;
}
const ACCESS_TOKEN = loadAccessCode();
const genAI = process.env.GEMINI_API_KEY
  ? new GoogleGenerativeAI(process.env.GEMINI_API_KEY)
  : null;
const oauthCredentials = {
  google: {
    clientId: process.env.GOOGLE_CLIENT_ID || "",
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
  },
  github: {
    clientId: process.env.GITHUB_CLIENT_ID || "",
    clientSecret: process.env.GITHUB_CLIENT_SECRET || "",
  },
};
const oauthProviders = Object.keys(oauthCredentials).filter((provider) => {
  const credentials = oauthCredentials[provider];
  if (Boolean(credentials.clientId) !== Boolean(credentials.clientSecret)) {
    throw new Error(`${provider.toUpperCase()}_CLIENT_ID et ${provider.toUpperCase()}_CLIENT_SECRET doivent être configurés ensemble.`);
  }
  return Boolean(credentials.clientId);
});
const allowedOAuthEmails = new Set(
  (process.env.AGENT_ALLOWED_EMAILS || "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean)
);
const oauthEnabled = oauthProviders.length > 0;
const smtpHost = process.env.SMTP_HOST || "";
const smtpPort = Number(process.env.SMTP_PORT || (smtpHost ? 587 : 0));
const smtpUser = process.env.SMTP_USER || "";
const smtpPassword = process.env.SMTP_PASSWORD || "";
const smtpFrom = process.env.SMTP_FROM || smtpUser;
const smtpConfigured = Boolean(smtpHost);
const smtpRequested = Boolean(
  smtpHost || process.env.SMTP_PORT || smtpUser || smtpPassword || process.env.SMTP_FROM || process.env.SMTP_SECURE
);
const authRequired = oauthEnabled || smtpConfigured;
if (
  smtpRequested &&
  (!smtpUser || !smtpPassword || !smtpFrom || !Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535)
) {
  throw new Error("SMTP_HOST, SMTP_USER, SMTP_PASSWORD et SMTP_FROM doivent être configurés avec un port valide.");
}
if (process.env.SMTP_SECURE && !["true", "false"].includes(process.env.SMTP_SECURE.toLowerCase())) {
  throw new Error("SMTP_SECURE doit valoir true ou false.");
}
// Un compte donne accès à l'agent (fichiers, commandes) : seules les adresses
// listées dans AGENT_ALLOWED_EMAILS peuvent se connecter, quel que soit le moyen
// (Google, GitHub ou e-mail + mot de passe).
if (authRequired && allowedOAuthEmails.size === 0) {
  throw new Error("AGENT_ALLOWED_EMAILS doit contenir au moins une adresse autorisée pour activer les comptes.");
}
if ((oauthEnabled || smtpConfigured) && !process.env.AGENT_PUBLIC_URL) {
  throw new Error("AGENT_PUBLIC_URL est obligatoire pour OAuth et l'envoi des e-mails.");
}
const appPublicUrl = oauthEnabled || smtpConfigured ? new URL(process.env.AGENT_PUBLIC_URL || "invalid:") : null;
if (
  appPublicUrl &&
  (!["http:", "https:"].includes(appPublicUrl.protocol) ||
    !appPublicUrl.hostname ||
    appPublicUrl.username ||
    appPublicUrl.password ||
    appPublicUrl.pathname !== "/" ||
    appPublicUrl.search ||
    appPublicUrl.hash ||
    (appPublicUrl.protocol === "http:" &&
      !["localhost", "127.0.0.1", "[::1]"].includes(appPublicUrl.hostname)))
) {
  throw new Error("AGENT_PUBLIC_URL doit être une origine HTTPS valide (HTTP est permis uniquement sur localhost).");
}
const oauthPublicUrl = appPublicUrl;
const mailer = smtpConfigured
  ? nodemailer.createTransport({
      host: smtpHost,
      port: smtpPort,
      secure: process.env.SMTP_SECURE
        ? process.env.SMTP_SECURE.toLowerCase() === "true"
        : smtpPort === 465,
      auth: { user: smtpUser, pass: smtpPassword },
    })
  : null;
const OAUTH_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const NATIVE_TICKET_TTL_MS = 60 * 1000;
const NATIVE_REDIRECT_URI = "atelieria://oauth";
const EMAIL_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;
const AUTH_USERS_PATH = path.join(__dirname, ".agent-auth-users.json");
const AUTH_USERS_TEMP_PATH = `${AUTH_USERS_PATH}.tmp`;
const users = new Map();
if (fs.existsSync(AUTH_USERS_PATH)) {
  const savedUsers = JSON.parse(fs.readFileSync(AUTH_USERS_PATH, "utf8"));
  if (!savedUsers || typeof savedUsers !== "object" || Array.isArray(savedUsers)) {
    throw new Error("Le fichier local des comptes est invalide.");
  }
  for (const [email, user] of Object.entries(savedUsers)) {
    if (!user || typeof user.passwordHash !== "string" || typeof user.verified !== "boolean") {
      throw new Error("Le fichier local des comptes contient un enregistrement invalide.");
    }
    users.set(email, user);
  }
}
let authWriteQueue = Promise.resolve();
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

// Explorateur, terminal de l'utilisateur, navigateur et plug-ins (workspace.js).
const workspace = createWorkspace({ root: ROOT, appDir: __dirname, safePath, isProtectedPath });

// Outils de base + outils des plug-ins activés, recalculés pour chaque
// nouvelle conversation.
function currentTools() {
  return [
    {
      functionDeclarations: [
        ...tools[0].functionDeclarations,
        ...workspace.pluginDeclarations(),
      ],
    },
  ];
}

function needsApproval(name) {
  if (["write_file", "save_memory"].includes(name)) return true;
  return Boolean(workspace.findPluginTool(name)?.tool.requiresApproval);
}

function isComputerControlTool(name) {
  return workspace.findPluginTool(name)?.plugin.id === "ordinateur";
}

function isAutoControlCancelled(runId) {
  const expiresAt = cancelledAutoControlRuns.get(runId);
  if (!expiresAt) return false;
  if (expiresAt <= Date.now()) {
    cancelledAutoControlRuns.delete(runId);
    return false;
  }
  return true;
}

function isAutoControlActive(runId) {
  const expiresAt = activeAutoControlSessions.get(runId);
  if (!expiresAt) return false;
  if (expiresAt <= Date.now()) {
    activeAutoControlSessions.delete(runId);
    return false;
  }
  return !isAutoControlCancelled(runId);
}

// Résumé lisible d'un appel d'outil, affiché dans le bloc « Exécution ».
function describeCall(name, args = {}) {
  const labels = {
    list_directory: () => `Lister ${args.path || "."}`,
    read_file: () => `Lire ${args.path}`,
    search_code: () => `Chercher « ${args.pattern} »${args.path ? ` dans ${args.path}` : ""}`,
    check_javascript: () => `Vérifier la syntaxe de ${args.path}`,
    write_file: () => `Écrire ${args.path}`,
    save_memory: () => "Mémoriser une préférence",
  };
  if (labels[name]) return String(labels[name]()).slice(0, 300);
  const plugin = workspace.findPluginTool(name)?.plugin;
  const detail = Object.values(args).filter((value) => typeof value !== "object").join(" · ");
  return `${plugin ? `${plugin.name} › ` : ""}${name}${detail ? ` (${detail})` : ""}`.slice(0, 300);
}

// Une réponse d'outil peut contenir une image (capture d'écran) : elle part au
// modèle comme partie inlineData, à côté de la réponse de fonction.
function responseParts(name, response) {
  const { image, ...rest } = response || {};
  const parts = [{ functionResponse: { name, response: rest } }];
  if (image?.data) parts.push({ inlineData: { mimeType: image.mimeType || "image/jpeg", data: image.data } });
  return parts;
}

// Réponses de fonctions d'abord, images ensuite.
function orderParts(parts) {
  return [...parts.filter((part) => part.functionResponse), ...parts.filter((part) => !part.functionResponse)];
}

function recordStep(state, name, args, response, startedAt, status) {
  if (!state.steps) state.steps = [];
  const text = response?.error ?? response?.output ?? "";
  state.steps.push({
    tool: name,
    label: describeCall(name, args || {}),
    status: status || (response?.error ? "error" : "ok"),
    output: String(text).slice(0, 4000),
    durationMs: Date.now() - startedAt,
    image: response?.image?.data ? `data:${response.image.mimeType || "image/jpeg"};base64,${response.image.data}` : undefined,
  });
}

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

function buildModel(modelName = MODEL) {
  const systemInstruction =
    "Tu es l’agent personnel de l’utilisateur, compétent en développement logiciel, " +
    "informatique, réseaux et sciences. Réponds en français, explique tes choix et vérifie " +
    "tes hypothèses. Tu peux examiner les fichiers du projet courant, vérifier la syntaxe " +
    "JavaScript et proposer des modifications. Des plug-ins peuvent t’apporter d’autres outils " +
    "(web, calcul, système, git, terminal PowerShell, contrôle de l’ordinateur par capture " +
    "d’écran, souris et clavier) : utilise-les quand ils sont utiles et enchaîne les étapes " +
    "jusqu’à finir la tâche. Si tu n’as pas l’outil executer_commande, donne la commande à " +
    "l’utilisateur. Pour piloter l’ordinateur : capture d’écran, puis une action; chaque action renvoie " +
    "déjà une capture à jour pour vérifier, sans nouvel appel à capture_ecran. En mode Manuel, chaque action sur l’ordinateur attend l’approbation. En mode " +
    "Auto, seules les actions de ce plug-in peuvent s’enchaîner sans approbation jusqu’à l’arrêt; " +
    "les modifications de fichiers et commandes exigent toujours l’approbation. Ne demande pas de secrets et " +
    "ne prétends jamais avoir vérifié une action sans résultat d’outil. En cas d’erreur d’outil, " +
    "rapporte le message exact sans en inventer la cause; ne suggère jamais de désactiver un antivirus " +
    "ni d’ajouter une exclusion. Écris en texte simple " +
    "(gras avec **, blocs de code avec ```), sans formules LaTeX ni $.";
  const memory = loadMemory();
  return genAI.getGenerativeModel({
    model: modelName,
    tools: currentTools(),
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

// Durée de mise à l'écart d'un modèle selon l'erreur Gemini.
function cooldownFor(error) {
  const message = String(error?.message || "");
  if (error?.status === 429) {
    const retry = message.match(/retry in (?:(\d+)h)?(?:(\d+)m)?([\d.]+)s/i);
    const seconds = retry ? (Number(retry[1] || 0) * 3600 + Number(retry[2] || 0) * 60 + Number(retry[3] || 0)) : 0;
    if (/PerDay/i.test(message)) return Math.max(seconds, 3600) * 1000;
    return Math.max(seconds, 30) * 1000;
  }
  if (error?.status === 503 || error?.status === 500 || /overloaded|high demand/i.test(message)) return 60 * 1000;
  if (error?.status === 404) return 24 * 3600 * 1000; // modèle inconnu pour cette clé
  return 0;
}

// Les images (captures d'écran) pèsent lourd : on ne renvoie à Gemini que les
// plus récentes, les anciennes sont remplacées par une courte note.
const MAX_HISTORY_IMAGES = 2;
function trimImages(contents) {
  let kept = 0;
  const result = [];
  for (let i = contents.length - 1; i >= 0; i--) {
    const content = contents[i];
    const parts = [];
    for (let j = content.parts.length - 1; j >= 0; j--) {
      const part = content.parts[j];
      if (part.inlineData && /^image\//.test(part.inlineData.mimeType || "")) {
        if (kept < MAX_HISTORY_IMAGES) { kept++; parts.unshift(part); }
        else parts.unshift({ text: "[ancienne image retirée pour économiser le quota]" });
      } else parts.unshift(part);
    }
    result.unshift({ ...content, parts });
  }
  return result;
}

// Une signature de réflexion n'est valable que pour le modèle qui l'a produite.
// Si l'on change de modèle en cours de conversation, Gemini accepte cette valeur
// documentée à la place.
const SKIP_SIGNATURE = "skip_thought_signature_validator";
function adaptForModel(contents, modelName) {
  return contents.map((content) => {
    if (content.role !== "model" || content.producedBy === modelName) {
      const { producedBy, ...rest } = content;
      return rest;
    }
    const parts = content.parts.map((part) => {
      if (part.functionCall) return { ...part, thoughtSignature: SKIP_SIGNATURE };
      if (part.thoughtSignature) { const { thoughtSignature, ...rest } = part; return rest; }
      return part;
    });
    return { role: content.role, parts };
  });
}

// Remplace model.startChat() de @google/generative-ai : sa session envoie les
// résultats d'outils avec le rôle « function », que les modèles Gemini récents
// refusent (« Role 'function' is not supported »). Ici tout ce que l'on envoie
// a le rôle « user », et l'historique n'avance que si Gemini a répondu.
// Si un modèle a épuisé son quota ou est surchargé, on passe au suivant de MODELS.
function startChat() {
  const history = [];
  const models = new Map();
  let queue = Promise.resolve();
  const modelFor = (name) => {
    if (!models.has(name)) models.set(name, buildModel(name));
    return models.get(name);
  };
  async function generate(content) {
    const now = Date.now();
    const available = MODELS.filter((name) => (modelCooldowns.get(name) || 0) <= now);
    const candidates = available.length ? available : [MODELS[0]];
    let lastError;
    for (const name of candidates) {
      try {
        const contents = adaptForModel(trimImages([...history, content]), name);
        const result = await modelFor(name).generateContent({ contents });
        if (name !== MODEL) console.log(`[${new Date().toISOString()}] Réponse fournie par le modèle de secours ${name}.`);
        return { result, name };
      } catch (error) {
        lastError = error;
        const cooldown = cooldownFor(error);
        if (!cooldown) throw error;
        modelCooldowns.set(name, Date.now() + cooldown);
        console.error(`[${new Date().toISOString()}] ${name} indisponible (${error.status || "?"}), essai du modèle suivant.`);
      }
    }
    throw lastError;
  }
  return {
    history,
    sendMessage(request) {
      const parts = (Array.isArray(request) ? request : [request]).map((part) =>
        typeof part === "string" ? { text: part } : part
      );
      const content = { role: "user", parts };
      const run = queue.then(async () => {
        const { result, name } = await generate(content);
        const reply = result.response.candidates?.[0]?.content;
        if (reply?.parts?.length) history.push(content, { role: "model", parts: reply.parts, producedBy: name });
        return result;
      });
      queue = run.catch(() => {});
      return run;
    },
  };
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
    state = { chat: startChat(), mode, lastUsed: now };
    sessions.set(id, state);
  }

  state.mode = mode;
  state.lastUsed = now;
  return state;
}

async function executeTool(name, args) {
  if (workspace.findPluginTool(name)) {
    return workspace.runPluginTool(name, args);
  }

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
  if (call.name !== "save_memory") {
    return {
      label: describeCall(call.name, call.args || {}),
      preview: JSON.stringify(call.args || {}, null, 2).slice(0, 4000),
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
  const timer = setTimeout(() => {
    pendingApprovals.delete(approvalId);
    if (turn.autoControl) activeAutoControlSessions.delete(turn.controlRunId);
  }, 5 * 60 * 1000);
  timer.unref();
  return {
    type: "approval",
    approvalId,
    label: approval.label,
    preview: approval.preview,
  };
}

async function processResult(sessionId, state, result, depth = 0, autoControl = false, controlRunId = "") {
  if (depth >= (autoControl ? MAX_AUTO_CONTROL_STEPS : MAX_TOOL_STEPS)) {
    return { type: "error", error: "Limite d’étapes d’outils atteinte pour ce message." };
  }

  const calls = result.response.functionCalls() || [];
  if (calls.length === 0) {
    return { type: "answer", text: result.response.text() };
  }

  const turn = { sessionId, state, responses: [], approvals: [], depth, autoControl, controlRunId };
  for (const call of calls) {
    const computerTool = isComputerControlTool(call.name);
    if (computerTool && autoControl && !isAutoControlActive(controlRunId)) {
      turn.responses.push(...responseParts(call.name, {
        error: "Le contrôle automatique a été arrêté. Aucune autre action sur l’ordinateur n’a été lancée.",
      }));
      continue;
    }
    if (needsApproval(call.name) && !(computerTool && autoControl)) {
      turn.approvals.push(call);
    } else {
      const startedAt = Date.now();
      const response = await runToolSafely(call.name, call.args || {});
      recordStep(state, call.name, call.args, response, startedAt);
      if (computerTool && response?.error) {
        return {
          type: "error",
          error: `${describeCall(call.name, call.args || {})} a échoué : ${response.error}`,
        };
      }
      turn.responses.push(...responseParts(call.name, response));
    }
  }

  if (turn.approvals.length > 0) return requestApproval(turn);
  if (turn.responses.length === 0) return { type: "answer", text: result.response.text() };

  const next = await state.chat.sendMessage(orderParts(turn.responses));
  return processResult(sessionId, state, next, depth + 1, autoControl, controlRunId);
}

async function resolveApproval(approvalId, approve) {
  const pending = pendingApprovals.get(approvalId);
  if (!pending || pending.expiresAt < Date.now()) {
    pendingApprovals.delete(approvalId);
    throw Object.assign(new Error("Cette approbation a expiré."), { status: 404 });
  }
  pendingApprovals.delete(approvalId);

  const startedAt = Date.now();
  const response = approve
    ? await runToolSafely(pending.call.name, pending.call.args || {})
    : { error: "Action refusée par l’utilisateur." };
  recordStep(
    pending.turn.state,
    pending.call.name,
    pending.call.args,
    response,
    startedAt,
    approve ? undefined : "refused"
  );
  if (isComputerControlTool(pending.call.name) && (!approve || response?.error)) {
    return {
      type: "error",
      error: approve
        ? `${describeCall(pending.call.name, pending.call.args || {})} a échoué : ${response.error}`
        : `${describeCall(pending.call.name, pending.call.args || {})} non exécuté : action refusée.`,
    };
  }
  pending.turn.responses.push(...responseParts(pending.call.name, response));

  if (pending.turn.approvals.length > 0) return requestApproval(pending.turn);
  const next = await pending.turn.state.chat.sendMessage(orderParts(pending.turn.responses));
  return processResult(
    pending.turn.sessionId,
    pending.turn.state,
    next,
    pending.turn.depth + 1,
    pending.turn.autoControl,
    pending.turn.controlRunId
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

function getCookie(request, name) {
  const cookies = String(request.headers.cookie || "").split(";");
  for (const cookie of cookies) {
    const separator = cookie.indexOf("=");
    if (separator < 0 || cookie.slice(0, separator).trim() !== name) continue;
    return decodeURIComponent(cookie.slice(separator + 1).trim());
  }
  return "";
}

function isSecureCookie(request) {
  return Boolean(request.socket.encrypted || appPublicUrl?.protocol === "https:");
}

function cookieHeader(request, name, value, maxAge) {
  const secure = isSecureCookie(request) ? "; Secure" : "";
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

function getOAuthSession(request) {
  const id = getCookie(request, "atelier_session");
  const session = id
    ? oauthSessions.get(id)
    : nativeAuthTokens.get(getRequestToken(request));
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    if (id) oauthSessions.delete(id);
    else nativeAuthTokens.delete(getRequestToken(request));
    return null;
  }
  return session;
}

function isValidAccessToken(request) {
  const supplied = Buffer.from(getRequestToken(request));
  const expected = Buffer.from(ACCESS_TOKEN);
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

function normalizeEmail(value) {
  const email = String(value || "").trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : "";
}

function passwordHash(password, salt = crypto.randomBytes(16).toString("hex")) {
  return scryptAsync(password, salt, 64).then((hash) => ({
    salt,
    hash: hash.toString("hex"),
  }));
}

function hashOneTimeToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function withAuthLock(operation) {
  const result = authWriteQueue.then(operation);
  authWriteQueue = result.catch(() => {});
  return result;
}

async function persistUsers() {
  await fs.promises.writeFile(AUTH_USERS_TEMP_PATH, JSON.stringify(Object.fromEntries(users)), {
    encoding: "utf8",
    mode: 0o600,
  });
  await fs.promises.rename(AUTH_USERS_TEMP_PATH, AUTH_USERS_PATH);
}

function consumeEmailToken(tokenHash, tokenField, expiryField, update) {
  return withAuthLock(async () => {
    const userEntry = [...users.entries()].find(([, user]) =>
      user[tokenField] === tokenHash && user[expiryField] > Date.now()
    );
    if (!userEntry) return "";
    const [email, user] = userEntry;
    users.set(email, await update(user));
    try {
      await persistUsers();
    } catch (error) {
      users.set(email, user);
      throw error;
    }
    return email;
  });
}

function createAuthSession(request, response, email, provider) {
  const id = crypto.randomBytes(32).toString("hex");
  oauthSessions.set(id, {
    email,
    provider,
    expiresAt: Date.now() + OAUTH_SESSION_TTL_MS,
  });
  response.setHeader("set-cookie", cookieHeader(request, "atelier_session", id, OAUTH_SESSION_TTL_MS / 1000));
}

function sendRedirect(response, location, cookies = []) {
  response.writeHead(302, {
    location,
    "cache-control": "no-store",
    "set-cookie": cookies,
  });
  response.end();
}

function appUrl(pathname) {
  return new URL(pathname, oauthPublicUrl).toString();
}

function cleanAuthStateCookie(request) {
  const secure = isSecureCookie(request) ? "; Secure" : "";
  return `atelier_oauth_state=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

async function fetchOAuthJson(url, options) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    if (!response.ok) throw new Error(`OAuth provider returned HTTP ${response.status}.`);
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

async function getProviderEmail(provider, accessToken) {
  if (provider === "google") {
    const profile = await fetchOAuthJson("https://openidconnect.googleapis.com/v1/userinfo", {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    return profile.email_verified === true ? normalizeEmail(profile.email) : "";
  }

  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${accessToken}`,
    "user-agent": "Atelier-IA",
    "x-github-api-version": "2022-11-28",
  };
  await fetchOAuthJson("https://api.github.com/user", { headers });
  const emails = await fetchOAuthJson("https://api.github.com/user/emails", { headers });
  if (!Array.isArray(emails)) return "";
  const primary = emails.find((item) => item.primary && item.verified);
  return normalizeEmail(primary?.email);
}

async function handleOAuthCallback(request, response, url, provider) {
  if (!oauthProviders.includes(provider)) {
    sendRedirect(response, "/?authError=unavailable");
    return;
  }
  const callbackState = url.searchParams.get("state") || "";
  const cookieState = getCookie(request, "atelier_oauth_state");
  const pending = pendingOAuthStates.get(callbackState);
  pendingOAuthStates.delete(callbackState);
  const clearedStateCookie = cleanAuthStateCookie(request);
  if (
    !pending ||
    pending.provider !== provider ||
    pending.expiresAt <= Date.now() ||
    !cookieState ||
    Buffer.byteLength(callbackState) !== Buffer.byteLength(cookieState) ||
    !crypto.timingSafeEqual(Buffer.from(callbackState), Buffer.from(cookieState))
  ) {
    sendRedirect(response, `${appUrl("/")}?authError=state`, [clearedStateCookie]);
    return;
  }

  try {
    const code = url.searchParams.get("code");
    if (!code || url.searchParams.has("error")) throw new Error("OAuth was not completed.");
    const credentials = oauthCredentials[provider];
    const tokenUrl =
      provider === "google"
        ? "https://oauth2.googleapis.com/token"
        : "https://github.com/login/oauth/access_token";
    const tokenBody = new URLSearchParams({
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
      code,
      redirect_uri: appUrl(`/auth/${provider}/callback`),
    });
    const tokenResponse = await fetchOAuthJson(tokenUrl, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: tokenBody,
    });
    if (typeof tokenResponse.access_token !== "string" || !tokenResponse.access_token) {
      throw new Error("OAuth provider did not return an access token.");
    }
    const email = await getProviderEmail(provider, tokenResponse.access_token);
    if (!email || !allowedOAuthEmails.has(email)) {
      sendRedirect(response, `${appUrl("/")}?authError=notAllowed`, [clearedStateCookie]);
      return;
    }

    createAuthSession(request, response, email, provider);
    const destination = pending.native
      ? `${appUrl("/")}?native=1&redirect_uri=${encodeURIComponent(pending.redirectUri)}`
      : appUrl("/");
    sendRedirect(response, destination, [
      response.getHeader("set-cookie"),
      clearedStateCookie,
    ]);
  } catch (error) {
    console.error(`[${new Date().toISOString()}] ${provider} login failed: ${error.message}`);
    sendRedirect(response, `${appUrl("/")}?authError=provider`, [clearedStateCookie]);
  }
}

function startOAuth(request, response, url, provider) {
  if (!oauthProviders.includes(provider)) {
    sendRedirect(response, "/?authError=unavailable");
    return;
  }
  const native = url.searchParams.get("flow") === "native";
  const redirectUri = url.searchParams.get("redirect_uri") || "";
  if (native && redirectUri !== NATIVE_REDIRECT_URI) {
    sendRedirect(response, `${appUrl("/")}?authError=redirect`);
    return;
  }
  const state = crypto.randomBytes(32).toString("hex");
  pendingOAuthStates.set(state, {
    provider,
    native,
    redirectUri: native ? redirectUri : "",
    expiresAt: Date.now() + 10 * 60 * 1000,
  });
  if (pendingOAuthStates.size > 1000) {
    for (const [key, value] of pendingOAuthStates) {
      if (value.expiresAt <= Date.now()) pendingOAuthStates.delete(key);
    }
  }
  const callbackUrl = appUrl(`/auth/${provider}/callback`);
  const authorizationUrl =
    provider === "google"
      ? new URL("https://accounts.google.com/o/oauth2/v2/auth")
      : new URL("https://github.com/login/oauth/authorize");
  authorizationUrl.search = new URLSearchParams({
    client_id: oauthCredentials[provider].clientId,
    redirect_uri: callbackUrl,
    response_type: "code",
    scope: provider === "google" ? "openid email profile" : "read:user user:email",
    state,
  }).toString();
  const secure = isSecureCookie(request) ? "; Secure" : "";
  sendRedirect(response, authorizationUrl.toString(), [
    `atelier_oauth_state=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${secure}`,
  ]);
}

// Téléphone / autre appareil : 5 codes faux en 15 minutes bloquent cette
// adresse 15 minutes. Une requête sans code ne compte pas comme une tentative.
const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

function isLockedOut(request) {
  const failure = loginFailures.get(request.socket.remoteAddress || "unknown");
  return Boolean(failure && failure.blockedUntil > Date.now());
}

function recordLoginFailure(address) {
  const now = Date.now();
  // Borne la mémoire : on oublie les entrées expirées si la table grossit.
  if (loginFailures.size > 1000) {
    for (const [key, value] of loginFailures) {
      if (value.blockedUntil < now && now - value.startedAt > LOGIN_WINDOW_MS) {
        loginFailures.delete(key);
      }
    }
  }
  const failure = loginFailures.get(address);
  const withinWindow = failure && now - failure.startedAt < LOGIN_WINDOW_MS;
  const attempts = withinWindow ? failure.attempts + 1 : 1;
  loginFailures.set(address, {
    attempts,
    startedAt: withinWindow ? failure.startedAt : now,
    blockedUntil: attempts >= MAX_LOGIN_ATTEMPTS ? now + LOGIN_WINDOW_MS : 0,
  });
}

function isEmailRequestLimited(request) {
  const now = Date.now();
  const address = request.socket.remoteAddress || "unknown";
  if (emailRequestLimits.size > 1000) {
    for (const [key, value] of emailRequestLimits) {
      if (now - value.startedAt > LOGIN_WINDOW_MS) emailRequestLimits.delete(key);
    }
  }
  const previous = emailRequestLimits.get(address);
  const withinWindow = previous && now - previous.startedAt < LOGIN_WINDOW_MS;
  const attempts = withinWindow ? previous.attempts + 1 : 1;
  emailRequestLimits.set(address, {
    attempts,
    startedAt: withinWindow ? previous.startedAt : now,
  });
  return attempts > MAX_LOGIN_ATTEMPTS;
}

function isAuthorized(request) {
  if (getOAuthSession(request)) return true;
  if (!authRequired && isLocalRequest(request)) return true;
  if (authRequired) return false;
  const address = request.socket.remoteAddress || "unknown";
  if (isLockedOut(request)) return false;
  const token = getRequestToken(request);
  const authorized = isValidAccessToken(request);
  if (authorized) {
    loginFailures.delete(address);
    return true;
  }
  if (token) recordLoginFailure(address);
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

function isJsonObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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
    "/sidebar.css": ["sidebar.css", "text/css"],
    "/panels.css": ["panels.css", "text/css"],
    "/panels.js": ["panels.js", "text/javascript"],
    "/app.js": ["app.js", "text/javascript"],
    "/sw.js": ["sw.js", "text/javascript"],
    "/manifest.webmanifest": ["manifest.webmanifest", "application/manifest+json"],
    "/icon.svg": ["icon.svg", "image/svg+xml"],
    // iPhone : icône PNG pour « Sur l'écran d'accueil » (iOS ignore le SVG).
    "/apple-touch-icon.png": ["assets/icon.png", "image/png"],
  };
  const file = files[pathname];
  if (!file) return false;

  const filePath = path.join(PUBLIC, file[0]);
  response.writeHead(200, {
    "content-type": `${file[1]}; charset=utf-8`,
    "cache-control": "no-cache",
    "referrer-policy": "no-referrer",
  });
  fs.createReadStream(filePath).pipe(response);
  return true;
}

async function verifyPassword(user, password) {
  if (
    typeof user.passwordSalt !== "string" ||
    !/^[a-f0-9]{32}$/.test(user.passwordSalt) ||
    !/^[a-f0-9]{128}$/.test(user.passwordHash)
  ) {
    return false;
  }
  const candidate = await scryptAsync(password, user.passwordSalt, 64);
  return crypto.timingSafeEqual(candidate, Buffer.from(user.passwordHash, "hex"));
}

async function sendAccountEmail(email, subject, text, html) {
  if (!mailer) throw Object.assign(new Error("L’envoi d’e-mails n’est pas configuré."), { status: 503 });
  try {
    await mailer.sendMail({ from: smtpFrom, to: email, subject, text, html });
  } catch (error) {
    console.error(`[${new Date().toISOString()}] E-mail to ${email} failed: ${error.message}`);
    throw Object.assign(new Error("L’e-mail n’a pas pu être envoyé. Vérifie la configuration SMTP."), {
      status: 502,
    });
  }
}

function authEmailLink(pathname, token, parameter = "token") {
  const target = new URL(pathname, appPublicUrl);
  target.searchParams.set(parameter, token);
  return target.toString();
}

function emailHtml(message, link, action) {
  return `<p>${message}</p><p><a href="${link}">${action}</a></p><p>Si tu n’as pas demandé cette action, ignore cet e-mail.</p>`;
}

async function handleAccountRequest(request, response, url) {
  if (request.method === "POST" && url.pathname === "/api/auth/native/exchange") {
    const body = await readJson(request);
    if (!isJsonObject(body)) {
      sendJson(response, 400, { error: "Ticket de connexion invalide." });
      return true;
    }
    const ticket = typeof body.ticket === "string" ? body.ticket : "";
    const pending = nativeAuthTickets.get(ticket);
    nativeAuthTickets.delete(ticket);
    if (!pending || pending.expiresAt <= Date.now()) {
      sendJson(response, 400, { error: "Le lien de connexion a expiré. Recommence la connexion." });
      return true;
    }
    sendJson(response, 200, {
      accessToken: createNativeAuthToken(pending.email, pending.provider),
    });
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/login") {
    const address = request.socket.remoteAddress || "unknown";
    if (isLockedOut(request)) {
      sendJson(response, 429, { error: "Trop de tentatives. Réessaie dans 15 minutes." });
      return true;
    }
    const body = await readJson(request);
    if (!isJsonObject(body)) {
      sendJson(response, 400, { error: "Adresse e-mail ou mot de passe invalide." });
      return true;
    }
    const email = normalizeEmail(body.email);
    const password = typeof body.password === "string" ? body.password : "";
    if (!email || password.length > 128) {
      sendJson(response, 400, { error: "Adresse e-mail ou mot de passe invalide." });
      return true;
    }
    const user = users.get(email);
    const passwordMatches = await verifyPassword(
      user || { passwordSalt: "00000000000000000000000000000000", passwordHash: "0".repeat(128) },
      password
    );
    if (!user || !user.verified || !passwordMatches || !allowedOAuthEmails.has(email)) {
      recordLoginFailure(address);
      sendJson(response, isLockedOut(request) ? 429 : 401, {
        error: isLockedOut(request)
          ? "Trop de tentatives. Réessaie dans 15 minutes."
          : "Adresse e-mail ou mot de passe incorrect.",
      });
      return true;
    }
    loginFailures.delete(address);
    createAuthSession(request, response, email, "email");
    sendJson(response, 200, { authenticated: true, configured: Boolean(genAI) });
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/register") {
    if (!smtpConfigured) {
      sendJson(response, 503, { error: "L’inscription nécessite une configuration SMTP pour vérifier l’adresse e-mail." });
      return true;
    }
    if (isEmailRequestLimited(request)) {
      sendJson(response, 429, { error: "Trop de demandes. Réessaie dans 15 minutes." });
      return true;
    }
    const body = await readJson(request);
    if (!isJsonObject(body)) {
      sendJson(response, 400, { error: "Les informations du compte sont invalides." });
      return true;
    }
    const email = normalizeEmail(body.email);
    const password = typeof body.password === "string" ? body.password : "";
    if (!email || password.length < 12 || password.length > 128) {
      sendJson(response, 400, {
        error: "Saisis une adresse valide et un mot de passe de 12 à 128 caractères.",
      });
      return true;
    }
    await withAuthLock(async () => {
      // Adresse non autorisée : même réponse, mais aucun compte ni e-mail.
      if (!allowedOAuthEmails.has(email)) return;
      const existing = users.get(email);
      if (existing?.verified || (existing?.verifyExpiresAt > Date.now())) return;
      const credentials = await passwordHash(password);
      const token = crypto.randomBytes(32).toString("hex");
      const user = {
        email,
        passwordSalt: credentials.salt,
        passwordHash: credentials.hash,
        verified: false,
        verifyTokenHash: hashOneTimeToken(token),
        verifyExpiresAt: Date.now() + EMAIL_TOKEN_TTL_MS,
        resetTokenHash: "",
        resetExpiresAt: 0,
        createdAt: existing?.createdAt || Date.now(),
      };
      const link = authEmailLink("/auth/verify-email", token);
      await sendAccountEmail(
        email,
        "Vérifie ton adresse e-mail — Atelier IA",
        `Pour terminer ton inscription, ouvre ce lien : ${link}`,
        emailHtml("Vérifie ton adresse e-mail pour activer ton compte.", link, "Activer mon compte")
      );
      users.set(email, user);
      try {
        await persistUsers();
      } catch (error) {
        if (existing) users.set(email, existing);
        else users.delete(email);
        throw error;
      }
    });
    sendJson(response, 202, {
      message: "Si cette adresse peut être inscrite, un e-mail de vérification vient d’être envoyé.",
    });
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/password/forgot") {
    if (!smtpConfigured) {
      sendJson(response, 503, { error: "La récupération nécessite une configuration SMTP." });
      return true;
    }
    if (isEmailRequestLimited(request)) {
      sendJson(response, 429, { error: "Trop de demandes. Réessaie dans 15 minutes." });
      return true;
    }
    const body = await readJson(request);
    if (!isJsonObject(body)) {
      sendJson(response, 400, { error: "Adresse e-mail invalide." });
      return true;
    }
    const email = normalizeEmail(body.email);
    if (email) {
      await withAuthLock(async () => {
        const user = users.get(email);
        if (!user?.verified) return;
        const token = crypto.randomBytes(32).toString("hex");
        const updated = {
          ...user,
          resetTokenHash: hashOneTimeToken(token),
          resetExpiresAt: Date.now() + PASSWORD_RESET_TTL_MS,
        };
        users.set(email, updated);
        try {
          await persistUsers();
        } catch (error) {
          users.set(email, user);
          throw error;
        }
        const link = authEmailLink("/", token, "reset");
        try {
          await sendAccountEmail(
            email,
            "Réinitialisation du mot de passe — Atelier IA",
            `Pour choisir un nouveau mot de passe (lien valable 30 minutes), ouvre : ${link}`,
            emailHtml("Une réinitialisation de mot de passe a été demandée.", link, "Choisir un nouveau mot de passe")
          );
        } catch (error) {
          users.set(email, user);
          await persistUsers();
          throw error;
        }
      });
    }
    sendJson(response, 200, {
      message: "Si un compte vérifié correspond à cette adresse, un lien de récupération a été envoyé.",
    });
    return true;
  }

  if (request.method === "POST" && url.pathname === "/api/password/reset") {
    const body = await readJson(request);
    if (!isJsonObject(body)) {
      sendJson(response, 400, { error: "Les informations de réinitialisation sont invalides." });
      return true;
    }
    const token = typeof body.token === "string" ? body.token : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (password.length < 12 || password.length > 128) {
      sendJson(response, 400, { error: "Le nouveau mot de passe doit contenir de 12 à 128 caractères." });
      return true;
    }
    const tokenHash = hashOneTimeToken(token);
    const email = await consumeEmailToken(
      tokenHash,
      "resetTokenHash",
      "resetExpiresAt",
      async (user) => {
        const credentials = await passwordHash(password);
        return {
          ...user,
          passwordSalt: credentials.salt,
          passwordHash: credentials.hash,
          resetTokenHash: "",
          resetExpiresAt: 0,
        };
      }
    );
    if (!email) {
      sendJson(response, 400, { error: "Ce lien est invalide ou a expiré. Demande-en un nouveau." });
      return true;
    }
    for (const [sessionId, session] of oauthSessions) {
      if (session.email === email) oauthSessions.delete(sessionId);
    }
    sendJson(response, 200, { message: "Mot de passe modifié. Tu peux te connecter." });
    return true;
  }

  return false;
}

async function handleRequest(request, response) {
  const url = new URL(request.url || "/", "http://localhost");

  const oauthStart = url.pathname.match(/^\/auth\/(google|github)$/);
  if (request.method === "GET" && oauthStart) {
    startOAuth(request, response, url, oauthStart[1]);
    return;
  }
  const oauthCallback = url.pathname.match(/^\/auth\/(google|github)\/callback$/);
  if (request.method === "GET" && oauthCallback) {
    await handleOAuthCallback(request, response, url, oauthCallback[1]);
    return;
  }
  if (request.method === "GET" && url.pathname === "/auth/verify-email") {
    if (!smtpConfigured) {
      sendRedirect(response, "/?authError=verification");
      return;
    }
    const token = url.searchParams.get("token") || "";
    const tokenHash = hashOneTimeToken(token);
    const email = await consumeEmailToken(
      tokenHash,
      "verifyTokenHash",
      "verifyExpiresAt",
      (user) => ({
        ...user,
        verified: true,
        verifyTokenHash: "",
        verifyExpiresAt: 0,
      })
    );
    if (!email) {
      sendRedirect(response, `${appUrl("/")}?authError=verification`);
      return;
    }
    sendRedirect(response, `${appUrl("/")}?verified=1`);
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/status") {
    const authenticated = Boolean(
      getOAuthSession(request) ||
      (!authRequired && (isValidAccessToken(request) || isLocalRequest(request)))
    );
    sendJson(response, 200, {
      configured: Boolean(genAI),
      model: MODEL,
      needsCode: !isLocalRequest(request),
      authenticated,
      accountAuthenticated: Boolean(getOAuthSession(request)),
      authRequired,
      requiresLogin: !authenticated,
      oauthProviders,
      emailAuthEnabled: smtpConfigured,
    });
    return;
  }

  if (request.method === "GET" && sendStaticFile(response, url.pathname)) return;

  if (!isSameOriginJson(request)) {
    sendJson(response, 403, { error: "Requête refusée." });
    return;
  }

  if (await handleAccountRequest(request, response, url)) return;

  if (!isAuthorized(request)) {
    const locked = isLockedOut(request);
    sendJson(response, locked ? 429 : 401, {
      error: locked
        ? "Trop de codes incorrects. Réessaie dans 15 minutes."
        : "Code d’accès incorrect.",
    });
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

  if (request.method === "POST" && url.pathname === "/api/auth/native/ticket") {
    const body = await readJson(request);
    if (!isJsonObject(body)) {
      sendJson(response, 400, { error: "Adresse de retour native invalide." });
      return;
    }
    if (body.redirectUri !== NATIVE_REDIRECT_URI) {
      sendJson(response, 400, { error: "Adresse de retour native invalide." });
      return;
    }
    const session = getOAuthSession(request);
    if (!session) {
      sendJson(response, 401, { error: "Reconnecte-toi pour continuer." });
      return;
    }
    for (const [ticket, pending] of nativeAuthTickets) {
      if (pending.expiresAt <= Date.now()) nativeAuthTickets.delete(ticket);
    }
    const ticket = createNativeAuthTicket(session.email, session.provider);
    sendJson(response, 200, {
      redirectUrl: `${NATIVE_REDIRECT_URI}?ticket=${encodeURIComponent(ticket)}`,
    });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/logout") {
    const sessionId = getCookie(request, "atelier_session");
    if (sessionId) oauthSessions.delete(sessionId);
    activeAutoControlSessions.clear();
    cancelledAutoControlRuns.clear();
    const nativeToken = getRequestToken(request);
    if (nativeToken) nativeAuthTokens.delete(nativeToken);
    const secure = isSecureCookie(request) ? "; Secure" : "";
    response.setHeader(
      "set-cookie",
      `atelier_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`
    );
    sendJson(response, 200, { authenticated: false });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/control/stop") {
    const body = await readJson(request);
    const runId = String(body.runId || "").slice(0, 80);
    if (!/^[\w.-]{1,80}$/.test(runId)) {
      sendJson(response, 400, { error: "Identifiant de contrôle invalide." });
      return;
    }
    activeAutoControlSessions.delete(runId);
    cancelledAutoControlRuns.set(runId, Date.now() + AUTO_CONTROL_TTL_MS);
    const timer = setTimeout(() => cancelledAutoControlRuns.delete(runId), AUTO_CONTROL_TTL_MS);
    timer.unref();
    sendJson(response, 200, { stopped: true });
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
    const controlMode = body.controlMode === undefined ? "manual" : body.controlMode;
    const controlRunId = String(body.controlRunId || "").slice(0, 80);
    if (
      !/^[\w.-]{1,80}$/.test(sessionId) ||
      (!message && attachments.length === 0) ||
      message.length > 12000 ||
      !["manual", "auto"].includes(controlMode) ||
      (controlMode === "auto" && !/^[\w.-]{1,80}$/.test(controlRunId))
    ) {
      sendJson(response, 400, { error: "Message ou identifiant de session invalide." });
      return;
    }
    if (controlMode === "auto" && isAutoControlCancelled(controlRunId)) {
      cancelledAutoControlRuns.delete(controlRunId);
      sendJson(response, 200, {
        type: "answer",
        text: "Contrôle automatique arrêté avant son démarrage.",
        steps: [],
      });
      return;
    }
    const parts = [
      ...(message ? [{ text: message }] : [{ text: "Voici des pièces jointes." }]),
      {
        text: controlMode === "auto"
          ? "Mode de contrôle de l’ordinateur : AUTO. Tu peux enchaîner les gestes nécessaires à la demande sans approbation individuelle. Limite-toi aux gestes nécessaires puis arrête dès que la tâche est terminée. Les commandes et modifications de fichiers restent soumises à approbation."
          : "Mode de contrôle de l’ordinateur : MANUEL. Demande l’approbation de l’utilisateur avant chaque geste qui agit sur son ordinateur.",
      },
      ...attachmentsToParts(attachments),
    ];
    const mode = normalizeMode(body.mode);
    const state = getSession(sessionId, mode);
    if (controlMode === "auto") {
      activeAutoControlSessions.set(controlRunId, Date.now() + AUTO_CONTROL_TTL_MS);
    } else {
      activeAutoControlSessions.delete(controlRunId);
    }
    state.steps = [];
    let reply;
    try {
      const result = await state.chat.sendMessage(parts);
      reply = await processResult(
        sessionId,
        state,
        result,
        0,
        controlMode === "auto",
        controlRunId
      );
    } catch (error) {
      activeAutoControlSessions.delete(controlRunId);
      throw error;
    }
    if (reply.type !== "approval") activeAutoControlSessions.delete(controlRunId);
    sendJson(response, 200, { ...reply, steps: state.steps.splice(0) });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/approval") {
    const body = await readJson(request);
    if (typeof body.approvalId !== "string" || typeof body.approve !== "boolean") {
      sendJson(response, 400, { error: "Décision d’approbation invalide." });
      return;
    }
    const pending = pendingApprovals.get(body.approvalId);
    const state = pending?.turn.state;
    const controlRunId = pending?.turn.controlRunId;
    const reply = await resolveApproval(body.approvalId, body.approve);
    if (reply.type !== "approval" && controlRunId) activeAutoControlSessions.delete(controlRunId);
    sendJson(response, 200, { ...reply, steps: state?.steps?.splice(0) || [] });
    return;
  }

  // --- Onglet Code : explorateur de fichiers du projet (lecture seule) ---
  if (request.method === "GET" && url.pathname === "/api/files") {
    sendJson(response, 200, workspace.listDirectory(url.searchParams.get("path") || "."));
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/file") {
    sendJson(response, 200, workspace.readFileForView(url.searchParams.get("path") || ""));
    return;
  }

  // --- Onglet Navigateur : mode lecture d'une page publique ---
  if (request.method === "GET" && url.pathname === "/api/browse") {
    sendJson(response, 200, await workspace.readWebPage(url.searchParams.get("url") || ""));
    return;
  }

  // --- Onglet Terminal : commandes PowerShell tapées par l'utilisateur ---
  // Uniquement si le plug-in Terminal est activé (désactivé par défaut).
  if (request.method === "POST" && url.pathname === "/api/terminal") {
    if (!workspace.isPluginEnabled("terminal")) {
      sendJson(response, 403, { error: "Active le plug-in Terminal dans l’onglet Plug-ins pour utiliser le terminal." });
      return;
    }
    const body = await readJson(request);
    const command = typeof body.command === "string" ? body.command.trim() : "";
    if (!command || command.length > 4000) {
      sendJson(response, 400, { error: "Commande vide ou trop longue." });
      return;
    }
    const cwd = typeof body.cwd === "string" && body.cwd ? safePath(body.cwd) : ROOT;
    console.log(`[terminal] ${request.socket.remoteAddress} : ${command.slice(0, 200)}`);
    sendJson(response, 200, await runShell(command, { cwd }));
    return;
  }

  // --- Onglet Plug-ins : liste et activation ---
  if (request.method === "GET" && url.pathname === "/api/plugins") {
    sendJson(response, 200, { plugins: workspace.listPlugins() });
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/plugins") {
    const body = await readJson(request);
    if (typeof body.id !== "string" || typeof body.enabled !== "boolean") {
      sendJson(response, 400, { error: "Plug-in ou état invalide." });
      return;
    }
    sendJson(response, 200, { plugins: workspace.setPluginEnabled(body.id, body.enabled) });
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
    const fromGemini = /GoogleGenerativeAI/.test(error.message || "");
    if (status >= 500 || fromGemini) console.error(`[${new Date().toISOString()}] ${error.message}`);
    let message = error.message;
    if (fromGemini && status === 429) {
      const perDay = /PerDay/i.test(message);
      const retry = message.match(/retry in ([\dhms.]+)/i)?.[1]?.replace(/\.\d+s$/, "s");
      message = perDay
        ? `Quota gratuit de Gemini épuisé pour aujourd’hui${retry ? ` (réessaie dans ${retry})` : ""}. ` +
          "Chaque étape de l’agent (capture, clic…) compte comme une requête. Tous les modèles de secours sont aussi épuisés. Active la facturation sur Google AI Studio pour lever la limite."
        : "Trop de requêtes envoyées à Gemini en peu de temps. Attends une minute puis réessaie.";
    } else if (fromGemini && status === 503) {
      message = "Le modèle Gemini est surchargé pour le moment. Réessaie dans quelques instants.";
    } else if (fromGemini || status >= 500) {
      message = "L’agent n’a pas pu terminer cette action. Le détail de l’erreur est affiché dans le terminal du serveur.";
    }
    sendJson(response, fromGemini && status < 500 && status !== 429 ? 502 : status, { error: message });
  });
});

server.listen(PORT, HOST, () => {
  console.log(`Agent mobile prêt. Projet : ${ROOT}`);
  console.log(`Modèle : ${MODEL}${genAI ? "" : " (clé API manquante)"}`);
  if (genAI && MODELS.length > 1) console.log(`Modèles de secours : ${MODELS.slice(1).join(", ")}`);
  console.log(`Code d’accès : ${ACCESS_TOKEN}`);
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
