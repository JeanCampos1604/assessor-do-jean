// Visão de caixa: quando o dinheiro realmente sai. Compra no cartão entra no vencimento da fatura,
// não no dia da compra. Também gera os avisos mostrados ao abrir o app.
import { db, chaveDescricao, dadosDesde, getParam, cenarioRenda, salarioProjetado, salarioSemHE, soFechaComHE } from "./db.ts";
import { categoriaExiste, categoriasFora, PENDENTE } from "./categorias.ts";
import { pagaPeloNome, quantoPossoGastar, rendaMedia } from "./planejamento.ts";
import { parcelamentos } from "./parcelas.ts";
import { agoraLocal, brl, somaDias } from "./util.ts";

// ---------- datas ----------
const mesDe = (data: string) => data.slice(0, 7);
export function somaMes(mes: string, n: number): string {
  const [a, m] = mes.split("-").map(Number);
  return new Date(Date.UTC(a, m - 1 + n, 1)).toISOString().slice(0, 7);
}
function dataNoMes(mes: string, dia: number): string {
  const [a, m] = mes.split("-").map(Number);
  const ultimo = new Date(Date.UTC(a, m, 0)).getUTCDate();
  return `${mes}-${String(Math.min(Math.max(dia, 1), ultimo)).padStart(2, "0")}`;
}
const diasAte = (de: string, ate: string) => Math.round((Date.parse(ate) - Date.parse(de)) / 86_400_000);
const dm = (data: string) => `${data.slice(8, 10)}/${data.slice(5, 7)}`;
/** O último dia útil (seg a sex) antes da data: a véspera de uma conta que vence no sábado é a sexta. */
const diaUtilAntes = (data: string) => {
  const d = new Date(`${data}T12:00:00Z`);
  do d.setUTCDate(d.getUTCDate() - 1);
  while ([0, 6].includes(d.getUTCDay()));
  return d.toISOString().slice(0, 10);
};
const soma = (xs: number[]) => Math.round(xs.reduce((s, v) => s + v, 0) * 100) / 100;

// ---------- o que entrou de verdade ----------
export interface Recebida { id: number; data: string; descricao: string; valor: number; conta: string | null; deFora?: boolean }
const semAcento = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
const remetente = (d: string) => semAcento(d.split("|").pop()!.replace(/^(pix|ted|transfer[eê]ncia)\s+(recebid[oa]|enviad[oa])(\s+pelo pix)?\s*-?\s*/i, "")).replace(/\s+/g, " ").trim().slice(0, 14);

/**
 * Salário e renda extra do mês, mais o que veio de uma conta sua que não está conectada (ex.: Mercado Livre).
 * Transferência entre contas conectadas tem a saída no outro banco no mesmo valor, e não conta.
 */
export function entradasReais(mes: string): Recebida[] {
  const doMes = db
    .prepare(
      `SELECT id, data, descricao, valor, conta, conta_id, categoria FROM transacoes
       WHERE tipo = 'receita' AND data LIKE ? AND reembolso_de IS NULL AND (categoria IN (SELECT nome FROM categorias WHERE grupo = 'receita') OR categoria = 'transferências')
       ORDER BY data, valor DESC`,
    )
    .all(`${mes}-%`) as unknown as (Recebida & { conta_id: string | null; categoria: string })[];
  const saida = db.prepare(
    "SELECT 1 FROM transacoes WHERE tipo = 'despesa' AND abs(valor - ?) < 0.005 AND data BETWEEN ? AND ? AND coalesce(conta_id, '') <> ? LIMIT 1",
  );
  const temPar = (t: { valor: number; data: string; conta_id: string | null }) => !!saida.get(t.valor, somaDias(t.data, -2), somaDias(t.data, 2), t.conta_id ?? "");
  const pares = doMes.filter((t) => t.categoria === "transferências" && temPar(t));
  // o próprio nome aparece nas transferências que têm par (dos últimos meses): é assim que se reconhece "de outra conta sua"
  const recentes = db
    .prepare("SELECT descricao, valor, data, conta_id FROM transacoes WHERE tipo = 'receita' AND categoria = 'transferências' AND valor >= 50 AND data BETWEEN ? AND ?")
    .all(`${somaMes(mes, -3)}-01`, `${mes}-31`) as { descricao: string; valor: number; data: string; conta_id: string | null }[];
  const meu = new Set(recentes.filter(temPar).map((t) => remetente(t.descricao)));
  const r: Recebida[] = [];
  for (const t of doMes) {
    const deFora = t.categoria === "transferências";
    if (deFora && (t.valor < 50 || pares.includes(t) || !meu.has(remetente(t.descricao)))) continue;
    r.push({ id: t.id, data: t.data, descricao: t.descricao, valor: t.valor, conta: t.conta, ...(deFora ? { deFora: true } : {}) });
  }
  return r;
}

const pagoManual = (ref: string, mes: string) => !!db.prepare("SELECT 1 FROM pagos WHERE ref = ? AND mes = ?").get(ref, mes);

