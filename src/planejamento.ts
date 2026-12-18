// Planejamento: renda − despesas fixas − meta de poupança = quanto sobra para o variável,
// distribuído por categoria com base no seu histórico dos últimos meses.
import { db, chaveDescricao, dadosDesde, getParam, setParam } from "./db.ts";
import { agoraLocal, brl } from "./util.ts";
import { categoriaExiste, categoriasFora, PENDENTE } from "./categorias.ts";
import { previstosDoMes } from "./caixa.ts";
import { idsDeParcelas } from "./parcelas.ts";

// Categorias que não são "consumo" nem renda (evita dupla contagem): as do grupo "fora" + a pendente
const foraDoConsumo = () => [...categoriasFora(), PENDENTE];

// ---------- datas ----------
function mesAtual() {
  const { data } = agoraLocal();
  const [a, m, d] = data.split("-").map(Number);
  const diasNoMes = new Date(Date.UTC(a, m, 0)).getUTCDate();
  return { inicio: `${data.slice(0, 7)}-01`, fim: `${data.slice(0, 7)}-${diasNoMes}`, hoje: data, dia: d, diasNoMes };
}

// mês que já acabou: conta como se fosse o último dia dele
function mesFechado(mes: string) {
  const [a, m] = mes.split("-").map(Number);
  const diasNoMes = new Date(Date.UTC(a, m, 0)).getUTCDate();
  return { inicio: `${mes}-01`, fim: `${mes}-${diasNoMes}`, hoje: `${mes}-${diasNoMes}`, dia: diasNoMes, diasNoMes };
}

/** Últimos n meses fechados: [{inicio, fim, mes}] do mais antigo ao mais recente. */
function mesesFechados(n: number) {
  const { data } = agoraLocal();
  let [a, m] = data.split("-").map(Number);
  const out: { inicio: string; fim: string; mes: string }[] = [];
  for (let i = 0; i < n; i++) {
    m--;
    if (m === 0) (m = 12), a--;
    const mm = String(m).padStart(2, "0");
    const fimDia = new Date(Date.UTC(a, m, 0)).getUTCDate();
    out.unshift({ inicio: `${a}-${mm}-01`, fim: `${a}-${mm}-${fimDia}`, mes: `${a}-${mm}` });
  }
  return out;
}

const mediana = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const arred = (v: number, passo = 10) => Math.floor(v / passo) * passo;

// ---------- despesas fixas ----------
export function chavesFixas(): Set<string> {
  return new Set(
    (db.prepare("SELECT chave FROM despesas_fixas WHERE ativa = 1 AND chave IS NOT NULL").all() as { chave: string }[]).map(
      (r) => r.chave,
    ),
  );
}

// o banco nem sempre descreve igual ("Pagamento efetuado|VERO S.A." num mês, "VERO S" na notificação): vale também
// o nome de quem cobra (depois do "|") com valor parecido, de 80% a 150% da fixa (com multa e juros, paga mais)
// "Pix para IMOBILIARIA..." (notificação do Nubank) compara pelo nome de quem recebeu, sem o "Pix para"
const nucleo = (d: string) => chaveDescricao(d.split("|").pop()!.replace(/^\s*(?:pix|transfer[êe]ncia|ted|doc)\s+(?:para|de)\s+/i, "")).split(" ")[0] ?? "";
export function pagaPeloNome(f: { nome: string; valor: number }, t: { descricao: string; valor: number }) {
  const n = nucleo(f.nome);
  return n.length >= 3 && nucleo(t.descricao) === n && t.valor >= f.valor * 0.8 && t.valor <= f.valor * 1.5;
}

/** O lançamento é o pagamento de uma conta fixa? Pela chave da descrição ou, fora do cartão, pelo nome de quem cobra. */
export function ehPagamentoDeFixa<F extends { nome: string; valor: number; chave: string | null }>(t: { descricao: string; valor: number; cartao?: boolean }, fixas: F[]): F | undefined {
  const k = chaveDescricao(t.descricao);
  return fixas.find((f) => f.chave === k) ?? (t.cartao ? undefined : fixas.find((f) => pagaPeloNome(f, t)));
}

