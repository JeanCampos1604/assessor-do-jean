// Respostas padronizadas do chat (WhatsApp e painel): cada tipo de pedido tem um formato fixo e curto.
// Os pedidos mais comuns ("como tá meu saldo", "apliquei 1000", "faz o encontro", comprovante + categoria)
// são atendidos aqui, sem o modelo: o número sai igual ao do painel e o formato é sempre o mesmo.
import { db, getParam, setParam } from "./db.ts";
import { candidatos, confirmarEncontro, previstosDoMes } from "./caixa.ts";
import { envelopesDoMes } from "./envelopes.ts";
import { estadoMetas } from "./metas.ts";
import { dataDoGasto, saldoGrafico, simularGasto } from "./saldo.ts";
import { registrarAplicacao } from "./aplicacoes.ts";
import { aprender } from "./categorizacao.ts";
import { categoriasFora, listarCategorias } from "./categorias.ts";
import { agoraLocal, brl } from "./util.ts";

// ---------- formato ----------
/** R$ sem ",00" quando o valor é redondo (R$ 1.844), com centavos quando não é (R$ 848,75) */
export const real = (v: number) => (Math.abs(v - Math.round(v)) < 0.005 ? brl(Math.round(v)).replace(/,00$/, "") : brl(v));
const ddmm = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const nomeMes = (mes: string) => new Date(`${mes}-15T12:00:00Z`).toLocaleDateString("pt-BR", { month: "long", timeZone: "UTC" });
const semAcento = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
// "Transferência enviada pelo Pix|Gabriel Augusto Vieira" -> "Pix Gabriel"
const primeiroNome = (n: string) => { const p = n.split(/\s+/)[0]; return p[0].toUpperCase() + p.slice(1).toLowerCase(); };
// nome de pessoa (comprovante de Pix traz só o nome): "LUIZ GUSTAVO DE OLIVEIRA CORREA"
const ehPessoa = (n: string) =>
  /^[\p{L} ]+$/u.test(n) && n.split(/\s+/).length >= 3 && /\s(de|da|do|dos|das)\s/i.test(n) &&
  !/\b(ltda|eireli|comercio|com[eé]rcio|servi[cç]os|supermercado|mercado|farm[aá]cia|loja|posto|restaurante|imobili[aá]ria|banco)\b/i.test(n);
const descricaoCurta = (d: string) => {
  const nome = d.split("|").pop()!.trim().replace(/^(Transfer[êe]ncia (enviada|recebida) pelo |Pix (para|de) )/i, "");
  if (/\bpix\b/i.test(d) && !/^pix\b/i.test(nome)) return `Pix ${primeiroNome(nome)}`;
  return ehPessoa(nome) ? `Pix ${primeiroNome(nome)}` : nome.slice(0, 40);
};

const EMOJI: Record<string, string> = {
  alimentação: "🍽️", transporte: "🚗", moradia: "🏠", saúde: "💊", pets: "🐾", lazer: "🎉", compras: "🛍️",
  educação: "📚", assinaturas: "📺", outros: "📦",
};

export const fmtLancamento = (t: { valor: number; categoria: string; descricao: string; data: string }) =>
  `✅ **${real(t.valor)}** · ${cap(t.categoria)} · ${descricaoCurta(t.descricao)} · ${ddmm(t.data)}`;

export const fmtEntrada = (t: { valor: number; data: string }, previsto: { nome: string; valor: number }) =>
  `💵 Entrou **${real(t.valor)}** · ${previsto.nome} · previsto ${real(previsto.valor)} ✅`;

export function fmtSaldo() {
  const g = saldoGrafico();
  return [
    `💰 Saldo hoje: **${real(g.saldo_hoje)}**`,
    `📉 Menor previsto: **${g.minimo < 0 ? "−" : ""}${real(Math.abs(g.minimo))}** em ${ddmm(g.dia_minimo)}`,
    g.fica_negativo_em ? `➡️ Resgate **${real(g.resgatar)}** até ${ddmm(g.fica_negativo_em)}` : `✅ Não precisa resgatar até ${ddmm(g.ate)}`,
  ].join("\n");
}

