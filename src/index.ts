// Servidor HTTP que recebe o webhook MESSAGES_UPSERT da Evolution API.
import { createServer } from "node:http";
import { config } from "./config.ts";
import { historico, salvarMensagem, limparHistorico } from "./db.ts";
import { enviarTexto, marcarDigitando, baixarMidia, idsEnviados } from "./evolution.ts";
import { transcrever } from "./transcricao.ts";
import { responder, type Msg } from "./agente.ts";
import { iniciarRotinas } from "./rotinas.ts";
import { log } from "./util.ts";

// ---------- extração da mensagem do payload ----------
interface Entrada {
  numero: string;
  texto: string;
  imagem?: { base64: string; mime: string };
}

const digitos = (jid?: string) => (jid ?? "").split("@")[0].split(":")[0].replace(/\D/g, "");

async function extrair(data: any): Promise<Entrada | null> {
  const key = data?.key ?? {};
  const jid: string = key.remoteJid ?? "";
  if (jid.endsWith("@g.us") || jid === "status@broadcast") return null; // ignora grupos e status

  // Em contas novas o WhatsApp usa @lid; a Evolution manda o número real em remoteJidAlt/senderPn.
  const numero = jid.endsWith("@lid") ? digitos(key.remoteJidAlt ?? key.senderPn ?? data.senderPn) : digitos(jid);
  if (!config.allowedNumbers.includes(numero)) return null;

  if (key.fromMe) {
    // Só aceita mensagens "minhas" no modo self-chat, e nunca as que o próprio bot enviou.
    if (!config.selfChat || idsEnviados.has(key.id)) return null;
  }

  const m = data.message ?? {};
  const midia = async () =>
    m.base64 ? { base64: m.base64 as string, mimetype: (m.audioMessage ?? m.imageMessage)?.mimetype } : baixarMidia(key.id);

  if (m.audioMessage) {
    const { base64, mimetype } = await midia();
    const texto = await transcrever(base64, mimetype);
    return { numero, texto: `🎤 (áudio transcrito) ${texto}` };
  }
  if (m.imageMessage) {
    const { base64, mimetype } = await midia();
    return {
      numero,
      texto: m.imageMessage.caption || "(imagem sem legenda — se for comprovante/nota, registre o gasto)",
      imagem: { base64, mime: (mimetype ?? "image/jpeg").split(";")[0] },
    };
  }
  const texto = m.conversation ?? m.extendedTextMessage?.text;
  return texto ? { numero, texto } : null;
}

// ---------- fila por número (processa uma mensagem por vez) ----------
const filas = new Map<string, Promise<void>>();
function enfileirar(numero: string, job: () => Promise<void>) {
  const anterior = filas.get(numero) ?? Promise.resolve();
  const prox = anterior.then(job).catch((e) => log("erro no job", e));
  filas.set(numero, prox);
}

async function processar(e: Entrada) {
  if (/^\/(reset|limpar)$/i.test(e.texto.trim())) {
    limparHistorico(e.numero);
    await enviarTexto(e.numero, "🧹 Histórico da conversa limpo.");
    return;
  }
  await marcarDigitando(e.numero);

  const msgs: Msg[] = historico(e.numero).map((h) => ({ role: h.papel, content: h.texto }));
  msgs.push({
    role: "user",
    content: e.imagem
      ? [
          { type: "image", source: { type: "base64", media_type: e.imagem.mime, data: e.imagem.base64 } },
          { type: "text", text: e.texto },
        ]
      : e.texto,
  });
  // A API exige que a conversa comece com "user"
  while (msgs.length && msgs[0].role !== "user") msgs.shift();

  const resposta = await responder(msgs, { numero: e.numero });
  salvarMensagem(e.numero, "user", e.imagem ? `[imagem] ${e.texto}` : e.texto);
  salvarMensagem(e.numero, "assistant", resposta || "(sem resposta)");
  if (resposta) await enviarTexto(e.numero, resposta);
}

// ---------- servidor ----------
const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  if (req.method === "GET" && url.pathname === "/health") return void res.end("ok");
  if (req.method !== "POST" || !url.pathname.startsWith("/webhook")) return void res.writeHead(404).end();
  if (url.searchParams.get("token") !== config.webhookToken) return void res.writeHead(401).end();

  let corpo = "";
  req.on("data", (c) => (corpo += c));
  req.on("end", async () => {
    res.writeHead(200).end("ok"); // responde rápido; processa em segundo plano
    try {
      const payload = JSON.parse(corpo);
      if (payload.event !== "messages.upsert") return;
      const entrada = await extrair(payload.data);
      if (!entrada) return;
      log(`msg de ${entrada.numero}: ${entrada.texto.slice(0, 120)}`);
      enfileirar(entrada.numero, async () => {
        try {
          await processar(entrada);
        } catch (err) {
          log("falha ao processar", err);
          await enviarTexto(entrada.numero, `⚠️ Deu erro aqui: ${(err as Error).message.slice(0, 200)}`).catch(() => {});
        }
      });
    } catch (err) {
      log("webhook inválido", (err as Error).message);
    }
  });
});

server.listen(config.port, () => {
  log(`assessor ouvindo na porta ${config.port}`);
  iniciarRotinas();
});
