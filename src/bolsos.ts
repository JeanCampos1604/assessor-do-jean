// Dinheiro com destino ("bolsos"): um valor separado para uma coisa só, com os gastos que entram nele e o que sobra.
// - previsto de gasto (aniversário R$ 100, viagem R$ 500): os gastos ligados a ele (previsto_partes);
// - entrada com destino (R$ 500 para os almoços da semana): os gastos que ela abate (reembolso_partes).
// O gasto continua na categoria dele; o bolso só diz de qual dinheiro ele saiu. Ao fechar, o app pergunta
// o destino da sobra: volta para o mês ou vai para uma meta (guardar). O app não move dinheiro: a meta
// recebe a próxima aplicação que aparecer na sincronização (metas_destinos, consumido em metas.ts).
import { db } from "./db.ts";
import { agoraLocal, brl } from "./util.ts";

db.exec(`
CREATE TABLE IF NOT EXISTS bolsos (
  ref TEXT PRIMARY KEY,            -- 'previsto:ID' ou 'entrada:ID'
  nome TEXT, ate TEXT,             -- só entrada: nome e último dia (previsto usa o dele)
  fechado_em TEXT, sobra REAL, destino TEXT, meta_id INTEGER
);
CREATE TABLE IF NOT EXISTS metas_destinos (
  id INTEGER PRIMARY KEY, meta_id INTEGER NOT NULL, valor REAL NOT NULL, usado REAL NOT NULL DEFAULT 0,
  origem TEXT NOT NULL, criado_em TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

const r2 = (v: number) => Math.round(v * 100) / 100;
const diasAte = (de: string, ate: string) => Math.round((Date.parse(ate) - Date.parse(de)) / 86_400_000);
const somaDia = (d: string, n: number) => {
  const x = new Date(`${d}T12:00:00Z`);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};
const limpo = (d: string) => d.split("|").pop()!.trim();

export interface Bolso {
  ref: string; tipo: "previsto" | "entrada"; id: number; nome: string; categoria: string | null;
  total: number; gasto: number; sobra: number; ate: string | null; qtd: number;
  dias_restantes: number | null; por_dia: number | null; acabou: boolean;
}

function montar(b: Omit<Bolso, "sobra" | "dias_restantes" | "por_dia" | "acabou">, hoje: string): Bolso {
  const sobra = r2(b.total - b.gasto);
  const dias = b.ate && b.ate >= hoje ? diasAte(hoje, b.ate) + 1 : null;
  // por dia só faz sentido em dinheiro para vários dias (os 500 da semana); previsto é de um dia (festa, viagem)
  const porDia = b.tipo === "entrada" && dias && sobra > 0 ? r2(sobra / dias) : null;
  return { ...b, gasto: r2(b.gasto), sobra, dias_restantes: dias, por_dia: porDia, acabou: !!b.ate && b.ate < hoje };
}

/** Bolsos abertos, dos que acabaram (fechar) aos que estão em uso, e o que falta transferir para as metas. */
export function listarBolsos() {
  const hoje = agoraLocal().data;
  const fechados = new Set((db.prepare("SELECT ref FROM bolsos WHERE fechado_em IS NOT NULL").all() as { ref: string }[]).map((r) => r.ref));
  const out: Bolso[] = [];
  // previstos de gasto únicos que não foram confirmados como uma conta paga (boleto): são orçamentos
  const prev = db
    .prepare(
      `SELECT p.id, p.nome, p.valor, p.data, p.categoria,
              coalesce((SELECT sum(pp.valor) FROM previsto_partes pp JOIN transacoes t ON t.id = pp.tx_id WHERE pp.previsto_id = p.id), 0) gasto,
              (SELECT count(*) FROM previsto_partes pp JOIN transacoes t ON t.id = pp.tx_id WHERE pp.previsto_id = p.id) qtd
       FROM previstos p
       WHERE p.ativo = 1 AND p.tipo = 'despesa' AND p.mensal = 0 AND p.data >= ?
         AND NOT EXISTS (SELECT 1 FROM pagos g WHERE g.ref = 'previsto:' || p.id)`,
    )
    .all(somaDia(hoje, -60)) as { id: number; nome: string; valor: number; data: string; categoria: string | null; gasto: number; qtd: number }[];
  for (const p of prev) {
    const ref = `previsto:${p.id}`;
    if (fechados.has(ref)) continue;
    out.push(montar({ ref, tipo: "previsto", id: p.id, nome: p.nome, categoria: p.categoria, total: p.valor, gasto: p.gasto, ate: p.data, qtd: p.qtd }, hoje));
  }
  // entradas com destino: abertas como bolso ou que já abatem algum gasto (últimos 60 dias)
  const ent = db
    .prepare(
      `SELECT t.id, t.descricao, t.valor, t.data, b.nome, b.ate,
              coalesce((SELECT sum(rp.valor) FROM reembolso_partes rp JOIN transacoes g ON g.id = rp.despesa_id WHERE rp.receita_id = t.id), 0) gasto,
              (SELECT count(*) FROM reembolso_partes rp JOIN transacoes g ON g.id = rp.despesa_id WHERE rp.receita_id = t.id) qtd
       FROM transacoes t LEFT JOIN bolsos b ON b.ref = 'entrada:' || t.id
       WHERE t.tipo = 'receita' AND t.data >= ?
         AND (b.ref IS NOT NULL OR EXISTS (SELECT 1 FROM reembolso_partes rp WHERE rp.receita_id = t.id))`,
    )
    .all(somaDia(hoje, -60)) as { id: number; descricao: string; valor: number; data: string; nome: string | null; ate: string | null; gasto: number; qtd: number }[];
  for (const e of ent) {
    const ref = `entrada:${e.id}`;
    if (fechados.has(ref)) continue;
    out.push(montar({ ref, tipo: "entrada", id: e.id, nome: e.nome || limpo(e.descricao), categoria: null, total: e.valor, gasto: e.gasto, ate: e.ate, qtd: e.qtd }, hoje));
  }
  // primeiro os que acabaram (pedem decisão), depois os em uso, os mais perto do fim antes
  out.sort((a, b) => Number(b.acabou) - Number(a.acabou) || (a.ate ?? "9999").localeCompare(b.ate ?? "9999"));
  return { bolsos: out, a_transferir: aTransferir() };
}

/** Sobras mandadas para uma meta que ainda não apareceram como aplicação. */
export function aTransferir() {
  return db
    .prepare(
      `SELECT d.id, d.meta_id, m.nome meta, round(d.valor - d.usado, 2) falta, d.origem FROM metas_destinos d
       JOIN metas m ON m.id = d.meta_id AND m.ativa = 1 WHERE d.usado < d.valor - 0.005 ORDER BY d.id`,
    )
    .all() as { id: number; meta_id: number; meta: string; falta: number; origem: string }[];
}

const bolsoPorRef = (ref: string) => listarBolsos().bolsos.find((b) => b.ref === ref);

/** Transforma uma entrada num bolso (com nome e último dia), mesmo antes de abater qualquer gasto. */
export function abrirBolso(p: { receita?: unknown; nome?: unknown; ate?: unknown }) {
  const t = db.prepare("SELECT id, tipo, descricao FROM transacoes WHERE id = ?").get(Number(p.receita)) as { id: number; tipo: string; descricao: string } | undefined;
  if (!t || t.tipo !== "receita") throw new Error("Escolha uma entrada");
  const nome = String(p.nome ?? "").trim().slice(0, 60) || null;
  const ate = p.ate ? String(p.ate) : null;
  if (ate && !/^\d{4}-\d{2}-\d{2}$/.test(ate)) throw new Error("Data inválida");
  db.prepare(
    `INSERT INTO bolsos (ref, nome, ate) VALUES (?, ?, ?)
     ON CONFLICT(ref) DO UPDATE SET nome = coalesce(excluded.nome, nome), ate = coalesce(excluded.ate, ate), fechado_em = NULL, sobra = NULL, destino = NULL, meta_id = NULL`,
  ).run(`entrada:${t.id}`, nome, ate);
  return { ok: true, bolso: bolsoPorRef(`entrada:${t.id}`) };
}

/**
 * Fecha o bolso e dá destino à sobra: 'mes' (volta para o mês) ou o id de uma meta (guardar).
 * Previsto fechado deixa de reservar o que faltava; os gastos ligados continuam nas categorias deles.
 */
export function fecharBolso(p: { ref?: unknown; destino?: unknown }) {
  const ref = String(p.ref ?? "");
  const b = bolsoPorRef(ref);
  if (!b) throw new Error("Esse bolso não está aberto");
  const sobra = Math.max(b.sobra, 0);
  let metaId: number | null = null;
  let meta: string | null = null;
  if (p.destino !== "mes") {
    const m = db.prepare("SELECT id, nome FROM metas WHERE id = ? AND ativa = 1").get(Number(p.destino)) as { id: number; nome: string } | undefined;
    if (!m) throw new Error("Escolha uma meta ou 'devolver para o mês'");
    metaId = m.id;
    meta = m.nome;
  }
  db.exec("BEGIN");
  try {
    db.prepare(
      `INSERT INTO bolsos (ref, fechado_em, sobra, destino, meta_id) VALUES (?, datetime('now'), ?, ?, ?)
       ON CONFLICT(ref) DO UPDATE SET fechado_em = excluded.fechado_em, sobra = excluded.sobra, destino = excluded.destino, meta_id = excluded.meta_id`,
    ).run(ref, sobra, metaId ? "meta" : "mes", metaId);
    if (b.tipo === "previsto") db.prepare("UPDATE previstos SET ativo = 0 WHERE id = ?").run(b.id);
    if (metaId && sobra > 0.005) db.prepare("INSERT INTO metas_destinos (meta_id, valor, origem) VALUES (?, ?, ?)").run(metaId, r2(sobra), ref);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  return {
    ok: true,
    nome: b.nome,
    gasto: b.gasto,
    sobra: r2(sobra),
    passou: r2(Math.max(-b.sobra, 0)),
    destino: metaId ? `guardar em ${meta}` : "devolvido para o mês",
    lembrete: metaId && sobra > 0.005 ? `Transfira ${brl(sobra)} para a caixinha/investimento: quando aparecer, vai para ${meta}.` : null,
  };
}

/** Desfaz o fechamento (fechou o errado): o bolso volta a aparecer e a sobra sai da meta, se ainda não foi transferida. */
export function reabrirBolso(p: { ref?: unknown }) {
  const ref = String(p.ref ?? "");
  const b = db.prepare("SELECT ref FROM bolsos WHERE ref = ? AND fechado_em IS NOT NULL").get(ref);
  if (!b) throw new Error("Esse bolso não está fechado");
  db.prepare("UPDATE bolsos SET fechado_em = NULL, sobra = NULL, destino = NULL, meta_id = NULL WHERE ref = ?").run(ref);
  const m = /^previsto:(\d+)$/.exec(ref);
  if (m) db.prepare("UPDATE previstos SET ativo = 1 WHERE id = ?").run(Number(m[1]));
  db.prepare("DELETE FROM metas_destinos WHERE origem = ? AND usado = 0").run(ref);
  return { ok: true };
}

/** "Já transferi por outro caminho" / desisti: tira o pendente da lista de transferências. */
export function cancelarTransferencia(p: { id?: unknown }) {
  return { removidos: Number(db.prepare("UPDATE metas_destinos SET valor = usado WHERE id = ?").run(Number(p.id)).changes) };
}

/** Aviso do dia: bolso que acabou e ainda não teve destino (uma vez por bolso). */
export function avisosBolsos() {
  return listarBolsos()
    .bolsos.filter((b) => b.acabou)
    .map((b) => ({
      chave: `bolso:${b.ref}:fim`,
      nivel: "atencao" as const,
      titulo: `${b.nome}: ${b.sobra >= 0 ? `sobraram ${brl(b.sobra)}` : `passou ${brl(-b.sobra)}`}`,
      texto: `Gastou ${brl(b.gasto)} de ${brl(b.total)}. ${b.sobra > 0 ? "Guardar a sobra numa meta ou devolver para o mês? É só responder." : "Posso fechar?"}`,
    }));
}
