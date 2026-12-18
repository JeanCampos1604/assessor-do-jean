// Saldo da conta dia a dia para o gráfico da tela inicial e o calendário: o previsto de hoje até HORIZONTE dias,
// o real dos dias que passaram (refeito do saldo de agora para trás pelos lançamentos) e o que tinha sido previsto para eles.
import { cenarioRenda, contasComSaldo, db } from "./db.ts";
import { HORIZONTE, saldoDiaADia } from "./envelopes.ts";
import { agoraLocal, brl, somaDias } from "./util.ts";

const r2 = (v: number) => Math.round(v * 100) / 100;
/** entrada ou saída que ganha um marcador no gráfico */
export const GRANDE = 300;
const PASSADO = 14;
const ddmm = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;

function contasDoBanco() {
  return (contasComSaldo() as unknown as { id: string; nome: string; tipo?: string; saldo: number | null }[]).filter((c) => c.tipo === "BANK");
}

/** Saldo real no fim de cada um dos últimos dias: o de agora menos o que entrou e mais o que saiu depois de cada dia. */
export function saldoRealPassado(dias = PASSADO) {
  const hoje = agoraLocal().data;
  const contas = contasDoBanco();
  const agora = r2(contas.reduce((s, c) => s + (c.saldo ?? 0), 0));
  const ids = contas.map((c) => c.id), nomes = contas.map((c) => c.nome);
  const marca = (n: number) => Array(n).fill("?").join(",") || "''";
  const mov = db
    .prepare(
      `SELECT data, sum(CASE WHEN tipo = 'despesa' THEN -valor ELSE valor END) v FROM transacoes
       WHERE data > ? AND data <= ? AND (conta_id IN (${marca(ids.length)})
         OR (origem = 'notificacao' AND conta_id = 'notif-nubank' AND conta IN (${marca(nomes.length)})))
       GROUP BY data`,
    )
    .all(somaDias(hoje, -dias), hoje, ...ids, ...nomes) as { data: string; v: number }[];
  const manual = db
    .prepare("SELECT data, sum(valor) v FROM aplicacoes_manuais WHERE tx_id IS NULL AND data > ? GROUP BY data")
    .all(somaDias(hoje, -dias)) as { data: string; v: number }[];
  const net = new Map<string, number>();
  for (const m of mov) net.set(m.data, (net.get(m.data) ?? 0) + m.v);
  for (const m of manual) net.set(m.data, (net.get(m.data) ?? 0) - m.v);
  const out: { data: string; saldo: number }[] = [];
  let s = agora;
  // fim de hoje é o saldo de agora; fim de ontem = agora menos o movimento de hoje; e assim para trás
  for (let d = hoje; d > somaDias(hoje, -dias - 1); d = somaDias(d, -1)) {
    out.unshift({ data: d, saldo: r2(s) });
    s -= net.get(d) ?? 0;
  }
  return out;
}

/** Tudo o que o gráfico precisa. Grava o previsto de cada dia futuro, para comparar quando ele chegar. */
export function saldoGrafico() {
  const hoje = agoraLocal().data;
  const ate = somaDias(hoje, HORIZONTE);
  const p = saldoDiaADia(ate);
  const grava = db.prepare(
    "INSERT INTO saldo_previsto (dia, saldo, em) VALUES (?, ?, datetime('now')) ON CONFLICT(dia) DO UPDATE SET saldo = excluded.saldo, em = excluded.em",
  );
  db.exec("BEGIN");
  try {
    for (const d of p.dias) if (d.data > hoje) grava.run(d.data, d.saldo);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  const previsto = new Map(
    (db.prepare("SELECT dia, saldo FROM saldo_previsto WHERE dia >= ? AND dia <= ?").all(somaDias(hoje, -PASSADO), hoje) as { dia: string; saldo: number }[]).map(
      (r) => [r.dia, r.saldo],
    ),
  );
  const passado = saldoRealPassado().map((d) => ({ data: d.data, real: d.saldo, previsto: previsto.get(d.data) ?? null }));
  const grandes = (l: { nome: string; valor: number }[]) => l.filter((x) => x.valor >= GRANDE).map((x) => ({ nome: x.nome, valor: r2(x.valor) }));
  const resumo = p.fica_negativo_em
    ? `Resgate ${brl(p.resgatar)} até ${ddmm(p.fica_negativo_em)}`
    : `Até ${ddmm(ate)} você não precisa resgatar`;
  return {
    hoje,
    ate,
    cenario: cenarioRenda(),
    saldo_hoje: p.saldo_inicial,
    resumo,
    minimo: p.minimo,
    dia_minimo: p.dia_minimo,
    fica_negativo_em: p.fica_negativo_em,
    resgatar: p.resgatar,
    dias: p.dias.map((d) => ({
      data: d.data,
      saldo: d.saldo,
      entradas: grandes(d.entradas),
      saidas: grandes(d.saidas),
      // o resto do dia (pequenos e o débito médio), para a folha do dia
      outros: r2(
        d.entradas.filter((x) => x.valor < GRANDE).reduce((s, x) => s + x.valor, 0) -
          d.saidas.filter((x) => x.valor < GRANDE).reduce((s, x) => s + x.valor, 0) -
          d.debito,
      ),
    })),
    passado,
  };
}
