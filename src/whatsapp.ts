// WhatsApp pela API oficial da Meta (Cloud API): a mesma conversa do painel, por outro caminho.
// A Meta chama um endereço público (porta própria, só esta rota; o painel continua privado).
// Toda mensagem recebida tem a assinatura conferida com o segredo do app e só o número do dono é atendido.
//
// Custo: responder em até 24 h depois de uma mensagem sua é grátis. Aviso fora dessas 24 h usa um
// modelo de "utilidade", pago por mensagem. O teto do mês (padrão R$ 5) trava esses envios:
// passou do teto, o aviso vai pela notificação do app até o mês virar.
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { db, getParam, setParam } from "./db.ts";
import { andamento, confirmar, conversar, conversarComImagem } from "./chat.ts";
import { agoraLocal, log } from "./util.ts";
import { MAX_SEGUNDOS, transcrever, transcricaoLigada } from "./transcricao.ts";

db.exec(`
CREATE TABLE IF NOT EXISTS whatsapp_recebidas (id TEXT PRIMARY KEY, quando TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS whatsapp_pagas (id INTEGER PRIMARY KEY, mes TEXT NOT NULL, quando TEXT NOT NULL DEFAULT (datetime('now')), resumo TEXT);
CREATE TABLE IF NOT EXISTS whatsapp_troca (quem TEXT PRIMARY KEY, quando TEXT NOT NULL DEFAULT (datetime('now')));
-- o que cada mensagem enviada dizia (e de qual lançamento falava): quando o dono responde citando uma, o chat sabe qual é
CREATE TABLE IF NOT EXISTS whatsapp_enviadas (id TEXT PRIMARY KEY, texto TEXT NOT NULL, tx INTEGER, quando TEXT NOT NULL DEFAULT (datetime('now')));
`);
db.exec("DELETE FROM whatsapp_enviadas WHERE quando < datetime('now', '-60 days')");

const env = (n: string, d = "") => process.env[n] || d;
const cfg = {
  token: env("WHATSAPP_TOKEN"),
  telefoneId: env("WHATSAPP_PHONE_ID"),
  segredo: env("WHATSAPP_APP_SECRET"),
  verificacao: env("WHATSAPP_VERIFY_TOKEN"),
  numero: env("WHATSAPP_NUMERO").replace(/\D/g, ""),
  modelo: env("WHATSAPP_MODELO", "avisos_assessor"),
  idioma: env("WHATSAPP_IDIOMA", "pt_BR"),
  versao: env("WHATSAPP_API_VERSAO", "v25.0"),
  porta: Number(env("WHATSAPP_PORTA", "3334")),
};
/** estimativa por aviso pago (modelo de utilidade no Brasil), com folga para o câmbio */
const preco = () => Number(env("WHATSAPP_PRECO", "0.05"));
export const teto = () => Number(getParam("whatsapp_teto") ?? env("WHATSAPP_TETO", "5"));

export const whatsLigado = () => !!(cfg.token && cfg.telefoneId && cfg.segredo && cfg.verificacao && cfg.numero.length >= 12);

// celular brasileiro: a Meta às vezes identifica sem o 9 depois do DDD
const semNove = (n: string) => (n.startsWith("55") && n.length === 13 ? n.slice(0, 4) + n.slice(5) : n);
const ehODono = (waId: string) => semNove(waId.replace(/\D/g, "")) === semNove(cfg.numero);
// para onde mandar: o identificador que a própria Meta usou na última mensagem, ou o do .env
const destino = () => getParam("whatsapp_wa_id") || cfg.numero;

// ---------- janela de 24 h (mensagens grátis) ----------
const MARGEM = 30 * 60_000; // fecha meia hora antes para não errar por pouco
export function janelaAberta() {
  const ultima = getParam("whatsapp_ultima_recebida");
  return !!ultima && Date.now() - Date.parse(ultima) < 24 * 3_600_000 - MARGEM;
}

// ---------- contador do mês ----------
const mesAtual = () => agoraLocal().data.slice(0, 7);
const pagasNoMes = () => (db.prepare("SELECT count(*) n FROM whatsapp_pagas WHERE mes = ?").get(mesAtual()) as { n: number }).n;
const pagasHoje = () =>
  (db.prepare("SELECT count(*) n FROM whatsapp_pagas WHERE date(quando, '-3 hours') = ?").get(agoraLocal().data) as { n: number }).n;
