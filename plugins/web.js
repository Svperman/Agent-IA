// Plug-in Web : l'agent peut lire une page et chercher sur Wikipédia.
// Les adresses du réseau local sont refusées (voir workspace.js).
module.exports = {
  id: "web",
  name: "Web",
  icon: "◎",
  description: "Lire une page web publique et chercher sur Wikipédia.",
  tools: [
    {
      name: "lire_page_web",
      description: "Lit le texte d’une page web publique (http/https) et renvoie son titre, son texte et ses liens.",
      parameters: {
        type: "object",
        properties: { url: { type: "string", description: "Adresse complète, par exemple https://example.com" } },
        required: ["url"],
      },
      async run({ url }, { readWebPage }) {
        const page = await readWebPage(url);
        const links = page.links.slice(0, 20).map((link) => `- ${link.text} : ${link.href}`).join("\n");
        return { output: `# ${page.title || page.url}\n${page.url}\n\n${page.text.slice(0, 20000)}${links ? `\n\nLiens :\n${links}` : ""}` };
      },
    },
    {
      name: "recherche_wikipedia",
      description: "Cherche un sujet sur Wikipédia en français et renvoie les meilleurs résultats avec un résumé.",
      parameters: {
        type: "object",
        properties: { requete: { type: "string", description: "Sujet à chercher" } },
        required: ["requete"],
      },
      async run({ requete }) {
        const query = String(requete || "").trim().slice(0, 200);
        if (!query) return { error: "Requête vide." };
        const url = new URL("https://fr.wikipedia.org/w/api.php");
        url.search = new URLSearchParams({
          action: "query", list: "search", srsearch: query, srlimit: "5", format: "json", utf8: "1",
        }).toString();
        const response = await fetch(url, { headers: { "user-agent": "Atelier-IA/1.0" }, signal: AbortSignal.timeout(10000) });
        if (!response.ok) return { error: `Wikipédia a répondu ${response.status}.` };
        const data = await response.json();
        const results = (data.query?.search || []).map((item) =>
          `- ${item.title} : ${item.snippet.replace(/<[^>]+>/g, "")}… https://fr.wikipedia.org/wiki/${encodeURIComponent(item.title.replace(/ /g, "_"))}`
        );
        return { output: results.join("\n") || "Aucun résultat." };
      },
    },
  ],
};