// ---------- cartões ----------
interface Cartao {
  id: string; nome: string; vencimento: number; fechamento: number; estimado: boolean;
  limite: number | null; disponivel: number | null; usado: number | null;
}

function base(): Cartao[] {
  const linhas = db
    .prepare(
      `SELECT c.id, c.nome, c.saldo, c.limite, c.disponivel, k.venc_banco, k.limite_banco, k.venc, k.fecha
       FROM contas c LEFT JOIN cartoes k ON k.conta_id = c.id WHERE c.tipo = 'CREDIT' ORDER BY c.nome`,
    )
    .all() as any[];
  return linhas.map((l) => {
    // sem informação do banco, usa o dia do último pagamento da fatura
    const ultimo = db
      .prepare("SELECT data FROM transacoes WHERE conta_id = ? AND tipo = 'receita' AND lower(descricao) LIKE 'pagamento%' ORDER BY data DESC LIMIT 1")
      .get(l.id) as { data: string } | undefined;
    const vencimento = l.venc ?? l.venc_banco ?? (ultimo ? Number(ultimo.data.slice(8, 10)) : 10);
    // o banco não informa o fechamento: o costume é uns 7 dias antes do vencimento
    const fechamento = l.fecha ?? ((vencimento - 7 + 29) % 30) + 1;
    return {
      id: l.id, nome: l.nome, vencimento, fechamento, estimado: l.fecha == null,
      limite: l.limite_banco ?? l.limite, disponivel: l.disponivel, usado: l.saldo,
    };
  });
}

const dataFechamento = (c: Cartao, mesFatura: string) =>
  dataNoMes(c.fechamento < c.vencimento ? mesFatura : somaMes(mesFatura, -1), c.fechamento);

/** Mês da fatura em que cai uma compra feita nesta data. */
function faturaDaCompra(c: Cartao, data: string): string {
  let mes = mesDe(data);
  while (dataFechamento(c, mes) <= data) mes = somaMes(mes, 1);
  return mes;
}

export function salvarCartao(p: { id?: string; vencimento?: unknown; fechamento?: unknown }) {
  const dia = (v: unknown) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > 31) throw new Error("Informe um dia entre 1 e 31");
    return n;
  };
  if (!db.prepare("SELECT 1 FROM contas WHERE id = ? AND tipo = 'CREDIT'").get(String(p.id))) throw new Error("Cartão não encontrado");
  db.prepare(
    `INSERT INTO cartoes (conta_id, venc, fecha) VALUES (?, ?, ?)
     ON CONFLICT(conta_id) DO UPDATE SET venc = excluded.venc, fecha = excluded.fecha`,
  ).run(String(p.id), dia(p.vencimento), dia(p.fechamento));
  return { ok: true };
}

// ---------- despesas fixas e previstos ----------
interface Fixa {
  id: number; nome: string; valor: number; categoria: string; dia: number | null; chave: string | null;
  dia_desconto: number | null; valor_cheio: number | null; ate: string | null;
}
const fixasAtivas = () =>
  db.prepare("SELECT id, nome, valor, categoria, dia, chave, dia_desconto, valor_cheio, ate FROM despesas_fixas WHERE ativa = 1").all() as unknown as Fixa[];

/** A descrição do cartão às vezes vem com prefixo da maquininha ("Ifd*Ifood Club"): a chave da fixa pode estar no meio. */
const contemChave = (desc: string, chave: string) => desc === chave || ` ${desc} `.includes(` ${chave} `);

/** Fixas cobradas no cartão (assinaturas): chave da fixa -> id do cartão onde apareceu por último. */
function fixasNoCartao(cartoes: Cartao[], hoje: string): Map<number, string> {
  const out = new Map<number, string>();
  if (!cartoes.length) return out;
  const tx = db
    .prepare(
      `SELECT descricao, conta_id FROM transacoes WHERE tipo = 'despesa' AND data BETWEEN ? AND ?
       AND conta_id IN (${cartoes.map(() => "?").join(",")}) ORDER BY data`,
    )
    .all(somaDias(hoje, -70), hoje, ...cartoes.map((c) => c.id)) as { descricao: string; conta_id: string }[];
  const porChave = new Map(tx.map((t) => [chaveDescricao(t.descricao), t.conta_id]));
  for (const f of fixasAtivas()) {
    const achada = f.chave ? [...porChave.keys()].reverse().find((k) => contemChave(k, f.chave!)) : undefined;
    const conta = achada ? porChave.get(achada) : undefined;
    if (conta) out.set(f.id, conta);
  }
  return out;
}

export interface Previsto {
  id: number; tipo: "receita" | "despesa"; nome: string; valor: number; data: string; mensal: number;
  categoria: string | null; cartao: string | null;
  /** valor cheio do previsto; `valor` é o que ainda falta, descontados os pedaços já pagos */
  valor_total: number; ja_pago: number;
}

