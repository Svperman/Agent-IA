# Atelier IA — prototype mobile

Cette première version est une application web installable (PWA) pensée pour Android et iPhone. Elle reprend l’agent local déjà présent dans ce dossier : exploration du projet, lecture et recherche de code, modification de fichiers, exécution de commandes après accord, et mémoire persistante.

## Démarrer

1. Vérifie que le fichier `.env` contient ta clé `GEMINI_API_KEY`.
2. Dans un terminal ouvert à la racine du dossier, lance `npm run app`.
3. Le serveur affiche un code d’accès temporaire et une adresse locale. Ouvre l’adresse sur l’ordinateur, ou l’adresse Wi-Fi sur ton téléphone connecté au même réseau.
4. Saisis le code affiché par le serveur.

Garde le serveur lancé pendant l’utilisation. L’application travaille dans le dossier depuis lequel `npm run app` a été exécuté. L’historique affiché est conservé dans le navigateur; la mémoire de projet est écrite dans `.agent-memory.md`.

## Utiliser sur le téléphone

Le navigateur mobile donne accès au prototype sur les deux plateformes. L’installation sur l’écran d’accueil dépend du navigateur et d’une connexion sécurisée; en réseau local HTTP, utilise d’abord l’adresse dans le navigateur. Pour publier une véritable application native dans les boutiques, il faudra ensuite préparer la compilation Android/iOS, la distribution et un serveur sécurisé accessible hors du réseau local.

## Accord avant les actions

L’agent demande confirmation dans l’application avant de modifier un fichier. Il peut lire et rechercher dans le dossier du projet, et vérifier la syntaxe JavaScript sans exécuter le fichier. Il ne lance pas de commandes arbitraires ni de scans réseau. Les conseils de diagnostic réseau restent limités aux systèmes que tu es autorisé à administrer.

## Modèle

Le modèle par défaut est `gemini-3.6-flash`, comme dans l’agent CLI actuel. Tu peux le remplacer en définissant `GEMINI_MODEL` dans `.env`. L’API Gemini nécessite une clé valide et peut appliquer des quotas ou conditions propres au compte.
