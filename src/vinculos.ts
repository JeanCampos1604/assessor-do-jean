// Ligações feitas à mão entre lançamentos:
// - gasto que vai ser reembolsado (paguei por alguém, a empresa devolve): só a sua parte conta no mês,
//   e a entrada que devolve o dinheiro não conta como renda;
// - gasto que faz parte de um previsto (ingresso pago hoje de um passeio previsto para o dia 12):
//   o previsto fica só com o que falta, então o gasto não conta duas vezes.
import { db } from "./db.ts";
import { previstosDoMes, somaMes } from "./caixa.ts";
import { agoraLocal } from "./util.ts";

const r2 = (v: number) => Math.round(v * 100) / 100;
interface Tx { id: number; tipo: string; valor: number; descricao: string; categoria: string; data: string; reembolso: number | null; reembolso_de: number | null }
const tx = (id: unknown) =>
  db.prepare("SELECT id, tipo, valor, descricao, categoria, data, reembolso, reembolso_de FROM transacoes WHERE id = ?").get(Number(id)) as Tx | undefined;

// ---------- reembolso ----------
/** Marca (ou desmarca, com valor 0) quanto de um gasto vai voltar. Sem valor: tudo. */
export function marcarReembolso(p: { id?: unknown; valor?: unknown }) {
  const t = tx(p.id);
  if (!t || t.tipo !== "despesa") throw new Error("Só gasto pode ser reembolsado");
  const v = p.valor == null || p.valor === "" ? t.valor : Number(p.valor);
  if (!Number.isFinite(v) || v < 0) throw new Error("Valor inválido");
  if (v > t.valor + 0.005) throw new Error(`O reembolso não pode passar do gasto (${t.valor.toFixed(2).replace(".", ",")})`);
  if (v === 0) {
    db.prepare("UPDATE transacoes SET reembolso = NULL WHERE id = ?").run(t.id);
    db.prepare("UPDATE transacoes SET reembolso_de = NULL WHERE reembolso_de = ?").run(t.id);
    return { ok: true, reembolso: 0 };
  }
  db.prepare("UPDATE transacoes SET reembolso = ? WHERE id = ?").run(r2(v), t.id);
  return { ok: true, reembolso: r2(v) };
}

/** A entrada que devolveu o dinheiro de um gasto. */
export function ligarReembolso(p: { receita?: unknown; despesa?: unknown }) {
  const e = tx(p.receita);
  const g = tx(p.despesa);
  if (!e || e.tipo !== "receita") throw new Error("Escolha a entrada que devolveu o dinheiro");
  if (!g || g.tipo !== "despesa") throw new Error("Escolha o gasto que foi reembolsado");
  db.prepare("UPDATE transacoes SET reembolso_de = ? WHERE id = ?").run(g.id, e.id);
  if (!g.reembolso) db.prepare("UPDATE transacoes SET reembolso = ? WHERE id = ?").run(r2(Math.min(e.valor, g.valor)), g.id);
  return { ok: true };
}

export function desligarReembolso(id: unknown) {
  return { desligados: Number(db.prepare("UPDATE transacoes SET reembolso_de = NULL WHERE id = ?").run(Number(id)).changes) };
}

/** Gastos marcados para reembolso que ainda não tiveram a entrada de volta. */
export function reembolsosPendentes() {
  return db
    .prepare(
      `SELECT g.id, g.descricao, g.valor, g.reembolso, g.data, g.conta FROM transacoes g
       WHERE g.tipo = 'despesa' AND g.reembolso > 0 AND NOT EXISTS (SELECT 1 FROM transacoes e WHERE e.reembolso_de = g.id)
       ORDER BY g.data`,
    )
    .all() as { id: number; descricao: string; valor: number; reembolso: number; data: string; conta: string | null }[];
}

/** Entradas que podem ser o reembolso de um gasto: depois do gasto, até 90 dias, valor parecido. */
export function candidatosReembolso(despesa: number) {
  const g = tx(despesa);
  if (!g) return [];
  const alvo = g.reembolso ?? g.valor;
  return db
    .prepare(
      `SELECT id, descricao, valor, data, conta FROM transacoes
       WHERE tipo = 'receita' AND reembolso_de IS NULL AND data BETWEEN ? AND date(?, '+90 day') AND valor BETWEEN ? AND ?
       ORDER BY abs(valor - ?), data LIMIT 5`,
    )
    .all(g.data, g.data, alvo * 0.5, alvo * 1.05, alvo) as { id: number; descricao: string; valor: number; data: string; conta: string | null }[];
}

/** Depois de sincronizar: entrada com o valor exato de um reembolso pendente vira o reembolso dele. */
export function encontrarReembolsos() {
  let n = 0;
  for (const g of reembolsosPendentes()) {
    const e = candidatosReembolso(g.id).find((c) => Math.abs(c.valor - g.reembolso) < 0.005);
    if (!e) continue;
    db.prepare("UPDATE transacoes SET reembolso_de = ? WHERE id = ? AND reembolso_de IS NULL").run(g.id, e.id);
    n++;
  }
  return n;
}

/**
 * Um lançamento foi trocado por outro (notificação ou print que chegou do banco, pendente que virou efetivado):
 * leva junto o que estava ligado a ele (parte de previsto e reembolso), para nada ficar apontando para um id apagado.
 */
