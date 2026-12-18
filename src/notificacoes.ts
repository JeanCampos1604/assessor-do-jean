// Notificações no iPhone (Web Push do app instalado na Tela de Início) e a rotina de 30 em 30 min.
// Sem biblioteca: VAPID (RFC 8292) e cifragem aes128gcm (RFC 8291) com node:crypto.
// O conteúdo vai cifrado: o serviço de push (Apple, Google, Microsoft) entrega, mas não consegue ler.
import { createCipheriv, createECDH, createPrivateKey, createPublicKey, generateKeyPairSync, hkdfSync, randomBytes, sign } from "node:crypto";
import { db, getParam, setParam } from "./db.ts";
import { has } from "./config.ts";
import { categoriasFora } from "./categorias.ts";
import { quantoPossoGastar } from "./planejamento.ts";
import { avisos } from "./caixa.ts";
import { avisosBolsos } from "./bolsos.ts";
import { avisosMetas } from "./metas.ts";
import { sincronizar } from "./pluggy.ts";
import { agoraLocal, brl, log } from "./util.ts";
import * as whats from "./whatsapp.ts";
import { fechamentoDoMes, resumoFechamento, textoFechamento } from "./fechamento.ts";
import { avisoNaConversa, mensagemDoAssessor } from "./chat.ts";
import type { BoletoNubank } from "./nubank.ts";
import * as agenda from "./agenda.ts";
import { lembretesDeAnotacao } from "./anotacoes.ts";
import { sugerirReembolso } from "./vinculos.ts";

db.exec(`
CREATE TABLE IF NOT EXISTS push_inscricoes (endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, criado_em TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS push_enviados (chave TEXT PRIMARY KEY, quando TEXT NOT NULL DEFAULT (datetime('now')));
`);

// ---------- chaves VAPID (geradas uma vez, guardadas no banco) ----------
const b64u = (b: Buffer) => b.toString("base64url");
let cacheVapid: { priv: ReturnType<typeof createPrivateKey>; pub: Buffer } | undefined;
function vapid() {
  if (cacheVapid) return cacheVapid;
  let pem = getParam("vapid_privado");
  if (!pem) {
    pem = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    setParam("vapid_privado", pem);
  }
  const priv = createPrivateKey(pem);
  const { x, y } = createPublicKey(priv).export({ format: "jwk" }) as { x: string; y: string };
  cacheVapid = { priv, pub: Buffer.concat([Buffer.from([4]), Buffer.from(x, "base64url"), Buffer.from(y, "base64url")]) };
  return cacheVapid;
}
export const chavePublica = () => b64u(vapid().pub);

function autorizacao(endpoint: string) {
  const { priv, pub } = vapid();
  const parte = (o: object) => b64u(Buffer.from(JSON.stringify(o)));
  // contato genérico: não manda e-mail nem nome do dono para o serviço de push
  const corpo = `${parte({ typ: "JWT", alg: "ES256" })}.${parte({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: process.env.PUSH_CONTATO || "mailto:assessor@example.com",
  })}`;
  const assinatura = sign("sha256", Buffer.from(corpo), { key: priv, dsaEncoding: "ieee-p1363" });
  return `vapid t=${corpo}.${b64u(assinatura)}, k=${b64u(pub)}`;
}

