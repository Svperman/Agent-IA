// Plug-in Système : informations en lecture seule sur le PC (aucune modification).
function formatBytes(bytes) {
  return `${(bytes / 1024 ** 3).toFixed(1)} Go`;
}

module.exports = {
  id: "systeme",
  name: "Système",
  icon: "▦",
  description: "Date et heure, état du PC : système, processeur, mémoire, disques.",
  tools: [
    {
      name: "date_heure",
      description: "Donne la date et l’heure actuelles du PC.",
      parameters: { type: "object", properties: {} },
      run() {
        const now = new Date();
        return {
          output: `${now.toLocaleString("fr-FR", { dateStyle: "full", timeStyle: "medium" })} (fuseau ${Intl.DateTimeFormat().resolvedOptions().timeZone})`,
        };
      },
    },
    {
      name: "infos_systeme",
      description: "Résume l’état du PC : système, processeur, mémoire libre, espace disque, temps de fonctionnement.",
      parameters: { type: "object", properties: {} },
      run(args, { os, root }) {
        const lines = [
          `Système : ${os.type()} ${os.release()} (${os.arch()})`,
          `Processeur : ${os.cpus()[0]?.model || "inconnu"} × ${os.cpus().length}`,
          `Mémoire : ${formatBytes(os.freemem())} libres sur ${formatBytes(os.totalmem())}`,
          `Allumé depuis : ${Math.round(os.uptime() / 3600)} h`,
          `Node.js : ${process.version}`,
        ];
        // Espace disque lu directement (aucune commande lancée).
        const fs = require("node:fs");
        const path = require("node:path");
        const drives = process.platform === "win32"
          ? ["C:\\", "D:\\", "E:\\"].filter((drive) => fs.existsSync(drive))
          : [path.parse(root).root];
        const disks = drives.map((drive) => {
          try {
            const stat = fs.statfsSync(drive);
            return `${drive} ${formatBytes(stat.bavail * stat.bsize)} libres sur ${formatBytes(stat.blocks * stat.bsize)}`;
          } catch {
            return null;
          }
        }).filter(Boolean);
        if (disks.length) lines.push(`Disques :\n${disks.join("\n")}`);
        return { output: lines.join("\n") };
      },
    },
  ],
};
