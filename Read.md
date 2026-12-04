# Agent Gemini local

Un agent IA en ligne de commande façon "Claude Code", propulsé par l'API Gemini
(niveau gratuit, sans carte bancaire). Il peut lire/écrire des fichiers et
exécuter des commandes shell dans le dossier où tu le lances.

## Installation (Windows / PowerShell)

```powershell
npm install
```

## Clé API (gratuite)

1. Va sur https://aistudio.google.com/apikey
2. Connecte-toi avec un compte Google
3. Clique sur "Create API key" — aucune carte bancaire demandée
4. Copie la clé

Puis, dans PowerShell (valable pour la session en cours) :

```powershell
$env:GEMINI_API_KEY="ta_cle_ici"
```

Pour que ce soit permanent, ajoute cette ligne à ton profil PowerShell,
ou crée un fichier `.env` à la racine du projet contenant :

```
GEMINI_API_KEY=ta_cle_ici
```

## Lancement

```powershell
cd chemin\vers\ton\projet
node chemin\vers\gemini-agent\agent.js
```

Ou copie `agent.js` et `package.json` directement dans le dossier du projet
sur lequel tu veux que l'agent travaille (le plus simple), puis :

```powershell
npm install
node agent.js
```

## Utilisation

Tape ta demande en langage naturel, par exemple :

```
Vous > liste les fichiers du dossier et dis-moi ce que fait index.html
```

```
Vous > ajoute un bouton "Réinitialiser" dans le formulaire
```

L'agent explique ce qu'il fait, puis demande confirmation (`o`/`n`) avant
d'écrire un fichier ou d'exécuter une commande — pour éviter les surprises.

Tape `exit` pour quitter, `/help` pour la liste des commandes.

## Fonctionnalités ajoutées

**Recherche dans le code (`search_code`)**
L'agent peut chercher un motif dans tout le projet (comme `grep -rn`) avant
de modifier quoi que ce soit, pour repérer où une fonction/variable est
utilisée. Aucune action de ta part n'est nécessaire, il l'utilise seul.

**Mode plan (`/plan on` / `/plan off`)**
Une fois activé, l'agent doit d'abord décrire son plan en texte (sans
toucher à aucun fichier) et attendre que tu tapes `go` pour l'exécuter.
Pratique avant une modification un peu risquée ou complexe.

```
Vous > /plan on
[Mode plan activé]

Vous > refactorise le module d'authentification pour utiliser des promesses
Agent > Voici mon plan : 1) lire auth.js, 2) repérer les callbacks à convertir...

Vous > go
```

**Mémoire entre sessions (`.agent-memory.md`)**
L'agent peut retenir des informations durables (décisions prises,
conventions du projet, pièges à éviter) via l'outil `save_memory`. Ces
notes sont écrites dans `.agent-memory.md` à la racine du projet et
rechargées automatiquement au démarrage de chaque nouvelle session.
Tu peux aussi éditer ce fichier toi-même à la main.

**Résumé automatique du contexte**
Sur les sessions longues, quand l'historique dépasse un certain nombre
d'échanges, l'agent résume automatiquement les plus anciens en quelques
phrases pour économiser des tokens et garder un contexte cohérent, tout
en gardant les derniers échanges intacts. Le seuil est réglable via la
constante `HISTORY_SUMMARY_THRESHOLD` en haut de `agent.js`.

## Limites par rapport à Claude Code

- Pas de gestion Git avancée (commits/PR automatiques) — à ajouter si besoin
- Pas de multi-agents en parallèle
- Pas d'intégration MCP native
- Le mode plan est une consigne donnée au modèle, pas une garantie technique
  stricte : dans de rares cas il peut quand même appeler un outil directement
  (la confirmation `o`/`n` sur les actions sensibles reste ta protection réelle)
- Le résumé de contexte fait un appel API supplémentaire quand il se déclenche
- Quota gratuit Gemini : généreux mais limité (voir https://ai.google.dev/pricing
  pour les chiffres à jour)
- `search_code` nécessite `grep` disponible dans le PATH (présent nativement sous
  Linux/macOS/WSL ; sous Windows natif, installe Git for Windows qui fournit `grep`)

C'est une base volontairement simple à étendre : ajoute de nouveaux outils
dans le tableau `tools` de `agent.js` et leur implémentation dans
`executeTool()` selon tes besoins (ex. recherche web, appel API People,
lecture de Google Sheets, etc.).