export function fmtCategoria(categoria: string) {
  const v = envelopesDoMes();
  const c = v?.categorias.find((x) => x.categoria === categoria);
  if (!v || !c) return null;
  const pct = c.limite ? Math.round((c.gasto / c.limite) * 100) : 0;
  const e = EMOJI[categoria] ?? "🏷️";
  return [
    `${e} ${cap(categoria)}: **${real(c.gasto)}** de ${real(c.limite)} (${pct}%)`,
    c.resta >= 0
      ? `Restam **${real(c.resta)}** · ${real(Math.floor(c.resta / Math.max(v.dias_restantes, 1)))}/dia até o fim do mês`
      : `⚠️ Passou **${real(-c.resta)}** do limite\n➡️ Segure ${categoria} até o mês virar`,
  ].join("\n");
}

export function fmtGuardar() {
  const v = envelopesDoMes();
  const m = estadoMetas();
  if (!v) return null;
  const g = v.guardar, mes = agoraLocal().data.slice(0, 7);
  const falta = Math.max(g.a_guardar - g.guardado, 0);
  const reserva = m.metas.find((x) => x.tipo === "reserva");
  return [
    `🏦 Guardar em ${nomeMes(mes)}: **${real(g.a_guardar)}**`,
    `Já aplicado: ${real(g.guardado)}${falta < 0.01 ? " ✅" : ` · falta ${real(falta)}`}`,
    reserva?.alvo ? `Reserva: ${real(reserva.saldo)} de ${real(reserva.alvo)} (${reserva.pct}%)` : "",
    falta >= 0.01 ? `➡️ Aplique **${real(falta)}** até o fim do mês` : "",
  ].filter(Boolean).join("\n");
}

const mesCurto = (mes: string) => new Date(`${mes}-15T12:00:00Z`).toLocaleDateString("pt-BR", { month: "short", timeZone: "UTC" }).replace(".", "");
const r2 = (v: number) => Math.round(v * 100) / 100;
const negOuNao = (v: number) => `${v < 0 ? "−" : ""}${real(Math.abs(v))}`;

/** "Posso gastar X?": pelo saldo dia a dia e pelos meses negativos à frente, não pelo envelope nem pelo guardar */
export function fmtGasto(valor: number, data?: string) {
  const s = simularGasto(valor, data);
  const hoje = agoraLocal().data;
  const quando = s.data === hoje ? "hoje" : `em ${ddmm(s.data)}`;
  const meses = s.meses_negativos.map((d) => mesCurto(d.mes)).join("/");
  const l: string[] = [];
  if (s.depois.fica_negativo_em) l.push(`⚠️ Com **${real(s.valor)}** ${quando}, o saldo fica negativo em ${ddmm(s.depois.fica_negativo_em)}`);
  else l.push(`🎉 Dá para gastar **${real(s.valor)}** ${quando}: o saldo não fica negativo até ${ddmm(s.ate)}`);
  l.push(`📉 Menor saldo: **${negOuNao(s.depois.minimo)}** em ${ddmm(s.depois.dia_minimo)} (sem o gasto, ${negOuNao(s.antes.minimo)})`);
  if (s.falta_depois > 0.005 && meses)
    l.push(`⚠️ Buraco de ${meses} (já com o guardar mínimo): **${real(s.falta_depois)}**${s.falta_antes > 0.005 ? ` (era ${real(s.falta_antes)})` : ""}`);
  const d = s.depois;
  if (d.fica_negativo_em)
    l.push(
      d.dia_minimo === d.fica_negativo_em || d.resgatar - d.falta_no_primeiro < 0.5
        ? `➡️ Resgate **${real(d.resgatar)}** até ${ddmm(d.fica_negativo_em)}`
        : `➡️ Resgate **${real(d.falta_no_primeiro)}** até ${ddmm(d.fica_negativo_em)} e mais ${real(r2(d.resgatar - d.falta_no_primeiro))} até ${ddmm(d.dia_minimo)}`,
    );
  return l.join("\n");
}