export const cabeNoTeto = () => (pagasNoMes() + 1) * preco() <= teto() + 1e-9;
export function estado() {
  if (!whatsLigado()) return { ligado: false };
  const n = pagasNoMes();
  return { ligado: true, janela: janelaAberta(), pagas: n, gasto: Math.round(n * preco() * 100) / 100, teto: teto(), pagas_hoje: pagasHoje() };
}

// ---------- envio ----------
class ErroMeta extends Error {
  codigo: number;
  constructor(codigo: number, m: string) {
    super(m);
    this.codigo = codigo;
  }
}
async function graph(caminho: string, corpo?: unknown) {
  // WHATSAPP_API_BASE só para teste (servidor que imita a Meta)
  const r = await fetch(`${env("WHATSAPP_API_BASE", "https://graph.facebook.com")}/${cfg.versao}/${caminho}`, {
    method: corpo ? "POST" : "GET",
    headers: { Authorization: `Bearer ${cfg.token}`, ...(corpo ? { "Content-Type": "application/json" } : {}) },
    body: corpo ? JSON.stringify(corpo) : undefined,
  });
  const j = (await r.json().catch(() => ({}))) as any;
  if (!r.ok) throw new ErroMeta(Number(j?.error?.code ?? r.status), String(j?.error?.message ?? r.status).slice(0, 200));
  return j;
}
/** Envia e guarda o texto com o id que a Meta deu, para reconhecer a mensagem quando ela for citada. */
async function mandar(msg: object, guardar?: { texto: string; tx?: number }) {
  const j = await graph(`${cfg.telefoneId}/messages`, { messaging_product: "whatsapp", to: destino(), ...msg });
  const id = j?.messages?.[0]?.id;
  if (id && guardar?.texto)
    db.prepare("INSERT OR REPLACE INTO whatsapp_enviadas (id, texto, tx) VALUES (?, ?, ?)").run(String(id), guardar.texto.slice(0, 1500), guardar.tx ?? null);
  return j;
}

/** A mensagem do Assessor que o dono citou ao responder, como contexto para o chat. */
function citada(contextId: unknown): string {
  if (!contextId) return "";
  const e = db.prepare("SELECT texto, tx FROM whatsapp_enviadas WHERE id = ?").get(String(contextId)) as { texto: string; tx: number | null } | undefined;
  // citou mensagem anterior a esse registro (ou de mais de 60 dias): o chat precisa saber que não vê qual é
  if (!e) return "[Respondendo a uma mensagem antiga, que não consigo ver]\n";
  // o lançamento da notificação some quando o do banco chega: aí vale só o texto
  const tx = e.tx && db.prepare("SELECT 1 FROM transacoes WHERE id = ?").get(e.tx) ? e.tx : null;
  const texto = e.texto.replace(/\*/g, "").replace(/\s*\n\s*/g, " · ").slice(0, 400);
  return `[Respondendo à sua mensagem: "${texto}"${tx ? ` (lançamento id ${tx})` : ""}]\n`;
}

// **negrito** do chat vira *negrito* do WhatsApp
const formatar = (t: string) => t.replace(/\*\*(.+?)\*\*/g, "*$1*").slice(0, 4000);

export const enviarTexto = (texto: string, tx?: number) => mandar({ type: "text", text: { body: formatar(texto), preview_url: false } }, { texto, tx });

function enviarBotoes(texto: string, token: string) {
  return mandar(
    {
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: formatar(texto).slice(0, 1000) },
      action: {
        buttons: [
          { type: "reply", reply: { id: `sim:${token}`, title: "Sim, pode" } },
          { type: "reply", reply: { id: `nao:${token}`, title: "Não" } },
        ],
      },
    },
    },
    { texto },
  );
}

/** Aviso fora da janela: modelo aprovado pela Meta, pago. Só sai dentro do teto. */
async function enviarModelo(texto: string, tx?: number) {
  if (!cabeNoTeto()) return false;
  // parâmetro de modelo não aceita quebra de linha nem muitos espaços seguidos
  const param = texto.replace(/^\s*•\s*/, "").replace(/\s*\n+\s*(•\s*)?/g, " · ").replace(/\s{2,}/g, " ").slice(0, 900);
  await mandar({
    type: "template",
    template: { name: cfg.modelo, language: { code: cfg.idioma }, components: [{ type: "body", parameters: [{ type: "text", text: param }] }] },
  }, { texto: param, tx });
  db.prepare("INSERT INTO whatsapp_pagas (mes, resumo) VALUES (?, ?)").run(mesAtual(), param.slice(0, 200));
  return true;
}