export function moverLigacoes(de: number, para: number) {
  if (de === para) return;
  db.prepare("UPDATE OR IGNORE previsto_partes SET tx_id = ? WHERE tx_id = ?").run(para, de);
  db.prepare("DELETE FROM previsto_partes WHERE tx_id = ?").run(de);
  db.prepare("UPDATE transacoes SET reembolso_de = ? WHERE reembolso_de = ?").run(para, de);
  const o = db.prepare("SELECT reembolso, reembolso_de FROM transacoes WHERE id = ?").get(de) as { reembolso: number | null; reembolso_de: number | null } | undefined;
  if (o?.reembolso) db.prepare("UPDATE transacoes SET reembolso = ? WHERE id = ? AND reembolso IS NULL").run(o.reembolso, para);
  if (o?.reembolso_de) db.prepare("UPDATE transacoes SET reembolso_de = ? WHERE id = ? AND reembolso_de IS NULL").run(o.reembolso_de, para);
}

// ---------- parte de um previsto ----------
/** Previstos de gasto onde este lançamento pode entrar: do mês anterior ao do gasto até 4 meses depois, com algo faltando. */
export function previstosParaVincular(id: unknown) {
  const t = tx(id);
  if (!t || t.tipo !== "despesa") return [];
  const base = t.data.slice(0, 7);
  const vistos = new Set<string>();
  const out: { id: number; mes: string; nome: string; data: string; valor_total: number; falta: number; categoria: string | null }[] = [];
  for (let i = -1; i <= 4; i++) {
    const mes = somaMes(base, i);
    for (const p of previstosDoMes(mes)) {
      const k = `${p.id}:${mes}`;
      if (p.tipo !== "despesa" || p.valor <= 0 || vistos.has(k)) continue;
      // mensal: só o mês do próprio gasto e os próximos, para não listar o mesmo previsto seis vezes
      if (p.mensal && mes < base) continue;
      vistos.add(k);
      out.push({ id: p.id, mes, nome: p.nome, data: p.data, valor_total: p.valor_total, falta: p.valor, categoria: p.categoria });
    }
  }
  return out.sort((a, b) => a.data.localeCompare(b.data)).slice(0, 12);
}

/** Põe o gasto (ou parte dele) dentro de um previsto. O gasto passa para a categoria do previsto. */
export function vincularPrevisto(p: { tx?: unknown; previsto?: unknown; mes?: unknown; valor?: unknown }) {
  const t = tx(p.tx);
  if (!t || t.tipo !== "despesa") throw new Error("Escolha um gasto");
  const op = previstosParaVincular(t.id).filter((x) => x.id === Number(p.previsto));
  const alvo = (p.mes ? op.find((x) => x.mes === String(p.mes)) : op[0]) ?? undefined;
  // o próprio gasto pode já estar em outro previsto: troca
  const atual = db.prepare("SELECT previsto_id, mes, valor FROM previsto_partes WHERE tx_id = ?").get(t.id) as { previsto_id: number; mes: string; valor: number } | undefined;
  if (!alvo && !(atual && atual.previsto_id === Number(p.previsto))) throw new Error("Esse previsto não tem mais nada a pagar ou não existe");
  const mes = alvo?.mes ?? atual!.mes;
  const falta = (alvo?.falta ?? 0) + (atual && atual.previsto_id === Number(p.previsto) && atual.mes === mes ? atual.valor : 0);
  const v = r2(Math.min(p.valor != null && p.valor !== "" ? Number(p.valor) : t.valor, t.valor, falta));
  if (!(v > 0)) throw new Error("Valor inválido");
  db.prepare("INSERT OR REPLACE INTO previsto_partes (tx_id, previsto_id, mes, valor) VALUES (?, ?, ?, ?)").run(t.id, Number(p.previsto), mes, v);
  const cat = (db.prepare("SELECT categoria FROM previstos WHERE id = ?").get(Number(p.previsto)) as { categoria: string | null } | undefined)?.categoria;
  if (cat) db.prepare("UPDATE transacoes SET categoria = ? WHERE id = ?").run(cat, t.id);
  const depois = previstosDoMes(mes).find((x) => x.id === Number(p.previsto));
  return { ok: true, valor: v, falta: depois?.valor ?? 0, previsto: depois?.nome };
}

export function desvincularPrevisto(id: unknown) {
  return { desvinculados: Number(db.prepare("DELETE FROM previsto_partes WHERE tx_id = ?").run(Number(id)).changes) };
}

/** Para o painel: o que cada lançamento do mês tem ligado (reembolso, previsto). */
export function ligacoesDoMes(mes: string) {
  const partes = db
    .prepare("SELECT pp.tx_id, pp.previsto_id, pp.mes, pp.valor, p.nome FROM previsto_partes pp JOIN previstos p ON p.id = pp.previsto_id")
    .all() as { tx_id: number; previsto_id: number; mes: string; valor: number; nome: string }[];
  const reemb = db
    .prepare("SELECT e.id, e.reembolso_de, g.descricao FROM transacoes e JOIN transacoes g ON g.id = e.reembolso_de WHERE e.data LIKE ?")
    .all(`${mes}-%`) as { id: number; reembolso_de: number; descricao: string }[];
  return { partes, reembolsos: reemb, pendentes: reembolsosPendentes(), hoje: agoraLocal().data };
}
