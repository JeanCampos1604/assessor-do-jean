// Gastos e entradas do Nubank pela notificação do app, na hora (o Open Finance pelo MeuPluggy demora).
// O Atalho do iPhone manda o texto da notificação; quando o mesmo lançamento chega pelo banco,
// o do banco fica (é o oficial) com a categoria que este já tinha, e o da notificação sai.
import { createHash } from "node:crypto";
import { appendFile } from "node:fs/promises";
import { db, getParam } from "./db.ts";
import { categoriaPorRegra, classificarPendentes, PENDENTE } from "./categorizacao.ts";
import { agoraLocal } from "./util.ts";
import { moverLigacoes } from "./vinculos.ts";

const NAO_LIDAS = new URL("../data/nubank-nao-lidas.log", import.meta.url);
export const CONTA_NOTIF = "notif-nubank";

db.exec("CREATE TABLE IF NOT EXISTS push_enviados (chave TEXT PRIMARY KEY, quando TEXT NOT NULL DEFAULT (datetime('now')))");
db.exec("CREATE TABLE IF NOT EXISTS encontros (external_id TEXT PRIMARY KEY, notificacao TEXT NOT NULL, quando TEXT NOT NULL DEFAULT (datetime('now')))");

export interface LidaNubank { tipo: "despesa" | "receita"; valor: number; descricao: string; cartao: boolean }

const numero = (s: string) => Number(s.replace(/\./g, "").replace(",", "."));
const limpar = (s: string) => s.replace(/\s+/g, " ").replace(/[.,;!]+$/, "").replace(/\s+(aprovad[ao]|realizad[ao]|efetuad[ao])$/i, "").trim().slice(0, 120);

/**
 * Lê uma notificação do Nubank. Fica de fora o que não é dinheiro saindo ou entrando agora
 * (parcelado, fatura, limite, recusada, agendada, caixinha): isso chega pelo banco.
 */
export function lerNubank(titulo: string, texto: string): LidaNubank | null {
  const t = `${titulo}. ${texto}`.replace(/\s+/g, " ").trim();
  if (/parcel|\b\d{1,2}\s?x\b|estorn|fatura|limite|recusad|negad|n[ãa]o aprovad|cancelad|agendad|lembrete|caixinha|guardou|guardad|rendeu|rendimento|investi|resgat|boleto (gerado|dispon)|vence/i.test(t)) return null;
  const v = /R\$\s?([\d.]+,\d{2})/.exec(t);
  if (!v) return null;
  const valor = numero(v[1]);
  if (!(valor > 0)) return null;
  const receita = /recebe|recebid|caiu|depósito|deposito|entrada de/i.test(t);
  const despesa = /compra|envi|pagamento|pago|paga |transferi|débito|debito|saque|pix/i.test(t);
  if (!receita && !despesa) return null;
  const depois = t.slice(v.index + v[0].length);
  let desc: string | undefined;
  if (receita) desc = /^\s*(?:de|da|do)\s+(.+?)(?:\s+(?:na|no|em)\s+sua\s+conta|[.!]|$)/i.exec(depois)?.[1];
  else {
    desc =
      /\bem\s+(.+?)(?:\s+para\s+o\s+cart|\s+no\s+(?:cr[ée]dito|d[ée]bito)|\s+foi\s|\s+com\s+o\s+cart|[.!]|$)/i.exec(depois)?.[1] ??
      /\bpara\s+(?!o\s+cart)(.+?)(?:\s+foi\s|\s+realizad|\s+efetuad|\s+com\s+sucesso|[.!]|$)/i.exec(depois)?.[1];
  }
  const pix = /pix/i.test(t) ? "Pix " : "";
  const descricao = limpar(desc ? `${receita ? (pix ? "Pix de " : "Transferência de ") : pix ? "Pix para " : ""}${desc}` : titulo || "Nubank");
  const cartao = !receita && /compra/i.test(t) && !/d[ée]bito/i.test(t);
  return { tipo: receita ? "receita" : "despesa", valor, descricao, cartao };
}

export interface BoletoNubank {
  beneficiario: string;
  valor: number;
  fixa?: { id: number; nome: string; de: number; para: number; campo: "valor" | "valor_cheio" };
  previstos?: { id: number; nome: string; de: number; para: number; data: string; mensal: boolean }[];
  /** o nome não bateu com nada: conta fixa ou previsto de valor parecido (±10%), sem mexer */
  talvez?: { tipo: "fixa" | "previsto"; nome: string; valor: number }[];
  repetido?: boolean;
}

