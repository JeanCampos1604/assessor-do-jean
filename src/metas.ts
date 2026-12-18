// Metas: o dinheiro guardado (soma das caixinhas/investimentos que a sincronização traz) dividido no papel
// entre reserva de emergência, objetivos com prazo (carro, viagem) e investimento comum.
// O app não move dinheiro: diz quanto aplicar no mês e acompanha. Cada meta tem uma "cota" do total:
// o que já havia no começo, mais a parte de cada aplicação (dividida pelo plano quando ela apareceu).
// Rendimento e resgate mudam o total real e se espalham na mesma proporção, então a soma sempre bate.
import { db, getParam, setParam } from "./db.ts";
import { listarFixas } from "./planejamento.ts";
import { parcelamentos, parcelasNoMes } from "./parcelas.ts";
import { envelopesDoMes, guardarMinimo } from "./envelopes.ts";
import { somaMes } from "./caixa.ts";
import { agoraLocal, brl } from "./util.ts";
import { aplicacoesPendentes, encontrarAplicacoes } from "./aplicacoes.ts";

db.exec(`
CREATE TABLE IF NOT EXISTS metas (
  id INTEGER PRIMARY KEY, nome TEXT NOT NULL, tipo TEXT NOT NULL CHECK (tipo IN ('reserva','objetivo','investimento')),
  alvo REAL, prazo TEXT, ativa INTEGER NOT NULL DEFAULT 1, criada_em TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS metas_cotas (meta_id INTEGER NOT NULL, origem TEXT NOT NULL, valor REAL NOT NULL, PRIMARY KEY (meta_id, origem));
-- sobra de um bolso mandada para uma meta (bolsos.ts): a próxima aplicação vai primeiro para ela
CREATE TABLE IF NOT EXISTS metas_destinos (
  id INTEGER PRIMARY KEY, meta_id INTEGER NOT NULL, valor REAL NOT NULL, usado REAL NOT NULL DEFAULT 0,
  origem TEXT NOT NULL, criado_em TEXT NOT NULL DEFAULT (datetime('now')));
`);

const r2 = (v: number) => Math.round(v * 100) / 100;
const hoje = () => agoraLocal().data;
const mesAtual = () => hoje().slice(0, 7);
const mesesAte = (de: string, ate: string) => {
  const [a1, m1] = de.split("-").map(Number), [a2, m2] = ate.split("-").map(Number);
  return (a2 - a1) * 12 + (m2 - m1) + 1; // inclui os dois
};
const nomeMes = (mes: string) =>
  new Date(`${mes}-15T12:00:00Z`).toLocaleDateString("pt-BR", { month: "short", year: "2-digit", timeZone: "UTC" }).replace(". de ", "/").replace(".", "");

interface Meta { id: number; nome: string; tipo: "reserva" | "objetivo" | "investimento"; alvo: number | null; prazo: string | null }

/** total guardado de verdade: caixinhas e investimentos da última sincronização */
// mais as aplicações contadas no chat depois da última atualização dos investimentos (o banco ainda não as mostra)
const totalReal = () => {
  const i = db.prepare("SELECT coalesce(sum(saldo), 0) s, max(atualizado) a FROM investimentos").get() as { s: number; a: string | null };
  const desde = i.a ? new Date(i.a).toISOString().slice(0, 19).replace("T", " ") : "";
  return r2(i.s + aplicacoesPendentes().filter((a) => a.criado_em > desde).reduce((s, a) => s + a.valor, 0));
};

/** custo de um mês: contas fixas, limites dos envelopes e parcelas deste mês (o Caju some junto com o emprego) */
export function custoMensal() {
  const mes = mesAtual();
  const limites = (db.prepare("SELECT coalesce(sum(valor_mensal), 0) s FROM orcamentos").get() as { s: number }).s;
  const fixas = listarFixas().total_num;
  const parcelas = parcelasNoMes(parcelamentos(mes), mes);
  return { fixas: r2(fixas), limites: r2(limites), parcelas, total: r2(fixas + limites + parcelas) };
}
const MESES_RESERVA = 3;
const alvoReserva = () => Math.ceil((custoMensal().total * MESES_RESERVA) / 100) * 100;