function cifrar(texto: string, p256dh: string, auth: string): Buffer {
  const ua = Buffer.from(p256dh, "base64url");
  const ecdh = createECDH("prime256v1");
  const nossa = ecdh.generateKeys();
  const ikm = Buffer.from(hkdfSync("sha256", ecdh.computeSecret(ua), Buffer.from(auth, "base64url"), Buffer.concat([Buffer.from("WebPush: info\0"), ua, nossa]), 32));
  const sal = randomBytes(16);
  const cek = Buffer.from(hkdfSync("sha256", ikm, sal, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, sal, Buffer.from("Content-Encoding: nonce\0"), 12));
  const c = createCipheriv("aes-128-gcm", cek, nonce);
  const cifrado = Buffer.concat([c.update(Buffer.concat([Buffer.from(texto), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([sal, rs, Buffer.from([nossa.length]), nossa, cifrado]);
}

// ---------- inscrições ----------
// só serviços de push conhecidos: o servidor nunca faz POST para um endereço qualquer
const SERVICOS = [/\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /\.notify\.windows\.com$/, /^updates\.push\.services\.mozilla\.com$/];

export function inscrever(p: { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } }) {
  const endpoint = String(p.endpoint ?? "");
  const p256dh = String(p.keys?.p256dh ?? "");
  const auth = String(p.keys?.auth ?? "");
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error("Inscrição inválida");
  }
  if (url.protocol !== "https:" || !SERVICOS.some((r) => r.test(url.hostname))) throw new Error("Serviço de notificação não reconhecido");
  if (Buffer.from(p256dh, "base64url").length !== 65 || Buffer.from(auth, "base64url").length !== 16) throw new Error("Inscrição inválida");
  db.prepare("INSERT OR REPLACE INTO push_inscricoes (endpoint, p256dh, auth) VALUES (?, ?, ?)").run(endpoint, p256dh, auth);
  return { ok: true };
}

export function desinscrever(p: { endpoint?: unknown }) {
  db.prepare("DELETE FROM push_inscricoes WHERE endpoint = ?").run(String(p.endpoint ?? ""));
  return { ok: true };
}

export interface Notificacao { titulo: string; texto: string; url?: string; tag?: string; urgente?: boolean }

export async function enviar(n: Notificacao) {
  const inscricoes = db.prepare("SELECT endpoint, p256dh, auth FROM push_inscricoes").all() as { endpoint: string; p256dh: string; auth: string }[];
  let enviadas = 0;
  for (const i of inscricoes) {
    try {
      const r = await fetch(i.endpoint, {
        method: "POST",
        headers: {
          TTL: "43200",
          Urgency: n.urgente ? "high" : "normal",
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
          Authorization: autorizacao(i.endpoint),
        },
        body: new Uint8Array(cifrar(JSON.stringify({ titulo: n.titulo, texto: n.texto, url: n.url ?? "/", tag: n.tag }), i.p256dh, i.auth)),
      });
      // 404/410: o aparelho desinstalou o app ou desligou as notificações
      if (r.status === 404 || r.status === 410) db.prepare("DELETE FROM push_inscricoes WHERE endpoint = ?").run(i.endpoint);
      else if (!r.ok) log("push:", r.status, (await r.text()).slice(0, 200));
      else enviadas++;
    } catch (e) {
      log("push:", (e as Error).message);
    }
  }
  return { enviadas, aparelhos: inscricoes.length };
}

/** Envia só se essa chave ainda não foi avisada (evita repetir o mesmo aviso a cada 30 min). */
async function umaVez(chave: string, n: Notificacao) {
  if (db.prepare("SELECT 1 FROM push_enviados WHERE chave = ?").get(chave)) return;
  db.prepare("INSERT INTO push_enviados (chave) VALUES (?)").run(chave);
  await enviar(n);
}

/** Movimento do dia a dia (gasto, entrada, Caju): WhatsApp se a conversa estiver aberta (grátis), senão notificação. */
// tx: o lançamento de que o aviso fala (responder citando o aviso no WhatsApp mexe nele)
async function entregar(n: Notificacao, tx?: number, contexto = "") {
  const texto = `*${n.titulo}*\n${n.texto}`;
  // saiu no WhatsApp: entra também na conversa, para "coloca como reembolsável" logo depois saber de qual lançamento é.
  // `contexto` (ids) vai só para a conversa: o "sim" seguinte sabe o que ligar
  if (await whats.avisarNoWhats(texto, false, tx)) return avisoNaConversa(texto + contexto, tx);
  if (temAparelho()) await enviar(n);
}

export const temAparelho = () => !!db.prepare("SELECT 1 FROM push_inscricoes LIMIT 1").get();
const temDestino = () => temAparelho() || whats.whatsLigado();
const horaDeAvisar = () => {
  const h = Number(agoraLocal().hora.slice(0, 2));
  return h >= 7 && h < 22; // de madrugada guarda; sai tudo junto às 7h
};
const loja = (d: string) => d.split("|").pop()!.trim();

// ---------- tempo real: Caju ----------
export async function compraCaju(c: { valor: number; loja: string; conta: string; saldo: number }) {
  if (!temDestino()) return;
  await entregar({ titulo: `${brl(c.valor)} em ${c.loja}`, texto: `${c.conta}: sobram ${brl(c.saldo)}.`, url: "/#trans", tag: "caju" });
}

/** boleto novo no Nubank (DDA): conta fixa atualizada, ou o aviso de que não há uma */
export async function boletoChegou(b: BoletoNubank) {
  if (b.repetido || !temDestino()) return;
  const igual = (x: { de: number; para: number }) => Math.abs(x.de - x.para) < 0.005;
  const linhas: string[] = [];
  const f = b.fixa;
  if (f)
    linhas.push(igual(f) ? `Mesmo valor da conta fixa ${f.nome}.` : `Atualizei a conta fixa ${f.nome}${f.campo === "valor_cheio" ? " (valor sem desconto)" : ""}: de ${brl(f.de)} para ${brl(f.para)}.`);
  for (const p of b.previstos ?? [])
    linhas.push(igual(p) ? `Mesmo valor do previsto ${p.nome}.` : `Atualizei o previsto ${p.nome}${p.mensal ? " (todo mês)" : ""}: de ${brl(p.de)} para ${brl(p.para)}.`);
  if (!f && !b.previstos?.length) {
    if (b.talvez?.length)
      linhas.push(`Não achei pelo nome. Pode ser ${b.talvez.map((t) => `${t.tipo === "fixa" ? "a conta fixa" : "o previsto"} ${t.nome} (${brl(t.valor)})`).join(" ou ")}? Me diga que eu atualizo.`);
    else linhas.push(`Não achei conta fixa nem gasto previsto de ${b.beneficiario}. Se for todo mês, me peça para cadastrar.`);
  }
  await entregar({ titulo: `Boleto novo: ${brl(b.valor)} · ${b.beneficiario}`, texto: linhas.join("\n"), url: "/#plano", tag: "boleto" });
}

/** lançamento do Nubank que chegou pela notificação do iPhone */
export async function lancadoPeloCelular(l: { id?: number; tipo: string; valor: number; descricao: string; categoria: string }) {
  if (!temDestino()) return;
  if (l.tipo === "receita") return entregar({ titulo: `Entrou ${brl(l.valor)}`, texto: l.descricao, url: "/#trans", tag: "nubank" }, l.id);
  await entregar({ titulo: `${brl(l.valor)} em ${l.descricao}`, texto: restanteDe(l.categoria) ?? l.categoria, url: "/#plano", tag: "nubank" }, l.id);
}

// ---------- depois de cada sincronização: gastos e entradas novos ----------
function restanteDe(categoria: string) {
  const s = quantoPossoGastar(categoria) as any;
  const c = s?.categorias?.[0];
  if (!c) return null;
  const r = Number(String(c.restante).replace(/[^\d,-]/g, "").replace(",", "."));
  return r >= 0 ? `${categoria}: restam ${c.restante} este mês` : `${categoria}: passou ${brl(-r)} do limite`;
}

export async function lancamentosNovos() {
  const ultimo = Number(getParam("push_ultimo_id") ?? -1);
  const maior = (db.prepare("SELECT COALESCE(MAX(id), 0) m FROM transacoes").get() as { m: number }).m;
  // primeira vez: começa daqui, sem avisar o histórico inteiro
  if (ultimo < 0 || !temDestino()) return setParam("push_ultimo_id", maior);
  if (!horaDeAvisar()) return;
  const fora = categoriasFora();
  const novos = (db
    .prepare("SELECT id, tipo, valor, descricao, categoria, conta_id, data, fatura FROM transacoes WHERE id > ? AND origem = 'pluggy' ORDER BY id")
    .all(ultimo) as { id: number; tipo: string; valor: number; descricao: string; categoria: string; conta_id: string; data: string; fatura: string | null }[])
    .filter((t) => !fora.includes(t.categoria) && !(t.tipo === "receita" && t.fatura))
    // um lançamento pendente que vira efetivado ganha outro id: a chave evita avisar duas vezes
    .filter((t) => !db.prepare("SELECT 1 FROM push_enviados WHERE chave = ?").get(`tx:${t.conta_id}:${t.descricao}:${t.valor}:${t.data}`));
  setParam("push_ultimo_id", maior);
  for (const t of novos) db.prepare("INSERT OR IGNORE INTO push_enviados (chave) VALUES (?)").run(`tx:${t.conta_id}:${t.descricao}:${t.valor}:${t.data}`);

  const gastos = novos.filter((t) => t.tipo === "despesa");
  const entradas = novos.filter((t) => t.tipo === "receita");
  for (const t of entradas) {
    // Pix que bate com quem te deve (ou com o valor de um reembolso esperado): pergunta, um "sim" liga
    const s = sugerirReembolso(t.id);
    // valor exato já foi ligado sozinho na sincronização: só conta o que fez
    const ligado = db.prepare("SELECT g.descricao FROM transacoes e JOIN transacoes g ON g.id = e.reembolso_de WHERE e.id = ?").get(t.id) as { descricao: string } | undefined;
    const pergunta = ligado ? `\nÉ a volta de ${loja(ligado.descricao)}: já liguei, não conta como renda.` : s ? `\nÉ a volta de ${s.gastos.map((g) => `${loja(g.descricao)} (${brl(g.falta)})`).join(", ")}? Responda "sim" que eu ligo.` : "";
    const ctx = s ? `\n[reembolso sugerido: entrada ${t.id}, gastos ${s.gastos.map((g) => g.id).join(", ")}]` : "";
    await entregar({ titulo: `Entrou ${brl(t.valor)}`, texto: loja(t.descricao) + pergunta, url: "/#trans", tag: `tx${t.id}` }, t.id, ctx);
  }
  if (gastos.length && gastos.length <= 3)
    for (const t of gastos)
      await entregar({ titulo: `${brl(t.valor)} em ${loja(t.descricao)}`, texto: restanteDe(t.categoria) ?? t.categoria, url: "/#plano", tag: `tx${t.id}` }, t.id);
  else if (gastos.length) {
    const cats = [...new Set(gastos.map((t) => t.categoria))].slice(0, 3);
    await entregar({
      titulo: `${gastos.length} gastos novos · ${brl(gastos.reduce((s, t) => s + t.valor, 0))}`,
      texto: cats.map((c) => restanteDe(c) ?? c).join(" · "),
      url: "/#plano",
      tag: "gastos",
    });
  }
}

// ---------- avisos do calendário e do orçamento ----------
async function avisosDoDia() {
  if (!temDestino() || !horaDeAvisar()) return;
  const doMes = (() => { try { return avisosMetas(); } catch (e) { log("metas:", (e as Error).message); return []; } })();
  const novos = [...avisos(), ...avisosBolsos(), ...doMes].filter((a) => !db.prepare("SELECT 1 FROM push_enviados WHERE chave = ?").get(a.chave));
  if (!novos.length) return;
  for (const a of novos) db.prepare("INSERT OR IGNORE INTO push_enviados (chave) VALUES (?)").run(a.chave);
  const titulo = (t: string) => t[0].toUpperCase() + t.slice(1);
  // WhatsApp: tudo o que apareceu nesta rodada numa mensagem só. Fora da janela de 24 h é pago:
  // um resumo por dia (o da manhã) e, depois dele, só o urgente; sempre dentro do teto do mês.
  if (whats.whatsLigado()) {
    const urgente = novos.some((a) => a.nivel === "urgente");
    const texto = novos.map((a) => `• *${titulo(a.titulo)}*: ${a.texto}`).join("\n");
    // entra na conversa também: "é amanhã", "já paguei" logo depois são resposta a este aviso
    if ((whats.janelaAberta() || whats.podeResumoPago(urgente)) && (await whats.avisarNoWhats(texto, true))) return avisoNaConversa(texto);
    if (whats.tetoAtingidoAgora() && temAparelho())
      await enviar({ titulo: `WhatsApp chegou no teto de ${brl(whats.teto())}`, texto: "Até o mês virar, os avisos chegam por aqui. Falar com o Assessor no WhatsApp continua grátis.", url: "/", tag: "whats-teto" });
  }
  if (temAparelho()) {
    for (const a of novos) await enviar({ titulo: titulo(a.titulo), texto: a.texto, url: "/#plano", urgente: a.nivel === "urgente" });
    avisoNaConversa(novos.map((a) => `• ${titulo(a.titulo)}: ${a.texto}`).join("\n"));
  }
}

// ---------- fechamento do mês (dia 1, a partir das 8h; até o dia 3 se o servidor estava fora) ----------
async function fechamentoMensal() {
  const { data, hora } = agoraLocal();
  const mes = data.slice(0, 7);
  if (Number(data.slice(8, 10)) > 3 || Number(hora.slice(0, 2)) < 8) return;
  if (getParam("fechamento_enviado") === mes || !temDestino()) return;
  const f = fechamentoDoMes();
  if ("erro" in f) return;
  setParam("fechamento_enviado", mes);
  const texto = textoFechamento(f);
  // fica também no chat do app, com o mesmo botão
  const conf = mensagemDoAssessor(texto, f.ajustes.length ? { ferramenta: "aplicar_limites_sugeridos", argumentos: { mes: f.mes } } : undefined);
  const resumo = resumoFechamento(f);
  let entregue = false;
  if (whats.whatsLigado()) {
    try {
      if (whats.janelaAberta()) {
        if (conf) await whats.enviarComBotao(texto, conf);
        else await whats.enviarTexto(texto);
        entregue = true;
      } else entregue = await whats.avisarNoWhats(resumo[0].toUpperCase() + resumo.slice(1), true);
    } catch (e) {
      log("fechamento:", (e as Error).message);
    }
  }
  if (!entregue && temAparelho())
    await enviar({ titulo: `Fechamento de ${f.nome}`, texto: resumo.replace(/\. Mande "fechamento".*$/, ". Abra o Assessor para ver tudo."), url: "/", tag: "fechamento" });
}

// ---------- Google Agenda: lembrete antes do compromisso e a agenda do dia de manhã ----------
/** WhatsApp se a conversa estiver aberta (grátis); senão a notificação; sem aparelho, o modelo pago dentro do teto. */
async function lembrar(n: Notificacao) {
  if (await whats.avisarNoWhats(`*${n.titulo}*\n${n.texto}`, false)) return;
  if (temAparelho()) return void (await enviar(n));
  await whats.avisarNoWhats(`${n.titulo}: ${n.texto}`, true);
}

let agendaRodando = false;
async function lembretesAgenda() {
  if (agendaRodando || !agenda.agendaConectada()) return;
  agendaRodando = true;
  try {
    for (const l of await agenda.lembretesVencidos()) await lembrar({ titulo: l.titulo, texto: l.texto, tag: l.chave, urgente: true });
    // agenda do dia: uma vez, a partir das 7h
    const { data, hora } = agoraLocal();
    if (Number(hora.slice(0, 2)) >= 7 && getParam("agenda_manha") !== data) {
      setParam("agenda_manha", data);
      const ev = await agenda.agendaDeHoje();
      if (ev.length) await lembrar({ titulo: "Sua agenda de hoje", texto: ev.map(agenda.linhaEvento).join("\n"), tag: "agenda-dia" });
    }
  } catch (e) {
    agenda.erroAgenda(e);
    // token caiu (app do Google em teste expira em 7 dias): avisa uma vez por dia
    if (!agenda.agendaConectada()) await umaVez(`agenda-caiu:${agoraLocal().data}`, { titulo: "Google Agenda desconectou", texto: "Abra o app em Perfil → Google Agenda e conecte de novo para voltar a receber os lembretes.", url: "/#perfil" }).catch(() => {});
  } finally {
    agendaRodando = false;
  }
}

/** Anotação com lembrete: avisa uma vez quando chega a hora. */
async function lembretesAnotacoes() {
  for (const a of lembretesDeAnotacao()) await lembrar({ titulo: "Sua anotação", texto: a.texto, tag: `nota-${a.id}`, url: "/#anotacoes", urgente: true });
}

// ---------- rotina ----------
let emAndamento: Promise<unknown> | null = null;

/** Sincroniza (uma de cada vez, pelo botão ou pela rotina) e avisa o que for novo. */
export function sincronizarEAvisar(dias?: number) {
  if (emAndamento) throw new Error("Já existe uma sincronização em andamento");
  emAndamento = (async () => {
    try {
      const r = await sincronizar(dias);
      setParam("ultima_sincronizacao", new Date().toISOString());
      await lancamentosNovos().catch((e) => log("push:", e.message));
      return r;
    } finally {
      emAndamento = null;
    }
  })();
  return emAndamento;
}

async function rodada() {
  try {
    if (has.pluggy() && !emAndamento) await sincronizarEAvisar();
  } catch (e) {
    log("rotina:", (e as Error).message);
    await umaVez(`erro-sync:${agoraLocal().data}`, { titulo: "Não consegui buscar os bancos", texto: "Abra o app e toque em Sincronizar ou Atualizar no banco." }).catch(() => {});
  }
  await avisosDoDia().catch((e) => log("push:", e.message));
  await fechamentoMensal().catch((e) => log("fechamento:", e.message));
  db.prepare("DELETE FROM push_enviados WHERE quando < datetime('now', '-90 days')").run();
}

export function iniciarRotina() {
  // sinal de vida a cada minuto: ao subir de novo, sabe por quanto tempo o app ficou fora
  const vivo = getParam("vivo_em");
  setParam("vivo_em", new Date().toISOString());
  setInterval(() => setParam("vivo_em", new Date().toISOString()), 60_000);
  if (vivo && Date.now() - Date.parse(vivo) > 10 * 60_000) {
    const desde = new Date(vivo).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
    log(`O app ficou fora desde ${desde}`);
    setTimeout(() => {
      if (temAparelho())
        enviar({ titulo: "O app voltou", texto: `Ficou fora desde ${desde}. Compras do Caju desse tempo entram pela diferença do saldo na próxima notificação.`, url: "/", tag: "voltou" }).catch(() => {});
    }, 30_000);
  }
  setInterval(() => lembretesAgenda().catch(() => {}), 60_000);
  setInterval(() => lembretesAnotacoes().catch((e) => log("anotações:", (e as Error).message)), 60_000);
  setTimeout(rodada, 2 * 60_000);
  setInterval(rodada, 30 * 60_000);
  log("Rotina: sincroniza e avisa a cada 30 min");
}