/** "Você tem um novo boleto" (DDA): título "IMOBILIARIA BOM LAR LOCACAO LTDA - R$ 2.497,55". Não é gasto ainda. */
export function lerBoletoNubank(titulo: string, texto: string): { beneficiario: string; valor: number } | null {
  const t = `${titulo}. ${texto}`.replace(/\s+/g, " ").trim();
  if (!/novo boleto/i.test(t)) return null;
  const v = /R\$\s?([\d.]+,\d{2})/.exec(t);
  if (!v) return null;
  const valor = numero(v[1]);
  const antes = /^(.+?)\s*[-–—:]\s*R\$/.exec(titulo.trim())?.[1] ?? /^(.+?)\s*[-–—:]\s*R\$/.exec(texto.trim())?.[1];
  const beneficiario = limpar(antes ?? "");
  return valor > 0 && beneficiario ? { beneficiario, valor } : null;
}

// palavras que identificam quem cobra, sem "Pagamento efetuado|", LTDA, S.A. etc.
const GENERICAS = new Set(["ltda", "sa", "me", "eireli", "epp", "cia", "de", "da", "do", "das", "dos", "e"]);
const palavras = (s: string) =>
  s.split("|").pop()!.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\bs\.?\s?a\b\.?/g, " ").replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/).filter((p) => p.length >= 2 && !GENERICAS.has(p));

const nomeLimpo = (s: string) => s.split("|").pop()!.trim();
const parecido = (a: number, b: number) => Math.abs(a - b) <= b * 0.1;

/**
 * Boleto novo: confere sempre as contas fixas e os gastos previstos.
 * - nome bate com uma fixa: o valor dela passa a ser o do boleto (com desconto cadastrado, o boleto traz o valor cheio);
 * - nome bate com um previsto (mensal, ou com data de 40 dias atrás em diante): o valor dele passa a ser o do boleto;
 * - nada bate pelo nome: aponta fixas e previstos de valor parecido, sem mexer (o dono confirma no chat).
 */
export function boletoNovo(b: { beneficiario: string; valor: number }, chave: string): BoletoNubank {
  // a mesma notificação mandada duas vezes não avisa de novo
  const repetido = !db.prepare("INSERT OR IGNORE INTO push_enviados (chave) VALUES (?)").run(chave).changes;
  const doBoleto = new Set(palavras(b.beneficiario));
  // casa quando as duas primeiras palavras do nome (ou a única) estão no nome do boleto
  const casa = (nome: string) => {
    const p = palavras(nome).slice(0, 2);
    return p.length > 0 && p.every((w) => doBoleto.has(w));
  };
  const r: BoletoNubank = { ...b, repetido };

  const fixas = db.prepare("SELECT id, nome, valor, valor_cheio, dia_desconto FROM despesas_fixas WHERE ativa = 1").all() as
    { id: number; nome: string; valor: number; valor_cheio: number | null; dia_desconto: number | null }[];
  const f = fixas.find((x) => casa(x.nome));
  if (f) {
    const campo = f.dia_desconto && f.valor_cheio ? "valor_cheio" : "valor";
    const de = campo === "valor_cheio" ? f.valor_cheio! : f.valor;
    if (Math.abs(de - b.valor) >= 0.005) db.prepare(`UPDATE despesas_fixas SET ${campo} = ? WHERE id = ?`).run(b.valor, f.id);
    r.fixa = { id: f.id, nome: nomeLimpo(f.nome), de, para: b.valor, campo };
  }

  const previstos = db
    .prepare("SELECT id, nome, valor, data, mensal FROM previstos WHERE ativo = 1 AND tipo = 'despesa' AND (mensal = 1 OR data >= date(?, '-40 day'))")
    .all(agoraLocal().data) as { id: number; nome: string; valor: number; data: string; mensal: number }[];
  const pNome = previstos.filter((p) => casa(p.nome));
  if (pNome.length) {
    const muda = db.prepare("UPDATE previstos SET valor = ? WHERE id = ?");
    r.previstos = pNome.map((p) => {
      if (Math.abs(p.valor - b.valor) >= 0.005) muda.run(b.valor, p.id);
      return { id: p.id, nome: p.nome, de: p.valor, para: b.valor, data: p.data, mensal: !!p.mensal };
    });
  }

  if (!r.fixa && !r.previstos) {
    const talvez = [
      ...fixas.filter((x) => parecido(x.dia_desconto && x.valor_cheio ? x.valor_cheio : x.valor, b.valor)).map((x) => ({ tipo: "fixa" as const, nome: nomeLimpo(x.nome), valor: x.valor })),
      ...previstos.filter((p) => parecido(p.valor, b.valor)).map((p) => ({ tipo: "previsto" as const, nome: p.nome, valor: p.valor })),
    ];
    if (talvez.length) r.talvez = talvez.slice(0, 3);
  }
  return r;
}

