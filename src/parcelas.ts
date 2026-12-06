// Compras parceladas no cartão: cada parcela é um compromisso com data para acabar, não um gasto novo do mês.
// Ficam fora dos envelopes das categorias e aparecem com a contagem regressiva.
import { db, getParam, setParam } from "./db.ts";

const NUM = /\s*\b(\d{1,2})\s*\/\s*(\d{1,2})\s*$/;
const ehParcela = (d: string) => NUM.test(d) || /\bparc/i.test(d);

/** nome do parcelamento, igual em todas as parcelas: sem "3/12", prefixos de maquininha e aspas */
export function chaveParcela(descricao: string) {
  return descricao
    .replace(NUM, "")
    .replace(/^parcelamento de compra\s*/i, "")
    .replace(/^(ec|mp|evo|pg|pag)\s*\*\s*/i, "")
    .replace(/^cp parc\s*/i, "")
    .replace(/["“”]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}
const mesDe = (d: string) => d.slice(0, 7);
function somaMes(mes: string, n: number) {
  const [a, m] = mes.split("-").map(Number);
  return new Date(Date.UTC(a, m - 1 + n, 1)).toISOString().slice(0, 7);
}
const titulo = (s: string) =>
  s.replace(/[\p{L}\p{N}]+/gu, (p, i) => (i > 0 && /^(e|de|da|do|das|dos)$/.test(p) ? p : p[0].toUpperCase() + p.slice(1)));

export interface Parcelamento {
  chave: string;
  nome: string;
  conta: string | null;
  categoria: string;
  valor: number; // parcela atual
  total: number; // quantas parcelas no todo
  faltam: number; // incluindo a deste mês
  ultima: string; // mês (da compra) da última parcela
  meses: Record<string, number>; // mês -> valor da parcela
  ids: number[]; // lançamentos das parcelas (para tirar dos envelopes)
}

// preenchido por parcelamentos(): compras parceladas canceladas e os estornos delas
const canceladas = new Set<number>();

type Tx = { id: number; data: string; valor: number; descricao: string; categoria: string; conta: string | null; conta_id: string | null };

/** Parcelamentos que ainda têm parcela deste mês em diante. `mes` é o mês atual (YYYY-MM). */
export function parcelamentos(mes: string): Parcelamento[] {
  const tx = (
    db
      .prepare(
        `SELECT id, data, valor, descricao, categoria, conta, conta_id FROM transacoes
         WHERE tipo = 'despesa' AND fatura IS NOT NULL AND data >= ? ORDER BY data`,
      )
      .all(`${somaMes(mes, -14)}-01`) as Tx[]
  ).filter((t) => ehParcela(t.descricao));
  const grupos = new Map<string, Tx[]>();
  for (const t of tx) {
    const k = `${t.conta_id ?? ""}|${chaveParcela(t.descricao)}`;
    if (!chaveParcela(t.descricao)) continue;
    grupos.set(k, [...(grupos.get(k) ?? []), t]);
  }
  const estornos = db.prepare(
    "SELECT id FROM transacoes WHERE tipo = 'receita' AND coalesce(conta_id, '') = ? AND abs(valor - ?) < 0.005 AND lower(descricao) LIKE '%estorno%' AND lower(descricao) LIKE ?",
  );
  canceladas.clear();
  const nomes = nomesParcelas();
  const r: Parcelamento[] = [];
  for (const [k, l] of grupos) {
    const [contaId, chave] = [k.slice(0, k.indexOf("|")), k.slice(k.indexOf("|") + 1)];
    const ult = l[l.length - 1];
    const num = l.map((t) => NUM.exec(t.descricao)).filter(Boolean).pop();
    // pelo "8/12" da última parcela conhecida, as que o banco ainda não mandou
    let ultima = mesDe(ult.data);
    let total = l.length;
    if (num) {
      const [n, de] = [Number(num[1]), Number(num[2])];
      const comNum = [...l].reverse().find((t) => NUM.test(t.descricao))!;
      const fim = somaMes(mesDe(comNum.data), de - n);
      if (fim > ultima) ultima = fim;
      total = Math.max(total, de);
    }
    if (ultima < mes) continue;
    // cancelada: estornos do mesmo valor cobrem todas as parcelas. Parcelas e estornos se anulam
    // e saem juntos dos envelopes (o estorno de hoje devolve parcelas de meses passados)
    const palavra = chave.split(" ")[0];
    const est = estornos.all(contaId, ult.valor, `%${palavra}%`) as { id: number }[];
    if (est.length >= total) {
      for (const t of [...l, ...est]) canceladas.add(t.id);
      continue;
    }
    const meses: Record<string, number> = {};
    for (const t of l) meses[mesDe(t.data)] = Math.round(((meses[mesDe(t.data)] ?? 0) + t.valor) * 100) / 100;
    for (let m = mesDe(ult.data); m <= ultima; m = somaMes(m, 1)) meses[m] ??= ult.valor;
    const faltam = Object.keys(meses).filter((m) => m >= mes).length;
    const nomeBanco = ult.descricao.replace(NUM, "").replace(/^parcelamento de compra\s*/i, "").replace(/["“”]/g, "").trim();
    r.push({
      chave: k,
      nome: nomes[k] || titulo(chave) || nomeBanco,
      conta: ult.conta,
      categoria: ult.categoria,
      valor: meses[mes] ?? ult.valor,
      total: Math.max(total, faltam),
      faltam,
      ultima,
      meses,
      ids: l.map((t) => t.id),
    });
  }
  return r.sort((a, b) => b.valor - a.valor);
}

/** nomes dados pela pessoa ("Lava e seca" no lugar de "CP PARC SHOPPING INTER") */
function nomesParcelas(): Record<string, string> {
  try {
    return JSON.parse(getParam("parcela_nomes") ?? "{}");
  } catch {
    return {};
  }
}
export function nomearParcela(p: { chave?: unknown; nome?: unknown }) {
  const chave = String(p.chave ?? "");
  const nome = String(p.nome ?? "").trim().slice(0, 40);
  if (!chave.includes("|")) throw new Error("Parcelamento não encontrado");
  const n = nomesParcelas();
  if (nome) n[chave] = nome;
  else delete n[chave];
  setParam("parcela_nomes", JSON.stringify(n));
  return { ok: true };
}

/** ids que ficam fora dos envelopes: parcelas de parcelamentos ativos e compras parceladas canceladas (com os estornos) */
export function idsDeParcelas(mes: string) {
  const ativos = parcelamentos(mes).flatMap((p) => p.ids);
  return new Set([...ativos, ...canceladas]);
}

/** soma das parcelas que caem num mês */
export const parcelasNoMes = (lista: Parcelamento[], mes: string) =>
  Math.round(lista.reduce((s, p) => s + (p.meses[mes] ?? 0), 0) * 100) / 100;
