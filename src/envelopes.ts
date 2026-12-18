// Envelopes: todo real que entra no mês ganha uma função (contas fixas, dia a dia por categoria, guardar).
// A compra no cartão sai do envelope no dia da compra; a fatura é paga com o que os envelopes do mês anterior já separaram.
// O que sobra sem função vai para guardar, além do mínimo combinado.
import { db, getParam, salarioProjetado, soFechaComHE, cenarioRenda } from "./db.ts";
import { calendario, previstosDoMes, somaMes } from "./caixa.ts";
import { chavesFixas, listarFixas, quantoPossoGastar } from "./planejamento.ts";
import { chaveDescricao } from "./db.ts";
import { categoriasFora } from "./categorias.ts";
import { agoraLocal } from "./util.ts";
import { parcelamentos, parcelasNoMes, type Parcelamento } from "./parcelas.ts";

const r2 = (v: number) => Math.round(v * 100) / 100;
const somar = (xs: number[]) => r2(xs.reduce((s, v) => s + v, 0));

/** quanto guardar no mínimo todo mês (o resto do que sobra também vai para guardar) */
export const guardarMinimo = () => Number(getParam("meta_poupanca")) || 0;
/** salário dos meses que ainda não chegaram, no cenário escolhido (com ou sem hora extra) */
export const salarioBase = () => salarioProjetado();
const cajuMensal = () => Number(getParam("caju_mensal")) || 0;

/** aplicações menos resgates no mês */
export function guardadoNoMes(mes: string) {
  const r = db
    .prepare("SELECT tipo, sum(valor) v FROM transacoes WHERE categoria = 'investimentos' AND data LIKE ? GROUP BY tipo")
    .all(`${mes}-%`) as { tipo: string; v: number }[];
  return r2(r.reduce((s, x) => s + (x.tipo === "despesa" ? x.v : -x.v), 0));
}

/** saldo do Caju que serve para cada categoria */
function cajuPorCategoria() {
  const contas = db.prepare("SELECT id, saldo FROM contas WHERE id LIKE 'caju-%'").all() as { id: string; saldo: number }[];
  const m: Record<string, number> = {};
  for (const c of contas) {
    const cat = /alimenta/.test(c.id) ? "alimentação" : /mobilidade/.test(c.id) ? "transporte" : null;
    if (cat) m[cat] = r2((m[cat] ?? 0) + c.saldo);
  }
  return m;
}

/** O mês atual em envelopes. null enquanto não há plano (limites por categoria). */
export function envelopesDoMes() {
  const s = quantoPossoGastar();
  if ("erro" in s) return null;
  const { data: hoje } = agoraLocal();
  const mes = hoje.slice(0, 7);
  const cal = calendario(mes);
  const orc = new Set(s.categorias.map((c) => c.categoria));

  const caju = cajuMensal();
  const fixas = listarFixas().total_num;
  const limites = somar(s.categorias.map((c) => c.limite_num));
  // fora das categorias com limite: o que já foi gasto (ex.: lazer) e o que está previsto (viagem, presente)
  const semLimite = s.gastos_sem_limite.map((g) => ({ categoria: g.categoria, valor: g.gasto_num, ids: g.ids }));
  const previstosFora = s.previstos.filter((p) => !orc.has(p.categoria ?? ""));
  const fora = somar([...semLimite.map((g) => g.valor), ...previstosFora.map((p) => p.valor)]);
  const minimo = guardarMinimo();

  const lista = parcelamentos(mes);
  const parcelas = parcelasNoMes(lista, mes);
  const entradas = somar([cal.recebido, cal.faltaEntrar, caju]);
  const semDestino = r2(entradas - fixas - parcelas - limites - fora - minimo);
  const restante = somar(s.categorias.map((c) => c.restante_num));
  // mês que não fecha: a falta sai do que ainda dá para gastar
  const livre = r2(restante + Math.min(semDestino, 0));
  const aGuardar = r2(minimo + Math.max(semDestino, 0));
  const cajuCat = cajuPorCategoria();

  return {
    mes,
    dias_restantes: s.dias_restantes,
    livre,
    por_dia: r2(Math.max(livre, 0) / s.dias_restantes),
    entradas: { recebido: cal.recebido, a_entrar: cal.faltaEntrar, caju, total: entradas, recebidas: cal.recebidas, previstas: cal.eventos.filter((e) => e.tipo === "entrada" && !e.pago) },
    fixas,
    parcelas: {
      total: parcelas,
      lista: lista.map(({ ids, meses, ...p }) => ({ ...p, noMes: meses[mes] ?? 0 })),
      // quando cada uma acaba, o dinheiro volta: mês seguinte à última parcela
      alivio: alivios(lista, mes),
    },
    limites,
    fora: { total: fora, sem_limite: semLimite, previstos: previstosFora },
    guardar: { minimo, a_guardar: aGuardar, guardado: guardadoNoMes(mes) },
    sem_destino: semDestino,
    categorias: s.categorias.map((c) => ({
      categoria: c.categoria,
      limite: c.limite_num,
      gasto: c.gasto_num,
      previsto: c.previsto_num,
      resta: c.restante_num,
      uso_pct: c.uso_pct,
      caju: cajuCat[c.categoria] ?? null,
      ids: c.ids,
      fixas: c.fixas_num,
      fixas_pagas: c.fixas_pagas_num,
    })),
    // envelopes só de contas fixas (sem limite de dia a dia): aparecem na lista, fora das somas acima
    so_fixas: s.so_fixas.map((c) => ({ categoria: c.categoria, fixas: c.fixas_num, fixas_pagas: c.fixas_pagas_num, gasto: c.gasto_num, ids: c.ids })),
  };
}

