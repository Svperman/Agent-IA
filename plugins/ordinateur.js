// Plug-in Contrôle de l'ordinateur : capture d'écran, souris, clavier.
// S'appuie sur la bibliothèque @nut-tree-fork/nut-js (npm install @nut-tree-fork/nut-js).
// Désactivé par défaut. La capture d'écran est directe ; chaque action
// (clic, glisser-déposer, saisie, touche, défilement, ouverture d'app) attend ton
// approbation en mode Manuel.
const { spawn } = require("node:child_process");

let nut = null;
function loadNut() {
  if (!nut) {
    try {
      nut = require("@nut-tree-fork/nut-js");
    } catch {
      throw new Error("Bibliothèque manquante : lance « npm install @nut-tree-fork/nut-js » dans le dossier du projet.");
    }
    nut.mouse.config.autoDelayMs = 20;
    nut.mouse.config.mouseSpeed = 3000;
    nut.keyboard.config.autoDelayMs = 4;
  }
  return nut;
}

const MAX_IMAGE_WIDTH = 1366;
// Dernière capture : sert à convertir les coordonnées de l'image en coordonnées souris.
let lastCapture = null;

// Les gestes sont exécutés l'un après l'autre, jamais en parallèle.
let queue = Promise.resolve();
function serial(task) {
  const run = queue.then(task);
  queue = run.catch(() => {});
  return run;
}

function toScreen(x, y) {
  if (!lastCapture) throw new Error("Prends d’abord une capture d’écran (capture_ecran) pour connaître les coordonnées.");
  const nx = Number(x);
  const ny = Number(y);
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) throw new Error("Coordonnées invalides.");
  if (nx < 0 || ny < 0 || nx >= lastCapture.imageWidth || ny >= lastCapture.imageHeight) {
    throw new Error(`Coordonnées hors de l’image (${lastCapture.imageWidth}×${lastCapture.imageHeight}).`);
  }
  return new (loadNut().Point)(
    Math.round(nx * lastCapture.toMouseX),
    Math.round(ny * lastCapture.toMouseY)
  );
}

async function capture() {
  const { screen, mouse, imageToJimp } = loadNut();
  const grabbed = await screen.grab(); // pixels physiques
  const [mouseWidth, mouseHeight, cursor] = await Promise.all([screen.width(), screen.height(), mouse.getPosition()]);
  const image = await imageToJimp(grabbed);
  if (image.bitmap.width > MAX_IMAGE_WIDTH) image.resize(MAX_IMAGE_WIDTH, nut.Jimp?.AUTO ?? -1);
  image.quality(70);
  const buffer = await image.getBufferAsync("image/jpeg");
  const imageWidth = image.bitmap.width;
  const imageHeight = image.bitmap.height;
  lastCapture = {
    imageWidth,
    imageHeight,
    toMouseX: mouseWidth / imageWidth,
    toMouseY: mouseHeight / imageHeight,
  };
  return {
    imageWidth,
    imageHeight,
    width: grabbed.width,
    height: grabbed.height,
    cursorX: Math.round(cursor.x / lastCapture.toMouseX),
    cursorY: Math.round(cursor.y / lastCapture.toMouseY),
    data: buffer.toString("base64"),
  };
}

// Après chaque geste, on joint directement une nouvelle capture : l'agent voit
// le résultat sans dépenser une requête Gemini de plus pour appeler capture_ecran.
async function withCapture(output, delayMs = 700) {
  await new Promise((resolve) => setTimeout(resolve, delayMs));
  try {
    const info = await serial(capture);
    return {
      output: `${output} Nouvelle capture jointe (${info.imageWidth}×${info.imageHeight}) : vérifie le résultat dessus, inutile d’appeler capture_ecran.`,
      image: { mimeType: "image/jpeg", data: info.data },
    };
  } catch (error) {
    return { output: `${output} (Capture de vérification impossible : ${error.message})` };
  }
}

// --- Raccourcis clavier : « ctrl+c », « alt+f4 », « entree », « win+r »… ---
const KEY_ALIASES = {
  ctrl: "LeftControl", control: "LeftControl", alt: "LeftAlt", shift: "LeftShift", maj: "LeftShift",
  win: "LeftSuper", windows: "LeftSuper", cmd: "LeftSuper",
  enter: "Enter", entree: "Enter", entrée: "Enter", return: "Enter",
  tab: "Tab", esc: "Escape", escape: "Escape", echap: "Escape", échap: "Escape",
  backspace: "Backspace", retour: "Backspace", delete: "Delete", del: "Delete", suppr: "Delete",
  space: "Space", espace: "Space",
  up: "Up", haut: "Up", down: "Down", bas: "Down", left: "Left", gauche: "Left", right: "Right", droite: "Right",
  home: "Home", debut: "Home", début: "Home", end: "End", fin: "End",
  pageup: "PageUp", pagedown: "PageDown", insert: "Insert", inser: "Insert",
  printscreen: "Print", capslock: "CapsLock", menu: "Menu",
};
function parseKey(name) {
  const { Key } = loadNut();
  const raw = name.trim().toLowerCase().replace(/^\{|\}$/g, "");
  let keyName = KEY_ALIASES[raw];
  if (!keyName && /^[a-z]$/.test(raw)) keyName = raw.toUpperCase();
  if (!keyName && /^[0-9]$/.test(raw)) keyName = `Num${raw}`;
  if (!keyName && /^f([1-9]|1[0-2])$/.test(raw)) keyName = raw.toUpperCase();
  if (!keyName || Key[keyName] === undefined) throw new Error(`Touche inconnue : « ${name} ».`);
  return Key[keyName];
}