export const fmtAlerta = (problema: string, acao: string) => `⚠️ ${problema}\n➡️ ${acao}`;

// ---------- perguntas com opções ("❓ ... 1) ... 2) ...") ----------
type Acao =
  | { tipo: "encontro"; previsto: number; mes: string; tx: number }
  | { tipo: "categoria"; tx: number; categoria: string }
  | { tipo: "aplicar"; valor: number; data: string }
  | { tipo: "nada" };
interface Opcao { rotulo: string; acao: Acao }

function perguntar(pergunta: string, opcoes: Opcao[]) {
  setParam("chat_opcoes", JSON.stringify({ quando: Date.now(), opcoes }));
  return `❓ ${pergunta}: ${opcoes.map((o, i) => `${i + 1}) ${o.rotulo}`).join(" ")}`;
}
function opcaoEscolhida(texto: string): Acao | null {
  const s = getParam("chat_opcoes");
  if (!s) return null;
  const { quando, opcoes } = JSON.parse(s) as { quando: number; opcoes: Opcao[] };
  if (Date.now() - quando > 30 * 60_000) return null;
  const n = /^\s*([1-9])\s*[.)]?\s*$/.exec(texto)?.[1];
  const o = n ? opcoes[Number(n) - 1] : opcoes.find((x) => semAcento(x.rotulo) === semAcento(texto.trim()));
  if (!o) return null;
  setParam("chat_opcoes", "");
  return o.acao;
}

/** "apliquei X" com uma aplicação igual já contada no mês: pergunta antes de contar de novo */
export function perguntaAplicacaoRepetida(valor: number, data: string, hoje = agoraLocal().data) {
  return perguntar(`Já contei **${real(valor)}** aplicados em ${ddmm(data)}. Foi outra aplicação`, [
    { rotulo: "Sim, outra", acao: { tipo: "aplicar", valor, data: hoje } },
    { rotulo: "Não, é a mesma", acao: { tipo: "nada" } },
  ]);
}

function executar(a: Acao): string {
  if (a.tipo === "nada") return "✅ Deixei como está";
  if (a.tipo === "categoria") return categorizar([a.tx], a.categoria);
  if (a.tipo === "aplicar") {
    registrarAplicacao({ valor: a.valor, data: a.data, confirmado: true });
    return fmtGuardar() ?? `✅ Aplicação de **${real(a.valor)}** contada`;
  }
  return fazerEncontro(a.previsto, a.mes, a.tx);
}

// ---------- ações ----------
function transacao(id: number) {
  return db.prepare("SELECT id, tipo, valor, descricao, categoria, data FROM transacoes WHERE id = ?").get(id) as
    | { id: number; tipo: "receita" | "despesa"; valor: number; descricao: string; categoria: string; data: string }
    | undefined;
}

export function categorizar(ids: number[], categoria: string) {
  const linhas: string[] = [];
  for (const id of ids) {
    const t = transacao(id);
    if (!t) continue;
    db.prepare("UPDATE transacoes SET categoria = ? WHERE id = ?").run(categoria, id);
    aprender(t.descricao, categoria, id);
    linhas.push(fmtLancamento({ ...t, categoria }));
  }
  return linhas.join("\n") || "❓ Não achei o lançamento. Qual o valor e a data?";
}

function fazerEncontro(previstoId: number, mes: string, tx: number) {
  const p = previstosDoMes(mes).find((x) => x.id === previstoId);
  const t = transacao(tx);
  if (!p || !t) return "❓ Não achei mais esse previsto ou o lançamento. Qual é?";
  // previsto marcado como pago à mão (sem o lançamento): o do banco entra no lugar
  const antes = db.prepare("SELECT tx_id FROM pagos WHERE ref = ? AND mes = ?").get(`previsto:${p.id}`, mes) as { tx_id: number | null } | undefined;
  if (antes?.tx_id !== tx) {
    if (antes && antes.tx_id == null) db.prepare("DELETE FROM pagos WHERE ref = ? AND mes = ?").run(`previsto:${p.id}`, mes);
    try {
      confirmarEncontro({ id: p.id, mes, tx });
    } catch (e) {
      if (antes && antes.tx_id == null) db.prepare("INSERT OR IGNORE INTO pagos (ref, mes) VALUES (?, ?)").run(`previsto:${p.id}`, mes);
      throw e;
    }
  }
  const previsto = { nome: p.nome, valor: p.valor_total ?? p.valor };
  return t.tipo === "receita" ? fmtEntrada(t, previsto) : fmtLancamento(transacao(tx)!);
}

