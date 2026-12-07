#!/usr/bin/env node
/**
 * Agent IA en ligne de commande - propulsé par l'API Gemini (gratuite)
 * ---------------------------------------------------------------------
 * Fonctionnement : boucle "tool use" comme Claude Code.
 * L'IA peut lire/écrire des fichiers, chercher dans le code, exécuter
 * des commandes shell, et garder une mémoire entre sessions.
 *
 * Installation :
 *   npm install
 *
 * Clé API (gratuite, sans carte bancaire) :
 *   1. Va sur https://aistudio.google.com/apikey
 *   2. Crée une clé API
 *   3. Windows PowerShell :  $env:GEMINI_API_KEY="ta_cle_ici"
 *      (ou crée un fichier .env avec GEMINI_API_KEY=ta_cle_ici)
 *
 * Lancement :
 *   node agent.js
 *
 * Commandes spéciales dans le chat :
 *   /plan on|off    -> active/désactive le mode "plan avant d'agir"
 *   /help           -> affiche l'aide
 *   exit            -> quitte
 */

const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { execSync } = require("child_process");
const { GoogleGenerativeAI } = require("@google/generative-ai");

// --- Config ---------------------------------------------------------
const WORKDIR = process.cwd();
const MEMORY_FILE = path.join(WORKDIR, ".agent-memory.md");
const DOT_ENV = loadDotEnv();
const API_KEY = process.env.GEMINI_API_KEY || DOT_ENV.GEMINI_API_KEY;
// Même modèle que l'application (GEMINI_MODEL dans .env), sinon le défaut.
const MODEL_NAME = process.env.GEMINI_MODEL || DOT_ENV.GEMINI_MODEL || "gemini-3.6-flash";

// Au-delà de ce nombre d'entrées dans l'historique, on résume les plus
// anciennes pour économiser des tokens et rester cohérent sur les
// sessions longues.
const HISTORY_SUMMARY_THRESHOLD = 20;
const HISTORY_KEEP_RECENT = 6;

if (!API_KEY) {
  console.error(
    "\n[Erreur] Aucune clé API trouvée.\n" +
      "Crée une clé gratuite sur https://aistudio.google.com/apikey\n" +
      "puis définis GEMINI_API_KEY (variable d'environnement ou fichier .env).\n"
  );
  process.exit(1);
}

