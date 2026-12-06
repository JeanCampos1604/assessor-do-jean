# Traz para este PC as cópias diárias da base que a VPS guarda (30 dias), em data\backups-vps.
param([string]$Servidor = "assessor")
$destino = Join-Path (Split-Path -Parent $PSScriptRoot) "data\backups-vps"
New-Item -ItemType Directory -Force $destino | Out-Null
scp -q -o BatchMode=yes "${Servidor}:/opt/assessor/backups/*.db" $destino
Get-ChildItem $destino -Filter "assessor-*.db" | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-60) } | Remove-Item
