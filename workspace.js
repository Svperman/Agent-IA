// Espace de travail de l'Atelier : explorateur de fichiers,
// navigateur (mode lecture) et plug-ins. Séparé de mobile-server.js pour
// garder le serveur lisible.
const dns = require("node:dns").promises;
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const MAX_VIEW_BYTES = 300 * 1024;
const MAX_PAGE_BYTES = 3 * 1024 * 1024;
const MAX_PAGE_TEXT = 60000;

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function clip(text, max) {
  const value = String(text || "");
  return value.length > max ? `${value.slice(0, max)}\n… (sortie tronquée)` : value;
}

function isPrivateAddress(address) {
  if (net.isIPv4(address)) {
    const [a, b] = address.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  const lower = address.toLowerCase();
  if (lower.startsWith("::ffff:")) return isPrivateAddress(lower.slice(7));
  return (
    lower === "::" || lower === "::1" ||
    lower.startsWith("fc") || lower.startsWith("fd") ||
    lower.startsWith("fe8") || lower.startsWith("fe9") ||
    lower.startsWith("fea") || lower.startsWith("feb")
  );
}

async function assertPublicUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw badRequest("Adresse web invalide.");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw badRequest("Seules les adresses http(s) publiques sont acceptées.");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = net.isIP(host)
    ? [host]
    : (await dns.lookup(host, { all: true }).catch(() => {
        throw badRequest("Site introuvable.");
      })).map((entry) => entry.address);
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    // Le mode lecture tourne sur le PC : on l'empêche de viser le réseau local
    // (box, imprimantes, autres PC), même si l'agent le demande.
    throw badRequest("Les adresses du réseau local ne sont pas accessibles en mode lecture.");
  }
  return url;
}

function decodeEntities(text) {
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", eacute: "é", egrave: "è", agrave: "à", ccedil: "ç", ecirc: "ê", ocirc: "ô", ucirc: "û", icirc: "î", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", hellip: "…", mdash: "—", ndash: "–" };
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
    if (code[0] === "#") {
      const value = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(value) && value > 0 && value < 0x110000 ? String.fromCodePoint(value) : match;
    }
    return named[code.toLowerCase()] ?? match;
  });
}

// Une balise HTML, guillemets compris (un attribut peut contenir « > »).
const TAG = /<\/?[a-z!][^>"']*(?:(?:"[^"]*"|'[^']*')[^>"']*)*>/gi;

function htmlToText(html) {
  const title = decodeEntities((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "").trim());
  const links = [];
  // Garde le contenu principal (<main> ou <article>) et retire menus,
  // barres latérales et pieds de page.
  let content = html
    .replace(/<head\b[\s\S]*?<\/head>/i, " ")
    .replace(/<(script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ");
  const main = content.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1] ||
    content.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1];
  if (main && main.replace(/<[^>]+>/g, "").trim().length > 200) content = main;
  for (let pass = 0; pass < 3; pass++) {
    content = content.replace(/<(nav|aside|footer|form)\b[^>]*>(?:(?!<\1\b)[\s\S])*?<\/\1>/gi, " ");
  }
  // Une liste faite presque uniquement de liens courts est un menu
  // (langues, catégories...) : on la retire.
  content = content.replace(/<(ul|ol)\b[^>]*>(?:(?!<\1\b)[\s\S])*?<\/\1>/gi, (list) => {
    const items = (list.match(/<li\b/gi) || []).length;
    if (items < 6) return list;
    const allText = list.replace(/<[^>]+>/g, "").replace(/\s+/g, "").length;
    const linkText = [...list.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)]
      .reduce((sum, match) => sum + match[1].replace(/<[^>]+>/g, "").replace(/\s+/g, "").length, 0);
    return allText > 0 && linkText / allText > 0.85 && allText / items < 40 ? " " : list;
  });
  const body = content
    .replace(/<a\s[^>]*href=["']([^"'#][^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (match, href, label) => {
      const text = label.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      if (text && links.length < 60) links.push({ text: decodeEntities(text).slice(0, 120), href });
      return ` ${text} `;
    })
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article|\/header|\/footer)\b[^>]*>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n• ")
    .replace(/<h[1-6]\b[^>]*>/gi, "\n\n")
    .replace(TAG, " ");
  const text = decodeEntities(body)
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v\r]+/g, " ").trim())
    .filter((line, index, lines) => line || (index > 0 && lines[index - 1]))
    .join("\n")
    .trim();
  return { title, text, links };
}

