// Cria a instância na Evolution API, aponta o webhook para o assessor e gera o QR Code.
// Uso (na VPS): docker compose exec assessor npm run setup:whatsapp
import { writeFileSync } from "node:fs";
import { config } from "../src/config.ts";
import { criarInstancia, conectar, configurarWebhook } from "../src/evolution.ts";

const webhookUrl = `http://assessor:${config.port}/webhook?token=${config.webhookToken}`;

try {
  await criarInstancia();
  console.log(`✔ instância "${config.evolution.instance}" criada`);
} catch (e) {
  console.log(`ℹ instância provavelmente já existe: ${(e as Error).message.slice(0, 160)}`);
}

await configurarWebhook(webhookUrl);
console.log(`✔ webhook -> ${webhookUrl.replace(config.webhookToken, "***")}`);

const c = await conectar();
if (c.base64) {
  const png = c.base64.replace(/^data:image\/png;base64,/, "");
  writeFileSync("./data/qrcode.png", Buffer.from(png, "base64"));
  console.log("✔ QR Code salvo em ./data/qrcode.png (copie com scp) — ou abra o Manager em http://SEU_IP:8080/manager");
}
if (c.pairingCode) console.log(`✔ Código de pareamento: ${c.pairingCode}`);
if (!c.base64 && !c.pairingCode) console.log("Instância já conectada ✅", c);