export function previstosDoMes(mes: string): Previsto[] {
  const todos = db.prepare("SELECT id, tipo, nome, valor, data, mensal, categoria, cartao FROM previstos WHERE ativo = 1").all() as unknown as Previsto[];
  const partes = new Map(
    (db.prepare("SELECT previsto_id, sum(valor) v FROM previsto_partes WHERE mes = ? GROUP BY previsto_id").all(mes) as { previsto_id: number; v: number }[]).map((r) => [r.previsto_id, r.v]),
  );
  return todos
    .filter((p) => (p.mensal ? mesDe(p.data) <= mes : mesDe(p.data) === mes))
    .map((p) => {
      const pago = Math.round((partes.get(p.id) ?? 0) * 100) / 100;
      const base = p.mensal ? { ...p, data: dataNoMes(mes, Number(p.data.slice(8, 10))) } : p;
      return { ...base, valor_total: p.valor, ja_pago: pago, valor: Math.max(Math.round((p.valor - pago) * 100) / 100, 0) };
    });
}

export function salvarPrevisto(entrada: { id?: unknown; tipo?: string; nome?: string; valor?: unknown; data?: string; mensal?: unknown; categoria?: unknown; cartao?: unknown }) {
  // com id, o que não veio fica como está (o chat manda só o que muda, ex.: o valor do boleto)
  let p = entrada;
  if (entrada.id != null && entrada.id !== "") {
    const atual = db.prepare("SELECT tipo, nome, valor, data, mensal, categoria, cartao FROM previstos WHERE id = ? AND ativo = 1").get(Number(entrada.id)) as
      | Record<string, unknown>
      | undefined;
    if (!atual) throw new Error("Esse previsto não existe mais");
    p = { ...atual, ...Object.fromEntries(Object.entries(entrada).filter(([, v]) => v !== undefined)) };
  }
  const nome = String(p.nome ?? "").trim().slice(0, 80);
  const valor = Number(p.valor);
  const data = String(p.data ?? "");
  if (p.tipo !== "receita" && p.tipo !== "despesa") throw new Error("Informe se é entrada ou conta a pagar");
  if (!nome) throw new Error("Informe o nome");
  if (!Number.isFinite(valor) || valor <= 0) throw new Error("Informe um valor maior que zero");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data) || Number.isNaN(Date.parse(data))) throw new Error("Informe a data");
  const categoria = p.categoria ? String(p.categoria) : null;
  if (categoria && !categoriaExiste(categoria)) throw new Error("Essa categoria não existe");
  // cartão: aceita o id ou parte do nome ("platinum")
  let cartao: string | null = null;
  const pedido = String(p.cartao ?? "").trim().toLowerCase();
  if (pedido && p.tipo === "despesa") {
    const achados = base().filter((c) => c.id.toLowerCase() === pedido || c.nome.toLowerCase().includes(pedido));
    if (achados.length !== 1) throw new Error(`Cartão não identificado. Cartões: ${base().map((c) => c.nome).join(", ")}`);
    cartao = achados[0].id;
  }
  // com id: muda um previsto que já existe
  if (p.id != null && p.id !== "") {
    const id = Number(p.id);
    const n = db
      .prepare("UPDATE previstos SET tipo = ?, nome = ?, valor = ?, data = ?, mensal = ?, categoria = ?, cartao = ? WHERE id = ? AND ativo = 1")
      .run(p.tipo, nome, valor, data, p.mensal ? 1 : 0, categoria, cartao, id).changes;
    if (!n) throw new Error("Esse previsto não existe mais");
    return { ok: true, id };
  }
  const r = db
    .prepare("INSERT INTO previstos (tipo, nome, valor, data, mensal, categoria, cartao) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(p.tipo, nome, valor, data, p.mensal ? 1 : 0, categoria, cartao);
  return { ok: true, id: Number(r.lastInsertRowid) };
}

export function removerPrevisto(id: number) {
  return { removidos: Number(db.prepare("UPDATE previstos SET ativo = 0 WHERE id = ?").run(id).changes) };
}

export function marcarPago(p: { ref?: string; mes?: string; pago?: unknown }) {
  const ref = String(p.ref ?? "");
  const mes = String(p.mes ?? "");
  if (!/^(fixa|previsto|fatura):[\w-]+$/.test(ref) || !/^\d{4}-\d{2}$/.test(mes)) throw new Error("Pedido inválido");
  if (p.pago) db.prepare("INSERT OR IGNORE INTO pagos (ref, mes) VALUES (?, ?)").run(ref, mes);
  else db.prepare("DELETE FROM pagos WHERE ref = ? AND mes = ?").run(ref, mes);
  return { ok: true };
}

// ---------- encontro: previsto x lançamento real ----------
const ligacao = (ref: string, mes: string) =>
  db.prepare("SELECT tx_id, valor_real, no_cartao FROM pagos WHERE ref = ? AND mes = ?").get(ref, mes) as
    | { tx_id: number | null; valor_real: number | null; no_cartao: number | null }
    | undefined;

