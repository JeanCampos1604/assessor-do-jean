# Entra no meu.pluggy.ai no navegador do robô que roda na VPS, a partir deste PC.
# Abre um túnel SSH até a porta do robô e mostra a página dele no Edge; a senha é digitada por você, na página.
param([string]$Servidor = "root@assessor")

$tunel = Start-Process ssh -ArgumentList "-N -o ExitOnForwardFailure=yes -L 9222:127.0.0.1:9222 $Servidor" -PassThru -WindowStyle Hidden
try {
  Start-Sleep 3
  $pagina = (Invoke-RestMethod http://127.0.0.1:9222/json -TimeoutSec 10) | Where-Object { $_.type -eq "page" } | Select-Object -First 1
  if (-not $pagina) {
    Write-Host "O robô não está aberto na VPS. Toque em 'Atualizar no banco' no app e rode isto de novo."
    exit 1
  }
  Start-Process msedge "edge://inspect/#devices"
  Write-Host "No Edge: em 'Remote Target', clique em 'inspect' embaixo de meu.pluggy.ai."
  Write-Host "A página do robô aparece na janela que abrir; clique nela e entre na sua conta."
  Read-Host "Quando terminar, aperte Enter aqui para fechar o túnel"
} finally {
  Stop-Process -Id $tunel.Id -ErrorAction SilentlyContinue
}