function createWorkspace({ root, appDir, safePath: rawSafePath, isProtectedPath }) {
  // Chemin refusé (hors projet, protégé) ou introuvable : message clair au
  // lieu d'une erreur serveur générique.
  function safePath(relativePath) {
    let target;
    try {
      target = rawSafePath(relativePath);
    } catch (error) {
      throw Object.assign(new Error(error.message), { status: 403 });
    }
    if (!fs.existsSync(target)) throw Object.assign(new Error("Fichier ou dossier introuvable."), { status: 404 });
    return target;
  }
  // --- Explorateur de fichiers -----------------------------------------
  function listDirectory(relativePath = ".") {
    const target = safePath(relativePath || ".");
    if (!fs.statSync(target).isDirectory()) throw badRequest("Ce chemin n’est pas un dossier.");
    const entries = fs
      .readdirSync(target, { withFileTypes: true })
      .filter((entry) => !isProtectedPath(path.relative(root, path.join(target, entry.name))))
      .slice(0, 500)
      .map((entry) => {
        const full = path.join(target, entry.name);
        let size = 0;
        try { size = entry.isFile() ? fs.statSync(full).size : 0; } catch {}
        return { name: entry.name, type: entry.isDirectory() ? "dir" : "file", size };
      })
      .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, "fr") : a.type === "dir" ? -1 : 1));
    return { path: path.relative(root, target).split(path.sep).join("/"), entries };
  }

  function readFileForView(relativePath) {
    const target = safePath(relativePath);
    const stat = fs.statSync(target);
    if (!stat.isFile()) throw badRequest("Ce chemin n’est pas un fichier.");
    const buffer = Buffer.alloc(Math.min(stat.size, MAX_VIEW_BYTES));
    const fd = fs.openSync(target, "r");
    try { fs.readSync(fd, buffer, 0, buffer.length, 0); } finally { fs.closeSync(fd); }
    if (buffer.includes(0)) {
      return { path: relativePath, binary: true, size: stat.size, content: "" };
    }
    return {
      path: path.relative(root, target).split(path.sep).join("/"),
      size: stat.size,
      truncated: stat.size > MAX_VIEW_BYTES,
      content: buffer.toString("utf8"),
    };
  }

  // --- Navigateur : mode lecture ---------------------------------------
  async function readWebPage(raw) {
    let url = await assertPublicUrl(String(raw || "").trim());
    let response;
    for (let redirects = 0; ; redirects++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      try {
        response = await fetch(url, {
          redirect: "manual",
          signal: controller.signal,
          headers: { "user-agent": "Mozilla/5.0 (Atelier IA, mode lecture)", accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5" },
        });
      } catch {
        throw Object.assign(new Error("La page ne répond pas."), { status: 502 });
      } finally {
        clearTimeout(timer);
      }
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        if (redirects >= 5) throw Object.assign(new Error("Trop de redirections."), { status: 502 });
        url = await assertPublicUrl(new URL(location, url).toString());
        continue;
      }
      break;
    }
    const reader = response.body?.getReader();
    const chunks = [];
    let size = 0;
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_PAGE_BYTES) { await reader.cancel(); break; }
      chunks.push(value);
    }
    const raw2 = Buffer.concat(chunks).toString("utf8");
    const type = response.headers.get("content-type") || "";
    const page = /html/i.test(type) || /<html/i.test(raw2.slice(0, 2000))
      ? htmlToText(raw2)
      : { title: "", text: raw2, links: [] };
    page.links = page.links
      .map((link) => {
        try { return { text: link.text, href: new URL(link.href, url).toString() }; } catch { return null; }
      })
      .filter((link) => link && /^https?:/.test(link.href));
    return {
      url: url.toString(),
      status: response.status,
      title: page.title,
      text: clip(page.text, MAX_PAGE_TEXT),
      links: page.links,
    };
  }

  // --- Plug-ins ---------------------------------------------------------
  const pluginDir = path.join(appDir, "plugins");
  const pluginStatePath = path.join(appDir, ".agent-plugins.json");
  const plugins = new Map(); // id -> { id, name, description, tools, file, error }
  const pluginTools = new Map(); // nom d'outil -> { plugin, tool }
  let disabled = new Set();
  // Plug-ins sensibles (defaultEnabled: false) : activés seulement à la demande.
  let enabledOptIn = new Set();
  try {
    const saved = JSON.parse(fs.readFileSync(pluginStatePath, "utf8"));
    if (Array.isArray(saved.disabled)) disabled = new Set(saved.disabled.map(String));
    if (Array.isArray(saved.enabled)) enabledOptIn = new Set(saved.enabled.map(String));
  } catch {}

  const pluginContext = { root, safePath, readWebPage, os };

  function loadPlugins() {
    plugins.clear();
    pluginTools.clear();
    if (!fs.existsSync(pluginDir)) return;
    for (const file of fs.readdirSync(pluginDir).filter((name) => name.endsWith(".js")).sort()) {
      const full = path.join(pluginDir, file);
      try {
        delete require.cache[require.resolve(full)];
        const plugin = require(full);
        if (!plugin || !/^[a-z][a-z0-9-]{1,40}$/.test(plugin.id || "") || !Array.isArray(plugin.tools)) {
          throw new Error("format invalide (id, name, description, tools attendus)");
        }
        for (const tool of plugin.tools) {
          if (!/^[a-z][a-z0-9_]{1,50}$/.test(tool.name || "") || typeof tool.run !== "function") {
            throw new Error(`outil invalide : ${tool.name || "(sans nom)"}`);
          }
          if (pluginTools.has(tool.name)) throw new Error(`outil en double : ${tool.name}`);
        }
        plugins.set(plugin.id, { ...plugin, file });
        for (const tool of plugin.tools) pluginTools.set(tool.name, { plugin, tool });
      } catch (error) {
        console.error(`Plug-in ignoré (${file}) : ${error.message}`);
        plugins.set(file, { id: file, name: file, description: "", tools: [], file, error: error.message });
      }
    }
  }
  loadPlugins();

  function isEnabled(id) {
    if (disabled.has(id)) return false;
    if (plugins.get(id)?.defaultEnabled === false) return enabledOptIn.has(id);
    return true;
  }

  function listPlugins() {
    return [...plugins.values()].map((plugin) => ({
      id: plugin.id,
      name: plugin.name || plugin.id,
      description: plugin.description || "",
      icon: plugin.icon || "◆",
      enabled: !plugin.error && isEnabled(plugin.id),
      sensitive: plugin.defaultEnabled === false,
      error: plugin.error || "",
      tools: plugin.tools.map((tool) => ({
        name: tool.name,
        description: tool.description || "",
        requiresApproval: Boolean(tool.requiresApproval),
      })),
    }));
  }

  function setPluginEnabled(id, enabled) {
    const plugin = plugins.get(id);
    if (!plugin || plugin.error) throw Object.assign(new Error("Plug-in introuvable."), { status: 404 });
    if (enabled) {
      disabled.delete(id);
      if (plugin.defaultEnabled === false) enabledOptIn.add(id);
    } else {
      disabled.add(id);
      enabledOptIn.delete(id);
    }
    fs.writeFileSync(pluginStatePath, JSON.stringify({ disabled: [...disabled], enabled: [...enabledOptIn] }, null, 2), "utf8");
    return listPlugins();
  }

  function pluginDeclarations() {
    const declarations = [];
    for (const { plugin, tool } of pluginTools.values()) {
      if (!isEnabled(plugin.id)) continue;
      declarations.push({
        name: tool.name,
        description: `[Plug-in ${plugin.name || plugin.id}] ${tool.description || ""}`.slice(0, 1000),
        parameters: tool.parameters || { type: "object", properties: {} },
      });
    }
    return declarations;
  }

  function findPluginTool(name) {
    const entry = pluginTools.get(name);
    return entry && isEnabled(entry.plugin.id) ? entry : null;
  }

  async function runPluginTool(name, args) {
    const entry = findPluginTool(name);
    if (!entry) throw new Error("Ce plug-in est désactivé ou introuvable.");
    const result = await entry.tool.run(args || {}, pluginContext);
    if (result && typeof result === "object" && ("output" in result || "error" in result)) return result;
    return { output: typeof result === "string" ? result : JSON.stringify(result, null, 2) };
  }

  return {
    isPluginEnabled: (id) => plugins.has(id) && isEnabled(id),
    listDirectory,
    readFileForView,
    readWebPage,
    listPlugins,
    setPluginEnabled,
    reloadPlugins: () => { loadPlugins(); return listPlugins(); },
    pluginDeclarations,
    findPluginTool,
    runPluginTool,
  };
}

module.exports = { createWorkspace, isPrivateAddress, htmlToText };
