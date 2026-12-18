// Envelopes: todo real que entra no mês ganha uma função (contas fixas, dia a dia por categoria, guardar).
// A compra no cartão sai do envelope no dia da compra; a fatura é paga com o que os envelopes do mês anterior já separaram.
// O que sobra sem função vai para guardar, além do mínimo combinado.
import { db, contasComSaldo, dadosDesde, getParam, salarioProjetado, soFechaComHE, cenarioRenda } from "./db.ts";
import { calendario, debitoMedioAgora, previstosDoMes, somaMes } from "./caixa.ts";
import { chavesFixas, listarFixas, quantoPossoGastar, variavelMedio } from "./planejamento.ts";
import { chaveDescricao } from "./db.ts";
import { categoriasFora } from "./categorias.ts";
import { agoraLocal, somaDias } from "./util.ts";
import { encontrarAplicacoes, somaPendentes } from "./aplicacoes.ts";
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
  encontrarAplicacoes();
  const r = db
    .prepare("SELECT tipo, sum(valor) v FROM transacoes WHERE categoria = 'investimentos' AND data LIKE ? GROUP BY tipo")
    .all(`${mes}-%`) as { tipo: string; v: number }[];
  // mais o que foi contado no chat ("apliquei 500") e o banco ainda não trouxe
  return r2(r.reduce((s, x) => s + (x.tipo === "despesa" ? x.v : -x.v), 0) + somaPendentes(mes));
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
  const plano = r2(minimo + Math.max(semDestino, 0));
  // o sugerido para aplicar não pode usar o dinheiro que paga a fatura do mês que vem nem os meses negativos à frente
  const guardado = guardadoNoMes(mes);
  const reserva = reservaParaFrente(hoje);
  const aGuardar = r2(Math.min(plano, guardado + Math.max(reserva.livre, 0)));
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
    guardar: { minimo, a_guardar: aGuardar, plano, guardado, reserva },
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
  const caju = cajuMensal();
  // dia a dia: em cada categoria, o maior entre o orçamento e a média real dos últimos 3 meses
  const diaADia = diaADiaProjetado(orcamento, caju);
  const limites = diaADia.total;
  const itensFixas = listarFixas().itens;
  // conta com fim (faculdade) sai dos meses depois do último
  const fixasDoMes = (mes: string) => somar(itensFixas.filter((f) => !f.ate || f.ate >= mes).map((f) => f.valor));
  const minimo = guardarMinimo();
  const base = salarioBase();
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
      dia_a_dia: diaADia.itens,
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

/**
 * Dia a dia dos meses futuros por categoria: o maior entre o orçamento e a média real dos últimos 3 meses fechados
 * (sem fixas e sem parcelas, que entram à parte). O que o Caju paga entra na média pela parte do crédito mensal
 * que costuma ir para a categoria, porque o crédito do Caju está nas entradas.
 */
export function diaADiaProjetado(orcamento: { categoria: string; valor_mensal: number }[], caju: number) {
  const { data: hoje } = agoraLocal();
  const real = variavelMedio({ semCaju: true });
  const noCaju = db
    .prepare("SELECT categoria, sum(valor) v FROM transacoes WHERE origem = 'caju' AND tipo = 'despesa' AND data >= ? GROUP BY categoria")
    .all(somaDias(hoje, -90)) as { categoria: string; v: number }[];
  const totalCaju = noCaju.reduce((s, c) => s + c.v, 0);
  const parteCaju = (cat: string) =>
    totalCaju > 0 ? caju * ((noCaju.find((c) => c.categoria === cat)?.v ?? 0) / totalCaju) : cat === "alimentação" ? caju : 0;
  const orc = new Map(orcamento.map((o) => [o.categoria, o.valor_mensal]));
  const itens = [...new Set([...orc.keys(), ...real.keys()])]
    .map((categoria) => {
      const o = r2(orc.get(categoria) ?? 0);
      const media = r2(Math.max(real.get(categoria) ?? 0, 0) + parteCaju(categoria));
      return { categoria, orcamento: o, media, usado: Math.max(o, media), acima: media >= o + 1, sem_orcamento: !orc.has(categoria) };
    })
    .filter((i) => i.usado >= 1)
    .sort((a, b) => b.usado - a.usado);
  return { itens, total: somar(itens.map((i) => i.usado)) };
}