/** previstos do mês que podem ser este lançamento: mesmo sentido, valor e data perto (ou marcado pago à mão, sem lançamento) */
function previstosPara(tx: { id: number; tipo: string; valor: number; data: string }, mes: string) {
  return previstosDoMes(mes).filter((p) => {
    if (p.tipo !== tx.tipo) return false;
    const lig = db.prepare("SELECT tx_id FROM pagos WHERE ref = ? AND mes = ?").get(`previsto:${p.id}`, mes) as { tx_id: number | null } | undefined;
    if (lig?.tx_id === tx.id) return true;
    if (lig?.tx_id) return false;
    const total = p.valor_total ?? p.valor;
    const perto = Math.abs(total - tx.valor) <= total * 0.4 && Math.abs(Date.parse(p.data) - Date.parse(tx.data)) <= 7 * 86_400_000;
    return lig ? perto : candidatos(p.id, mes).some((c) => c.id === tx.id);
  });
}

const SINONIMOS: [RegExp, string][] = [
  [/d[ée]cimo terceiro|13o|13 ?º|décimo 3/gi, "13"],
  [/aluguel|aluguer/gi, "aluguel"],
];
const palavras = (s: string) => {
  let t = semAcento(s);
  for (const [r, v] of SINONIMOS) t = t.replace(new RegExp(r.source, "gi"), ` ${v} `);
  return new Set(t.replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter((p) => p.length >= 2 || /\d/.test(p)));
};

function encontro(texto: string, txId: number | null) {
  const tx = txId ? transacao(txId) : null;
  if (!tx) return null;
  const mes = tx.data.slice(0, 7);
  let lista = previstosPara(tx, mes);
  if (lista.length > 1) {
    // o nome que ele usou decide ("décimo terceiro" = "13º salário")
    const ditas = palavras(texto);
    const porNome = lista.filter((p) => [...palavras(p.nome)].some((w) => w !== "de" && ditas.has(w)));
    if (porNome.length) lista = porNome;
  }
  if (lista.length === 1) return fazerEncontro(lista[0].id, mes, tx.id);
  if (!lista.length) return null;
  return perguntar(`${real(tx.valor)} é qual previsto`, [
    ...lista.slice(0, 3).map((p) => ({ rotulo: `${p.nome} (${real(p.valor_total ?? p.valor)})`, acao: { tipo: "encontro", previsto: p.id, mes, tx: tx.id } as Acao })),
    { rotulo: "Nenhum", acao: { tipo: "nada" } },
  ]);
}

// ---------- entender o pedido ----------
/** "[Respondendo à sua mensagem: "..." (lançamento id N)]" no começo: separa a citação do que ele escreveu */
function semCitacao(texto: string) {
  const m = /^\[Respondendo[^\]]*?\]\s*/s.exec(texto);
  const tx = m ? Number(/lançamento id (\d+)/.exec(m[0])?.[1] ?? 0) || null : null;
  return { tx, resto: m ? texto.slice(m[0].length).trim() : texto.trim(), citou: !!m };
}

