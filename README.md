# Agent IA

Assistant mobile personnel pour le développement, les sciences et le diagnostic
défensif de tes propres systèmes. L’application Expo pour Android/iOS et la PWA
utilisent Gemini via un serveur privé exécuté sur ton PC.

## Démarrage rapide

1. Configure `GEMINI_API_KEY` dans le fichier local `.env`.
2. À la racine du projet, démarre le serveur :

   ```powershell
   npm run app
   ```

3. Dans un autre terminal, démarre l’application :

   ```powershell
   cd mobile
   npm start
   ```

4. Dans l’application, ouvre **Connexion**, saisis l’adresse du serveur puis
   utilise Google, GitHub ou le compte e-mail configuré. Sans authentification
   par compte, le code temporaire du terminal reste disponible. La PWA est
   également disponible à l’adresse du serveur.

Par défaut, le serveur écoute seulement sur le PC. Pour connecter un téléphone
sur le même Wi-Fi, définis `AGENT_HOST=0.0.0.0` dans `.env` puis redémarre le
serveur. Utilise l’adresse Wi-Fi affichée. N’expose pas le serveur sur Internet :
la connexion HTTP locale n’est pas chiffrée.

### Contrôler le bureau Windows

Redémarre le serveur pour charger le plug-in, puis active **Contrôle de
l’ordinateur** dans **Plug-ins**. Choisis ensuite
**Manuel** pour approuver chaque geste, ou **Auto** pour laisser l’agent
enchaîner les gestes nécessaires à la demande. Le bouton carré arrête la
séquence; un geste déjà commencé peut se terminer avant l’arrêt. L’automatisation
est liée à la requête en cours et expire après cinq minutes. Le PC doit rester
démarré, déverrouillé et sur une session Windows interactive. Les commandes
PowerShell et les modifications de fichiers continuent de demander leur
approbation. Les captures d’écran sont envoyées au modèle Gemini pour qu’il
puisse observer le bureau. Le plug-in est réservé à Windows et reste désactivé
tant que tu ne l’actives pas.

La clé Gemini reste sur le PC. Les messages sont envoyés à l’API Gemini; n’y
colle pas de secrets ou de code confidentiel. L’agent peut lire et rechercher les
fichiers du projet, vérifier la syntaxe JavaScript et proposer des changements
qui exigent ton approbation. Les commandes PowerShell sont disponibles via le
plug-in **Terminal**, après activation et approbation. Il ne lance pas de scans
réseau. Vérifie les réponses techniques/scientifiques; une exactitude à 100 %
ne peut pas être garantie.