// Ouvre une application, un fichier ou une URL avec « start » de Windows.
// La cible est filtrée : aucun caractère qui permettrait d'enchaîner une autre commande.
function openTarget(target) {
  if (process.platform !== "win32") throw new Error("Ouverture d’application disponible uniquement sous Windows.");
  if (/[&|<>^"%\r\n]/.test(target)) throw new Error("Cible refusée : caractères spéciaux interdits (& | < > ^ \" %).");
  return new Promise((resolve, reject) => {
    const child = spawn("cmd.exe", ["/d", "/c", "start", '""', target], { windowsHide: true, stdio: "ignore", windowsVerbatimArguments: false });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`Impossible d’ouvrir « ${target} » (code ${code}).`))));
  });
}

const point = {
  x: { type: "number", description: "Abscisse en pixels dans la DERNIÈRE capture d’écran." },
  y: { type: "number", description: "Ordonnée en pixels dans la DERNIÈRE capture d’écran." },
};

const plugin = {
  id: "ordinateur",
  name: "Contrôle de l’ordinateur",
  icon: "🖱",
  defaultEnabled: false,
  description: "L’agent observe et contrôle l’écran du PC. En mode Manuel, chaque geste attend ton approbation; en Auto, tu peux l’arrêter à tout moment.",
  tools: [
    {
      name: "capture_ecran",
      description:
        "Prend une capture de l'écran principal du PC et te la montre. Fais-la avant toute action de souris : " +
        "les coordonnées des autres outils se lisent sur la dernière capture. Les actions (clic, saisie, touches…) renvoient déjà une capture à jour : ne l'appelle que si tu n'as pas d'image récente.",
      parameters: { type: "object", properties: {} },
      async run() {
        const info = await serial(capture);
        return {
          output: `Capture ${info.imageWidth}×${info.imageHeight} px (écran réel ${info.width}×${info.height}). Pointeur vers (${info.cursorX}, ${info.cursorY}).`,
          image: { mimeType: "image/jpeg", data: info.data },
        };
      },
    },
    {
      name: "cliquer",
      description: "Clique à une position de la dernière capture d'écran.",
      requiresApproval: true,
      parameters: {
        type: "object",
        properties: {
          ...point,
          bouton: { type: "string", enum: ["gauche", "droit"], description: "Bouton de la souris (gauche par défaut)." },
          double: { type: "boolean", description: "Double-clic (faux par défaut)." },
        },
        required: ["x", "y"],
      },
      async run(args) {
        const target = toScreen(args.x, args.y);
        await serial(async () => {
          const { mouse, Button } = loadNut();
          await mouse.setPosition(target);
          if (args.double) await mouse.doubleClick(Button.LEFT);
          else await mouse.click(args.bouton === "droit" ? Button.RIGHT : Button.LEFT);
        });
        return { output: `${args.double ? "Double-clic" : "Clic"} ${args.bouton === "droit" ? "droit " : ""}en (${args.x}, ${args.y}).` };
      },
    },
    {
      name: "glisser_deposer",
      description: "Maintient le bouton gauche, déplace le pointeur et le relâche entre deux positions de la dernière capture. Pour déplacer un fichier, sélectionner du texte ou réorganiser un élément.",
      requiresApproval: true,
      parameters: {
        type: "object",
        properties: {
          x_depart: { type: "number", description: "Abscisse de départ dans la DERNIÈRE capture." },
          y_depart: { type: "number", description: "Ordonnée de départ dans la DERNIÈRE capture." },
          x_arrivee: { type: "number", description: "Abscisse d’arrivée dans la DERNIÈRE capture." },
          y_arrivee: { type: "number", description: "Ordonnée d’arrivée dans la DERNIÈRE capture." },
          etapes: { type: "number", description: "Nombre d'étapes du mouvement, de 3 à 30 (12 par défaut)." },
        },
        required: ["x_depart", "y_depart", "x_arrivee", "y_arrivee"],
      },
      async run(args) {
        const start = toScreen(args.x_depart, args.y_depart);
        const end = toScreen(args.x_arrivee, args.y_arrivee);
        const steps = Math.min(30, Math.max(3, Math.round(Number(args.etapes) || 12)));
        await serial(async () => {
          const { mouse, Button, Point } = loadNut();
          await mouse.setPosition(start);
          await mouse.pressButton(Button.LEFT);
          try {
            for (let i = 1; i <= steps; i++) {
              await mouse.setPosition(new Point(
                Math.round(start.x + ((end.x - start.x) * i) / steps),
                Math.round(start.y + ((end.y - start.y) * i) / steps)
              ));
            }
          } finally {
            await mouse.releaseButton(Button.LEFT);
          }
        });
        return { output: `Glisser-déposer de (${args.x_depart}, ${args.y_depart}) à (${args.x_arrivee}, ${args.y_arrivee}).` };
      },
    },
    {
      name: "taper_texte",
      description: "Tape du texte au clavier dans la fenêtre active (clique d'abord dans le bon champ). Les retours à la ligne deviennent Entrée.",
      requiresApproval: true,
      parameters: {
        type: "object",
        properties: { texte: { type: "string", description: "Le texte à taper." } },
        required: ["texte"],
      },
      async run(args) {
        const text = String(args.texte || "");
        if (!text) return { error: "Texte vide." };
        if (text.length > 5000) return { error: "Texte trop long (5000 caractères maximum)." };
        await serial(async () => {
          const { keyboard, Key } = loadNut();
          const lines = text.replace(/\r\n/g, "\n").split("\n");
          for (let i = 0; i < lines.length; i++) {
            if (lines[i]) await keyboard.type(lines[i]);
            if (i < lines.length - 1) await keyboard.type(Key.Enter);
          }
        });
        return { output: `Texte tapé (${text.length} caractères).` };
      },
    },
    {
      name: "appuyer_touches",
      description:
        "Appuie sur une touche ou un raccourci. Touches séparées par + pour un raccourci, par des espaces pour une suite : " +
        "« entree », « tab », « echap », « retour » (effacer), « suppr », « haut », « bas », « gauche », « droite », « f5 », " +
        "« ctrl+c », « ctrl+v », « ctrl+s », « alt+f4 », « alt+tab », « shift+tab », « win+r », « win+d », « ctrl+shift+esc ». " +
        "Exemple de suite : « tab tab entree ».",
      requiresApproval: true,
      parameters: {
        type: "object",
        properties: { touches: { type: "string", description: "Raccourci(s), ex. « ctrl+c » ou « tab tab entree »." } },
        required: ["touches"],
      },
      async run(args) {
        const keys = String(args.touches || "").trim();
        if (!keys || keys.length > 200) return { error: "Touches invalides." };
        const combos = keys.split(/\s+/).map((combo) => combo.split("+").filter(Boolean).map(parseKey));
        if (combos.length > 20) return { error: "Trop de touches (20 raccourcis maximum)." };
        await serial(async () => {
          const { keyboard } = loadNut();
          for (const combo of combos) {
            await keyboard.pressKey(...combo);
            await keyboard.releaseKey(...combo.reverse());
          }
        });
        return { output: `Touches envoyées : ${keys}` };
      },
    },
    {
      name: "defiler",
      description: "Fait défiler la molette de la souris à une position de la dernière capture.",
      requiresApproval: true,
      parameters: {
        type: "object",
        properties: {
          ...point,
          direction: { type: "string", enum: ["haut", "bas"], description: "Sens du défilement." },
          crans: { type: "number", description: "Nombre de crans (1 à 20, 5 par défaut)." },
        },
        required: ["x", "y", "direction"],
      },
      async run(args) {
        const target = toScreen(args.x, args.y);
        const notches = Math.min(20, Math.max(1, Math.round(Number(args.crans) || 5)));
        await serial(async () => {
          const { mouse } = loadNut();
          await mouse.setPosition(target);
          if (args.direction === "haut") await mouse.scrollUp(notches * 120);
          else await mouse.scrollDown(notches * 120);
        });
        return { output: `Défilement vers le ${args.direction} de ${notches} crans.` };
      },
    },
    {
      name: "ouvrir_application",
      description: "Ouvre une application, un fichier ou une adresse web sur le PC (ex. notepad, calc, explorer, chrome, https://…, C:\\chemin\\fichier.pdf).",
      requiresApproval: true,
      parameters: {
        type: "object",
        properties: { cible: { type: "string", description: "Nom de l'application, chemin ou URL." } },
        required: ["cible"],
      },
      async run(args) {
        const target = String(args.cible || "").trim();
        if (!target) return { error: "Cible vide." };
        await openTarget(target);
        return { output: `Ouvert : ${target}.` };
      },
    },
  ],
};

for (const tool of plugin.tools) {
  if (!tool.requiresApproval) continue;
  const run = tool.run;
  tool.run = async (args) => {
    const result = await run(args);
    if (!result || result.error) return result;
    return withCapture(result.output, tool.name === "ouvrir_application" ? 1500 : 700);
  };
}

module.exports = plugin;