// Lit .env comme mobile-server.js : tolère un BOM en début de fichier, les
// espaces, les fins de ligne Windows et les guillemets autour des valeurs.
function loadDotEnv() {
  const values = {};
  for (const envPath of [path.join(WORKDIR, ".env"), path.join(__dirname, ".env")]) {
    if (!fs.existsSync(envPath)) continue;
    for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (match && values[match[1]] === undefined) {
        values[match[1]] = match[2].replace(/^(['"])(.*)\1$/, "$2");
      }
    }
  }
  return values;
}

// --- Sécurité : on reste cantonné au dossier courant ----------------
// Fichiers jamais lus ni écrits par l'agent : leur contenu partirait chez
// Gemini (ex. la clé API de .env). Mêmes règles que mobile-server.js.
const PROTECTED_NAMES = new Set([
  ".git", ".ssh", ".aws", ".npmrc", ".pypirc", "node_modules",
  "credentials", "credentials.json", "secrets", "secrets.json", "id_rsa", "id_ed25519",
]);

function isProtectedPath(relPath) {
  return relPath.split(/[\\/]/).some((part) => {
    const name = part.toLowerCase();
    return (
      PROTECTED_NAMES.has(name) ||
      name.startsWith(".env") ||
      [".pem", ".key", ".p12", ".pfx"].some((ext) => name.endsWith(ext))
    );
  });
}

function isWithinWorkdir(candidate) {
  // path.relative et non startsWith : "C:\projet-secret" commence par
  // "C:\projet" mais n'est pas dedans.
  const rel = path.relative(WORKDIR_REAL, candidate);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

const WORKDIR_REAL = fs.realpathSync(WORKDIR);

function resolveSafe(relPath) {
  if (typeof relPath !== "string" || relPath.includes("\0")) {
    throw new Error("Chemin invalide.");
  }
  const abs = path.resolve(WORKDIR_REAL, relPath);
  if (!isWithinWorkdir(abs)) {
    throw new Error("Accès refusé en dehors du dossier de travail.");
  }
  const rel = path.relative(WORKDIR_REAL, abs);
  if (rel && isProtectedPath(rel)) {
    throw new Error("Ce chemin est protégé (secrets ou dossier système).");
  }
  // Suit les liens symboliques : le chemin réel doit aussi rester dans le dossier.
  let existing = abs;
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  if (!isWithinWorkdir(fs.realpathSync(existing))) {
    throw new Error("Accès refusé en dehors du dossier de travail.");
  }
  return abs;
}

// --- Mémoire persistante entre sessions ------------------------------
function loadMemory() {
  if (!fs.existsSync(MEMORY_FILE)) return null;
  const content = fs.readFileSync(MEMORY_FILE, "utf8").trim();
  return content || null;
}

function appendMemory(note) {
  const timestamp = new Date().toISOString().slice(0, 16).replace("T", " ");
  const line = `- [${timestamp}] ${note}\n`;
  fs.appendFileSync(MEMORY_FILE, line, "utf8");
}

// --- Définition des outils (function calling) ------------------------
const tools = [
  {
    functionDeclarations: [
      {
        name: "read_file",
        description: "Lit le contenu d'un fichier texte.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Chemin relatif du fichier" },
          },
          required: ["path"],
        },
      },
      {
        name: "write_file",
        description: "Écrit (ou écrase) le contenu d'un fichier texte.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Chemin relatif du fichier" },
            content: { type: "string", description: "Contenu complet à écrire" },
          },
          required: ["path", "content"],
        },
      },
      {
        name: "list_directory",
        description: "Liste les fichiers et dossiers d'un répertoire.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: "Chemin relatif du dossier (défaut: '.')" },
          },
        },
      },
      {
        name: "search_code",
        description:
          "Recherche un motif texte (ou regex simple) dans les fichiers du projet, " +
          "comme grep -rn. Utile pour localiser où une fonction/variable est utilisée " +
          "avant de faire une modification.",
        parameters: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "Motif à rechercher" },
            path: {
              type: "string",
              description: "Dossier ou fichier où chercher (défaut: '.')",
            },
          },
          required: ["pattern"],
        },
      },
      {
        name: "run_command",
        description:
          "Exécute une commande shell dans le dossier de travail et retourne la sortie.",
        parameters: {
          type: "object",
          properties: {
            command: { type: "string", description: "Commande shell à exécuter" },
          },
          required: ["command"],
        },
      },
      {
        name: "save_memory",
        description:
          "Enregistre une information durable à retenir pour les prochaines sessions " +
          "(préférences du projet, décisions prises, choses à ne pas refaire...). " +
          "Écrit dans .agent-memory.md, relu au démarrage de chaque session.",
        parameters: {
          type: "object",
          properties: {
            note: { type: "string", description: "Note courte et durable à mémoriser" },
          },
          required: ["note"],
        },
      },
    ],
  },
];

// --- Implémentation réelle des outils --------------------------------
function executeTool(name, args) {
  try {
    switch (name) {
      case "read_file": {
        const p = resolveSafe(args.path);
        return { output: fs.readFileSync(p, "utf8") };
      }
      case "write_file": {
        const p = resolveSafe(args.path);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, args.content, "utf8");
        return { output: `Fichier écrit : ${args.path}` };
      }
      case "list_directory": {
        const p = resolveSafe(args.path || ".");
        const entries = fs.readdirSync(p, { withFileTypes: true });
        const listing = entries
          .filter((e) => !isProtectedPath(e.name))
          .map((e) => (e.isDirectory() ? `[dir]  ${e.name}` : `[file] ${e.name}`))
          .join("\n");
        return { output: listing || "(dossier vide)" };
      }
      case "search_code": {
        const target = resolveSafe(args.path || ".");
        const results = [];
        
        function searchInDir(currentPath) {
          if (results.length > 200) return;
          const entries = fs.readdirSync(currentPath, { withFileTypes: true });
          
          for (const entry of entries) {
            // Saute aussi .env, clés, etc. : sinon la recherche enverrait
            // leur contenu à Gemini.
            if (isProtectedPath(entry.name)) continue;
            const fullPath = path.join(currentPath, entry.name);
            if (entry.isDirectory()) {
              searchInDir(fullPath);
            } else {
              try {
                const content = fs.readFileSync(fullPath, "utf8");
                const lines = content.split("\n");
                lines.forEach((line, i) => {
                  if (line.includes(args.pattern) || new RegExp(args.pattern).test(line)) {
                    results.push(`${entry.name}:${i + 1}: ${line.trim()}`);
                  }
                });
              } catch (e) {
                // Ignore les fichiers illisibles
              }
            }
          }
        }

        try {
          searchInDir(target);
          return { output: results.slice(0, 200).join("\n") || "(aucun résultat)" };
        } catch (err) {
          return { error: String(err.message) };
        }
      }
      case "run_command": {
        const out = execSync(args.command, {
          cwd: WORKDIR,
          encoding: "utf8",
          timeout: 30000,
          maxBuffer: 5 * 1024 * 1024,
        });
        return { output: out || "(pas de sortie)" };
      }
      case "save_memory": {
        appendMemory(args.note);
        return { output: "Mémorisé pour les prochaines sessions." };
      }
      default:
        return { error: `Outil inconnu : ${name}` };
    }
  } catch (err) {
    return { error: String(err.message || err) };
  }
}

