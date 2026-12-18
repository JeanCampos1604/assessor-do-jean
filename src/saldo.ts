// Saldo da conta dia a dia para o gráfico da tela inicial e o calendário: o previsto de hoje até HORIZONTE dias,
// o real dos dias que passaram (refeito do saldo de agora para trás pelos lançamentos) e o que tinha sido previsto para eles.
import { cenarioRenda, contasComSaldo, db } from "./db.ts";
import { HORIZONTE, reservaParaFrente, saldoDiaADia } from "./envelopes.ts";
import { somaMes } from "./caixa.ts";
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

/** data do gasto pelo que ele escreveu: "fim de semana" = próximo sábado, "amanhã", "sexta"...; senão hoje */
export function dataDoGasto(texto: string) {
  const hoje = agoraLocal().data;
  const t = texto.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  const dow = new Date(`${hoje}T12:00:00Z`).getUTCDay();
  const ate = (alvo: number) => somaDias(hoje, (alvo - dow + 7) % 7);
  if (/fim de semana|fds|sabado/.test(t)) return ate(6);
  if (/domingo/.test(t)) return ate(0);
  if (/depois de amanha/.test(t)) return somaDias(hoje, 2);
  if (/amanha/.test(t)) return somaDias(hoje, 1);
  const dias = ["domingo", "segunda", "terca", "quarta", "quinta", "sexta", "sabado"];
  const d = dias.findIndex((n) => new RegExp(`\\b${n}\\b`).test(t));
  if (d >= 0) return ate(d);
  const dm = /\bdia (\d{1,2})\b/.exec(t)?.[1];
  if (dm) {
    const alvo = `${hoje.slice(0, 7)}-${dm.padStart(2, "0")}`;
    return alvo >= hoje ? alvo : `${somaMes(hoje.slice(0, 7), 1)}-${dm.padStart(2, "0")}`;
  }
  return hoje;
}

/**
 * "Posso gastar X?": o gasto sai do dinheiro de hoje. Refaz o saldo dia a dia até o fim do último mês
 * negativo à frente (a fatura do mês que vem e os meses que não fecham também saem desse dinheiro)
 * e compara com o de agora: fica negativo? qual o novo menor saldo? quanto cresce o que falta para fev/mar?
 */
export function simularGasto(valor: number, data?: string) {
  const hoje = agoraLocal().data;
  const quando = data && data >= hoje ? data : hoje;
  const r = reservaParaFrente(hoje);
  const ultimoNegativo = r.deficits.at(-1)?.mes;
  // até 45 dias ou até o fim do último mês que não fecha, o que for mais longe
  const fimDeficit = ultimoNegativo ? somaDias(`${somaMes(ultimoNegativo, 1)}-01`, -1) : "";
  const ate = [somaDias(hoje, HORIZONTE), fimDeficit, somaDias(quando, 7)].sort().at(-1)!;
  const sem = saldoDiaADia(ate);
  const com = saldoDiaADia(ate, [{ data: quando, nome: "Gasto simulado", valor }]);
  const falta = (l: number) => r2(Math.max(-l, 0));
  return {
    valor: r2(valor),
    data: quando,
    ate,
    antes: { minimo: sem.minimo, dia_minimo: sem.dia_minimo, fica_negativo_em: sem.fica_negativo_em, resgatar: sem.resgatar },
    depois: {
      minimo: com.minimo, dia_minimo: com.dia_minimo, fica_negativo_em: com.fica_negativo_em, resgatar: com.resgatar,
      // quanto falta no primeiro dia negativo (o resto do resgate pode esperar até o dia do menor saldo)
      falta_no_primeiro: r2(Math.max(-(com.dias.find((d) => d.data === com.fica_negativo_em)?.saldo ?? 0), 0)),
    },
    // o que falta para a fatura do mês que vem e os meses negativos, com o dinheiro de hoje (livre negativo)
    meses_negativos: r.deficits,
    falta_antes: falta(r.livre),
    falta_depois: falta(r2(r.livre - valor)),
  };
}
