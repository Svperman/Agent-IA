// Plug-in Terminal : exécute des commandes PowerShell sur le PC.
// Désactivé par défaut. L'agent doit obtenir ton approbation pour CHAQUE
// commande (bouton Approuver dans l'app) ; l'onglet Terminal ne marche que si
// ce plug-in est activé.
const { spawn } = require("node:child_process");

const MAX_OUTPUT = 60 * 1024;
const DEFAULT_TIMEOUT_MS = 120 * 1000;

function runShell(command, { cwd, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const isWindows = process.platform === "win32";
    const shell = isWindows ? "powershell.exe" : "/bin/sh";
    // Commande encodée (UTF-16) et sortie en UTF-8 : les accents passent dans les deux sens.
    const script = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; $OutputEncoding=[Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'
${command}`;
    const args = isWindows
      ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]
      : ["-c", command];
    const started = Date.now();
    let output = "";
    let truncated = false;
    const child = spawn(shell, args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const append = (chunk) => {
      if (output.length >= MAX_OUTPUT) { truncated = true; return; }
      output += chunk.toString("utf8");
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer = setTimeout(() => {
      output += `\n[Arrêtée après ${Math.round(timeoutMs / 1000)} s]`;
      child.kill();
    }, timeoutMs);
    const finish = (code, error) => {
      clearTimeout(timer);
      let text = output.slice(0, MAX_OUTPUT).replace(/\r\n/g, "\n").trimEnd();
      if (truncated) text += "\n[Sortie tronquée]";
      if (error) text += `${text ? "\n" : ""}${error}`;
      resolve({ exitCode: code, output: text || "(aucune sortie)", durationMs: Date.now() - started });
    };
    child.on("error", (error) => finish(-1, error.message));
    child.on("close", (code) => finish(code ?? -1));
  });
}

module.exports = {
  id: "terminal",
  name: "Terminal",
  icon: ">_",
  defaultEnabled: false,
  description: "Exécute des commandes PowerShell sur ton PC. Chaque commande lancée par l’agent attend ton approbation.",
  runShell,
  tools: [
    {
      name: "executer_commande",
      description:
        "Exécute une commande PowerShell sur le PC de l'utilisateur et renvoie la sortie (stdout + stderr) et le code de sortie. " +
        "Utilise-la pour lancer des scripts, des tests, npm, git, installer, inspecter le système. " +
        "Une commande par appel, non interactive (pas de saisie clavier attendue). Délai maximal : 120 s.",
      requiresApproval: true,
      parameters: {
        type: "object",
        properties: {
          commande: { type: "string", description: "La commande PowerShell à exécuter." },
          dossier: { type: "string", description: "Dossier de travail, relatif au projet (optionnel, par défaut la racine)." },
        },
        required: ["commande"],
      },
      async run(args, { root, safePath }) {
        const command = String(args.commande || "").trim();
        if (!command) return { error: "Commande vide." };
        const cwd = args.dossier ? safePath(String(args.dossier)) : root;
        const result = await runShell(command, { cwd });
        return { output: `Code de sortie : ${result.exitCode}\n${result.output}` };
      },
    },
  ],
};