/**
 * Entrega um aviso pelo WhatsApp. Devolve false quando não deu (desligado, teto, erro):
 * aí quem chamou manda pela notificação do app.
 * - janela aberta: texto comum, grátis;
 * - fechada e `pago`: modelo pago, dentro do teto;
 * - fechada e não `pago` (gastos do dia a dia): não vale pagar, fica na notificação.
 */
export async function avisarNoWhats(texto: string, pago: boolean, tx?: number): Promise<boolean> {
  if (!whatsLigado()) return false;
  try {
    if (janelaAberta()) {
      await enviarTexto(texto, tx);
      return true;
    }
    return pago ? await enviarModelo(texto, tx) : false;
  } catch (e) {
    // 131047: a janela de 24 h fechou antes do esperado
    if (e instanceof ErroMeta && e.codigo === 131047) {
      setParam("whatsapp_ultima_recebida", "");
      return pago ? await enviarModelo(texto, tx).catch(() => false) : false;
    }
    log("whatsapp:", (e as Error).message);
    return false;
  }
}
/** um aviso pago por dia (o resumo da manhã); depois disso, só os urgentes */
export const podeResumoPago = (urgente: boolean) => urgente || pagasHoje() === 0;
/** true uma vez por mês, quando o teto acaba de ser atingido (para avisar pela notificação) */
export function tetoAtingidoAgora() {
  if (cabeNoTeto() || getParam("whatsapp_teto_avisado") === mesAtual()) return false;
  setParam("whatsapp_teto_avisado", mesAtual());
  return true;
}

// ---------- recebimento ----------
function assinaturaOk(bruto: Buffer, cabecalho: string | undefined) {
  const esperado = Buffer.from("sha256=" + createHmac("sha256", cfg.segredo).update(bruto).digest("hex"));
  const veio = Buffer.from(String(cabecalho ?? ""));
  return veio.length === esperado.length && timingSafeEqual(veio, esperado);
}

async function baixarMidia(id: string, max: number) {
  const info = await graph(id);
  if (Number(info.file_size ?? 0) > max) throw Object.assign(new Error("arquivo grande demais"), { grande: true });
  // só baixa dos servidores da Meta (o normal é lookaside.fbsbx.com); o token nunca vai para outro lugar
  const host = (() => {
    try {
      return new URL(String(info.url)).hostname;
    } catch {
      return "";
    }
  })();
  if (!/(^|\.)(fbsbx\.com|fbcdn\.net|facebook\.com|whatsapp\.net)$/.test(host)) {
    log("whatsapp: mídia em endereço inesperado:", host);
    throw new Error("endereço de mídia inesperado");
  }
  const r = await fetch(info.url, { headers: { Authorization: `Bearer ${cfg.token}` } });
  if (!r.ok) throw new Error(`mídia ${r.status}`);
  const bytes = Buffer.from(await r.arrayBuffer());
  if (bytes.length > max) throw Object.assign(new Error("arquivo grande demais"), { grande: true });
  return { tipo: String(info.mime_type ?? "").split(";")[0], bytes };
}
async function baixarImagem(id: string) {
  const m = await baixarMidia(id, 6_000_000);
  return `data:${m.tipo || "image/jpeg"};base64,${m.bytes.toString("base64")}`;
}

/** Áudio: vira texto no servidor e segue como mensagem escrita (a resposta mostra o que foi entendido). null = já respondeu. */
async function ouvirAudio(id: string): Promise<string | null> {
  if (!transcricaoLigada()) return (await enviarTexto("❓ Ainda não consigo ouvir áudio. Escreva ou mande um print."), null);
  // nota de voz do WhatsApp (opus) tem uns 2 KB por segundo: 1,5 MB passa bem dos 3 minutos
  const { bytes } = await baixarMidia(id, 1_500_000).catch((e) => {
    if ((e as any).grande) throw new Error(`O áudio é longo demais. Mande até ${MAX_SEGUNDOS / 60} minutos.`);
    throw e;
  });
  const texto = await transcrever(bytes);
  if (!texto) return (await enviarTexto("❓ Não entendi o áudio. Pode repetir ou escrever?"), null);
  return texto;
}

