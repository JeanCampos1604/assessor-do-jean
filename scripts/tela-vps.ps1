# Entra no meu.pluggy.ai com o Google na VPS, por uma tela vista aqui no Edge.
# Para o painel na VPS (o navegador do robô só abre em um lugar por vez), liga a tela,
# abre o túnel SSH e, no fim, desliga a tela e liga o painel de novo.
param([string]$Servidor = "assessor")

ssh $Servidor "cd /opt/assessor && docker compose stop painel >/dev/null 2>&1; docker rm -f robo-tela >/dev/null 2>&1; docker compose run -d --service-ports --name robo-tela painel sh /app/scripts/tela-login.sh >/dev/null && sleep 5"
$tunel = Start-Process ssh -ArgumentList "-N -o ExitOnForwardFailure=yes -L 6080:127.0.0.1:6080 $Servidor" -PassThru -WindowStyle Hidden
try {
  Start-Sleep 3
  Start-Process msedge "http://127.0.0.1:6080/vnc.html?autoconnect=1&resize=scale"
  Write-Host "Entre no meu.pluggy.ai com o Google na tela que abriu no Edge."
  Read-Host "Quando aparecerem as suas conexões, aperte Enter aqui"
} finally {
  Stop-Process -Id $tunel.Id -ErrorAction SilentlyContinue
  ssh $Servidor "cd /opt/assessor && docker exec robo-tela pkill -TERM -f chromium; sleep 5; docker rm -f robo-tela >/dev/null; rm -f data/robo-perfil/Singleton*; docker compose up -d painel >/dev/null && echo 'Painel ligado de novo.'"
}