/** contas do Nubank (ids da Pluggy), gravadas a cada sincronização */
function contasNubank() {
  let mapa: Record<string, string> = {};
  try {
    mapa = JSON.parse(getParam("banco_da_conta") ?? "{}");
  } catch {}
  const ids = Object.entries(mapa).filter(([, b]) => b === "nubank").map(([id]) => id);
  const contas = ids.length
    ? (db.prepare(`SELECT id, nome, tipo FROM contas WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids) as { id: string; nome: string; tipo: string }[])
    : (db.prepare("SELECT id, nome, tipo FROM contas WHERE nome LIKE '%Nu Pagamentos%' OR lower(nome) = 'nubank'").all() as { id: string; nome: string; tipo: string }[]);
  return { ids: contas.map((c) => c.id), cartao: contas.find((c) => c.tipo === "CREDIT"), conta: contas.find((c) => c.tipo === "BANK") };
}

/** o mesmo lançamento já veio (ou veio depois) pelo banco: mesmo tipo e valor, data perto, ainda não usado */
function doBanco(tipo: string, valor: number, data: string, ids: string[]) {
  if (!ids.length) return undefined;
  return db
    .prepare(
      `SELECT id, external_id, categoria, descricao, valor, data, conta_id FROM transacoes
       WHERE origem = 'pluggy' AND conta_id IN (${ids.map(() => "?").join(",")}) AND tipo = ? AND abs(valor - ?) < 0.005
       AND data BETWEEN date(?, '-2 day') AND date(?, '+4 day')
       AND external_id NOT IN (SELECT external_id FROM encontros)
       ORDER BY abs(julianday(data) - julianday(?)) LIMIT 1`,
    )
    .get(...ids, tipo, valor, data, data, data) as { id: number; external_id: string; categoria: string; descricao: string; valor: number; data: string; conta_id: string } | undefined;
}

/** lançamento de comprovante (print) numa conta do Nubank com o mesmo tipo e valor, de até 4 dias antes ou 2 depois */
function doComprovante(tipo: string, valor: number, data: string, ids: string[]) {
  if (!ids.length) return undefined;
  return db
    .prepare(
      `SELECT id FROM transacoes WHERE origem = 'print' AND conta_id IN (${ids.map(() => "?").join(",")}) AND tipo = ? AND abs(valor - ?) < 0.005
       AND data BETWEEN date(?, '-4 day') AND date(?, '+2 day') LIMIT 1`,
    )
    .get(...ids, tipo, valor, data, data) as { id: number } | undefined;
}

/**
 * O pagamento de um comprovante já está no app? Lançamento do banco ainda não usado na mesma conta, ou notificação do
 * Nubank quando a conta é do Nubank: mesmo tipo e valor, data de até 2 dias antes a 4 depois.
 */
export function jaLancadoPorOutraVia(tipo: string, valor: number, data: string, contaId: string) {
  const banco = doBanco(tipo, valor, data, [contaId]);
  if (banco) return { id: banco.id };
  if (!contasNubank().ids.includes(contaId)) return undefined;
  return db
    .prepare(
      `SELECT id FROM transacoes WHERE origem = 'notificacao' AND conta_id = ? AND tipo = ? AND abs(valor - ?) < 0.005
       AND data BETWEEN date(?, '-2 day') AND date(?, '+4 day') LIMIT 1`,
    )
    .get(CONTA_NOTIF, tipo, valor, data, data) as { id: number } | undefined;
}

/** Atalho do iPhone: grava o lançamento na hora. Devolve o que foi lido, para o aviso. */
export async function receberNotificacaoNubank(titulo: string, texto: string, dataBruta: string) {
  const bol = lerBoletoNubank(titulo, texto);
  if (bol) return { lancada: false as const, boleto: boletoNovo(bol, "boleto:" + createHash("sha256").update(`${titulo}|${texto}`).digest("hex").slice(0, 24)) };
  const l = lerNubank(titulo, texto);
  if (!l) {
    await appendFile(NAO_LIDAS, JSON.stringify({ quando: new Date().toISOString(), titulo, texto }) + "\n");
    return { lancada: false as const };
  }
  const data = /^\d{4}-\d{2}-\d{2}/.exec(dataBruta)?.[0] ?? agoraLocal().data;
  const c = contasNubank();
  // já chegou pelo banco antes do Atalho: nada a fazer
  if (doBanco(l.tipo, l.valor, data, c.ids)) return { lancada: false as const, ja_no_banco: true };
  // comprovante do mesmo pagamento já lançado pelo chat (origem print numa conta do Nubank): não lança de novo
  if (doComprovante(l.tipo, l.valor, data, c.ids)) return { lancada: false as const, ja_no_banco: true };
  // a mesma notificação mandada duas vezes não duplica (o Atalho manda a hora junto quando tem)
  const id = "notif:" + createHash("sha256").update(`${titulo}|${texto}|${dataBruta.slice(0, 16) || data}`).digest("hex").slice(0, 24);
  const conta = (l.cartao ? c.cartao?.nome : c.conta?.nome) ?? "Nubank";
  const categoria = categoriaPorRegra(l.descricao) ?? PENDENTE;
  const r = db
    .prepare(
      `INSERT OR IGNORE INTO transacoes (tipo, valor, descricao, categoria, data, conta, origem, external_id, conta_id)
       VALUES (?, ?, ?, ?, ?, ?, 'notificacao', ?, ?)`,
    )
    .run(l.tipo, l.valor, l.descricao, categoria, data, conta, id, CONTA_NOTIF);
  if (!r.changes) return { lancada: false as const, repetida: true };
  await classificarPendentes().catch(() => {});
  const salvo = db.prepare("SELECT id, categoria FROM transacoes WHERE external_id = ?").get(id) as { id: number; categoria: string } | undefined;
  return { lancada: true as const, ...l, id: salvo?.id, conta, categoria: salvo?.categoria ?? categoria };
}

/**
 * Depois de cada sincronização: troca cada lançamento da notificação pelo mesmo que chegou do banco.
 * O do banco herda a categoria (você pode ter corrigido) e não gera aviso de novo.
 */
export function encontrarNotificacoes() {
  const { ids } = contasNubank();
  // notificação do Nubank, e lançamento de print feito numa conta do banco (comprovante de Pix): o do banco substitui
  const notifs = db
    .prepare(
      `SELECT id, tipo, valor, data, categoria, descricao, conta_id FROM transacoes
       WHERE (origem = 'notificacao' AND conta_id = ?) OR (origem = 'print' AND conta_id IS NOT NULL AND conta_id NOT LIKE 'caju-%')
       ORDER BY data, id`,
    )
    .all(CONTA_NOTIF) as { id: number; tipo: string; valor: number; data: string; categoria: string; descricao: string; conta_id: string }[];
  let n = 0;
  for (const x of notifs) {
    const b = doBanco(x.tipo, x.valor, x.data, x.conta_id === CONTA_NOTIF ? ids : [x.conta_id]);
    if (!b) continue;
    db.exec("BEGIN");
    try {
      if (x.categoria !== PENDENTE) db.prepare("UPDATE transacoes SET categoria = ? WHERE id = ?").run(x.categoria, b.id);
      db.prepare("INSERT INTO encontros (external_id, notificacao) VALUES (?, ?)").run(b.external_id, x.descricao);
      // já avisado quando a notificação chegou: o aviso de "gasto novo" da sincronização pula este
      db.prepare("INSERT OR IGNORE INTO push_enviados (chave) VALUES (?)").run(`tx:${b.conta_id}:${b.descricao}:${b.valor}:${b.data}`);
      moverLigacoes(x.id, b.id);
      db.prepare("DELETE FROM transacoes WHERE id = ?").run(x.id);
      db.exec("COMMIT");
      n++;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  db.prepare("DELETE FROM encontros WHERE quando < datetime('now', '-120 days')").run();
  return n;
}