const fixasAtivas = () =>
  db.prepare("SELECT id, nome, valor, chave, categoria FROM despesas_fixas WHERE ativa = 1").all() as { id: number; nome: string; valor: number; chave: string | null; categoria: string }[];

export function listarFixas() {
  const fixas = db
    .prepare("SELECT id, nome, valor, categoria, dia, chave, dia_desconto, valor_cheio, ate FROM despesas_fixas WHERE ativa = 1 ORDER BY dia")
    .all() as { id: number; nome: string; valor: number; categoria: string; dia: number | null; chave: string | null; dia_desconto: number | null; valor_cheio: number | null; ate: string | null }[];
  const { inicio, fim } = mesAtual();
  // conta que já terminou (faculdade concluída) sai do total do mês
  const ativas = fixas.filter((f) => !f.ate || f.ate >= inicio.slice(0, 7));
  const doMes = db
    .prepare("SELECT t.descricao, t.valor, coalesce(c.tipo = 'CREDIT', 0) cartao FROM transacoes t LEFT JOIN contas c ON c.id = t.conta_id WHERE t.origem <> 'caju' AND t.tipo = 'despesa' AND t.data BETWEEN ? AND ?")
    .all(inicio, fim) as { descricao: string; valor: number; cartao: number }[];
  const pagasChaves = new Set(doMes.map((t) => chaveDescricao(t.descricao)));
  const total = ativas.reduce((s, f) => s + f.valor, 0);
  return {
    total: brl(total),
    total_num: total,
    itens: ativas.map((f) => ({
      ...f,
      pago_este_mes:
        (f.chave ? pagasChaves.has(f.chave) : false) ||
        doMes.some((t) => !t.cartao && pagaPeloNome(f, t)) ||
        !!db.prepare("SELECT 1 FROM pagos WHERE ref = ? AND mes = ?").get(`fixa:${f.id}`, inicio.slice(0, 7)),
    })),
  };
}

export function salvarDesconto({ id, dia_desconto, valor_cheio, dia }: { id: unknown; dia_desconto?: unknown; valor_cheio?: unknown; dia?: unknown }) {
  const diaOk = (v: unknown) => (Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= 31 ? Number(v) : null);
  const venc = diaOk(dia);
  if (!venc) throw new Error("Informe o dia do vencimento (1 a 31)");
  const ate = diaOk(dia_desconto);
  const cheio = Number(valor_cheio) > 0 ? Number(valor_cheio) : null;
  if (!ate !== !cheio) throw new Error("Para o desconto, informe o dia limite e o valor sem desconto");
  if (ate && ate > venc) throw new Error("O dia do desconto não pode ser depois do vencimento");
  const r = db.prepare("UPDATE despesas_fixas SET dia = ?, dia_desconto = ?, valor_cheio = ? WHERE id = ?").run(venc, ate, cheio, Number(id));
  if (!r.changes) throw new Error("Despesa fixa não encontrada");
  return { ok: true };
}

export function salvarFixa(p: { id?: number; nome?: string; valor?: number; categoria?: string; dia?: number; chave?: string; ate?: string | null }) {
  // ate: último mês de cobrança ('YYYY-MM'); "" tira o fim
  if (p.ate != null && p.ate !== "" && !/^\d{4}-\d{2}$/.test(p.ate)) throw new Error("Último mês no formato AAAA-MM");
  const ate = p.ate === "" ? null : (p.ate ?? undefined);
  // com id: atualiza a que já existe, só nos campos mandados (ex.: boleto do aluguel veio com outro valor)
  if (p.id) {
    const r = db
      .prepare("UPDATE despesas_fixas SET nome = COALESCE(?, nome), valor = COALESCE(?, valor), categoria = COALESCE(?, categoria), dia = COALESCE(?, dia), ativa = 1 WHERE id = ?")
      .run(p.nome ?? null, p.valor ?? null, p.categoria?.toLowerCase() ?? null, p.dia ?? null, p.id);
    if (!r.changes) throw new Error("despesa fixa não encontrada");
    if (ate !== undefined) db.prepare("UPDATE despesas_fixas SET ate = ? WHERE id = ?").run(ate, p.id);
    return { ok: true, atualizada: db.prepare("SELECT id, nome, valor, categoria, dia, ate FROM despesas_fixas WHERE id = ?").get(p.id) };
  }
  if (!p.nome || p.valor == null || !p.categoria) throw new Error("para cadastrar uma nova, mande nome, valor e categoria");
  const chave = p.chave ?? chaveDescricao(p.nome);
  db.prepare(
    `INSERT INTO despesas_fixas (nome, valor, categoria, dia, chave) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(chave) DO UPDATE SET nome=excluded.nome, valor=excluded.valor, categoria=excluded.categoria, dia=excluded.dia, ativa=1`,
  ).run(p.nome, p.valor, p.categoria.toLowerCase(), p.dia ?? null, chave || null);
  return { ok: true };
}

