// Ligações feitas à mão entre lançamentos:
// - gasto que vai ser reembolsado (paguei por alguém, a empresa devolve): só a sua parte conta no mês,
//   e a entrada que devolve o dinheiro não conta como renda;
// - gasto que faz parte de um previsto (ingresso pago hoje de um passeio previsto para o dia 12):
//   o previsto fica só com o que falta, então o gasto não conta duas vezes.
import { db, chaveDescricao } from "./db.ts";
import { previstosDoMes, somaMes } from "./caixa.ts";
import { agoraLocal } from "./util.ts";

const r2 = (v: number) => Math.round(v * 100) / 100;
interface Tx { id: number; tipo: string; valor: number; descricao: string; categoria: string; data: string; reembolso: number | null; reembolso_de: number | null }
const tx = (id: unknown) =>
  db.prepare("SELECT id, tipo, valor, descricao, categoria, data, reembolso, reembolso_de FROM transacoes WHERE id = ?").get(Number(id)) as Tx | undefined;

// ---------- reembolso e encontro de contas ----------
// reembolso_partes guarda quanto de cada entrada abate cada gasto. Do lado do gasto, `reembolso` é quanto volta
// (marcado à mão ou coberto por partes); do lado da entrada, `reembolso_de` não nulo diz "isto é reembolso,
// não é renda" e aponta para o primeiro gasto que ela cobre (mantido por marcarEntrada).

/** Quanto desta entrada já abateu gastos / quanto deste gasto já foi coberto por entradas. */
const usadoDaEntrada = (id: number) =>
  (db.prepare("SELECT coalesce(sum(rp.valor), 0) v FROM reembolso_partes rp JOIN transacoes g ON g.id = rp.despesa_id WHERE rp.receita_id = ?").get(id) as { v: number }).v;
const cobertoDoGasto = (id: number) =>
  (db.prepare("SELECT coalesce(sum(rp.valor), 0) v FROM reembolso_partes rp JOIN transacoes e ON e.id = rp.receita_id WHERE rp.despesa_id = ?").get(id) as { v: number }).v;

/** Entrada com alguma parte vira reembolso (não conta como renda); sem partes, volta a ser entrada comum. */
function marcarEntrada(receita: number) {
  const primeiro = db.prepare("SELECT min(despesa_id) d FROM reembolso_partes WHERE receita_id = ?").get(receita) as { d: number | null };
  db.prepare("UPDATE transacoes SET reembolso_de = ? WHERE id = ?").run(primeiro.d, receita);
}