/** Média por dia do que se compra no cartão (sem parcelas e sem fixas), nos últimos 3 meses fechados. */
function cartaoPorDia() {
  const { data: hoje } = agoraLocal();
  const fim = somaDias(`${hoje.slice(0, 7)}-01`, -1);
  // mês com dados incompletos (antes de dados_desde) fica fora
  const desde = dadosDesde();
  const ini3 = somaMes(hoje.slice(0, 7), -3);
  const inicio = `${desde && desde > ini3 && desde < hoje.slice(0, 7) ? desde : ini3}-01`;
  const fixasK = chavesFixas();
  const parcela = /\b\d{1,2}\s*\/\s*\d{1,2}\s*$|\bparc/i;
  const fora = categoriasFora();
  const tx = db
    .prepare(
      `SELECT t.descricao, t.valor, t.categoria FROM transacoes t JOIN contas c ON c.id = t.conta_id
       WHERE c.tipo = 'CREDIT' AND t.tipo = 'despesa' AND t.data BETWEEN ? AND ?`,
    )
    .all(inicio, fim) as { descricao: string; valor: number; categoria: string }[];
  const total = tx
    .filter((t) => !parcela.test(t.descricao) && !fora.includes(t.categoria) && ![...fixasK].some((k) => ` ${chaveDescricao(t.descricao)} `.includes(` ${k} `)))
    .reduce((s, t) => s + t.valor, 0);
  const dias = (Date.parse(fim) - Date.parse(inicio)) / 86_400_000 + 1;
  return total / dias;
}

/**
 * Quanto do dinheiro de hoje já tem destino nos próximos meses: o que vai estar nas contas no fim do mês
 * (saldo + o que ainda entra − o que ainda sai − débito do resto do mês), menos a fatura do mês que vem
 * (o que já está nela + compras no cartão até o fim do mês) e os meses negativos dos próximos 3.
 */
export function reservaParaFrente(hoje: string) {
  const mes = hoje.slice(0, 7);
  const prox = somaMes(mes, 1);
  const saldo = somar(
    (contasComSaldo() as { tipo?: string; saldo: number | null }[]).filter((c) => c.tipo === "BANK").map((c) => c.saldo ?? 0),
  );
  const cal = calendario(mes);
  const sai = somar(cal.eventos.filter((e) => e.tipo === "saida" && !e.pago).map((e) => e.valor));
  const entra = r2(cal.faltaEntrar);
  const dias = new Date(Date.UTC(Number(mes.slice(0, 4)), Number(mes.slice(5, 7)), 0)).getUTCDate();
  const resta = dias - Number(hoje.slice(8, 10)) + 1;
  const debito = r2((debitoMedioAgora() * resta) / dias);
  const caixaFim = r2(saldo + entra - sai - debito);
  const fatura = somar(calendario(prox).eventos.filter((e) => e.origem === "fatura").map((e) => e.valor));
  const compras = r2(cartaoPorDia() * (resta - 1));
  const deficits = envelopesFuturos(3)
    .slice(0, 3)
    .filter((f) => f.sobra + f.guardar.minimo < 0)
    .map((f) => ({ mes: f.mes, valor: r2(-(f.sobra + f.guardar.minimo)) }));
  const livre = r2(caixaFim - fatura - compras - somar(deficits.map((d) => d.valor)));
  // o resgate vai pela conta dia a dia (até o dia 15 do mês que vem), não pelo total do mês
  const dia = saldoDiaADia(somaDias(hoje, HORIZONTE));
  return { saldo, entra, sai, debito, caixa_fim: caixaFim, fatura_mes: prox, fatura, compras_ate_fim: compras, deficits, livre, dia_a_dia: dia };
}

/**
 * Saldo das contas dia a dia, de hoje até `ate`: entradas e saídas do calendário nas datas delas (salário, aluguel,
 * fixas, faturas, previstos), o débito do dia a dia espalhado pelos dias e as compras no cartão até o fechamento
 * somadas à fatura que vence por último. Diz o dia em que o saldo fica negativo e quanto resgatar até lá.
 */
