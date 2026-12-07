# Démarre l'agent accessible depuis le téléphone (même Wi-Fi).
# Le code d'accès s'affiche ci-dessous ; Ctrl+C pour arrêter.
Set-Location $PSScriptRoot
$env:AGENT_HOST = '0.0.0.0'
if (-not $env:AGENT_PORT) { $env:AGENT_PORT = '4174' }
node mobile-server.js