export function removerFixa(id: number) {
  return { removidas: Number(db.prepare("UPDATE despesas_fixas SET ativa = 0 WHERE id = ?").run(id).changes) };
}

/**
 * Procura despesas que se repetem todo mês com valor parecido (±15%) nos últimos 3 meses fechados
 * + mês atual. Devolve candidatas que ainda não estão cadastradas — o Claude confirma com você.
 */
export function detectarFixas() {
  const meses = mesesFechados(3);
  const { fim } = mesAtual();
  const tx = db
    .prepare(
      `SELECT descricao, valor, categoria, data FROM transacoes
       WHERE origem <> 'caju' AND tipo = 'despesa' AND data BETWEEN ? AND ? AND categoria NOT IN ('pagamento de fatura')`,
    )
    .all(meses[0].inicio, fim) as { descricao: string; valor: number; categoria: string; data: string }[];

  const grupos = new Map<string, typeof tx>();
  for (const t of tx) {
    const k = chaveDescricao(t.descricao);
    if (!k) continue;
    grupos.set(k, [...(grupos.get(k) ?? []), t]);
  }
  const jaFixas = chavesFixas();
  const candidatas = [];
  for (const [chave, ts] of grupos) {
    if (jaFixas.has(chave)) continue;
    const porMes = new Map<string, number>();
    for (const t of ts) porMes.set(t.data.slice(0, 7), (porMes.get(t.data.slice(0, 7)) ?? 0) + t.valor);
    if (porMes.size < 2) continue;
    const valores = [...porMes.values()];
    const med = mediana(valores);
    if (valores.some((v) => Math.abs(v - med) / med > 0.15)) continue;
    candidatas.push({
      chave,
      nome: ts[ts.length - 1].descricao,
      valor: Math.round(med * 100) / 100,
      categoria: ts[ts.length - 1].categoria,
      dia: Math.round(mediana(ts.map((t) => Number(t.data.slice(8, 10))))),
      meses: porMes.size,
    });
  }
  return candidatas.sort((a, b) => b.valor - a.valor).slice(0, 25);
}

// ---------- histórico ----------
export function rendaMedia(): number {
  // o salário de um mês cai no começo do seguinte: a janela são os últimos 4 meses (3 fechados + o atual)
  // e a média usa os 3 mais recentes que têm salário no extrato (mês sem conta conectada não puxa para baixo).
  const meses = mesesFechados(3);
  const { data } = agoraLocal();
  const FORA_DA_RENDA = foraDoConsumo();
  // crédito em cartão (fatura preenchida) é estorno, não renda
  const porMes = db
    .prepare(
      `SELECT substr(data, 1, 7) mes, SUM(valor) total, MAX(categoria = 'salário') tem_salario FROM transacoes
       WHERE tipo = 'receita' AND fatura IS NULL AND data BETWEEN ? AND ?
         AND categoria NOT IN (${FORA_DA_RENDA.map(() => "?").join(",")})
       GROUP BY substr(data, 1, 7) ORDER BY mes DESC`,
    )
    .all(meses[0].inicio, data, ...FORA_DA_RENDA) as { mes: string; total: number; tem_salario: number }[];
  const comSalario = porMes.filter((m) => m.tem_salario).slice(0, 3);
  const usados = comSalario.length ? comSalario : porMes.filter((m) => m.mes < data.slice(0, 7)).slice(0, 3);
  return usados.length ? usados.reduce((s, m) => s + m.total, 0) / usados.length : 0;
}