// palavras do dia a dia que querem dizer uma categoria ("isso é mercado" + comprovante)
const APELIDOS: [RegExp, string][] = [
  [/^(mercado|supermercado|padaria|feira|a[cç]ougue|restaurante|lanche|lanchonete|almo[cç]o|janta|jantar|comida|ifood|pizza|cafe)$/, "alimentação"],
  [/^(uber|99|gasolina|combustivel|posto|onibus|metro|estacionamento|pedagio|carro)$/, "transporte"],
  [/^(farmacia|remedio|medico|consulta|exame|dentista)$/, "saúde"],
  [/^(aluguel|luz|agua|internet|condominio|gas)$/, "moradia"],
  [/^(racao|pet|veterinario|petshop)$/, "pets"],
];
/**
 * Categoria que ele escreveu ("Alimentação", "pets"). Com `frase` (junto com um print ou citando um lançamento),
 * vale também "isso é mercado", "coloca em transporte" e os apelidos (mercado = alimentação).
 */
export function categoriaDita(texto: string, frase = false) {
  let t = semAcento(texto).replace(/[.!?]+$/, "").trim();
  if (frase) t = t.replace(/^(isso|esse|essa|esses|essas|foi|era)?\s*(e|eh)\s+(de\s+|do\s+|da\s+)?|^(coloca|poe|muda|marca|joga)\s+(em|para|pra|como|no|na)\s+/, "").replace(/^(o|a|um|uma)\s+/, "").trim();
  if (!t || t.split(/\s+/).length > 3) return null;
  const fora = new Set(categoriasFora());
  const direta = listarCategorias().map((c) => c.nome).filter((c) => !fora.has(c)).find((c) => semAcento(c) === t || semAcento(c) + "s" === t);
  return direta ?? (frase ? (APELIDOS.find(([r]) => r.test(t))?.[1] ?? null) : null);
}

/** valor escrito em reais: 1000, 1.000, 1.000,50, 500,00, 1 mil, 1,5 mil */
export function valorDito(texto: string) {
  const m = /(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:,\d{1,2})?)(\s*mil\b|k\b)?/i.exec(texto.replace(/R\$\s*/gi, ""));
  if (!m) return null;
  const v = Number(m[1].replace(/\./g, "").replace(",", "."));
  return m[2] ? v * 1000 : v;
}

/** último aviso automático com lançamento, nas últimas 2 horas ("faz o encontro" sem citar) */
function txDoUltimoAviso() {
  const r = db
    .prepare("SELECT dados FROM conversa WHERE papel = 'assistant' AND dados LIKE '%\"tx\":%' AND criado_em > datetime('now', '-2 hours') ORDER BY id DESC LIMIT 1")
    .get() as { dados: string } | undefined;
  return r ? (JSON.parse(r.dados).tx as number) ?? null : null;
}


const SALDO = /\b(como|qual|quanto)\b.{0,25}\bsaldo\b|^\s*(meu\s+)?saldo\s*\??\s*$/i;
const APLIQUEI = /\b(apliquei|guardei|investi|coloquei na caixinha)\b/i;
const ENCONTRO = /\bencontro\b|\bconcilia/i;
// "dá pra eu gastar 300 no fim de semana?", "posso comprar 2.500 hoje?" (à vista; parcelado vai para o modelo)
const GASTAR = /\b(posso|d[aá] (pra|para)( eu)?|consigo|tenho como|cabe)\s+(gastar|comprar|torrar|pagar|usar)\b/i;
// "quanto eu guardo?", "tenho que guardar quanto?", "quanto falta guardar este mês?"
const GUARDAR = /\bquanto\b[^?.!]{0,30}\bguard(ar|o)\b|\bguardar\b[^?.!]{0,20}\bquanto\b/i;

/**
 * Pedido que tem resposta pronta: devolve o texto (no formato fixo) ou null para seguir para o modelo.
 * `alterou` diz se mexeu em dado (o painel recarrega).
 */