function lista(): Meta[] {
  return db.prepare("SELECT id, nome, tipo, alvo, prazo FROM metas WHERE ativa = 1 ORDER BY CASE tipo WHEN 'reserva' THEN 0 WHEN 'objetivo' THEN 1 ELSE 2 END, prazo, id").all() as unknown as Meta[];
}
const alvoDe = (m: Meta) => (m.tipo === "reserva" ? (m.alvo ?? alvoReserva()) : m.alvo);

/** Na primeira vez: cria reserva e investimento e divide o que já está guardado (reserva até o alvo, resto investido). */
function garantir() {
  if (getParam("metas_inicio")) return;
  const reserva = Number(
    (db.prepare("INSERT INTO metas (nome, tipo, prazo) VALUES ('Reserva de emergência', 'reserva', ?) RETURNING id").get(somaMes(mesAtual(), 11)) as { id: number }).id,
  );
  const invest = Number((db.prepare("INSERT INTO metas (nome, tipo) VALUES ('Investimentos', 'investimento') RETURNING id").get() as { id: number }).id);
  const total = totalReal();
  const naReserva = Math.min(total, alvoReserva());
  const cota = db.prepare("INSERT OR REPLACE INTO metas_cotas (meta_id, origem, valor) VALUES (?, 'inicial', ?)");
  cota.run(reserva, r2(naReserva));
  cota.run(invest, r2(total - naReserva));
  setParam("metas_inicio", hoje());
}

/** aplicações menos resgates do mês (o mês inteiro, mesmo antes das metas começarem) e as aplicações do chat que o banco ainda não trouxe */
function aplicadoNoMes(mes: string) {
  const r = db
    .prepare("SELECT tipo, sum(valor) v FROM transacoes WHERE categoria = 'investimentos' AND data LIKE ? GROUP BY tipo")
    .all(`${mes}-%`) as { tipo: string; v: number }[];
  return r2(r.reduce((s, x) => s + (x.tipo === "despesa" ? x.v : -x.v), 0) + aplicacoesPendentes(mes).reduce((s, a) => s + a.valor, 0));
}

/** cotas de cada meta (inicial + a parte de cada aplicação); `soDoMes` = só as aplicações daquele mês */
function cotas(soDoMes?: string) {
  const c = new Map<number, number>();
  const rows = (soDoMes
    ? db.prepare("SELECT meta_id, valor FROM metas_cotas WHERE origem LIKE ? OR origem LIKE ?").all(`tx:${soDoMes}:%`, `man:${soDoMes}:%`)
    : db.prepare("SELECT meta_id, valor FROM metas_cotas").all()) as { meta_id: number; valor: number }[];
  for (const r of rows) c.set(r.meta_id, (c.get(r.meta_id) ?? 0) + r.valor);
  return c;
}

/**
 * Cada aplicação nova é dividida uma vez, pelo plano do momento em que aparece, e fica gravada:
 * mudar ou criar meta depois não redivide o que já foi aplicado. Resgate não tira de nenhuma meta
 * em especial: o total real cai e todas caem na mesma proporção.
 */