// ---------- várias mensagens seguidas = um pedido só ----------
// Texto sozinho é respondido na hora. Junta quando chega uma imagem (o print e a palavra "Alimentação" vêm em
// balões separados) ou outra mensagem enquanto ainda está respondendo: espera JUNTAR depois da última,
// recomeçando a cada mensagem nova, e atende tudo junto.
export const JUNTAR = Number(process.env.WHATSAPP_JUNTAR_MS ?? 8_000);
interface Item { cit: string; texto?: string; imagem?: string; audio?: string }
const fila: Item[] = [];
let espera: ReturnType<typeof setTimeout> | null = null;
let atendendo = false;
// o último texto atendido sozinho: se o print chegar logo depois ("Alimentação" e então a imagem), vai junto com ele
let ultimoTexto: { item: Item; quando: number } | null = null;

const esperar = () => {
  if (espera) clearTimeout(espera);
  espera = setTimeout(() => {
    espera = null;
    descarregar().catch((e) => log("whatsapp:", (e as Error).message));
  }, JUNTAR);
};

function enfileirar(i: Item) {
  if (i.imagem) {
    // texto que chegou até JUNTAR antes do print, sem outro texto na fila: é a legenda dele
    if (ultimoTexto && Date.now() - ultimoTexto.quando <= JUNTAR && !i.texto && !fila.some((x) => x.texto || x.audio))
      (i.texto = ultimoTexto.item.texto ?? ultimoTexto.item.audio), (i.cit ||= ultimoTexto.item.cit);
    ultimoTexto = null;
    fila.push(i);
    return esperar();
  }
  // texto ou áudio sozinho, sem nada esperando nem sendo respondido: na hora
  if (!fila.length && !espera && !atendendo) {
    ultimoTexto = { item: i, quando: Date.now() };
    fila.push(i);
    return void descarregar().catch((e) => log("whatsapp:", (e as Error).message));
  }
  fila.push(i);
  esperar();
}

/** "digitando…" no WhatsApp do dono enquanto o pedido é atendido (some com a resposta ou em 25 s) */
async function digitando(id: string) {
  await graph(`${cfg.telefoneId}/messages`, { messaging_product: "whatsapp", status: "read", message_id: id, typing_indicator: { type: "text" } }).catch(
    (e) => log("whatsapp: digitando:", (e as Error).message),
  );
}

/** Junta o lote num pedido: textos e áudios na ordem, a citação da primeira que citou e o primeiro print. */
export function juntar(lote: Item[]) {
  const cit = lote.find((i) => i.cit)?.cit ?? "";
  const textos = lote.map((i) => (i.audio ? `🎤 ${i.audio}` : i.texto ?? "")).map((t) => t.trim()).filter(Boolean);
  const imagens = lote.filter((i) => i.imagem).map((i) => i.imagem!);
  const ouvido = lote.filter((i) => i.audio).map((i) => i.audio!).join(" ");
  return { cit, texto: textos.join("\n"), imagens, ouvido };
}

async function descarregar() {
  if (atendendo || !fila.length) return;
  atendendo = true;
  try {
    // o painel pode estar respondendo outra conversa: espera terminar (até 3 min), sem mandar "ainda estou respondendo"
    for (let t = 0; andamento.ativo && t < 180; t++) await new Promise((r) => setTimeout(r, 1000));
    const { cit, texto, imagens, ouvido } = juntar(fila.splice(0));
    try {
      const eco = (r: Awaited<ReturnType<typeof conversar>>) => {
        const ele = r.mensagens.find((m) => m.papel === "assistant");
        if (ele && ouvido) ele.texto = `🎤 _"${ouvido.slice(0, 300)}${ouvido.length > 300 ? "…" : ""}"_\n\n${ele.texto}`;
        return r;
      };
      if (imagens.length) {
        await responder(eco(await conversarComImagem({ imagem: imagens[0], texto: cit + texto })));
        for (const im of imagens.slice(1)) await responder(await conversarComImagem({ imagem: im, texto: cit }));
      } else if (texto) await responder(eco(await conversar(cit + texto)));
    } catch (e) {
      log("whatsapp:", (e as Error).message);
      await enviarTexto(mensagemDeErro(e)).catch(() => {});
    }
  } finally {
    atendendo = false;
    // chegou mais enquanto respondia e o tempo de juntar já passou: atende agora
    if (fila.length && !espera) descarregar().catch((e) => log("whatsapp:", (e as Error).message));
  }
}

// mensagem do Atalho da meia-noite: só mantém a conversa aberta (avisos grátis), sem resposta
const SILENCIOSA = /^\s*[.·•]\s*$/;

