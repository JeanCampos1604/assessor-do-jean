// Cliente mínimo da Evolution API v2 (WhatsApp via Baileys).
import { config } from "./config.ts";
import { fetchJson } from "./util.ts";

const { url, apiKey, instance } = config.evolution;
const headers = { "Content-Type": "application/json", apikey: apiKey };

/** IDs de mensagens enviadas pelo bot — evita loop quando SELF_CHAT=true. */
export const idsEnviados = new Set<string>();

export async function enviarTexto(numero: string, texto: string): Promise<void> {
  // WhatsApp corta mensagens muito longas; quebra em blocos de ~3500 caracteres.
  for (const parte of quebrar(texto, 3500)) {
    const r = await fetchJson<{ key?: { id?: string } }>(`${url}/message/sendText/${instance}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ number: numero, text: parte }),
    });
    if (r.key?.id) {
      idsEnviados.add(r.key.id);
      if (idsEnviados.size > 500) idsEnviados.delete(idsEnviados.values().next().value!);
    }
  }
}

export async function marcarDigitando(numero: string): Promise<void> {
  try {
    await fetch(`${url}/chat/sendPresence/${instance}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ number: numero, presence: "composing", delay: 3000 }),
    });
  } catch {
    /* não é crítico */
  }
}

/** Baixa a mídia de uma mensagem (quando o webhook não veio com base64). */
export async function baixarMidia(messageId: string): Promise<{ base64: string; mimetype: string }> {
  return fetchJson(`${url}/chat/getBase64FromMediaMessage/${instance}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ message: { key: { id: messageId } }, convertToMp4: false }),
  });
}

// ---------- usados pelo scripts/setup-whatsapp.ts ----------
export async function criarInstancia() {
  return fetchJson(`${url}/instance/create`, {
    method: "POST",
    headers,
    body: JSON.stringify({ instanceName: instance, qrcode: true, integration: "WHATSAPP-BAILEYS" }),
  });
}

export async function conectar(): Promise<{ base64?: string; code?: string; pairingCode?: string }> {
  return fetchJson(`${url}/instance/connect/${instance}`, { headers });
}

export async function configurarWebhook(webhookUrl: string) {
  return fetchJson(`${url}/webhook/set/${instance}`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      webhook: {
        enabled: true,
        url: webhookUrl,
        webhookByEvents: false,
        webhookBase64: true, // mídia já chega em base64 no payload
        events: ["MESSAGES_UPSERT"],
      },
    }),
  });
}

function quebrar(t: string, max: number): string[] {
  if (t.length <= max) return [t];
  const partes: string[] = [];
  let resto = t;
  while (resto.length > max) {
    let corte = resto.lastIndexOf("\n", max);
    if (corte < max / 2) corte = max;
    partes.push(resto.slice(0, corte));
    resto = resto.slice(corte).trimStart();
  }
  if (resto) partes.push(resto);
  return partes;
}
