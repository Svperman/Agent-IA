// Onglets de l'Atelier : Discussion, Code, Navigateur, Plug-ins, et le bloc
// « Exécution » qui montre chaque outil utilisé par l'agent.
// S'appuie sur app.js (token, input, setMode, escapeHtml, conversation).
(() => {
  const qs = (selector) => document.querySelector(selector);
  const panels = ["chat", "code", "browser", "terminal", "plugins"];
  const loaded = new Set();

  function authHeaders() {
    // `token` vient d'app.js (code d'accès saisi sur le téléphone).
    return typeof token === "string" && token ? { "x-app-token": token } : {};
  }
  async function apiGet(path) {
    const response = await fetch(path, { headers: authHeaders() });
    const data = await response.json().catch(() => ({}));
    if (response.status === 401) {
      document.querySelector("#pinGate")?.classList.remove("hidden");
      throw new Error("Connecte-toi pour continuer.");
    }
    if (!response.ok) throw new Error(data.error || `Erreur ${response.status}.`);
    return data;
  }
  async function apiPost(path, payload) {
    const response = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders() },
      body: JSON.stringify(payload),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Erreur ${response.status}.`);
    return data;
  }
  const esc = (text) => escapeHtml(String(text ?? ""));

  // --- Navigation entre onglets ----------------------------------------
  function showPanel(name) {
    if (!panels.includes(name)) name = "chat";
    for (const panel of panels) {
      qs(`#panel-${panel}`)?.classList.toggle("hidden", panel !== name);
    }
    document.querySelectorAll(".workspace-tab").forEach((tab) => {
      const active = tab.dataset.panel === name;
      tab.classList.toggle("active", active);
      tab.setAttribute("aria-selected", String(active));
    });
    document.body.dataset.panel = name;
    sessionStorage.setItem("atelier:panel", name);
    if (!loaded.has(name)) {
      loaded.add(name);
      if (name === "code") openDirectory(".");
      if (name === "plugins") loadPlugins();
    }
    if (name === "chat") qs("#message")?.focus({ preventScroll: true });
    if (name === "terminal") qs("#terminalInput")?.focus({ preventScroll: true });
  }
  document.querySelectorAll(".workspace-tab").forEach((tab) => {
    tab.addEventListener("click", () => showPanel(tab.dataset.panel));
  });
  window.showPanel = showPanel;

  // --- Bloc « Exécution » dans la discussion ----------------------------
  const STATUS = { ok: ["✓", "Réussi"], error: ["✕", "Erreur"], refused: ["⊘", "Refusé"] };
  function stepHtml(step) {
    const [icon, label] = STATUS[step.status] || STATUS.ok;
    const seconds = step.durationMs >= 1000 ? `${(step.durationMs / 1000).toFixed(1)} s` : `${step.durationMs || 0} ms`;
    const output = step.output
      ? `<details class="step-output"><summary>Voir le résultat</summary><pre>${esc(step.output)}</pre></details>`
      : "";
    const image = step.image && /^data:image\/(jpeg|png);base64,/.test(step.image)
      ? `<a class="step-shot" href="${step.image}" target="_blank" rel="noopener"><img src="${step.image}" alt="Capture d’écran du PC" loading="lazy" /></a>`
      : "";
    return `<li class="step step-${esc(step.status)}"><span class="step-icon" title="${label}" aria-label="${label}">${icon}</span><div class="step-body"><div class="step-line"><span class="step-label">${esc(step.label)}</span><span class="step-time">${seconds}</span></div>${image}${output}</div></li>`;
  }
  window.showAgentSteps = (steps) => {
    const conversationBox = qs("#conversation");
    if (!conversationBox || !steps.length) return;
    const errors = steps.filter((step) => step.status !== "ok").length;
    const block = document.createElement("article");
    block.className = "message exec-message";
    block.innerHTML = `<div class="avatar exec-avatar">▸</div><div class="message-body"><details class="exec-block"${steps.length <= 3 ? " open" : ""}><summary><span>Exécution</span><small>${steps.length} étape${steps.length > 1 ? "s" : ""}${errors ? ` · ${errors} problème${errors > 1 ? "s" : ""}` : ""}</small></summary><ol class="step-list">${steps.map(stepHtml).join("")}</ol></details></div>`;
    qs("#typing") ? qs("#typing").before(block) : conversationBox.append(block);
    conversationBox.classList.remove("hidden");

    const activity = qs("#activityList");
    activity.querySelector(".activity-empty")?.remove();
    const time = new Date().toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
    activity.insertAdjacentHTML("afterbegin", steps.map((step) => stepHtml({ ...step, label: `${time} · ${step.label}` })).reverse().join(""));
    while (activity.children.length > 60) activity.lastElementChild.remove();
  };

  // --- Onglet Code : explorateur ----------------------------------------
  let currentDir = ".";
  let currentFile = "";
  const FILE_ICONS = { js: "JS", ts: "TS", tsx: "TS", json: "{}", md: "MD", html: "<>", css: "#", py: "PY", txt: "TX", png: "▣", jpg: "▣", svg: "▣" };
  function formatBytes(size) {
    return size < 1024 ? `${size} o` : size < 1024 * 1024 ? `${Math.round(size / 1024)} Ko` : `${(size / 1024 / 1024).toFixed(1)} Mo`;
  }
  async function openDirectory(dir) {
    const list = qs("#fileList");
    list.innerHTML = '<p class="muted-line">Chargement…</p>';
    try {
      const data = await apiGet(`/api/files?path=${encodeURIComponent(dir)}`);
      currentDir = data.path || ".";
      qs("#filesPath").textContent = currentDir === "" || currentDir === "." ? "Projet" : currentDir;
      qs("#filesUp").disabled = currentDir === "" || currentDir === ".";
      list.replaceChildren(...data.entries.map((entry) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = `file-entry ${entry.type}`;
        const ext = entry.name.split(".").pop().toLowerCase();
        const badge = entry.type === "dir" ? "▸" : FILE_ICONS[ext] || "·";
        button.innerHTML = `<span class="file-badge-small">${esc(badge)}</span><span class="file-name">${esc(entry.name)}</span>${entry.type === "file" ? `<small>${formatBytes(entry.size)}</small>` : ""}`;
        const target = currentDir && currentDir !== "." ? `${currentDir}/${entry.name}` : entry.name;
        button.addEventListener("click", () => (entry.type === "dir" ? openDirectory(target) : openFile(target, button)));
        if (target === currentFile) button.classList.add("active");
        return button;
      }));
      if (!data.entries.length) list.innerHTML = '<p class="muted-line">Dossier vide.</p>';
    } catch (error) {
      list.innerHTML = `<p class="muted-line error-line">${esc(error.message)}</p>`;
    }
  }
  async function openFile(file, button) {
    const view = qs("#fileContent");
    qs("#fileName").textContent = file;
    view.innerHTML = "<code>Chargement…</code>";
    document.querySelectorAll(".file-entry.active").forEach((entry) => entry.classList.remove("active"));
    button?.classList.add("active");
    try {
      const data = await apiGet(`/api/file?path=${encodeURIComponent(file)}`);
      currentFile = data.path || file;
      qs("#fileAsk").classList.remove("hidden");
      if (data.binary) {
        view.innerHTML = `<code>Fichier binaire (${formatBytes(data.size)}) : aperçu impossible.</code>`;
        return;
      }
      const lines = data.content.split(/\r?\n/);
      view.innerHTML = `<code>${lines.map((line, index) => `<span class="code-line"><span class="line-no">${index + 1}</span>${esc(line) || " "}</span>`).join("")}${data.truncated ? '<span class="code-line muted-line">… fichier tronqué pour l’affichage</span>' : ""}</code>`;
      view.scrollTop = 0;
      if (window.matchMedia("(max-width: 760px)").matches) view.scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (error) {
      view.innerHTML = `<code class="error-line">${esc(error.message)}</code>`;
    }
  }
  qs("#filesUp").addEventListener("click", () => {
    const parts = currentDir.split("/").filter(Boolean);
    parts.pop();
    openDirectory(parts.join("/") || ".");
  });
  qs("#filesRefresh").addEventListener("click", () => openDirectory(currentDir));
  qs("#fileAsk").addEventListener("click", () => {
    if (!currentFile) return;
    showPanel("chat");
    setMode("code");
    const box = qs("#message");
    box.value = `Explique-moi le fichier ${currentFile} et propose des améliorations.`;
    box.dispatchEvent(new Event("input"));
    box.focus();
  });

  // --- Onglet Navigateur --------------------------------------------------
  let browserMode = "reader";
  const browserHistory = [];
  function normalizeUrl(value) {
    const text = value.trim();
    if (!text) return "";
    if (/^https?:\/\//i.test(text)) return text;
    if (/^[\w-]+(\.[\w-]+)+(\/|$)/.test(text)) return `https://${text}`;
    return `https://fr.wikipedia.org/w/index.php?search=${encodeURIComponent(text)}`;
  }
  async function navigate(raw, remember = true) {
    const url = normalizeUrl(raw);
    if (!url) return;
    qs("#browserUrl").value = url;
    qs("#browserExternal").href = url;
    if (remember && browserHistory[browserHistory.length - 1] !== url) browserHistory.push(url);
    qs("#browserBack").disabled = browserHistory.length < 2;
    const reader = qs("#browserReader");
    const frame = qs("#browserFrame");
    if (browserMode === "page") {
      reader.classList.add("hidden");
      frame.classList.remove("hidden");
      frame.src = url;
      return;
    }
    frame.classList.add("hidden");
    reader.classList.remove("hidden");
    reader.innerHTML = '<p class="browser-hint">Chargement de la page…</p>';
    try {
      const page = await apiGet(`/api/browse?url=${encodeURIComponent(url)}`);
      const paragraphs = page.text.split(/\n{2,}/).map((block) => `<p>${esc(block).replace(/\n/g, "<br />")}</p>`).join("");
      const links = page.links.slice(0, 40).map((link, index) => `<li><a href="#" data-link="${index}">${esc(link.text)}</a></li>`).join("");
      reader.innerHTML = `<article class="reader-article"><h2>${esc(page.title || page.url)}</h2><div class="reader-source">${esc(page.url)}</div>${paragraphs || "<p>(page sans texte)</p>"}${links ? `<h3>Liens de la page</h3><ul class="reader-links">${links}</ul>` : ""}<button class="tool-button wide reader-ask" type="button">Demander à l’agent de résumer cette page</button></article>`;
      reader.querySelectorAll("[data-link]").forEach((link) => link.addEventListener("click", (event) => {
        event.preventDefault();
        navigate(page.links[Number(link.dataset.link)].href);
      }));
      reader.querySelector(".reader-ask").addEventListener("click", () => {
        showPanel("chat");
        const box = qs("#message");
        box.value = `Lis la page ${page.url} et résume-la-moi en quelques points.`;
        box.dispatchEvent(new Event("input"));
        box.focus();
      });
      reader.scrollTop = 0;
    } catch (error) {
      reader.innerHTML = `<p class="browser-hint error-line">${esc(error.message)}</p>`;
    }
  }
  qs("#browserForm").addEventListener("submit", (event) => {
    event.preventDefault();
    navigate(qs("#browserUrl").value);
  });
  qs("#browserBack").addEventListener("click", () => {
    if (browserHistory.length < 2) return;
    browserHistory.pop();
    navigate(browserHistory[browserHistory.length - 1], false);
  });
  qs("#browserBack").disabled = true;
  document.querySelectorAll("[data-browser-mode]").forEach((button) => button.addEventListener("click", () => {
    browserMode = button.dataset.browserMode;
    document.querySelectorAll("[data-browser-mode]").forEach((other) => other.classList.toggle("active", other === button));
    const current = browserHistory[browserHistory.length - 1];
    if (current) navigate(current, false);
  }));

  // --- Onglet Plug-ins ----------------------------------------------------
  function renderPlugins(plugins) {
    const list = qs("#pluginList");
    if (!plugins.length) {
      list.innerHTML = '<p class="muted-line">Aucun plug-in trouvé dans le dossier plugins.</p>';
      return;
    }
    list.replaceChildren(...plugins.map((plugin) => {
      const card = document.createElement("article");
      card.className = `plugin-card${plugin.enabled ? " enabled" : ""}${plugin.error ? " broken" : ""}`;
      const tools = plugin.tools.map((tool) => `<li><code>${esc(tool.name)}</code> ${esc(tool.description)}${tool.requiresApproval ? ' <span class="tag">approbation</span>' : ""}</li>`).join("");
      card.innerHTML = `<div class="plugin-head"><span class="plugin-icon">${esc(plugin.icon)}</span><div class="plugin-copy"><strong>${esc(plugin.name)}${plugin.sensitive ? ' <span class="tag tag-danger">accès au PC</span>' : ""}</strong><small>${esc(plugin.error ? `Erreur : ${plugin.error}` : plugin.description)}</small></div><label class="switch"><input type="checkbox" ${plugin.enabled ? "checked" : ""} ${plugin.error ? "disabled" : ""} aria-label="Activer ${esc(plugin.name)}" /><span></span></label></div>${tools ? `<ul class="plugin-tools">${tools}</ul>` : ""}`;
      card.querySelector("input").addEventListener("change", async (event) => {
        const checkbox = event.currentTarget;
        checkbox.disabled = true;
        try {
          const data = await apiPost("/api/plugins", { id: plugin.id, enabled: checkbox.checked });
          renderPlugins(data.plugins);
        } catch (error) {
          checkbox.checked = !checkbox.checked;
          checkbox.disabled = false;
          showNotice(error.message);
        }
      });
      return card;
    }));
  }
  async function loadPlugins() {
    try {
      renderPlugins((await apiGet("/api/plugins")).plugins);
    } catch (error) {
      qs("#pluginList").innerHTML = `<p class="muted-line error-line">${esc(error.message)}</p>`;
    }
  }

  // --- Onglet Terminal ------------------------------------------------
  const terminalHistory = [];
  let historyIndex = 0;
  qs("#terminalForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = qs("#terminalInput");
    const command = input.value.trim();
    if (!command) return;
    terminalHistory.push(command);
    historyIndex = terminalHistory.length;
    input.value = "";
    const out = qs("#terminalOutput");
    out.querySelector(".terminal-hint")?.remove();
    const entry = document.createElement("div");
    entry.className = "terminal-entry running";
    entry.innerHTML = `<div class="terminal-command"><span>PS&gt;</span> ${esc(command)}</div><pre>En cours…</pre>`;
    out.append(entry);
    entry.scrollIntoView({ block: "end" });
    const run = qs(".terminal-run");
    run.disabled = true;
    try {
      const result = await apiPost("/api/terminal", { command });
      entry.querySelector("pre").textContent = result.output;
      entry.classList.toggle("failed", result.exitCode !== 0);
      entry.querySelector(".terminal-command").insertAdjacentHTML("beforeend", `<small>code ${esc(result.exitCode)} · ${(result.durationMs / 1000).toFixed(1)} s</small>`);
    } catch (error) {
      entry.querySelector("pre").textContent = error.message;
      entry.classList.add("failed");
    } finally {
      entry.classList.remove("running");
      run.disabled = false;
      entry.scrollIntoView({ block: "end" });
      input.focus({ preventScroll: true });
    }
  });
  qs("#terminalInput").addEventListener("keydown", (event) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    historyIndex = Math.max(0, Math.min(terminalHistory.length, historyIndex + (event.key === "ArrowUp" ? -1 : 1)));
    event.currentTarget.value = terminalHistory[historyIndex] || "";
  });

  showPanel(sessionStorage.getItem("atelier:panel") || "chat");
})();