/** Lançamentos que podem ser o previsto: mesmo sentido, até 5 dias de diferença e valor parecido (±40%). */
export function candidatos(id: number, mes: string) {
  const p = previstosDoMes(mes).find((x) => x.id === id);
  if (!p || !p.valor || ligacao(`previsto:${p.id}`, mes)) return [];
  return db
    .prepare(
      `SELECT id, descricao, valor, data, conta FROM transacoes
       WHERE tipo = ? AND data BETWEEN ? AND ? AND valor BETWEEN ? AND ? AND categoria NOT IN ('pagamento de fatura', 'investimentos') AND data <= ?
         AND id NOT IN (SELECT tx_id FROM pagos WHERE tx_id IS NOT NULL)
       ORDER BY abs(valor - ?), abs(julianday(data) - julianday(?)) LIMIT 4`,
    )
    .all(p.tipo, somaDias(p.data, -5), somaDias(p.data, 5), p.valor * 0.6, p.valor * 1.4, agoraLocal().data, p.valor, p.data) as {
    id: number; descricao: string; valor: number; data: string; conta: string | null;
  }[];
}

export function confirmarEncontro(p: { id?: unknown; mes?: string; tx?: unknown }) {
  const mes = String(p.mes ?? "");
  const t = candidatos(Number(p.id), mes).find((x) => x.id === Number(p.tx));
  if (!t) throw new Error("Esse lançamento não está mais disponível. Atualize a página.");
  const noCartao = !!db.prepare("SELECT 1 FROM transacoes t JOIN contas c ON c.id = t.conta_id WHERE t.id = ? AND c.tipo = 'CREDIT'").get(t.id);
  db.prepare("INSERT OR REPLACE INTO pagos (ref, mes, tx_id, valor_real, no_cartao) VALUES (?, ?, ?, ?, ?)")
    .run(`previsto:${Number(p.id)}`, mes, t.id, t.valor, noCartao ? 1 : 0);
  // o lançamento herda a categoria escolhida no previsto, se ainda estiver sem
  db.prepare("UPDATE transacoes SET categoria = (SELECT categoria FROM previstos WHERE id = ?) WHERE id = ? AND categoria = ? AND (SELECT categoria FROM previstos WHERE id = ?) IS NOT NULL")
    .run(Number(p.id), t.id, PENDENTE, Number(p.id));
  return { ok: true };
}

export function salvarBoleto(p: { ref?: string; mes?: string; codigo?: unknown }) {
  const ref = String(p.ref ?? "");
  const mes = String(p.mes ?? "");
  const codigo = String(p.codigo ?? "").replace(/\D/g, "");
  if (!/^(fixa|previsto):\d+$/.test(ref) || !/^\d{4}-\d{2}$/.test(mes)) throw new Error("Pedido inválido");
  if (!codigo) db.prepare("DELETE FROM boletos WHERE ref = ? AND mes = ?").run(ref, mes);
  else {
    if (codigo.length !== 47 && codigo.length !== 48) throw new Error("O código do boleto tem 47 ou 48 números. Confira se copiou inteiro.");
    db.prepare("INSERT OR REPLACE INTO boletos (ref, mes, codigo) VALUES (?, ?, ?)").run(ref, mes, codigo);
  }
  return { ok: true };
}
const boleto = (ref: string, mes: string) =>
  (db.prepare("SELECT codigo FROM boletos WHERE ref = ? AND mes = ?").get(ref, mes) as { codigo: string } | undefined)?.codigo;

// ---------- faturas ----------
function fatura(c: Cartao, mes: string, noCartao: Map<number, string>, hoje: string) {
  const itens = db
    .prepare(
      `SELECT descricao, valor, tipo, categoria, data FROM transacoes
       WHERE conta_id = ? AND fatura = ? AND NOT (tipo = 'receita' AND lower(descricao) LIKE 'pagamento%') ORDER BY data DESC`,
    )
    .all(c.id, mes) as { descricao: string; valor: number; tipo: string; categoria: string; data: string }[];
  const linhas = itens.map((t) => ({ nome: t.descricao, valor: t.tipo === "despesa" ? t.valor : -t.valor, data: t.data, previsto: false }));
  const vencimento = dataNoMes(mes, c.vencimento);
  const fecha = dataFechamento(c, mes);
  // assinatura que ainda vai ser cobrada nesta fatura (só em fatura que ainda não fechou)
  if (fecha > hoje) {
    const presentes = itens.map((t) => chaveDescricao(t.descricao));
    for (const f of fixasAtivas()) {
      if (noCartao.get(f.id) !== c.id || presentes.some((k) => contemChave(k, f.chave!))) continue;
      // conta com fim (faculdade): só entra se a cobrança que cai nesta fatura for até o último mês dela
      if (f.ate) {
        const antes = dataNoMes(somaMes(mes, -1), f.dia ?? 1);
        const cobranca = faturaDaCompra(c, antes) === mes ? antes : dataNoMes(mes, f.dia ?? 1);
        if (mesDe(cobranca) > f.ate) continue;
      }
      linhas.push({ nome: f.nome, valor: f.valor, data: fecha, previsto: true });
    }
    for (const n of [-2, -1, 0]) {
      const mesCompra = somaMes(mes, n);
      for (const p of previstosDoMes(mesCompra))
        if (p.cartao === c.id && p.valor > 0 && !ligacao(`previsto:${p.id}`, mesCompra) && faturaDaCompra(c, p.data) === mes)
          linhas.push({ nome: p.nome, valor: p.valor, data: p.data, previsto: true });
    }
  }
  const pago = pagoManual(`fatura:${c.id}`, mes) || !!db
    .prepare("SELECT 1 FROM transacoes WHERE conta_id = ? AND tipo = 'receita' AND lower(descricao) LIKE 'pagamento%' AND data BETWEEN ? AND ?")
    .get(c.id, fecha, somaDias(vencimento, 20));
  return { total: Math.max(soma(linhas.map((l) => l.valor)), 0), itens: linhas, vencimento, fecha, fechada: fecha <= hoje, pago };
}