function alocarAplicacoes(dist: Map<number, number>) {
  const inicio = getParam("metas_inicio") ?? hoje();
  const novas = db
    .prepare(
      `SELECT id, valor, substr(data, 1, 7) mes FROM transacoes t WHERE categoria = 'investimentos' AND tipo = 'despesa' AND data > ?
       AND NOT EXISTS (SELECT 1 FROM metas_cotas c WHERE c.origem = 'tx:' || substr(t.data, 1, 7) || ':' || t.id)`,
    )
    .all(inicio) as { id: number; valor: number; mes: string; origem?: string }[];
  // aplicação contada no chat, ainda sem o lançamento do banco: dividida agora; quando o banco trouxer, a parte passa a ser dele
  for (const a of aplicacoesPendentes())
    if (a.data > inicio && !db.prepare("SELECT 1 FROM metas_cotas WHERE origem = ?").get(`man:${a.data.slice(0, 7)}:${a.id}`))
      novas.push({ id: a.id, valor: a.valor, mes: a.data.slice(0, 7), origem: `man:${a.data.slice(0, 7)}:${a.id}` });
  if (!novas.length) return;
  const plano = [...dist.entries()].filter(([, v]) => v > 0);
  const soma = plano.reduce((s, [, v]) => s + v, 0);
  const inv = lista().find((m) => m.tipo === "investimento")!.id;
  const ins = db.prepare("INSERT OR REPLACE INTO metas_cotas (meta_id, origem, valor) VALUES (?, ?, ?)");
  const ativas = new Set(lista().map((m) => m.id));
  const pendentes = (db.prepare("SELECT id, meta_id, valor - usado falta FROM metas_destinos WHERE usado < valor - 0.005 ORDER BY id").all() as { id: number; meta_id: number; falta: number }[])
    .filter((d) => ativas.has(d.meta_id));
  const usar = db.prepare("UPDATE metas_destinos SET usado = usado + ? WHERE id = ?");
  for (const t of novas) {
    const origem = t.origem ?? `tx:${t.mes}:${t.id}`;
    // primeiro as sobras com destino escolhido (bolso fechado: "guardar na reserva"); o resto segue o plano
    const parte = new Map<number, number>();
    let resto = t.valor;
    for (const d of pendentes) {
      if (resto <= 0.005) break;
      const v = r2(Math.min(d.falta, resto));
      if (v <= 0) continue;
      parte.set(d.meta_id, r2((parte.get(d.meta_id) ?? 0) + v));
      usar.run(v, d.id);
      d.falta = r2(d.falta - v);
      resto = r2(resto - v);
    }
    if (resto > 0.005) {
      if (!soma) parte.set(inv, r2((parte.get(inv) ?? 0) + resto));
      else for (const [id, v] of plano) parte.set(id, r2((parte.get(id) ?? 0) + (resto * v) / soma));
    }
    for (const [id, v] of parte) ins.run(id, origem, v);
  }
}

/** saldo de cada meta: a parte dela no total real */
function saldos(c: Map<number, number>) {
  const ativas = new Set(lista().map((m) => m.id));
  const soma = [...c.entries()].filter(([id]) => ativas.has(id)).reduce((s, [, v]) => s + v, 0);
  const total = totalReal();
  return (id: number) => (soma > 0 ? r2((total * (c.get(id) ?? 0)) / soma) : 0);
}

/**
 * Quanto aplicar em cada meta neste mês. O valor é o "a guardar" dos envelopes (mínimo + o que sobra).
 * Reserva primeiro (o que falta ÷ meses até o prazo), depois os objetivos (idem; se não couber, todos
 * proporcionalmente), e o resto vai para investimento.
 */
function plano(saldoInicio: (id: number) => number) {
  const mes = mesAtual();
  const env = envelopesDoMes();
  const aGuardar = r2(Math.max(env?.guardar.a_guardar ?? guardarMinimo(), 0));
  const metas = lista();
  const precisa = (m: Meta) => {
    const alvo = alvoDe(m);
    if (alvo == null) return 0;
    const falta = Math.max(alvo - saldoInicio(m.id), 0);
    return r2(falta / Math.max(mesesAte(mes, m.prazo ?? somaMes(mes, 11)), 1));
  };
  const dist = new Map<number, number>();
  let resto = aGuardar;
  for (const m of metas.filter((x) => x.tipo === "reserva")) {
    const v = Math.min(precisa(m), resto);
    dist.set(m.id, r2(v));
    resto -= v;
  }
  const obj = metas.filter((x) => x.tipo === "objetivo");
  const somaObj = obj.reduce((s, m) => s + precisa(m), 0);
  const fator = somaObj > resto ? resto / somaObj : 1;
  for (const m of obj) {
    const v = precisa(m) * fator;
    dist.set(m.id, r2(v));
    resto -= v;
  }
  const inv = metas.find((x) => x.tipo === "investimento");
  if (inv) dist.set(inv.id, r2(Math.max(resto, 0)));
  return { a_guardar: aGuardar, dist, nao_cabe: fator < 1 };
}