/** Texto com botão Sim/Não. A mensagem com botões aceita até ~1000 caracteres: texto longo vai antes, separado. */
export async function enviarComBotao(texto: string, conf: { token: string; resumo: string }) {
  const junto = `${texto}\n\n${conf.resumo}?`;
  if (formatar(junto).length <= 1000) return enviarBotoes(junto, conf.token);
  await enviarTexto(texto);
  await enviarBotoes(`${conf.resumo}?`, conf.token);
}

// responde o que o chat devolveu: texto e, se houver, botões de confirmação
async function responder(r: { mensagens: { papel: string; texto: string; confirmacoes?: { token: string; resumo: string; estado: string }[] }[] }) {
  const ele = r.mensagens.find((m) => m.papel === "assistant");
  if (!ele) return;
  const pend = (ele.confirmacoes ?? []).filter((c) => c.estado === "pendente");
  if (!pend.length) return enviarTexto(ele.texto);
  // até 3 pedidos de confirmação: o primeiro junto com o texto, os outros em seguida
  await enviarComBotao(ele.texto, pend[0]);
  for (const c of pend.slice(1, 3)) await enviarBotoes(`${c.resumo}?`, c.token);
}

const mensagemDeErro = (e: unknown) => {
  const m = (e as Error).message;
  return `⚠️ Não deu certo: ${m}`;
};

// número do dono para mostrar: 5511912345678 -> +55 11 91234-5678
const numeroBonito = (n: string) => n.replace(/^(\d{2})(\d{2})(\d{4,5})(\d{4})$/, "+$1 $2 $3-$4");

/**
 * Quem ainda tem o número antigo salvo: recebe uma vez (a cada 30 dias) o aviso de troca.
 * É resposta a quem escreveu, então é grátis. Nada da mensagem é lido nem guardado:
 * só um resumo (hash) do número, para não repetir o aviso.
 */
async function avisarTroca(de: string) {
  const quem = createHmac("sha256", cfg.segredo).update(de.replace(/\D/g, "")).digest("hex").slice(0, 32);
  const ja = db.prepare("SELECT 1 FROM whatsapp_troca WHERE quem = ? AND quando > datetime('now', '-30 days')").get(quem);
  if (ja) return;
  db.prepare("INSERT OR REPLACE INTO whatsapp_troca (quem) VALUES (?)").run(quem);
  const texto = env("WHATSAPP_MSG_TROCA", `Oi! Troquei de número, agora é ${numeroBonito(cfg.numero)}. Me chame lá 🙂`);
  await graph(`${cfg.telefoneId}/messages`, { messaging_product: "whatsapp", to: de, type: "text", text: { body: texto } });
}

async function tratar(m: any) {
  if (!ehODono(String(m.from ?? ""))) {
    log("whatsapp: mensagem de outro número; respondido com o aviso de troca");
    return avisarTroca(String(m.from ?? "")).catch((e) => log("whatsapp:", (e as Error).message));
  }
  // a Meta reenvia quando demora: cada mensagem é tratada uma vez só
  if (!db.prepare("INSERT OR IGNORE INTO whatsapp_recebidas (id) VALUES (?)").run(String(m.id)).changes) return;
  setParam("whatsapp_ultima_recebida", new Date().toISOString());
  setParam("whatsapp_wa_id", String(m.from));
  try {
    if (m.type === "text" && SILENCIOSA.test(String(m.text?.body ?? ""))) return log("whatsapp: conversa mantida aberta (mensagem silenciosa)");
    // resposta citando uma mensagem do Assessor (ex.: o aviso de um gasto): o chat recebe qual era
    const cit = citada(m.context?.id);
    if (m.type !== "interactive") void digitando(String(m.id));
    if (m.type === "text") return enfileirar({ cit, texto: String(m.text?.body ?? "") });
    if (m.type === "audio") {
      const ouvido = await ouvirAudio(String(m.audio?.id));
      return ouvido ? enfileirar({ cit, audio: ouvido }) : undefined;
    }
    if (m.type === "image") return enfileirar({ cit, imagem: await baixarImagem(String(m.image?.id)), texto: String(m.image?.caption ?? "") });
    if (m.type === "interactive" && m.interactive?.type === "button_reply") {
      const [acao, token] = String(m.interactive.button_reply.id).split(/:(.*)/s);
      const r = await confirmar({ token, aceitar: acao === "sim" });
      return await enviarTexto(r.mensagem.texto);
    }
    await enviarTexto("Por enquanto eu entendo texto, áudio e print (imagem).");
  } catch (e) {
    log("whatsapp:", (e as Error).message);
    await enviarTexto(mensagemDeErro(e)).catch(() => {});
  }
}

