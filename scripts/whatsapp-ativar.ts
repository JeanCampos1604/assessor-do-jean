// Ativa o número na API oficial (passo "register" da Meta) e mostra como ele está.
// Rode no servidor:  ssh -t assessor "docker exec -it assessor-painel-1 node scripts/whatsapp-ativar.ts"
// O PIN de 6 dígitos é a verificação em duas etapas do número: você escolhe e digita aqui; não fica salvo.
import { createInterface } from "node:readline/promises";

const token = process.env.WHATSAPP_TOKEN ?? "";
const id = process.env.WHATSAPP_PHONE_ID ?? "";
const versao = process.env.WHATSAPP_API_VERSAO || "v25.0";
if (!token || !id) {
  console.log("Faltam WHATSAPP_TOKEN e WHATSAPP_PHONE_ID no .env (e reinicie com docker compose up -d).");
  process.exit(1);
}
const api = async (caminho: string, corpo?: object) => {
  const r = await fetch(`https://graph.facebook.com/${versao}/${caminho}`, {
    method: corpo ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token}`, ...(corpo ? { "Content-Type": "application/json" } : {}) },
    body: corpo ? JSON.stringify(corpo) : undefined,
  });
  const j = (await r.json().catch(() => ({}))) as any;
  if (!r.ok) throw new Error(j?.error?.error_user_msg || j?.error?.message || `erro ${r.status}`);
  return j;
};

try {
  const antes = await api(`${id}?fields=display_phone_number,verified_name,code_verification_status,name_status,quality_rating`);
  console.log(`Número: ${antes.display_phone_number} · nome: ${antes.verified_name} (${antes.name_status ?? "?"}) · código: ${antes.code_verification_status ?? "?"}`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const pin = (await rl.question("PIN de 6 dígitos (escolha um, se for a primeira vez): ")).trim();
  rl.close();
  if (!/^\d{6}$/.test(pin)) throw new Error("O PIN precisa ter 6 dígitos");
  await api(`${id}/register`, { messaging_product: "whatsapp", pin });
  console.log("Número ativado. Mande um \"oi\" do seu celular para ele.");
} catch (e) {
  console.log("Não deu:", (e as Error).message);
  process.exit(1);
}