/** Tudo o que a tela e o chat precisam: cada meta com saldo, alvo, quanto aplicar este mês e a previsão. */
export function estadoMetas() {
  garantir();
  encontrarAplicacoes();
  const mes = mesAtual();
  // saldo no começo do mês = saldo de hoje menos o que já foi aplicado este mês (o plano não muda com cada aplicação)
  const agora = saldos(cotas());
  const doMes = cotas(mes);
  const p = plano((id) => Math.max(agora(id) - (doMes.get(id) ?? 0), 0));
  // o plano do mês fica guardado (o último do mês vale): no começo do mês seguinte, avisosMetas e o fechamento
  // comparam o que foi aplicado com o que estava planejado. É a mesma conta da tela inicial (envelopes, 45 dias).
  setParam(`metas_plano_${mes}`, JSON.stringify({ a_guardar: p.a_guardar, metas: Object.fromEntries([...p.dist].filter(([, v]) => v > 0)) }));
  alocarAplicacoes(p.dist);
  const saldo = saldos(cotas());
  const aplicado = aplicadoNoMes(mes);
  const metas = lista().map((m) => {
    const alvo = alvoDe(m);
    const s = saldo(m.id);
    const porMes = p.dist.get(m.id) ?? 0;
    const falta = alvo != null ? r2(Math.max(alvo - s, 0)) : null;
    // no ritmo do plano deste mês, quando chega lá
    const previsao = falta === 0 ? "concluída" : falta != null && porMes > 0 ? nomeMes(somaMes(mes, Math.ceil(falta / porMes - 0.01) - 1)) : null;
    return {
      id: m.id,
      nome: m.nome,
      tipo: m.tipo,
      alvo,
      alvo_automatico: m.tipo === "reserva" && m.alvo == null,
      prazo: m.prazo,
      prazo_nome: m.prazo ? nomeMes(m.prazo) : null,
      saldo: s,
      falta,
      pct: alvo ? Math.min(Math.round((s / alvo) * 100), 100) : null,
      aplicar_este_mes: porMes,
      previsao,
    };
  });
  return {
    total: totalReal(),
    a_guardar_mes: p.a_guardar,
    aplicado_no_mes: aplicado,
    falta_aplicar: r2(Math.max(p.a_guardar - aplicado, 0)),
    nao_cabe_nos_prazos: p.nao_cabe,
    reserva: { meses: MESES_RESERVA, custo_mensal: custoMensal() },
    metas,
  };
}

// ---------- cadastro ----------
const prazoValido = (p: unknown) => {
  const s = String(p ?? "").trim();
  if (!s) return null;
  if (!/^\d{4}-\d{2}$/.test(s)) throw new Error("Prazo no formato AAAA-MM");
  if (s < mesAtual()) throw new Error("O prazo já passou");
  return s;
};

export function criarMeta(p: { nome?: unknown; alvo?: unknown; prazo?: unknown }) {
  garantir();
  const nome = String(p.nome ?? "").trim().slice(0, 40);
  const alvo = Number(p.alvo);
  if (!nome) throw new Error("Dê um nome para a meta");
  if (!(alvo > 0)) throw new Error("Informe o valor da meta");
  const prazo = prazoValido(p.prazo) ?? somaMes(mesAtual(), 11);
  const r = db.prepare("INSERT INTO metas (nome, tipo, alvo, prazo) VALUES (?, 'objetivo', ?, ?) RETURNING id").get(nome, r2(alvo), prazo) as { id: number };
  return { ok: true, id: Number(r.id) };
}

