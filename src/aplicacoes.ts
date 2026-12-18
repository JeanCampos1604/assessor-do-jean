// "Apliquei 1000" no chat: a aplicação conta na hora (guardado do mês, metas e saldo da conta) e, quando a
// sincronização trouxer o lançamento do banco (categoria investimentos), ele entra no lugar, sem contar duas vezes.
import { db } from "./db.ts";
import { agoraLocal, somaDias } from "./util.ts";

const r2 = (v: number) => Math.round(v * 100) / 100;

interface Manual { id: number; valor: number; data: string; conta_id: string | null; tx_id: number | null }

/** Lançamento do banco que ainda não é de nenhuma aplicação contada no chat: mesmo valor, de 5 dias antes a 7 depois. */
function doBanco(valor: number, data: string) {
  return db
    .prepare(
      `SELECT id, data, conta_id FROM transacoes WHERE categoria = 'investimentos' AND tipo = 'despesa' AND abs(valor - ?) < 0.01
         AND data BETWEEN ? AND ? AND id NOT IN (SELECT tx_id FROM aplicacoes_manuais WHERE tx_id IS NOT NULL)
       ORDER BY abs(julianday(data) - julianday(?)) LIMIT 1`,
    )
    .get(valor, somaDias(data, -5), somaDias(data, 7), data) as { id: number; data: string; conta_id: string | null } | undefined;
}

/** conta de onde saem as aplicações: a do último lançamento de investimentos numa conta do banco */
function contaDasAplicacoes() {
  return (
    db
      .prepare(
        `SELECT t.conta_id FROM transacoes t JOIN contas c ON c.id = t.conta_id
         WHERE t.categoria = 'investimentos' AND c.tipo = 'BANK' ORDER BY t.data DESC LIMIT 1`,
      )
      .get() as { conta_id: string } | undefined
  )?.conta_id ?? null;
}

/** liga a aplicação ao lançamento do banco; a parte dela nas metas passa a ser a do lançamento */
function ligar(a: Manual, tx: { id: number; data: string }) {
  db.prepare("UPDATE aplicacoes_manuais SET tx_id = ? WHERE id = ?").run(tx.id, a.id);
  const inicio = (db.prepare("SELECT valor FROM parametros WHERE nome = 'metas_inicio'").get() as { valor: string } | undefined)?.valor ?? "";
  // antes das metas começarem o valor já estava na divisão inicial: a parte da aplicação some
  if (tx.data <= inicio) db.prepare("DELETE FROM metas_cotas WHERE origem LIKE ?").run(`man:%:${a.id}`);
  else
    db.prepare("UPDATE OR REPLACE metas_cotas SET origem = ? WHERE origem LIKE ?").run(`tx:${tx.data.slice(0, 7)}:${tx.id}`, `man:%:${a.id}`);
}

/** Depois de cada sincronização (e antes das contas de guardado): troca cada aplicação do chat pelo lançamento do banco. */
export function encontrarAplicacoes() {
  let n = 0;
  for (const a of db.prepare("SELECT * FROM aplicacoes_manuais WHERE tx_id IS NULL ORDER BY id").all() as unknown as Manual[]) {
    const t = doBanco(a.valor, a.data);
    if (t) (ligar(a, t), n++);
  }
  return n;
}

/**
 * "Apliquei X": se o banco já trouxe uma aplicação desse valor neste mês, só liga as duas (já estava contada);
 * senão conta como aplicada a partir de agora.
 */
/** aplicação do mesmo valor já contada no mês (pelo chat, ligada ou não ao banco) */
export function aplicacaoParecida(valor: number, data: string) {
  return db
    .prepare("SELECT id, data, tx_id FROM aplicacoes_manuais WHERE abs(valor - ?) < 0.01 AND data LIKE ? ORDER BY data DESC LIMIT 1")
    .get(valor, `${data.slice(0, 7)}-%`) as { id: number; data: string; tx_id: number | null } | undefined;
}

export function registrarAplicacao(p: { valor?: unknown; data?: unknown; confirmado?: unknown }) {
  const valor = r2(Number(p.valor));
  if (!(valor > 0) || valor > 1_000_000) throw new Error("Valor da aplicação inválido");
  const hoje = agoraLocal().data;
  const data = /^\d{4}-\d{2}-\d{2}$/.test(String(p.data ?? "")) ? String(p.data) : hoje;
  // "já apliquei 1000" repetido não conta duas vezes: sem confirmar que foi outra, não grava
  const parecida = p.confirmado === true ? undefined : aplicacaoParecida(valor, data);
  if (parecida) return { id: parecida.id, valor, data: parecida.data, ja_no_banco: parecida.tx_id != null, duplicada: true as const };
  // já no banco este mês e ainda não ligada: é a mesma
  const ja = db
    .prepare(
      `SELECT id, data, conta_id FROM transacoes WHERE categoria = 'investimentos' AND tipo = 'despesa' AND abs(valor - ?) < 0.01
         AND data LIKE ? AND data <= ? AND id NOT IN (SELECT tx_id FROM aplicacoes_manuais WHERE tx_id IS NOT NULL)
       ORDER BY data DESC LIMIT 1`,
    )
    .get(valor, `${data.slice(0, 7)}-%`, data) as { id: number; data: string; conta_id: string | null } | undefined;
  const a = db
    .prepare("INSERT INTO aplicacoes_manuais (valor, data, conta_id, tx_id) VALUES (?, ?, ?, ?) RETURNING *")
    .get(valor, ja?.data ?? data, ja?.conta_id ?? contaDasAplicacoes(), ja?.id ?? null) as unknown as Manual;
  return { id: a.id, valor, data: a.data, ja_no_banco: !!ja, duplicada: false as const };
}

/** aplicações do chat que o banco ainda não trouxe (de um mês, ou todas) */
export function aplicacoesPendentes(mes?: string) {
  return (mes
    ? db.prepare("SELECT * FROM aplicacoes_manuais WHERE tx_id IS NULL AND data LIKE ?").all(`${mes}-%`)
    : db.prepare("SELECT * FROM aplicacoes_manuais WHERE tx_id IS NULL").all()) as unknown as (Manual & { criado_em: string })[];
}
export const somaPendentes = (mes?: string) => r2(aplicacoesPendentes(mes).reduce((s, a) => s + a.valor, 0));
