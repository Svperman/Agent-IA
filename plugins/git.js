// Plug-in Git : consulte l'historique et les changements du projet
// (lecture seule : pas de commit, pas de push).
const { execFile } = require("node:child_process");

function git(args, cwd) {
  return new Promise((resolve) => {
    execFile("git", ["-c", "core.quotepath=false", ...args], { cwd, timeout: 15000, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error && !stdout) resolve({ error: String(stderr || error.message).slice(0, 2000) });
      else resolve({ output: String(stdout).slice(0, 30000) || "(rien)" });
    });
  });
}

module.exports = {
  id: "git",
  name: "Git",
  icon: "⑂",
  description: "Voir l’état, l’historique et les différences du dépôt Git (lecture seule).",
  tools: [
    {
      name: "git_etat",
      description: "Affiche la branche courante et les fichiers modifiés (git status).",
      parameters: { type: "object", properties: {} },
      run(args, { root }) {
        return git(["status", "--short", "--branch"], root);
      },
    },
    {
      name: "git_historique",
      description: "Affiche les derniers commits (git log).",
      parameters: { type: "object", properties: { nombre: { type: "number", description: "Nombre de commits, 20 par défaut" } } },
      run({ nombre }, { root }) {
        const count = Math.min(Math.max(Number(nombre) || 20, 1), 100);
        return git(["log", `-${count}`, "--date=short", "--format=%h %ad %an : %s"], root);
      },
    },
    {
      name: "git_differences",
      description: "Affiche les modifications non commitées (git diff), pour tout le projet ou un fichier.",
      parameters: { type: "object", properties: { fichier: { type: "string" } } },
      run({ fichier }, { root, safePath }) {
        const args = ["diff", "--stat", "--patch"];
        if (fichier) args.push("--", safePath(String(fichier)));
        return git(args, root);
      },
    },
  ],
};
