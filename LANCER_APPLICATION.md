# Atelier IA — prototype mobile

Cette première version est une application web installable (PWA) pensée pour Android et iPhone. Elle reprend l’agent local déjà présent dans ce dossier : exploration du projet, lecture et recherche de code, modification de fichiers, exécution de commandes après accord, et mémoire persistante.

## Démarrer

1. Vérifie que le fichier `.env` contient ta clé `GEMINI_API_KEY`.
2. Dans un terminal ouvert à la racine du dossier, lance `npm run app`.
3. Ouvre l’adresse locale affichée par le serveur. Sans connexion configurée, le code d’accès temporaire affiché dans le terminal reste requis depuis un autre appareil.

## Connexion et comptes

L’application accepte la connexion Google ou GitHub lorsqu’un fournisseur OAuth est configuré. Les adresses autorisées sont celles de `AGENT_ALLOWED_EMAILS` (séparées par des virgules). Le code d’accès temporaire est désactivé dès que l’authentification par compte est activée.

Pour activer Google et/ou GitHub, crée une application OAuth chez le fournisseur et définis dans `.env` :

```env
AGENT_PUBLIC_URL=https://ton-domaine.example
AGENT_ALLOWED_EMAILS=toi@example.com
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
GITHUB_CLIENT_ID=
GITHUB_CLIENT_SECRET=
```

Configure comme URL de rappel `${AGENT_PUBLIC_URL}/auth/google/callback` dans Google et `${AGENT_PUBLIC_URL}/auth/github/callback` dans GitHub. Les fournisseurs dont les deux identifiants sont renseignés apparaissent sur l’écran de connexion. HTTP n’est accepté que pour `localhost`; pour un accès depuis le téléphone, utilise un domaine HTTPS.

L’inscription par e-mail, la vérification d’adresse et la récupération du mot de passe nécessitent un serveur SMTP. Ajoute également :

```env
SMTP_HOST=
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=
SMTP_PASSWORD=
SMTP_FROM=
```

Les nouveaux comptes doivent vérifier leur adresse avant de se connecter. Les mots de passe (12 caractères minimum) sont dérivés avec scrypt; les liens de vérification expirent après 24 h et ceux de réinitialisation après 30 min, et ne peuvent être utilisés qu’une fois. Les comptes et leurs empreintes sont stockés localement dans `.agent-auth-users.json`, ignoré par Git. Les sessions expirent après 7 jours et sont invalidées au redémarrage du serveur.

Garde le serveur lancé pendant l’utilisation. L’application travaille dans le dossier depuis lequel `npm run app` a été exécuté. L’historique des conversations et les archives sont conservés dans le navigateur utilisé, sur cet appareil; la mémoire de projet est écrite dans `.agent-memory.md`.

## Utiliser sur le téléphone

Le navigateur mobile donne accès au prototype sur les deux plateformes. L’installation sur l’écran d’accueil dépend du navigateur et d’une connexion sécurisée; en réseau local HTTP, utilise d’abord l’adresse dans le navigateur. Pour publier une véritable application native dans les boutiques, il faudra ensuite préparer la compilation Android/iOS, la distribution et un serveur sécurisé accessible hors du réseau local.

Dans l’application Expo, configure l’adresse du serveur puis détecte les méthodes disponibles. Google, GitHub et la connexion e-mail s’ouvrent dans le navigateur sécurisé; le jeton natif est ensuite conservé dans le stockage sécurisé de l’appareil. Après ajout du schéma `atelieria`, reconstruis l’application native pour que le retour de connexion fonctionne.

## Accord avant les actions

L’agent demande confirmation dans l’application avant de modifier un fichier. Il peut lire et rechercher dans le dossier du projet, et vérifier la syntaxe JavaScript sans exécuter le fichier. Il ne lance pas de commandes arbitraires ni de scans réseau. Les conseils de diagnostic réseau restent limités aux systèmes que tu es autorisé à administrer.

## Modèle

Le modèle par défaut est `gemini-3.6-flash`, comme dans l’agent CLI actuel. Tu peux le remplacer en définissant `GEMINI_MODEL` dans `.env`. L’API Gemini nécessite une clé valide et peut appliquer des quotas ou conditions propres au compte.