/** Marca (ou desmarca, com valor 0) quanto de um gasto vai voltar. Sem valor: tudo. */
export function marcarReembolso(p: { id?: unknown; valor?: unknown; quem?: unknown }) {
  const t = tx(p.id);
  if (!t || t.tipo !== "despesa") throw new Error("Só gasto pode ser reembolsado");
  const v = p.valor == null || p.valor === "" ? t.valor : Number(p.valor);
  if (!Number.isFinite(v) || v < 0) throw new Error("Valor inválido");
  if (v > t.valor + 0.005) throw new Error(`O reembolso não pode passar do gasto (${t.valor.toFixed(2).replace(".", ",")})`);
  if (v === 0) {
    const entradas = db.prepare("SELECT receita_id FROM reembolso_partes WHERE despesa_id = ?").all(t.id) as { receita_id: number }[];
    db.prepare("DELETE FROM reembolso_partes WHERE despesa_id = ?").run(t.id);
    db.prepare("UPDATE transacoes SET reembolso = NULL, reembolso_quem = NULL WHERE id = ?").run(t.id);
    for (const e of entradas) marcarEntrada(e.receita_id);
    return { ok: true, reembolso: 0 };
  }
  const coberto = cobertoDoGasto(t.id);
  if (v < coberto - 0.005) throw new Error(`Já voltaram ${coberto.toFixed(2).replace(".", ",")} desse gasto; desfaça no encontro de contas antes de baixar`);
  db.prepare("UPDATE transacoes SET reembolso = ? WHERE id = ?").run(r2(v), t.id);
  const quem = String(p.quem ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
  if (quem) db.prepare("UPDATE transacoes SET reembolso_quem = ? WHERE id = ?").run(quem, t.id);
  return { ok: true, reembolso: r2(v), quem: quem || null };
}

/**
 * Encontro de contas: usa `valor` da entrada para abater o gasto (padrão: o que dá, o menor entre
 * o que sobra da entrada e o que falta no gasto). Chamar de novo para o mesmo par troca o valor.
 */
export function abater(p: { receita?: unknown; despesa?: unknown; valor?: unknown }) {
  const e = tx(p.receita);
  const g = tx(p.despesa);
  if (!e || e.tipo !== "receita") throw new Error("Escolha a entrada que devolveu o dinheiro");
  if (!g || g.tipo !== "despesa") throw new Error("Escolha o gasto que ela cobre");
  const atual = (db.prepare("SELECT valor FROM reembolso_partes WHERE receita_id = ? AND despesa_id = ?").get(e.id, g.id) as { valor: number } | undefined)?.valor ?? 0;
  const sobra = r2(e.valor - usadoDaEntrada(e.id) + atual);
  const falta = r2(g.valor - cobertoDoGasto(g.id) + atual);
  const max = Math.min(sobra, falta);
  const v = p.valor == null || p.valor === "" ? max : r2(Number(p.valor));
  if (!Number.isFinite(v) || v <= 0) throw new Error(sobra <= 0 ? "Essa entrada já foi toda usada" : falta <= 0 ? "Esse gasto já está todo coberto" : "Valor inválido");
  if (v > sobra + 0.005) throw new Error(`Só sobram ${sobra.toFixed(2).replace(".", ",")} dessa entrada`);
  if (v > falta + 0.005) throw new Error(`Só faltam ${falta.toFixed(2).replace(".", ",")} desse gasto`);
  // `reembolso` do gasto fica como o usuário marcou; o que está coberto aqui é somado na hora (planejamento, painel)
  db.prepare("INSERT OR REPLACE INTO reembolso_partes (receita_id, despesa_id, valor) VALUES (?, ?, ?)").run(e.id, g.id, v);
  marcarEntrada(e.id);
  return { ok: true, valor: v, sobra_da_entrada: r2(e.valor - usadoDaEntrada(e.id)) };
}

/** Tira um gasto do encontro com a entrada. Se ele estava marcado para reembolso, continua esperando a devolução. */
export function desfazerAbate(p: { receita?: unknown; despesa?: unknown }) {
  const n = Number(db.prepare("DELETE FROM reembolso_partes WHERE receita_id = ? AND despesa_id = ?").run(Number(p.receita), Number(p.despesa)).changes);
  marcarEntrada(Number(p.receita));
  return { ok: true, desfeitos: n };
}

/** Compatível com o chat e o painel antigos: liga a entrada ao gasto com o valor que der. */
export function ligarReembolso(p: { receita?: unknown; despesa?: unknown }) {
  return abater({ receita: p.receita, despesa: p.despesa });
}

/** "Não é reembolso": a entrada deixa de abater qualquer gasto e volta a ser entrada comum. */
export function desligarReembolso(id: unknown) {
  const gastos = db.prepare("SELECT despesa_id FROM reembolso_partes WHERE receita_id = ?").all(Number(id)) as { despesa_id: number }[];
  for (const g of gastos) desfazerAbate({ receita: id, despesa: g.despesa_id });
  db.prepare("UPDATE transacoes SET reembolso_de = NULL WHERE id = ?").run(Number(id));
  return { desligados: gastos.length };
}

/** Gastos marcados para reembolso que ainda não voltaram por inteiro: `reembolso` é o que ainda falta voltar. */
export function reembolsosPendentes() {
  return (
    db
      .prepare(
        `SELECT g.id, g.descricao, g.valor, g.reembolso marcado, g.data, g.conta, g.categoria, g.reembolso_quem quem,
                coalesce((SELECT sum(rp.valor) FROM reembolso_partes rp JOIN transacoes e ON e.id = rp.receita_id WHERE rp.despesa_id = g.id), 0) voltou
         FROM transacoes g WHERE g.tipo = 'despesa' AND g.reembolso > 0 ORDER BY g.data`,
      )
      .all() as { id: number; descricao: string; valor: number; marcado: number; voltou: number; data: string; conta: string | null; categoria: string; quem: string | null }[]
  )
    .filter((g) => g.marcado - g.voltou > 0.005)
    .map(({ marcado, voltou, ...g }) => ({ ...g, reembolso: r2(marcado - voltou), ja_voltou: r2(voltou) }));
}

/** Entradas que podem ser o reembolso de um gasto: depois do gasto, até 90 dias, com sobra que caiba. */
export function candidatosReembolso(despesa: number) {
  const g = tx(despesa);
  if (!g) return [];
  const alvo = r2((g.reembolso ?? g.valor) - cobertoDoGasto(g.id));
  return (
    db
      .prepare(
        `SELECT t.id, t.descricao, t.valor, t.data, t.conta,
                t.valor - coalesce((SELECT sum(rp.valor) FROM reembolso_partes rp WHERE rp.receita_id = t.id), 0) sobra
         FROM transacoes t WHERE t.tipo = 'receita' AND t.data BETWEEN date(?, '-30 day') AND date(?, '+90 day')`,
      )
      .all(g.data, g.data) as { id: number; descricao: string; valor: number; data: string; conta: string | null; sobra: number }[]
  )
    .filter((c) => c.sobra >= alvo * 0.5 - 0.005 && c.sobra > 0.005)
    .sort((a, b) => Math.abs(a.sobra - alvo) - Math.abs(b.sobra - alvo) || a.data.localeCompare(b.data))
    .slice(0, 5)
    .map((c) => ({ ...c, sobra: r2(c.sobra) }));
}

/** Depois de sincronizar: entrada nova (sem parte nenhuma) com o valor exato de um reembolso pendente vira o reembolso dele. */
export function encontrarReembolsos() {
  let n = 0;
  for (const g of reembolsosPendentes()) {
    const e = candidatosReembolso(g.id).find((c) => Math.abs(c.valor - g.reembolso) < 0.005 && Math.abs(c.sobra - c.valor) < 0.005 && c.data >= g.data);
    if (!e) continue;
    abater({ receita: e.id, despesa: g.id, valor: g.reembolso });
    n++;
  }
  return n;
}

// ---------- reembolsos: a receber, chegou e pode ser, recebidos ----------
// palavras de um nome para comparar com a descrição do Pix ("Paulo Vinicius" x "Transferência recebida|PAULO VINICIUS GRANEIRO")
const palavras = (s: string) => chaveDescricao(s).split(" ").filter((w) => w.length >= 3 && !["pix", "transferencia", "recebida", "enviada", "pelo", "para"].includes(w));

/**
 * Esta entrada pode ser o reembolso de quais gastos que estão esperando? Pelo nome de quem deve (marcado no gasto)
 * ou pelo valor: um gasto com o valor exato, ou os gastos da mesma pessoa que somam o valor.
 * Só sugere: quem liga é o usuário (um toque no painel ou "sim" no WhatsApp).
 */
export function sugerirReembolso(entrada: unknown) {
  const e = tx(entrada);
  if (!e || e.tipo !== "receita" || e.reembolso_de != null || usadoDaEntrada(e.id) > 0.005) return null;
  if (db.prepare("SELECT 1 FROM push_enviados WHERE chave = ?").get(`reemb-nao:${e.id}`)) return null;
  const pend = reembolsosPendentes().filter((g) => g.data <= e.data && g.data >= somaDia(e.data, -120));
  if (!pend.length) return null;
  const doPix = new Set(palavras(e.descricao.split("|").pop() ?? ""));
  const daPessoa = pend.filter((g) => g.quem && palavras(g.quem).some((w) => doPix.has(w)));
  const perto = (a: number, b: number) => Math.abs(a - b) < 0.015;
  const soma = (l: typeof pend) => r2(l.reduce((s, g) => s + g.reembolso, 0));
  let gastos: typeof pend = [];
  if (daPessoa.length && soma(daPessoa) <= e.valor + 0.015) gastos = daPessoa; // a pessoa devolveu tudo (ou mais)
  else if (daPessoa.length) gastos = daPessoa.filter((g) => perto(g.reembolso, e.valor)).slice(0, 1);
  // só pelo valor: gasto sem "de quem" (se tem dono e o Pix é de outra pessoa, não é dele)
  if (!gastos.length) gastos = pend.filter((g) => !g.quem && perto(g.reembolso, e.valor)).slice(0, 1);
  if (!gastos.length) return null;
  return {
    entrada: { id: e.id, data: e.data, descricao: e.descricao, valor: e.valor },
    gastos: gastos.map((g) => ({ id: g.id, descricao: g.descricao, data: g.data, quem: g.quem, falta: g.reembolso })),
    total: soma(gastos),
  };
}

/** "É isso": a entrada paga esses gastos (o que falta de cada um, até acabar a entrada). */
export function confirmarReembolso(p: { entrada?: unknown; gastos?: unknown }) {
  const ids = (Array.isArray(p.gastos) ? p.gastos : [p.gastos]).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (!ids.length) throw new Error("Diga quais gastos essa entrada paga");
  const feitos = [];
  // gasto marcado: usa só o que falta voltar (marcou 30 de um almoço de 120: liga 30, não 120)
  const falta = new Map(reembolsosPendentes().map((g) => [g.id, g.reembolso]));
  for (const id of ids) {
    try {
      const e = tx(p.entrada);
      const sobra = e ? r2(e.valor - usadoDaEntrada(e.id)) : 0;
      const f = falta.get(id);
      feitos.push({ id, ...abater({ receita: p.entrada, despesa: id, valor: f != null ? Math.min(f, sobra) : undefined }) });
    } catch (err) {
      if (!feitos.length) throw err;
    }
  }
  return { ok: true, ligados: feitos.length, sobra_da_entrada: feitos.at(-1)?.sobra_da_entrada ?? null };
}

/** "Não é reembolso": para de sugerir esta entrada. */
export function naoEhReembolso(entrada: unknown) {
  db.prepare("INSERT OR IGNORE INTO push_enviados (chave) VALUES (?)").run(`reemb-nao:${Number(entrada)}`);
  return { ok: true };
}

/** A tela de Reembolsos: quanto te devem, o que chegou e pode ser reembolso, e o que já voltou (90 dias). */
export function resumoReembolsos() {
  const { data: hoje } = agoraLocal();
  const aReceber = reembolsosPendentes().map((g) => ({ ...g, dias: Math.max(0, Math.round((Date.parse(hoje) - Date.parse(g.data)) / 86_400_000)) }));
  const recentes = db
    .prepare(
      `SELECT t.id FROM transacoes t WHERE t.tipo = 'receita' AND t.reembolso_de IS NULL AND t.data >= ?
         AND t.categoria NOT IN ('salário', 'investimentos', 'pagamento de fatura') ORDER BY t.data DESC LIMIT 60`,
    )
    .all(somaDia(hoje, -45)) as { id: number }[];
  const chegou = aReceber.length ? recentes.map((r) => sugerirReembolso(r.id)).filter((s) => s != null) : [];
  const entradas = db
    .prepare(
      `SELECT DISTINCT e.id, e.data, e.descricao, e.valor FROM reembolso_partes rp JOIN transacoes e ON e.id = rp.receita_id
       WHERE e.data >= ? ORDER BY e.data DESC, e.id DESC`,
    )
    .all(somaDia(hoje, -90)) as { id: number; data: string; descricao: string; valor: number }[];
  const recebidos = entradas.map((e) => {
    const gastos = db
      .prepare("SELECT g.id, g.descricao, g.data, rp.valor FROM reembolso_partes rp JOIN transacoes g ON g.id = rp.despesa_id WHERE rp.receita_id = ? ORDER BY g.data")
      .all(e.id) as { id: number; descricao: string; data: string; valor: number }[];
    const usado = r2(gastos.reduce((s, g) => s + g.valor, 0));
    return { ...e, gastos, usado, sobra: r2(e.valor - usado) };
  });
  return { a_receber: aReceber, total_a_receber: r2(aReceber.reduce((s, g) => s + g.reembolso, 0)), chegou, recebidos };
}

// ---------- tela do encontro de contas ----------
/** Entradas para escolher no encontro (últimos 60 dias): as que já abatem algo e as outras, com quanto sobra. */
export function entradasParaEncontro() {
  const desde = somaDia(agoraLocal().data, -60);
  return (
    db
      .prepare(
        `SELECT t.id, t.data, t.descricao, t.valor, t.categoria, t.conta,
                coalesce((SELECT sum(rp.valor) FROM reembolso_partes rp JOIN transacoes g ON g.id = rp.despesa_id WHERE rp.receita_id = t.id), 0) usado,
                (SELECT count(*) FROM reembolso_partes rp WHERE rp.receita_id = t.id) qtd
         FROM transacoes t
         WHERE t.tipo = 'receita' AND t.data >= ? AND t.categoria NOT IN ('salário', 'investimentos', 'pagamento de fatura')
         ORDER BY t.data DESC, t.id DESC LIMIT 80`,
      )
      .all(desde) as { id: number; data: string; descricao: string; valor: number; categoria: string; conta: string | null; usado: number; qtd: number }[]
  ).map((e) => ({ ...e, usado: r2(e.usado), sobra: r2(e.valor - e.usado) }));
}

/** Uma entrada aberta: o que ela já abateu, quanto sobra e os gastos que ela pode cobrir. */
export function encontroDeContas(receita: unknown) {
  const e = tx(receita);
  if (!e || e.tipo !== "receita") throw new Error("Escolha uma entrada");
  const abatidos = db
    .prepare(
      `SELECT g.id, g.data, g.descricao, g.categoria, g.valor, rp.valor abatido FROM reembolso_partes rp
       JOIN transacoes g ON g.id = rp.despesa_id WHERE rp.receita_id = ? ORDER BY g.data, g.id`,
    )
    .all(e.id) as { id: number; data: string; descricao: string; categoria: string; valor: number; abatido: number }[];
  const usado = r2(abatidos.reduce((s, a) => s + a.abatido, 0));
  // gastos de 30 dias antes até 30 depois da entrada (adiantamento: os gastos vêm depois), ainda não cobertos;
  // nada com data futura (parcela que ainda vai cair no cartão não é gasto da semana)
  const fora = (db.prepare("SELECT nome FROM categorias WHERE grupo <> 'despesa'").all() as { nome: string }[]).map((c) => c.nome);
  const ja = new Set(abatidos.map((a) => a.id));
  const candidatos = (
    db
      .prepare(
        `SELECT g.id, g.data, g.descricao, g.categoria, g.valor, g.reembolso,
                g.valor - coalesce((SELECT sum(rp.valor) FROM reembolso_partes rp JOIN transacoes x ON x.id = rp.receita_id WHERE rp.despesa_id = g.id), 0) livre
         FROM transacoes g WHERE g.tipo = 'despesa' AND g.data BETWEEN date(?, '-30 day') AND min(date(?, '+30 day'), ?)
         ORDER BY g.data DESC, g.id DESC`,
      )
      .all(e.data, e.data, agoraLocal().data) as { id: number; data: string; descricao: string; categoria: string; valor: number; reembolso: number | null; livre: number }[]
  )
    .filter((g) => !ja.has(g.id) && g.livre > 0.005 && !fora.includes(g.categoria))
    .map((g) => ({ ...g, livre: r2(g.livre), marcado: (g.reembolso ?? 0) > 0 }));
  return {
    entrada: { id: e.id, data: e.data, descricao: e.descricao, valor: e.valor, usado, sobra: r2(e.valor - usado) },
    abatidos,
    candidatos: candidatos.slice(0, 120),
  };
}

const somaDia = (d: string, n: number) => {
  const x = new Date(`${d}T12:00:00Z`);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};

/**
 * Um lançamento foi trocado por outro (notificação ou print que chegou do banco, pendente que virou efetivado):
 * leva junto o que estava ligado a ele (parte de previsto e reembolso), para nada ficar apontando para um id apagado.
 */
export function moverLigacoes(de: number, para: number) {
  if (de === para) return;
  db.prepare("UPDATE OR IGNORE previsto_partes SET tx_id = ? WHERE tx_id = ?").run(para, de);
  db.prepare("DELETE FROM previsto_partes WHERE tx_id = ?").run(de);
  db.prepare("UPDATE OR IGNORE reembolso_partes SET despesa_id = ? WHERE despesa_id = ?").run(para, de);
  db.prepare("UPDATE OR IGNORE reembolso_partes SET receita_id = ? WHERE receita_id = ?").run(para, de);
  db.prepare("DELETE FROM reembolso_partes WHERE despesa_id = ? OR receita_id = ?").run(de, de);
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

/**
 * Um previsto por dentro: o que já foi ligado a ele (gasto a gasto), quanto falta e os gastos daquela época
 * que ainda não estão em previsto nenhum e podem ser dele (só sugestão: quem decide é o usuário).
 */
export function gastosDoPrevisto(p: { previsto?: unknown; mes?: unknown }) {
  const prev = db.prepare("SELECT id, nome, valor, data, mensal, categoria FROM previstos WHERE id = ?").get(Number(p.previsto)) as
    | { id: number; nome: string; valor: number; data: string; mensal: number; categoria: string | null }
    | undefined;
  if (!prev) throw new Error("Previsto não encontrado (veja o id em listar_previstos)");
  const mes = p.mes ? String(p.mes) : prev.data.slice(0, 7);
  const data = prev.mensal ? `${mes}-${prev.data.slice(8, 10)}` : prev.data;
  const ligados = db
    .prepare(
      `SELECT t.id, t.data, t.descricao, t.valor valor_do_gasto, pp.valor valor_no_previsto, t.categoria FROM previsto_partes pp
       JOIN transacoes t ON t.id = pp.tx_id WHERE pp.previsto_id = ? AND pp.mes = ? ORDER BY t.data, t.id`,
    )
    .all(prev.id, mes) as { id: number; data: string; descricao: string; valor_do_gasto: number; valor_no_previsto: number; categoria: string }[];
  const gasto = r2(ligados.reduce((s, l) => s + l.valor_no_previsto, 0));
  const fora = (db.prepare("SELECT nome FROM categorias WHERE grupo <> 'despesa'").all() as { nome: string }[]).map((c) => c.nome);
  // a época do previsto: 3 dias antes até 1 dia depois (festa, viagem curta); compras antecipadas o usuário liga à mão
  const hoje = agoraLocal().data;
  const ate = [somaDia(data, 1), hoje].sort()[0];
  const candidatos = (
    db
      .prepare(
        `SELECT id, data, descricao, valor, categoria FROM transacoes
         WHERE tipo = 'despesa' AND data BETWEEN ? AND ? AND id NOT IN (SELECT tx_id FROM previsto_partes)
           AND coalesce(reembolso, 0) < valor ORDER BY data, id`,
      )
      .all(somaDia(data, -3), ate) as { id: number; data: string; descricao: string; valor: number; categoria: string }[]
  ).filter((c) => !fora.includes(c.categoria));
  return {
    previsto: { id: prev.id, nome: prev.nome, data, mes, valor_previsto: prev.valor, gasto_ligado: gasto, falta: r2(Math.max(prev.valor - gasto, 0)), passou_do_previsto: r2(Math.max(gasto - prev.valor, 0)) },
    ligados,
    candidatos: candidatos.slice(0, 20),
    candidatos_omitidos: Math.max(candidatos.length - 20, 0),
  };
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
