// Planejamento: renda − despesas fixas − meta de poupança = quanto sobra para o variável,
// distribuído por categoria com base no seu histórico dos últimos meses.
import { db, chaveDescricao, getParam, setParam } from "./db.ts";
import { agoraLocal, brl } from "./util.ts";

// Categorias que não são "consumo" (evita dupla contagem e distorção)
const FORA_DO_CONSUMO = ["transferências", "pagamento de fatura", "investimentos", "a classificar"];
const FORA_DA_RENDA = ["transferências", "pagamento de fatura", "investimentos", "a classificar"];

// ---------- datas ----------
function mesAtual() {
  const { data } = agoraLocal();
  const [a, m, d] = data.split("-").map(Number);
  const diasNoMes = new Date(Date.UTC(a, m, 0)).getUTCDate();
  return { inicio: `${data.slice(0, 7)}-01`, fim: `${data.slice(0, 7)}-${diasNoMes}`, hoje: data, dia: d, diasNoMes };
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

export function listarFixas() {
  const fixas = db
    .prepare("SELECT id, nome, valor, categoria, dia, chave FROM despesas_fixas WHERE ativa = 1 ORDER BY dia")
    .all() as { id: number; nome: string; valor: number; categoria: string; dia: number | null; chave: string | null }[];
  const { inicio, fim } = mesAtual();
  const doMes = db
    .prepare("SELECT descricao FROM transacoes WHERE origem <> 'caju' AND tipo = 'despesa' AND data BETWEEN ? AND ?")
    .all(inicio, fim) as { descricao: string }[];
  const pagasChaves = new Set(doMes.map((t) => chaveDescricao(t.descricao)));
  const total = fixas.reduce((s, f) => s + f.valor, 0);
  return {
    total: brl(total),
    total_num: total,
    itens: fixas.map((f) => ({ ...f, pago_este_mes: f.chave ? pagasChaves.has(f.chave) : null })),
  };
}

export function salvarFixa(p: { nome: string; valor: number; categoria: string; dia?: number; chave?: string }) {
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
function rendaMedia(): number {
  const meses = mesesFechados(3);
  // média só dos meses que têm renda: mês sem salário no extrato (conta ainda não conectada) não puxa para baixo.
  // Crédito em cartão (fatura preenchida) é estorno, não renda.
  const r = db
    .prepare(
      `SELECT COALESCE(AVG(total),0) media FROM (
         SELECT SUM(valor) total FROM transacoes
         WHERE tipo = 'receita' AND fatura IS NULL AND data BETWEEN ? AND ?
           AND categoria NOT IN (${FORA_DA_RENDA.map(() => "?").join(",")})
         GROUP BY substr(data, 1, 7))`,
    )
    .get(meses[0].inicio, meses[2].fim, ...FORA_DA_RENDA) as { media: number };
  return r.media;
}

/** Média mensal do gasto VARIÁVEL por categoria (sem as fixas) nos últimos 3 meses fechados. */
function variavelMedio(): Map<string, number> {
  const meses = mesesFechados(3);
  const fixas = chavesFixas();
  const tx = db
    .prepare(
      `SELECT descricao, valor, categoria FROM transacoes
       WHERE origem <> 'caju' AND tipo = 'despesa' AND data BETWEEN ? AND ? AND categoria NOT IN (${FORA_DO_CONSUMO.map(() => "?").join(",")})`,
    )
    .all(meses[0].inicio, meses[2].fim, ...FORA_DO_CONSUMO) as { descricao: string; valor: number; categoria: string }[];
  const soma = new Map<string, number>();
  for (const t of tx) {
    if (fixas.has(chaveDescricao(t.descricao))) continue;
    soma.set(t.categoria, (soma.get(t.categoria) ?? 0) + t.valor);
  }
  for (const [k, v] of soma) soma.set(k, v / 3);
  return soma;
}

// ---------- plano ----------
export function gerarPlano(p: { renda?: number; meta_poupanca?: number; meta_poupanca_pct?: number; aplicar?: boolean }) {
  const renda = p.renda ?? (Number(getParam("renda_mensal")) || rendaMedia());
  if (!renda) return { erro: "Não sei sua renda mensal. Me diga o valor (ou conecte a conta onde cai o salário)." };

  let meta = p.meta_poupanca ?? (p.meta_poupanca_pct != null ? (renda * p.meta_poupanca_pct) / 100 : undefined);
  meta ??= Number(getParam("meta_poupanca")) || renda * 0.1; // padrão: guardar 10%

  const fixas = listarFixas();
  const livre = renda - fixas.total_num - meta;

  const hist = variavelMedio();
  const totalHist = [...hist.values()].reduce((s, v) => s + v, 0);
  const avisos: string[] = [];
  if (livre <= 0) avisos.push("As fixas + a meta de poupança já consomem toda a renda. Reveja fixas ou reduza a meta.");
  if (!fixas.itens.length) avisos.push("Nenhuma despesa fixa cadastrada. Marque as que são fixas de verdade antes de fechar o plano.");
  if (!hist.size) avisos.push("Ainda não há histórico de gastos variáveis (3 meses); limites distribuídos por padrão.");

  // Se o histórico cabe no livre, mantém e sobra folga; se não cabe, corta proporcionalmente.
  const fator = totalHist > 0 && totalHist > livre ? Math.max(livre, 0) / totalHist : 1;
  let categorias: { categoria: string; media_3m: number; limite: number }[];
  if (hist.size) {
    categorias = [...hist.entries()]
      .map(([categoria, media]) => ({ categoria, media_3m: Math.round(media), limite: arred(media * fator) }))
      .filter((c) => c.limite > 0)
      .sort((a, b) => b.limite - a.limite);
  } else {
    const base: [string, number][] = [["mercado", 0.3], ["alimentação", 0.2], ["transporte", 0.15], ["lazer", 0.15], ["compras", 0.1], ["outros", 0.1]];
    categorias = base.map(([categoria, pct]) => ({ categoria, media_3m: 0, limite: arred(Math.max(livre, 0) * pct) }));
  }
  const totalLimites = categorias.reduce((s, c) => s + c.limite, 0);
  const folga = Math.max(livre - totalLimites, 0);
  if (folga >= 50)
    avisos.push(`Sobram ${brl(folga)} sem destino: dá para aumentar a poupança ou criar um limite para algo que você quer (viagem, lazer).`);
  if (fator < 1) avisos.push(`Seu gasto variável médio (${brl(totalHist)}) passa do disponível; cortei ${Math.round((1 - fator) * 100)}% em cada categoria.`);

  if (p.aplicar) {
    setParam("renda_mensal", renda);
    setParam("meta_poupanca", meta);
    db.exec("DELETE FROM orcamentos");
    const ins = db.prepare("INSERT INTO orcamentos (categoria, valor_mensal) VALUES (?, ?)");
    for (const c of categorias) ins.run(c.categoria, c.limite);
  }

  return {
    aplicado: !!p.aplicar,
    renda: brl(renda),
    despesas_fixas: fixas.total,
    meta_poupanca: brl(meta),
    disponivel_variavel: brl(livre),
    limites_por_categoria: categorias.map((c) => ({ ...c, limite_fmt: brl(c.limite) })),
    folga_nao_alocada: brl(folga),
    avisos,
  };
}

/** Situação do mês: quanto ainda posso gastar no total e por categoria, e por dia. */
export function quantoPossoGastar(categoria?: string) {
  const { inicio, fim, dia, diasNoMes } = mesAtual();
  const diasRestantes = diasNoMes - dia + 1;
  const fixas = chavesFixas();
  const orc = db.prepare("SELECT categoria, valor_mensal FROM orcamentos").all() as { categoria: string; valor_mensal: number }[];
  if (!orc.length) return { erro: "Ainda não há plano. Gere com gerar_plano (aplicar=true)." };

  const tx = db
    .prepare(`SELECT descricao, valor, categoria FROM transacoes WHERE origem <> 'caju' AND tipo = 'despesa' AND data BETWEEN ? AND ?`)
    .all(inicio, fim) as { descricao: string; valor: number; categoria: string }[];
  const gasto = new Map<string, number>();
  for (const t of tx) {
    if (FORA_DO_CONSUMO.includes(t.categoria) || fixas.has(chaveDescricao(t.descricao))) continue;
    gasto.set(t.categoria, (gasto.get(t.categoria) ?? 0) + t.valor);
  }

  const linhas = orc
    .filter((o) => !categoria || o.categoria === categoria.toLowerCase())
    .map((o) => {
      const g = gasto.get(o.categoria) ?? 0;
      const restante = o.valor_mensal - g;
      return {
        categoria: o.categoria,
        limite: brl(o.valor_mensal),
        gasto: brl(g),
        restante: brl(restante),
        por_dia: brl(Math.max(restante, 0) / diasRestantes),
        uso_pct: Math.round((g / o.valor_mensal) * 100),
      };
    })
    .sort((a, b) => b.uso_pct - a.uso_pct);

  const semOrc = [...gasto.entries()].filter(([c]) => !orc.some((o) => o.categoria === c));
  const totalLimite = orc.reduce((s, o) => s + o.valor_mensal, 0);
  const totalGasto = [...gasto.values()].reduce((s, v) => s + v, 0);
  return {
    dias_restantes: diasRestantes,
    total: {
      limite_variavel: brl(totalLimite),
      gasto_variavel: brl(totalGasto),
      restante: brl(totalLimite - totalGasto),
      por_dia: brl(Math.max(totalLimite - totalGasto, 0) / diasRestantes),
    },
    categorias: linhas,
    gastos_sem_limite: semOrc.map(([c, v]) => ({ categoria: c, gasto: brl(v) })),
  };
}

/** Categorias que passaram de 80% / 100% do limite no mês (para alertas automáticos). */
export function alertasOrcamento(): { chave: string; texto: string }[] {
  const r = quantoPossoGastar();
  if ("erro" in r) return [];
  const mes = mesAtual().inicio.slice(0, 7);
  const out: { chave: string; texto: string }[] = [];
  for (const c of r.categorias) {
    if (c.uso_pct >= 100)
      out.push({ chave: `alerta:${mes}:${c.categoria}:100`, texto: `🚨 Estourou o limite de *${c.categoria}*: ${c.gasto} de ${c.limite}.` });
    else if (c.uso_pct >= 80)
      out.push({
        chave: `alerta:${mes}:${c.categoria}:80`,
        texto: `⚠️ *${c.categoria}* em ${c.uso_pct}% do limite (${c.gasto} de ${c.limite}). Restam ${c.restante} — ${c.por_dia}/dia até o fim do mês.`,
      });
  }
  return out;
}