/** Categorias de gasto: uma entrada numa delas é estorno ou reembolso e abate o gasto. */
function catsDeGasto() {
  return new Set((db.prepare("SELECT nome FROM categorias WHERE grupo = 'despesa'").all() as { nome: string }[]).map((c) => c.nome));
}

/** Média mensal do gasto VARIÁVEL por categoria (sem as fixas) nos últimos 3 meses fechados. */
export function variavelMedio(o: { semCaju?: boolean } = {}): Map<string, number> {
  // mês com dados incompletos (antes de dados_desde) fica fora; a média divide pelos meses que sobram
  const desde = dadosDesde();
  const todos = mesesFechados(3);
  const meses = todos.filter((m) => m.mes >= desde).length ? todos.filter((m) => m.mes >= desde) : todos;
  const FORA_DO_CONSUMO = foraDoConsumo();
  const fixas = fixasAtivas();
  const tx = db
    .prepare(
      `SELECT descricao, valor, categoria, tipo, coalesce((SELECT c.tipo = 'CREDIT' FROM contas c WHERE c.id = transacoes.conta_id), 0) cartao FROM transacoes
       WHERE tipo IN ('despesa', 'receita') AND data BETWEEN ? AND ? AND categoria NOT IN (${FORA_DO_CONSUMO.map(() => "?").join(",")})
       ${o.semCaju ? "AND origem <> 'caju'" : ""}`,
    )
    .all(meses[0].inicio, meses[meses.length - 1].fim, ...FORA_DO_CONSUMO) as { descricao: string; valor: number; categoria: string; tipo: string; cartao: number }[];
  const soma = new Map<string, number>();
  const deGasto = catsDeGasto();
  const parcela = /\b\d{1,2}\s*\/\s*\d{1,2}\s*$|\bparc/i;
  for (const t of tx) {
    if (t.tipo === "receita" && !deGasto.has(t.categoria)) continue;
    if (ehPagamentoDeFixa({ descricao: t.descricao, valor: t.valor, cartao: !!t.cartao }, fixas) || parcela.test(t.descricao)) continue;
    soma.set(t.categoria, (soma.get(t.categoria) ?? 0) + (t.tipo === "receita" ? -t.valor : t.valor));
  }
  for (const [k, v] of soma) soma.set(k, v / meses.length);
  return soma;
}

// ---------- plano ----------
// o que não dá para cortar muito: é reservado primeiro
const ESSENCIAIS = ["mercado", "alimentação", "transporte", "saúde", "contas da casa", "moradia", "educação"];