// ---------- calendário ----------
const limpo = (nome: string) => nome.split("|").pop()!.trim(); // "Pagamento efetuado|VERO S.A." -> "VERO S.A."
export interface Evento {
  ref: string; mes: string; data: string; tipo: "saida" | "entrada" | "lembrete"; nome: string; valor: number; pago: boolean;
  origem: "fixa" | "fatura" | "previsto" | "salario"; detalhe: string; id?: number; codigo?: string;
  itens?: { nome: string; valor: number; data: string; previsto: boolean }[];
}

export function calendario(mes: string) {
  const { data: hoje } = agoraLocal();
  const cartoes = base();
  const noCartao = fixasNoCartao(cartoes, hoje);
  const eventos: Evento[] = [];

  for (const c of cartoes) {
    const f = fatura(c, mes, noCartao, hoje);
    if (f.total <= 0) continue;
    eventos.push({
      ref: `fatura:${c.id}`, mes, data: f.vencimento, tipo: "saida", nome: `Fatura ${c.nome}`, valor: f.total, pago: f.pago,
      origem: "fatura", detalhe: f.fechada ? "fatura fechada" : `parcial, fecha ${dm(f.fecha)}`, itens: f.itens,
    });
  }

  const idsCartao = new Set(cartoes.map((c) => c.id));
  const doMes = db
    .prepare("SELECT descricao, conta_id, valor FROM transacoes WHERE tipo = 'despesa' AND origem <> 'caju' AND data LIKE ?")
    .all(`${mes}-%`) as { descricao: string; conta_id: string | null; valor: number }[];
  const pagas = new Set(doMes.filter((t) => !idsCartao.has(t.conta_id ?? "")).map((t) => chaveDescricao(t.descricao)));
  // o banco nem sempre descreve igual ("Pagamento efetuado|VERO S.A." num mês, "VERO S" no outro): vale o nome de quem cobra
  const pagaFora = (f: { nome: string; valor: number }) => doMes.some((t) => !idsCartao.has(t.conta_id ?? "") && pagaPeloNome(f, t));
  const cobradas = new Set(doMes.filter((t) => idsCartao.has(t.conta_id ?? "")).map((t) => chaveDescricao(t.descricao)));
  for (const f of fixasAtivas()) {
    if (f.ate && mes > f.ate) continue; // já terminou (faculdade concluída)
    // no cartão o valor já está dentro da fatura; só vira lembrete se for boleto com desconto, que exige ação
    const cartao = noCartao.has(f.id);
    if (mes < mesDe(hoje) || (cartao && !f.dia_desconto)) continue;
    const ref = `fixa:${f.id}`;
    const pago = pagoManual(ref, mes) || (!!f.chave && (cartao ? cobradas : pagas).has(f.chave)) || (!cartao && pagaFora(f));
    const vence = f.dia ?? 28;
    const comDesconto = !!(f.dia_desconto && f.valor_cheio && f.valor_cheio > f.valor);
    const noPrazo = comDesconto && (pago || dataNoMes(mes, f.dia_desconto!) >= hoje);
    const perdeu = comDesconto && !noPrazo;
    eventos.push({
      ref, mes, codigo: boleto(ref, mes), id: f.id, data: dataNoMes(mes, noPrazo ? f.dia_desconto! : vence), tipo: cartao ? "lembrete" : "saida", nome: limpo(f.nome),
      valor: perdeu ? f.valor_cheio! : f.valor, pago, origem: "fixa",
      detalhe: noPrazo ? `com desconto até ${dm(dataNoMes(mes, f.dia_desconto!))}; depois ${brl(f.valor_cheio!)}` : perdeu ? "sem o desconto" : "fixa",
    });
  }

  for (const p of previstosDoMes(mes)) {
    const ref = `previsto:${p.id}`;
    const l = ligacao(ref, mes);
    // previsto no cartão não aparece no dia da compra: está dentro da fatura
    if (p.cartao && !l) continue;
    // pago em pedaços (ex.: ingresso antes do passeio): mostra o que falta; tudo pago vira pago
    const coberto = p.ja_pago > 0 && p.valor === 0;
    const detalhe = (p.mensal ? "todo mês" : "uma vez") + (p.ja_pago > 0 && !coberto ? ` · ${brl(p.ja_pago)} já pago de ${brl(p.valor_total)}` : "");
    eventos.push({
      ref, mes, id: p.id, data: p.data, nome: p.nome, valor: l?.valor_real ?? (coberto ? p.valor_total : p.valor),
      tipo: p.tipo === "receita" ? "entrada" : l?.no_cartao ? "lembrete" : "saida",
      pago: !!l || coberto, origem: "previsto", detalhe, codigo: boleto(ref, mes),
    });
  }

  // salário fixo: todo mês, no dia em que costuma cair, pelo salário base do plano (sem hora extra)
  const sal = salarioDoMes(mes, hoje);
  if (sal) eventos.push(sal);

  eventos.sort((a, b) => a.data.localeCompare(b.data) || b.valor - a.valor);
  const saidas = eventos.filter((e) => e.tipo === "saida");
  // o que já caiu de verdade no mês, sem transferências entre contas conectadas, resgates e estornos
  const recebidas = entradasReais(mes);
  // entrada prevista que já caiu (mesmo valor, perto da data) conta como recebida, mesmo sem a ligação manual
  const usadas = new Set<number>();
  for (const e of eventos.filter((e) => e.tipo === "entrada" && !e.pago && e.origem !== "salario")) {
    const r = recebidas.find((r) => !usadas.has(r.id) && Math.abs(r.valor - e.valor) <= Math.max(e.valor * 0.1, 1) && Math.abs(diasAte(e.data, r.data)) <= 7);
    if (r) {
      usadas.add(r.id);
      e.pago = true;
    }
  }
  const faltaEntrar = soma(eventos.filter((e) => e.tipo === "entrada" && !e.pago).map((e) => e.valor));
  const recebido = soma(recebidas.map((r) => r.valor));
  return {
    mes, hoje, eventos,
    total: soma(saidas.map((e) => e.valor)),
    falta: soma(saidas.filter((e) => !e.pago).map((e) => e.valor)),
    entradas: soma(eventos.filter((e) => e.tipo === "entrada").map((e) => e.valor)),
    recebidas, recebido, faltaEntrar,
    // entrada prevista já ligada a um crédito está em "recebidas": não conta duas vezes
    entraNoMes: soma([recebido, faltaEntrar]),
  };
}