/** Meses em que parcelas acabam e quanto volta por mês a partir deles. */
function alivios(lista: Parcelamento[], mes: string) {
  const m = new Map<string, { mes: string; valor: number; nomes: string[] }>();
  for (const p of lista) {
    const livre = somaMes(p.ultima, 1);
    if (livre <= mes) continue;
    const a = m.get(livre) ?? { mes: livre, valor: 0, nomes: [] };
    a.valor = r2(a.valor + p.valor);
    a.nomes.push(p.nome);
    m.set(livre, a);
  }
  return [...m.values()].sort((a, b) => a.mes.localeCompare(b.mes));
}

/** Os próximos meses com a mesma conta, usando o salário base (sem hora extra) e o que está previsto.
 * Vai pelo menos até o mês em que a última parcela acaba, para mostrar a virada. */
export function envelopesFuturos(n = 3) {
  const orcamento = db.prepare("SELECT categoria, valor_mensal FROM orcamentos").all() as { categoria: string; valor_mensal: number }[];
  if (!orcamento.length) return [];
  const orc = new Set(orcamento.map((o) => o.categoria));
  const limites = somar(orcamento.map((o) => o.valor_mensal));
  const itensFixas = listarFixas().itens;
  // conta com fim (faculdade) sai dos meses depois do último
  const fixasDoMes = (mes: string) => somar(itensFixas.filter((f) => !f.ate || f.ate >= mes).map((f) => f.valor));
  const minimo = guardarMinimo();
  const base = salarioBase();
  const caju = cajuMensal();
  const fora = categoriasFora();
  const fixasK = chavesFixas();
  const { data: hoje } = agoraLocal();
  const atual = hoje.slice(0, 7);
  const lista = parcelamentos(atual);
  const ultima = lista.reduce((u, p) => (p.ultima > u ? p.ultima : u), atual);
  // até o mês seguinte à última parcela, no máximo 9 meses
  let meses = n;
  while (meses < 9 && somaMes(atual, meses) <= ultima) meses++;
  const fim = new Map(alivios(lista, atual).map((a) => [a.mes, a]));
  return Array.from({ length: meses }, (_, i) => {
    const mes = somaMes(atual, i + 1);
    const noMes = parcelasNoMes(lista, mes);
    const fixas = fixasDoMes(mes);
    const prev = previstosDoMes(mes);
    const entradasPrevistas = prev.filter((p) => p.tipo === "receita").map((p) => ({ nome: p.nome, valor: p.valor, data: p.data }));
    const gastosPrevistos = prev.filter((p) => p.tipo === "despesa" && !orc.has(p.categoria ?? "")).map((p) => ({ nome: p.nome, valor: p.valor, data: p.data }));
    const entradas = somar([base, ...entradasPrevistas.map((e) => e.valor), caju]);
    const sobra = r2(entradas - fixas - noMes - limites - somar(gastosPrevistos.map((g) => g.valor)) - minimo);
    return {
      mes,
      entradas: { salario: base, previstas: entradasPrevistas, caju, total: entradas },
      fixas,
      limites,
      gastos_previstos: gastosPrevistos,
      parcelas: noMes,
      parcelas_lista: lista.filter((p) => p.meses[mes]).map((p) => ({ nome: p.nome, valor: p.meses[mes], ultima: p.ultima })),
      acabou: fim.get(mes) ?? null,
      guardar: { minimo, a_guardar: r2(minimo + Math.max(sobra, 0)) },
      sobra,
      cenario: cenarioRenda(),
      ...soFechaComHE(sobra),
    };
  });
}
