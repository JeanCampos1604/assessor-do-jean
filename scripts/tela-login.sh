#!/bin/sh
# Tela temporária para entrar no meu.pluggy.ai com o Google, num Chromium normal (sem controle remoto,
# que o Google recusa). Vista pelo PC com scripts/tela-vps.ps1 (túnel SSH até a porta 6080).
# Rode com o painel parado: o perfil do navegador só abre em um processo por vez.
set -e
PERFIL=${ROBO_PERFIL:-/app/data/robo-perfil}
rm -f "$PERFIL"/Singleton*
Xvfb :99 -screen 0 1366x900x24 -nolisten tcp &
sleep 1
export DISPLAY=:99
chromium --user-data-dir="$PERFIL" --no-first-run --no-default-browser-check --no-sandbox --disable-dev-shm-usage \
  --lang=pt-BR --accept-lang=pt-BR,pt --window-position=0,0 --window-size=1366,900 https://meu.pluggy.ai/ >/dev/null 2>&1 &
x11vnc -display :99 -forever -shared -nopw -localhost -quiet >/dev/null 2>&1 &
echo "Tela pronta na porta 6080"
exec websockify --web /usr/share/novnc 0.0.0.0:6080 localhost:5900