/** Dia em que o salário costuma cair: o mais comum do maior crédito de salário de cada um dos últimos meses (padrão 5). */
function diaDoSalario(mes: string): number {
  const l = db
    .prepare(
      `SELECT substr(data, 1, 7) m, data, max(valor) v FROM transacoes
       WHERE tipo = 'receita' AND categoria = 'salário' AND data >= ? AND data < ? GROUP BY m ORDER BY m DESC LIMIT 4`,
    )
    .all(`${somaMes(mes, -4)}-01`, `${mes}-01`) as { data: string }[];
  if (!l.length) return 5;
  const dias = l.map((x) => Number(x.data.slice(8, 10))).sort((a, b) => a - b);
  return dias[Math.floor((dias.length - 1) / 2)];
}

/** O salário do mês no calendário: previsto até cair; caído (crédito de salário de pelo menos metade da base), mostra o que entrou. */
function salarioDoMes(mes: string, hoje: string): Evento | null {
  const base = salarioProjetado();
  if (!(base > 0) || mes < mesDe(hoje)) return null;
  const creditos = db
    .prepare("SELECT valor, data FROM transacoes WHERE tipo = 'receita' AND categoria = 'salário' AND reembolso_de IS NULL AND data LIKE ? ORDER BY valor DESC")
    .all(`${mes}-%`) as { valor: number; data: string }[];
  const recebido = soma(creditos.map((x) => x.valor));
  const caiu = recebido >= (salarioSemHE() || base) * 0.5;
  return {
    ref: "salario", mes, data: caiu ? creditos[0].data : dataNoMes(mes, diaDoSalario(mes)), tipo: "entrada", nome: "Salário", origem: "salario",
    valor: caiu ? recebido : base, pago: caiu,
    detalhe: caiu ? "já caiu" : cenarioRenda() === "com_he" ? "previsão pela média com hora extra" : "previsão pelo salário base (sem hora extra)",
  };
}