/** dias à frente do saldo dia a dia (gráfico da tela inicial, aviso de resgate e quanto guardar) */
export const HORIZONTE = 45;

/** `extras`: gastos simulados ("posso gastar 300 no fim de semana?") somados às saídas do dia */
export function saldoDiaADia(ate: string, extras: { data: string; nome: string; valor: number }[] = []) {
  const { data: hoje } = agoraLocal();
  const saldo0 = somar(
    (contasComSaldo() as { tipo?: string; saldo: number | null }[]).filter((c) => c.tipo === "BANK").map((c) => c.saldo ?? 0),
  );
  const porDia = new Map<string, { entradas: { nome: string; valor: number }[]; saidas: { nome: string; valor: number }[] }>();
  const doDia = (d: string) => porDia.get(d) ?? (porDia.set(d, { entradas: [], saidas: [] }), porDia.get(d)!);
  const faturas: { fecha: string; vence: string }[] = [];
  for (let m = hoje.slice(0, 7); m <= ate.slice(0, 7); m = somaMes(m, 1))
    for (const e of calendario(m).eventos) {
      if (e.pago || e.data > ate) continue;
      const d = e.data < hoje ? hoje : e.data; // atrasado: conta hoje
      const nome = e.nome.split("|").pop()!.trim();
      if (e.tipo === "entrada") doDia(d).entradas.push({ nome, valor: e.valor });
      else doDia(d).saidas.push({ nome, valor: e.valor });
      const f = e.origem === "fatura" ? /fecha (\d{2})\/(\d{2})/.exec(e.detalhe ?? "") : null;
      if (f) {
        // fatura de janeiro que fecha em dezembro: o ano do fechamento é o anterior
        let fecha = `${e.data.slice(0, 4)}-${f[2]}-${f[1]}`;
        if (fecha > e.data) fecha = `${Number(e.data.slice(0, 4)) - 1}-${f[2]}-${f[1]}`;
        faturas.push({ fecha, vence: d });
      }
    }
  for (const x of extras) doDia(x.data < hoje ? hoje : x.data).saidas.push({ nome: x.nome, valor: x.valor });
  // compras no cartão de amanhã em diante: cada trecho até um fechamento entra na fatura que fecha nele
  const porDiaCartao = cartaoPorDia();
  let desde = hoje;
  for (const f of faturas.sort((a, b) => a.fecha.localeCompare(b.fecha))) {
    if (f.fecha <= desde) continue;
    const dias = (Date.parse(f.fecha) - Date.parse(desde)) / 86_400_000;
    doDia(f.vence).saidas.push({ nome: "Compras no cartão até " + f.fecha.slice(8, 10) + "/" + f.fecha.slice(5, 7) + " (estimativa)", valor: r2(porDiaCartao * dias) });
    desde = f.fecha;
  }
  const debMes = debitoMedioAgora();
  const dias: { data: string; entradas: { nome: string; valor: number }[]; saidas: { nome: string; valor: number }[]; debito: number; saldo: number }[] = [];
  let saldo = saldo0, minimo = saldo0, diaMinimo = hoje, negativo: string | null = null;
  for (let d = hoje; d <= ate; d = somaDias(d, 1)) {
    const ev = porDia.get(d) ?? { entradas: [], saidas: [] };
    const nDias = new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)), 0)).getUTCDate();
    const debito = r2(debMes / nDias);
    saldo = r2(saldo + somar(ev.entradas.map((x) => x.valor)) - somar(ev.saidas.map((x) => x.valor)) - debito);
    dias.push({ data: d, ...ev, debito, saldo });
    if (saldo < minimo) (minimo = saldo), (diaMinimo = d);
    if (saldo < 0 && !negativo) negativo = d;
  }
  return { saldo_inicial: saldo0, ate, dias, minimo, dia_minimo: diaMinimo, fica_negativo_em: negativo, resgatar: r2(Math.max(-minimo, 0)), resgatar_ate: negativo };
}
