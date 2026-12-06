# Agent IA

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
`executeTool()` selon tes besoins.

## Applications mobiles et agent local

Le dossier `mobile` contient une PWA utilisable sur téléphone et une application
Expo native Android/iOS. Elles se connectent au serveur Gemini exécuté sur ton PC.
La clé Gemini ne quitte pas le PC. L’agent peut lire/rechercher les fichiers du
projet courant et vérifier la syntaxe JavaScript; toute modification de fichier
doit être approuvée avec aperçu dans l’application. Il ne lance pas de commande
arbitraire ni de scan réseau.

### Démarrer le serveur

Configure `GEMINI_API_KEY` dans `.env`, puis lance depuis la racine du projet :

```powershell
npm run app
```

Le serveur affiche une adresse et un code temporaire à saisir dans l’application.
Il travaille dans le dossier courant (ou `AGENT_PROJECT_ROOT` si défini) et
écoute uniquement sur le PC par défaut.

Pour connecter un téléphone sur le même Wi-Fi, ajoute `AGENT_HOST=0.0.0.0` dans
`.env`, redémarre le serveur et utilise l’adresse Wi-Fi affichée. Le trafic HTTP
local n’est pas chiffré : utilise un réseau de confiance et n’expose jamais ce
port à Internet.

### Démarrer l’application Expo

```powershell
cd mobile
npm install
npm start
```

Ouvre le QR code avec Expo Go. Pour une connexion sur téléphone, l’ordinateur et
le téléphone doivent être sur le même réseau. La PWA est aussi disponible via
l’adresse affichée par le serveur.

Les fichiers consultés sont envoyés à Gemini pour répondre à tes demandes. Ne
fournis pas de secrets ni de code confidentiel. Les réponses doivent être vérifiées;
aucune performance à 100 % ne peut être garantie.