// ---------- projeção e limite real ----------
/** Média mensal do que sai direto da conta (débito e Pix), sem contar as fixas. */
export const debitoMedioAgora = () => debitoMedio(agoraLocal().data);
function debitoMedio(hoje: string): number {
  const meses = debitoPorMes(hoje);
  return meses.length ? meses.reduce((s, m) => s + m.total, 0) / meses.length : 0;
}
function debitoPorMes(hoje: string): { mes: string; total: number }[] {
  const fim = somaDias(`${mesDe(hoje)}-01`, -1);
  const inicio = `${somaMes(mesDe(hoje), -3)}-01`;
  const fora = [...categoriasFora(), PENDENTE];
  const cartoes = new Set(base().map((c) => c.id));
  const fixas = new Set(fixasAtivas().map((f) => f.chave));
  const tx = db
    .prepare(
      `SELECT descricao, valor, conta_id, data FROM transacoes WHERE tipo = 'despesa' AND origem <> 'caju' AND data BETWEEN ? AND ?
       AND categoria NOT IN (${fora.map(() => "?").join(",")})`,
    )
    .all(inicio, fim, ...fora) as { descricao: string; valor: number; conta_id: string | null; data: string }[];
  const meses = [-3, -2, -1].map((n) => ({ mes: somaMes(mesDe(hoje), n), total: 0 }));
  for (const t of tx.filter((t) => !cartoes.has(t.conta_id ?? "") && !fixas.has(chaveDescricao(t.descricao))))
    for (const m of meses) if (t.data.startsWith(m.mes)) m.total = Math.round((m.total + t.valor) * 100) / 100;
  // mês com dados incompletos (antes de dados_desde) fica fora da média
  const desde = dadosDesde();
  return meses.some((m) => m.mes >= desde) ? meses.filter((m) => m.mes >= desde) : meses;
}

export const rendaBase = () => salarioProjetado() || rendaMedia();

function projecaoDoMes(mes: string, debito: number) {
  const cal = calendario(mes);
  // entrada "todo mês" que é o próprio salário já está no salário informado; as outras mensais (divisão do aluguel)
  // entram separadas, junto com as avulsas (13º, venda, reembolso)
  const ehSalario = (p: Previsto) => p.categoria === "salário" || /sal[aá]rio/i.test(p.nome);
  const mensais = new Set(previstosDoMes(mes).filter((p) => p.mensal && p.tipo === "receita" && ehSalario(p)).map((p) => `previsto:${p.id}`));
  const extras = soma(cal.eventos.filter((e) => e.tipo === "entrada" && !mensais.has(e.ref) && e.origem !== "salario").map((e) => e.valor));
  const entradas = soma([rendaBase(), extras]);
  const meta = Number(getParam("meta_poupanca")) || 0;
  const compromissos = cal.total;
  const folga = Math.round((entradas - compromissos - debito - meta) * 100) / 100;
  return { mes, entradas, extras, compromissos, debito: Math.round(debito), meta, folga, ...soFechaComHE(folga) };
}

export function resumoCartoes() {
  const { data: hoje } = agoraLocal();
  const cartoes = base();
  const noCartao = fixasNoCartao(cartoes, hoje);
  const debito = debitoMedio(hoje);
  const mesAtual = mesDe(hoje);
  const projecao = [1, 2, 3].map((n) => projecaoDoMes(somaMes(mesAtual, n), debito));

  const lista = cartoes.map((c) => {
    const alvo = faturaDaCompra(c, hoje); // fatura em que uma compra de hoje cai
    const aberta = fatura(c, alvo, noCartao, hoje);
    const anterior = fatura(c, somaMes(alvo, -1), noCartao, hoje);
    const p = projecaoDoMes(alvo, debito);
    const real = Math.max(Math.min(p.folga, c.disponivel ?? p.folga), 0);
    let melhor = dataNoMes(mesAtual, c.fechamento);
    if (melhor < hoje) melhor = dataNoMes(somaMes(mesAtual, 1), c.fechamento);
    return {
      ...c,
      faturaAberta: { mes: alvo, total: aberta.total, fecha: aberta.fecha, vencimento: aberta.vencimento },
      faturaFechada: anterior.total > 0 && !anterior.pago ? { total: anterior.total, vencimento: anterior.vencimento } : null,
      melhorDia: melhor,
      limiteReal: Math.floor(real),
    };
  });
  // o dinheiro é um só: somar o limite real dos cartões contaria a mesma sobra duas vezes
  return { cartoes: lista, projecao, debitoMedio: Math.round(debito), debitoMeses: debitoPorMes(hoje), rendaBase: rendaBase(), temRenda: rendaBase() > 0 };
}

// ---------- avisos ao abrir ----------
// chave: identifica o aviso para a notificação não repetir
export interface Aviso { chave: string; nivel: "urgente" | "atencao" | "info"; titulo: string; texto: string; ref?: string; mes?: string; previsto?: number }

