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

La clé Gemini reste sur le PC. Les messages sont envoyés à l’API Gemini; n’y
colle pas de secrets ou de code confidentiel. L’agent peut lire et rechercher les
fichiers du projet, vérifier la syntaxe JavaScript et proposer des changements
qui exigent ton approbation. Il n’exécute pas de commandes arbitraires et ne
lance pas de scans réseau. Vérifie les réponses techniques/scientifiques; une
exactitude à 100 % ne peut pas être garantie.