export function respostaRapida(texto: string): { texto: string; alterou: boolean } | null {
  const { tx: citado, resto } = semCitacao(texto);
  if (/\bdetalh/i.test(resto)) return null;
  const escolha = opcaoEscolhida(resto);
  if (escolha) return { texto: executar(escolha), alterou: escolha.tipo !== "nada" };
  if (SALDO.test(resto) && !/caju|cart[aã]o|fatura/i.test(resto)) return { texto: fmtSaldo(), alterou: false };
  if (APLIQUEI.test(resto) && !/\bquanto\b/i.test(resto)) {
    const v = valorDito(resto);
    if (!v) return null;
    const r = registrarAplicacao({ valor: v });
    if (r.duplicada) return { texto: perguntaAplicacaoRepetida(v, r.data), alterou: false };
    const linhas = fmtGuardar();
    return linhas ? { texto: linhas, alterou: true } : { texto: `✅ Aplicação de **${real(r.valor)}** contada`, alterou: true };
  }
  if (GASTAR.test(resto) && !/parcel|\b\d+\s*x\b|vezes|cart[aã]o/i.test(resto)) {
    const v = valorDito(resto.slice(resto.search(GASTAR)));
    if (v) return { texto: fmtGasto(v, dataDoGasto(resto)), alterou: false };
  }
  if (GUARDAR.test(resto)) {
    const f = fmtGuardar();
    return f ? { texto: f, alterou: false } : null;
  }
  if (ENCONTRO.test(resto)) {
    const r = encontro(resto, citado ?? txDoUltimoAviso());
    return r ? { texto: r, alterou: !r.startsWith("❓") } : null;
  }
  const cat = categoriaDita(resto, !!citado);
  if (cat) {
    // citando um lançamento: é a categoria dele; sozinha: o resumo da categoria (com imagem, o comprovante cuida)
    if (citado) return { texto: categorizar([citado], cat), alterou: true };
    const f = fmtCategoria(cat);
    return f ? { texto: f, alterou: false } : null;
  }
  return null;
}

/**
 * Comprovante com uma palavra que é categoria ("Alimentação"): o lançamento do comprovante (o que o app acabou
 * de lançar, ou o mesmo que já veio pelo banco ou pela notificação) vai para essa categoria.
 */
export function comprovanteNaCategoria(ids: number[], itens: { tipo: string; valor: number; data: string }[], categoria: string) {
  const achados = [...ids];
  // não lançado (comprovante sem a conta): procura o mesmo pagamento já no app (valor igual, até 3 dias antes)
  if (!achados.length)
    for (const i of itens) {
      const t = db
        .prepare(
          `SELECT id FROM transacoes WHERE tipo = ? AND abs(valor - ?) < 0.01 AND data BETWEEN date(?, '-3 days') AND date(?, '+1 day')
           ORDER BY abs(julianday(data) - julianday(?)), id DESC LIMIT 1`,
        )
        .get(i.tipo, i.valor, i.data, i.data, i.data) as { id: number } | undefined;
      if (t) achados.push(t.id);
    }
  return achados.length ? categorizar(achados, categoria) : null;
}

// ---------- texto do modelo ----------
/** Sem "Entendi", "Pronto" e desculpas no começo; no máximo 4 linhas, salvo se ele pediu "detalha". */
export function enxugar(resposta: string, pedido: string) {
  let t = resposta
    .replace(/^\s*(entendi|pronto|certo|ok|beleza|perfeito|claro|feito)\b[,.!:]?\s*/i, "")
    .replace(/^\s*(desculp[ae]|me desculpe|peço desculpas)[^.!\n]*[.!]\s*/i, "")
    .trim();
  t = t.charAt(0).toUpperCase() + t.slice(1);
  if (/\bdetalh/i.test(pedido)) return t;
  const linhas = t.split("\n").map((l) => l.trimEnd()).filter((l) => l.trim());
  return linhas.slice(0, 4).join("\n");
}

/** Haiku para o que é só classificar ("isso é mercado", "coloca em pets"); Sonnet para conta, planejamento e o que for ambíguo. */
export function precisaDoModeloForte(texto: string) {
  const { resto } = semCitacao(texto);
  const curto = resto.split(/\s+/).length <= 8;
  const classificar = /^(isso|esse|essa|esses|essas|é|e|coloca|põe|poe|muda|troca|categoria|marca)\b/i.test(resto) && !/\d{3,}|quanto|posso|plano|m[eê]s que vem|guardar|sobra|parcel/i.test(resto);
  return !(curto && classificar);
}