export function gerarPlano(p: { renda?: number; caju?: number; meta_poupanca?: number; meta_poupanca_pct?: number; aplicar?: boolean }) {
  const base = p.renda ?? (Number(getParam("renda_mensal")) || rendaMedia());
  if (!base) return { erro: "Não sei sua renda mensal. Me diga o valor (ou conecte a conta onde cai o salário)." };
  const { hoje } = mesAtual();
  // entradas avulsas informadas para este mês (13º, reembolso, venda)
  const extras = previstosDoMes(hoje.slice(0, 7)).filter((x) => x.tipo === "receita" && !x.mensal).reduce((s, x) => s + x.valor, 0);
  // crédito mensal do Caju: entra na renda, mas não dá para guardar (é benefício)
  const caju = p.caju ?? (Number(getParam("caju_mensal")) || 0);
  const renda = base + extras + caju;

  const fixas = listarFixas();
  const hist = variavelMedio();
  const essencial = [...hist].filter(([c]) => ESSENCIAIS.includes(c)).reduce((s, [, v]) => s + v, 0);
  // sugestão: 20% do salário, sem apertar o essencial, mais metade do que entrar por fora
  const sugerida = arred(Math.max(Math.min(base * 0.2, base - fixas.total_num - essencial), 0) + extras / 2);

  let meta = p.meta_poupanca ?? (p.meta_poupanca_pct != null ? (renda * p.meta_poupanca_pct) / 100 : undefined);
  meta ??= sugerida;
  const livre = renda - fixas.total_num - meta;

  const totalHist = [...hist.values()].reduce((s, v) => s + v, 0);
  const avisos: string[] = [];
  if (livre <= 0) avisos.push("As fixas + a meta de poupança já consomem toda a renda. Reveja fixas ou reduza a meta.");
  if (!fixas.itens.length) avisos.push("Nenhuma despesa fixa cadastrada. Marque as que são fixas de verdade antes de fechar o plano.");
  if (!hist.size) avisos.push("Ainda não há histórico de gastos variáveis (3 meses); limites distribuídos por padrão.");

  // Se o histórico cabe no livre, mantém. Se não cabe, o essencial é reservado e o resto é cortado.
  const disponivel = Math.max(livre, 0);
  const fatorEssencial = essencial > disponivel ? disponivel / essencial : 1;
  const resto = totalHist - essencial;
  const fatorResto = resto > 0 ? Math.min(Math.max(disponivel - essencial * fatorEssencial, 0) / resto, 1) : 1;
  const fatorDe = (c: string) => (ESSENCIAIS.includes(c) ? fatorEssencial : fatorResto);
  let categorias: { categoria: string; media_3m: number; limite: number }[];
  if (hist.size) {
    categorias = [...hist.entries()]
      .map(([categoria, media]) => ({ categoria, media_3m: Math.round(media), limite: arred(media * fatorDe(categoria)) }))
      .filter((c) => c.limite > 0)
      .sort((a, b) => b.limite - a.limite);
  } else {
    const base: [string, number][] = [["alimentação", 0.5], ["transporte", 0.15], ["lazer", 0.15], ["compras", 0.1], ["outros", 0.1]];
    categorias = base.filter(([c]) => categoriaExiste(c)).map(([categoria, pct]) => ({ categoria, media_3m: 0, limite: arred(Math.max(livre, 0) * pct) }));
  }
  // parcelas de compras antigas não entram nos limites: são descontadas à parte (envelopes.ts)
  const totalLimites = categorias.reduce((s, c) => s + c.limite, 0);
  const folga = Math.max(livre - totalLimites, 0);
  if (folga >= 50)
    avisos.push(`Sobram ${brl(folga)} sem destino: dá para aumentar a poupança ou criar um limite para algo que você quer (viagem, lazer).`);
  if (totalHist > disponivel)
    avisos.push(`Seu gasto variável médio (${brl(totalHist)}) passa do disponível (${brl(disponivel)}): reservei o essencial e cortei o resto.`);

  if (p.aplicar) {
    setParam("renda_mensal", base);
    setParam("caju_mensal", caju);
    setParam("meta_poupanca", meta);
    db.exec("DELETE FROM orcamentos");
    const ins = db.prepare("INSERT INTO orcamentos (categoria, valor_mensal) VALUES (?, ?)");
    for (const c of categorias) ins.run(c.categoria, c.limite);
  }

  return {
    aplicado: !!p.aplicar,
    renda: brl(renda),
    renda_base: brl(base),
    caju_mensal: brl(caju),
    caju_num: caju,
    entradas_extras: brl(extras),
    extras_num: extras,
    meta_sugerida: brl(sugerida),
    meta_num: Math.round(meta),
    livre_num: Math.round(livre),
    despesas_fixas: fixas.total,
    meta_poupanca: brl(meta),
    disponivel_variavel: brl(livre),
    limites_por_categoria: categorias.map((c) => ({ ...c, limite_fmt: brl(c.limite) })),
    folga_nao_alocada: brl(folga),
    avisos,
  };
}