// --- Confirmation avant les actions qui modifient le système ----------
const DESTRUCTIVE_TOOLS = new Set(["write_file", "run_command"]);

function askConfirmation(rl, question) {
  return new Promise((resolve) => {
    rl.question(question, (answer) => resolve(answer.trim().toLowerCase()));
  });
}

// --- Session de chat ---------------------------------------------------
// Remplace model.startChat() de @google/generative-ai : sa session envoie les
// résultats d'outils avec le rôle « function », que les modèles Gemini récents
// refusent (« Role 'function' is not supported »). Ici tout ce que l'on envoie
// a le rôle « user », et l'historique n'avance que si Gemini a répondu.
function startChat(model, initialHistory = []) {
  const history = [...initialHistory];
  return {
    async getHistory() {
      return history.slice();
    },
    async sendMessage(request) {
      const parts = (Array.isArray(request) ? request : [request]).map((part) =>
        typeof part === "string" ? { text: part } : part
      );
      const content = { role: "user", parts };
      const result = await model.generateContent({ contents: [...history, content] });
      const reply = result.response.candidates?.[0]?.content;
      if (reply?.parts?.length) history.push(content, { role: "model", parts: reply.parts });
      return result;
    },
  };
}

// --- Résumé de contexte pour les sessions longues ---------------------
function summarizeEntryForText(entry) {
  const parts = entry.parts || [];
  const bits = parts.map((p) => {
    if (p.text) return p.text;
    if (p.functionCall) return `[appel outil: ${p.functionCall.name}]`;
    if (p.functionResponse) return `[résultat outil: ${p.functionResponse.name}]`;
    return "";
  });
  return `${entry.role}: ${bits.join(" ").slice(0, 400)}`;
}

// Un tour "propre" commence par un message texte de l'utilisateur (pas par
// une réponse d'outil). Couper ailleurs séparerait un appel d'outil de son
// résultat, ce que l'API Gemini refuse.
function isUserTextTurn(entry) {
  const parts = entry.parts || [];
  return (
    entry.role === "user" &&
    parts.some((p) => p.text) &&
    !parts.some((p) => p.functionResponse)
  );
}

function findCutIndex(history) {
  const target = history.length - HISTORY_KEEP_RECENT;
  // D'abord le premier début de tour propre parmi les échanges récents...
  for (let i = Math.max(target, 1); i < history.length; i++) {
    if (isUserTextTurn(history[i])) return i;
  }
  // ...sinon le dernier avant eux (on garde alors un peu plus d'historique).
  for (let i = target - 1; i > 0; i--) {
    if (isUserTextTurn(history[i])) return i;
  }
  return -1;
}

async function summarizeHistoryIfNeeded(genAI, chat, systemInstruction) {
  const history = await chat.getHistory();
  if (history.length <= HISTORY_SUMMARY_THRESHOLD) return chat;

  const cut = findCutIndex(history);
  if (cut <= 0) return chat; // aucun point de coupe sûr : on garde tout
  const older = history.slice(0, cut);
  const recent = history.slice(cut);

  const transcript = older.map(summarizeEntryForText).join("\n");

  try {
    const summarizer = genAI.getGenerativeModel({ model: MODEL_NAME });
    const result = await summarizer.generateContent(
      "Résume en 5-8 phrases denses, en français, les échanges suivants entre un " +
        "utilisateur et un agent de développement, en gardant uniquement les " +
        "informations utiles pour la suite du travail (décisions, fichiers touchés, " +
        "état actuel de la tâche) :\n\n" +
        transcript
    );
    const summaryText = result.response.text();

    const newHistory = [
      { role: "user", parts: [{ text: "Résumé du contexte précédent de cette session :" }] },
      { role: "model", parts: [{ text: summaryText }] },
      ...recent,
    ];

    console.log("\n[Contexte résumé pour économiser des tokens sur cette longue session]");

    // La consigne système (et la mémoire) est passée explicitement : avant, elle
    // était perdue dès le deuxième résumé.
    const model = genAI.getGenerativeModel({ model: MODEL_NAME, tools, systemInstruction });
    return startChat(model, newHistory);
  } catch (err) {
    // En cas d'échec du résumé, on continue avec l'historique complet.
    console.error(`[Avertissement] Résumé du contexte impossible : ${err.message}`);
    return chat;
  }
}