export function editarMeta(p: { id?: unknown; nome?: unknown; alvo?: unknown; prazo?: unknown }) {
  const m = db.prepare("SELECT id, tipo FROM metas WHERE id = ? AND ativa = 1").get(Number(p.id)) as { id: number; tipo: string } | undefined;
  if (!m) throw new Error("Meta não encontrada");
  if (p.nome != null && String(p.nome).trim()) db.prepare("UPDATE metas SET nome = ? WHERE id = ?").run(String(p.nome).trim().slice(0, 40), m.id);
  // reserva: alvo 0 ou vazio volta para o automático (3 meses de custo)
  if (p.alvo !== undefined && m.tipo !== "investimento") db.prepare("UPDATE metas SET alvo = ? WHERE id = ?").run(Number(p.alvo) > 0 ? r2(Number(p.alvo)) : m.tipo === "reserva" ? null : Number(p.alvo), m.id);
  if (p.prazo != null && m.tipo !== "investimento") db.prepare("UPDATE metas SET prazo = ? WHERE id = ?").run(prazoValido(p.prazo), m.id);
  return { ok: true };
}

/** Tira a meta; o que ela tinha guardado passa para investimentos. */
export function removerMeta(id: number) {
  const m = db.prepare("SELECT id, tipo FROM metas WHERE id = ? AND ativa = 1").get(id) as { id: number; tipo: string } | undefined;
  if (!m) return { removidas: 0 };
  if (m.tipo !== "objetivo") throw new Error("A reserva e os investimentos não podem ser removidos");
  const inv = lista().find((x) => x.tipo === "investimento")!;
  // as cotas da meta (inicial + aplicações já feitas) viram cotas do investimento
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE metas SET ativa = 0 WHERE id = ?").run(m.id);
    db.prepare(
      "INSERT INTO metas_cotas (meta_id, origem, valor) SELECT ?, origem, valor FROM metas_cotas WHERE meta_id = ? AND true ON CONFLICT(meta_id, origem) DO UPDATE SET valor = valor + excluded.valor",
    ).run(inv.id, m.id);
    db.prepare("DELETE FROM metas_cotas WHERE meta_id = ?").run(m.id);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  return { removidas: 1 };
}

export const metaPorId = (id: number) => db.prepare("SELECT id, nome, tipo, alvo, prazo FROM metas WHERE id = ? AND ativa = 1").get(id) as Meta | undefined;

/** linha curta para o fechamento e a agenda da manhã */
export function resumoMetas() {
  const e = estadoMetas();
  return e.metas
    .filter((m) => m.tipo !== "investimento")
    .map((m) => `${m.nome}: ${brl(m.saldo)}${m.alvo ? ` de ${brl(m.alvo)} (${m.pct}%)` : ""}`)
    .join(" · ");
}

// ---------- aviso do mês: meta fora do plano ----------
/**
 * Nos 5 primeiros dias do mês, uma vez: o que foi aplicado no mês anterior em cada meta contra o plano
 * daquele mês. Só avisa se alguma meta ficou abaixo de 90% do planejado; diz a nova previsão de cada uma.
 */
export function avisosMetas(): { chave: string; nivel: "atencao"; titulo: string; texto: string }[] {
  if (Number(hoje().slice(8, 10)) > 5) return [];
  const est = estadoMetas(); // também guarda o plano deste mês
  const ant = somaMes(mesAtual(), -1);
  const bruto = getParam(`metas_plano_${ant}`);
  if (!bruto) return [];
  const plan = JSON.parse(bruto) as { a_guardar: number; metas: Record<string, number> };
  const aplic = cotas(ant);
  const fora = est.metas
    .map((m) => ({ m, planejado: plan.metas[String(m.id)] ?? 0, aplicado: r2(aplic.get(m.id) ?? 0) }))
    .filter((x) => x.planejado >= 1 && x.aplicado < x.planejado * 0.9);
  if (!fora.length) return [];
  const linhas = fora.map(
    (x) => `${x.m.nome}: aplicou ${brl(x.aplicado)} de ${brl(x.planejado)}${x.m.previsao && x.m.previsao !== "concluída" ? ` · no ritmo de agora chega em ${x.m.previsao}` : ""}`,
  );
  return [
    {
      chave: `metas:${ant}`,
      nivel: "atencao",
      titulo: `Metas fora do plano em ${nomeMes(ant)}`,
      texto: `${linhas.join("; ")}. Este mês o plano é aplicar ${brl(est.a_guardar_mes)}.`,
    },
  ];
}