async function lerBruto(req: IncomingMessage) {
  const partes: Buffer[] = [];
  let n = 0;
  for await (const p of req) {
    n += p.length;
    if (n > 1_000_000) throw new Error("grande demais");
    partes.push(p);
  }
  return Buffer.concat(partes);
}

// nome mostrado na página de privacidade (a Meta pede uma para publicar o app)
const NOME = (process.env.ASSESSOR_NOME || "Meu Assessor").replace(/[<>&"]/g, "");
const PRIVACIDADE = `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Política de privacidade · ${NOME}</title>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:680px;margin:40px auto;padding:0 20px;color:#1b1f27}h1{font-size:24px}h2{font-size:18px;margin-top:28px}</style></head><body>
<h1>Política de privacidade · ${NOME}</h1>
<p>O ${NOME} é um assistente financeiro de uso pessoal, que atende um único usuário: o próprio dono. Não é um serviço aberto ao público.</p>
<h2>Mensagens do dono</h2>
<p>As mensagens enviadas pelo dono são usadas só para responder e registrar os lançamentos que ele pedir. Ficam guardadas no servidor privado dele, com o histórico da conversa. Para entender o pedido, o texto é processado pelo Claude (Anthropic).</p>
<h2>Mensagens de outras pessoas</h2>
<p>Este número pertencia ao dono e foi trocado. Quem escrever recebe uma única resposta automática com o número novo. O conteúdo da mensagem não é lido, guardado nem compartilhado; fica só um código cifrado do número, para não repetir o aviso.</p>
<h2>Compartilhamento</h2>
<p>Nenhum dado é vendido nem compartilhado com terceiros além do necessário para o funcionamento (Meta, para entregar as mensagens, e Anthropic, para processar as do dono).</p>
<h2>Exclusão</h2>
<p>Para pedir a exclusão de qualquer dado, responda neste número ou escreva para o número novo indicado na resposta automática.</p>
</body></html>`;

/** Servidor só do webhook. Fica atrás do Tailscale Funnel (HTTPS público) numa porta própria. */
export function iniciarWhatsapp() {
  // sobe já com o número configurado (a página de privacidade serve para publicar o app);
  // receber mensagens só com todas as chaves
  if (!cfg.numero) return;
  createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    // política de privacidade exigida pela Meta para publicar o app
    if (req.method === "GET" && (url.pathname === "/privacidade" || url.pathname === "/")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PRIVACIDADE);
      return;
    }
    if (url.pathname !== "/whatsapp") {
      res.writeHead(404).end();
      return;
    }
    // sem todas as chaves, a assinatura não tem como ser conferida
    if (!whatsLigado()) {
      res.writeHead(503).end();
      return;
    }
    // verificação do endereço, feita uma vez pela Meta ao cadastrar o webhook
    if (req.method === "GET") {
      const ok = url.searchParams.get("hub.mode") === "subscribe" && url.searchParams.get("hub.verify_token") === cfg.verificacao;
      res.writeHead(ok ? 200 : 403, { "content-type": "text/plain" }).end(ok ? String(url.searchParams.get("hub.challenge") ?? "") : "");
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let corpo: any;
    try {
      const bruto = await lerBruto(req);
      if (!assinaturaOk(bruto, req.headers["x-hub-signature-256"] as string)) {
        res.writeHead(401).end();
        return log("whatsapp: assinatura inválida");
      }
      corpo = JSON.parse(bruto.toString("utf8"));
    } catch {
      res.writeHead(400).end();
      return;
    }
    // responde já: a resposta do Claude pode levar mais que o tempo de espera da Meta
    res.writeHead(200).end();
    const msgs = (corpo?.entry ?? []).flatMap((e: any) => (e.changes ?? []).flatMap((c: any) => c.value?.messages ?? []));
    // uma por vez, na ordem em que chegaram
    for (const m of msgs) await tratar(m).catch((e) => log("whatsapp:", (e as Error).message));
  }).listen(cfg.porta, process.env.PAINEL_HOST || "127.0.0.1", () => log(`WhatsApp: webhook na porta ${cfg.porta}`));
}