// --- Boucle principale de l'agent -------------------------------------
async function main() {
  const genAI = new GoogleGenerativeAI(API_KEY);

  const memory = loadMemory();
  const systemInstruction =
    "Tu es un agent de développement local. Tu peux lire/écrire des fichiers, " +
    "chercher dans le code, exécuter des commandes shell dans le dossier de " +
    "travail courant, et enregistrer des informations durables avec save_memory. " +
    "Explique brièvement ce que tu fais avant d'agir. Réponds en français." +
    (memory
      ? `\n\nVoici ce que tu as retenu des sessions précédentes sur ce projet :\n${memory}`
      : "");

  let model = genAI.getGenerativeModel({ model: MODEL_NAME, tools, systemInstruction });
  let chat = startChat(model);

  let planMode = false;

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  console.log("=== Agent Gemini local ===");
  console.log(`Dossier de travail : ${WORKDIR}`);
  if (memory) console.log("(Mémoire des sessions précédentes chargée)");
  console.log("Tape ta demande, '/help' pour les commandes, ou 'exit' pour quitter.\n");

  // Fin de l'entrée (Ctrl+D, ou commandes envoyées par un pipe) : on quitte
  // proprement au lieu de planter sur « readline was closed ».
  let inputClosed = false;
  rl.on("close", () => { inputClosed = true; });
  const ask = () =>
    inputClosed
      ? Promise.resolve("exit")
      : new Promise((resolve) => rl.question("\nVous > ", resolve));

  while (true) {
    const userInputRaw = await ask();
    const userInput = userInputRaw.trim();
    if (["exit", "quit"].includes(userInput.toLowerCase())) break;
    if (!userInput) continue;

    // --- Commandes locales ---
    if (userInput.startsWith("/")) {
      const [cmd, arg] = userInput.slice(1).split(/\s+/);
      if (cmd === "help") {
        console.log(
          "\nCommandes disponibles :\n" +
            "  /plan on    -> active le mode plan (propose un plan avant d'agir)\n" +
            "  /plan off   -> désactive le mode plan\n" +
            "  exit        -> quitte l'agent\n"
        );
      } else if (cmd === "plan") {
        if (arg === "on") planMode = true;
        else if (arg === "off") planMode = false;
        else planMode = !planMode;
        console.log(`\n[Mode plan ${planMode ? "activé" : "désactivé"}]`);
      } else {
        console.log(`\n[Commande inconnue : /${cmd}. Tape /help pour la liste.]`);
      }
      continue;
    }

    const messageToSend = planMode
      ? `${userInput}\n\n[Mode plan actif : présente d'abord un plan d'action clair en ` +
        `texte, SANS appeler d'outil. Attends que je tape "go" avant d'exécuter quoi que ce soit.]`
      : userInput;

    try {
      chat = await summarizeHistoryIfNeeded(genAI, chat, systemInstruction);

      let result = await chat.sendMessage(messageToSend);

      // Boucle d'outils compatible avec les exigences strictes de l'API Gemini
      while (true) {
        const calls = result.response.functionCalls();
        if (!calls || calls.length === 0) break;

        const functionResponseParts = [];

        for (const call of calls) {
          console.log(`\n[Outil] ${call.name}(${JSON.stringify(call.args)})`);

          if (DESTRUCTIVE_TOOLS.has(call.name)) {
            const answer = await askConfirmation(
              rl,
              "  -> Autoriser cette action ? (o/n) "
            );
            if (answer !== "o" && answer !== "oui") {
              functionResponseParts.push({
                functionResponse: {
                  name: call.name,
                  response: { error: "Action refusée par l'utilisateur." },
                },
              });
              continue;
            }
          }

          const toolResult = executeTool(call.name, call.args || {});
          console.log(
            `  -> ${(toolResult.output || toolResult.error || "").slice(0, 500)}`
          );
          
          functionResponseParts.push({
            functionResponse: {
              name: call.name,
              response: toolResult,
            },
          });
        }

        // Les résultats d'outils partent avec le rôle « user » (voir startChat).
        result = await chat.sendMessage(functionResponseParts);
      }

      console.log(`\nAgent > ${result.response.text()}`);
    } catch (err) {
      console.error(`\n[Erreur] ${err.message || err}`);
    }
  }

  rl.close();
  console.log("\nÀ bientôt.");
}

main();