export function avisos(): Aviso[] {
  const { data: hoje } = agoraLocal();
  const mes = mesDe(hoje);
  const lista: Aviso[] = [];
  for (const e of [...calendario(mes).eventos, ...calendario(somaMes(mes, 1)).eventos]) {
    if (e.pago || e.tipo === "entrada") continue;
    const faltam = diasAte(hoje, e.data);
    if (faltam > 7 || (faltam < 0 && e.mes !== mes)) continue;
    // previsto de gasto que já tem compras ligadas é um orçamento (aniversário, viagem): depois do dia não há o que cobrar
    if (faltam < 0 && e.origem === "previsto" && /já pago/.test(e.detalhe)) continue;
    // cada etapa avisa uma vez: até 7 dias, 2 dias, véspera (último dia útil antes), no dia e, em atraso,
    // uma vez por dia até o pagamento aparecer ou ser marcado como pago
    const fimDeSemana = [0, 6].includes(new Date(`${e.data}T12:00:00Z`).getUTCDay());
    const vesperaUtil = fimDeSemana && hoje === diaUtilAntes(e.data);
    const etapa = faltam < 0 ? `atrasado:${hoje}` : faltam === 0 ? "hoje" : vesperaUtil || faltam === 1 ? "vespera" : faltam <= 2 ? "urgente" : "atencao";
    const diaSemana = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"][new Date(`${e.data}T12:00:00Z`).getUTCDay()];
    const quando =
      faltam < 0 ? `era dia ${dm(e.data)}` : faltam === 0 ? "hoje" : faltam === 1 ? `amanhã (${diaSemana})` : `${fimDeSemana ? diaSemana : `em ${faltam} dias`} (${dm(e.data)})`;
    const desconto = e.detalhe.startsWith("com desconto");
    const aviso = vesperaUtil ? " · cai no fim de semana: pague hoje" : "";
    lista.push({
      chave: `${e.ref}:${e.mes}:${etapa}`,
      nivel: faltam <= 2 || etapa === "vespera" ? "urgente" : "atencao",
      titulo: desconto ? `${e.nome}: desconto ${faltam === 0 ? "acaba hoje" : quando}` : `${e.nome}: ${faltam < 0 ? "não achei o pagamento, " : "vence "}${quando}`,
      texto: (desconto ? `${brl(e.valor)} ${e.detalhe}` : `${brl(e.valor)} · ${e.detalhe}`) + aviso,
      ref: e.ref,
      mes: e.mes,
    });
  }
  for (const m of [somaMes(mes, -1), mes])
    for (const p of previstosDoMes(m)) {
      // só pergunta quando o dia já chegou (ou é amanhã): antes disso seria palpite
      const achados = p.data <= somaDias(hoje, 1) ? candidatos(p.id, m) : [];
      if (achados.length)
        lista.push({
          chave: `encontro:${p.id}:${m}`,
          nivel: "atencao", titulo: `${p.nome}: ${p.tipo === "receita" ? "já caiu" : "foi este o gasto"}?`,
          texto: `Previsto ${brl(p.valor)}; achei ${brl(achados[0].valor)} em ${dm(achados[0].data)}. Toque para confirmar.`,
          ref: `previsto:${p.id}`, mes: m, previsto: p.id,
        });
    }
  for (const c of resumoCartoes().cartoes) {
    const faltam = diasAte(hoje, c.faturaAberta.fecha);
    if (c.melhorDia === hoje)
      lista.push({ chave: `melhor:${c.id}:${hoje}`, nivel: "info", titulo: `Hoje é o melhor dia para comprar no ${c.nome}`, texto: `Compras de hoje vencem só em ${dm(c.faturaAberta.vencimento)}.` });
    else if (faltam <= 3)
      lista.push({ chave: `fecha:${c.id}:${c.faturaAberta.fecha}`, nivel: "info", titulo: `${c.nome} fecha ${faltam === 1 ? "amanhã" : `em ${faltam} dias`}`, texto: `Se puder, compre a partir de ${dm(c.melhorDia)} para pagar um mês depois.` });
  }
  const s = quantoPossoGastar() as any;
  for (const c of s.categorias ?? []) {
    if (c.uso_pct < 80) continue;
    lista.push({
      chave: `limite:${c.categoria}:${mes}:${c.uso_pct >= 100 ? 100 : 80}`,
      nivel: c.uso_pct >= 100 ? "urgente" : "atencao",
      titulo: c.uso_pct >= 100 ? `${c.categoria}: passou do limite` : `${c.categoria}: ${c.uso_pct}% do limite usado`,
      texto: `${c.gasto} de ${c.limite} no mês.`,
    });
  }
  // parcela que acabou no mês passado: o dinheiro volta, e o aviso sugere não deixá-lo sumir no dia a dia
  const anterior = somaMes(mes, -1);
  for (const p of parcelamentos(anterior).filter((p) => p.ultima === anterior))
    lista.push({
      chave: `parcela-fim:${p.chave}`,
      nivel: "info",
      titulo: `Acabou a parcela: ${p.nome}`,
      texto: `+${brl(p.valor)} por mês livres a partir de ${nomeMes(mes)}. Se nada mudar, o que sobra vai para o Guardado.`,
    });
  const ordem = { urgente: 0, atencao: 1, info: 2 };
  return lista.sort((a, b) => ordem[a.nivel] - ordem[b.nivel]);
}
const nomeMes = (mes: string) =>
  ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"][Number(mes.slice(5, 7)) - 1];