/** Situação do mês: quanto ainda posso gastar no total e por categoria, e por dia. */
/** Limites, gasto e o que resta por categoria. `mesRef` (YYYY-MM) refaz a conta de um mês passado (fechamento). */
export function quantoPossoGastar(categoria?: string, mesRef?: string) {
  const { inicio, fim, dia, diasNoMes } = mesRef && mesRef !== mesAtual().inicio.slice(0, 7) ? mesFechado(mesRef) : mesAtual();
  const diasRestantes = diasNoMes - dia + 1;
  const fixas = fixasAtivas();
  const orc = db.prepare("SELECT categoria, valor_mensal FROM orcamentos").all() as { categoria: string; valor_mensal: number }[];
  if (!orc.length) return { erro: "Ainda não há plano. Gere com gerar_plano (aplicar=true)." };

  const tx = db
    .prepare(`SELECT id, descricao, valor, categoria, tipo, max(coalesce(reembolso, 0), coalesce((SELECT sum(rp.valor) FROM reembolso_partes rp JOIN transacoes e ON e.id = rp.receita_id WHERE rp.despesa_id = transacoes.id), 0)) reembolso, reembolso_de, coalesce((SELECT c.tipo = 'CREDIT' FROM contas c WHERE c.id = transacoes.conta_id), 0) cartao FROM transacoes WHERE tipo IN ('despesa', 'receita') AND data BETWEEN ? AND ?`)
    .all(inicio, fim) as { id: number; descricao: string; valor: number; categoria: string; tipo: string; reembolso: number | null; reembolso_de: number | null; cartao: number }[];
  const gasto = new Map<string, number>();
  // ids dos lançamentos que entraram na conta, para o painel mostrar o que compõe cada número
  const ids = new Map<string, number[]>();
  const FORA_DO_CONSUMO = foraDoConsumo();
  const deGasto = catsDeGasto();
  // parcela de compra antiga é compromisso com data para acabar, não gasto novo do envelope
  const parcelas = idsDeParcelas(inicio.slice(0, 7));
  const fixaPaga = new Map<string, number>();
  const fixasComLancamento = new Set<number>();
  const fixaDoMes = new Map<string, number>();
  for (const f of fixas) fixaDoMes.set(f.categoria, (fixaDoMes.get(f.categoria) ?? 0) + f.valor);
  for (const t of tx) {
    // conta fixa já está no total das fixas: aqui contaria duas vezes (inclusive quando a notificação a descreve diferente)
    const deFixa = t.tipo === "despesa" ? ehPagamentoDeFixa({ descricao: t.descricao, valor: t.valor, cartao: !!t.cartao }, fixas) : fixas.find((f) => f.chave === chaveDescricao(t.descricao));
    // o que já saiu das contas fixas fica na categoria da fixa (moradia: aluguel com água e luz, internet)
    if (deFixa && t.tipo === "despesa") {
      fixaPaga.set(deFixa.categoria, (fixaPaga.get(deFixa.categoria) ?? 0) + t.valor);
      fixasComLancamento.add(deFixa.id);
    }
    if (FORA_DO_CONSUMO.includes(t.categoria) || deFixa || parcelas.has(t.id)) continue;
    // estorno de compra abate o gasto da própria categoria; reembolso já foi descontado no gasto que ele devolve
    if (t.tipo === "receita" && (!deGasto.has(t.categoria) || t.reembolso_de != null)) continue;
    // gasto que vai ser reembolsado (marcado ou já coberto no encontro de contas): só a parte que fica com você conta
    const meu = t.tipo === "despesa" ? Math.max(t.valor - (t.reembolso ?? 0), 0) : t.valor;
    if (t.tipo === "despesa" && meu === 0) continue;
    gasto.set(t.categoria, (gasto.get(t.categoria) ?? 0) + (t.tipo === "receita" ? -t.valor : meu));
    ids.set(t.categoria, [...(ids.get(t.categoria) ?? []), t.id]);
  }

  // gasto previsto (aniversário, viagem) fica reservado na categoria até a compra de verdade ser ligada a ele
  const mes = inicio.slice(0, 7);
  // marcada como paga na Agenda e o banco ainda não trouxe o lançamento (o aluguel pago hoje cedo): já conta como pago,
  // pelo valor da fixa; quando o lançamento chegar, ele é reconhecido acima e entra o valor real no lugar
  for (const f of fixas)
    if (!fixasComLancamento.has(f.id) && db.prepare("SELECT 1 FROM pagos WHERE ref = ? AND mes = ?").get(`fixa:${f.id}`, mes))
      fixaPaga.set(f.categoria, (fixaPaga.get(f.categoria) ?? 0) + f.valor);
  const ligados = new Set((db.prepare("SELECT ref FROM pagos WHERE mes = ?").all(mes) as { ref: string }[]).map((r) => r.ref));
  const previstos = previstosDoMes(mes)
    .filter((p) => p.tipo === "despesa" && p.valor > 0 && !ligados.has(`previsto:${p.id}`))
    .map((p) => ({ id: p.id, nome: p.nome, valor: p.valor, data: p.data, categoria: p.categoria ?? null }));
  const reservado = new Map<string, number>();
  for (const p of previstos) reservado.set(p.categoria ?? "", (reservado.get(p.categoria ?? "") ?? 0) + p.valor);

  const linhas = orc
    .filter((o) => !categoria || o.categoria === categoria.toLowerCase())
    .map((o) => {
      const g = gasto.get(o.categoria) ?? 0;
      const res = reservado.get(o.categoria) ?? 0;
      const restante = o.valor_mensal - g - res;
      return {
        categoria: o.categoria,
        limite: brl(o.valor_mensal),
        gasto: brl(g),
        previsto: brl(res),
        previsto_num: res,
        restante: brl(restante),
        limite_num: o.valor_mensal,
        gasto_num: Math.round(g * 100) / 100,
        restante_num: Math.round(restante * 100) / 100,
        por_dia: brl(Math.max(restante, 0) / diasRestantes),
        uso_pct: Math.round((g / o.valor_mensal) * 100),
        ids: ids.get(o.categoria) ?? [],
        // contas fixas da categoria (fora do limite do dia a dia, que é só o variável): o custo real dela no mês
        fixas_num: Math.round((fixaDoMes.get(o.categoria) ?? 0) * 100) / 100,
        fixas_pagas_num: Math.round((fixaPaga.get(o.categoria) ?? 0) * 100) / 100,
      };
    })
    .sort((a, b) => b.uso_pct - a.uso_pct);

  const semOrc = [...gasto.entries()].filter(([c]) => !orc.some((o) => o.categoria === c));
  const totalLimite = orc.reduce((s, o) => s + o.valor_mensal, 0);
  const totalGasto = [...gasto.values()].reduce((s, v) => s + v, 0);
  const totalPrevisto = previstos.reduce((s, p) => s + p.valor, 0);
  const livre = totalLimite - totalGasto - totalPrevisto;
  return {
    dias_restantes: diasRestantes,
    total: {
      limite_variavel: brl(totalLimite),
      gasto_variavel: brl(totalGasto),
      previsto: brl(totalPrevisto),
      restante: brl(livre),
      por_dia: brl(Math.max(livre, 0) / diasRestantes),
    },
    previstos,
    categorias: linhas,
    gastos_sem_limite: semOrc.map(([c, v]) => ({ categoria: c, gasto: brl(v), gasto_num: Math.round(v * 100) / 100, ids: ids.get(c) ?? [] })),
    // categorias sem limite de dia a dia mas com contas fixas (educação: faculdade; assinaturas): só para mostrar,
    // não entram em limites nem no livre (as fixas já estão reservadas no total das fixas)
    so_fixas: [...fixaDoMes.entries()]
      .filter(([c]) => !orc.some((o) => o.categoria === c) && (!categoria || c === categoria.toLowerCase()))
      .map(([c, v]) => ({
        categoria: c,
        fixas_num: Math.round(v * 100) / 100,
        fixas_pagas_num: Math.round((fixaPaga.get(c) ?? 0) * 100) / 100,
        gasto_num: Math.round((gasto.get(c) ?? 0) * 100) / 100,
        ids: ids.get(c) ?? [],
      })),
  };
}
