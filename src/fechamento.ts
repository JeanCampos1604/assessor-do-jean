// Fechamento do mês: no dia 1, quanto entrou, quanto foi guardado, como ficou cada envelope
// e uma sugestão de limites para o mês novo (pela média dos últimos 3 meses), aplicada com um toque.
import { db, getParam } from "./db.ts";
import { quantoPossoGastar } from "./planejamento.ts";
import { entradasReais, somaMes } from "./caixa.ts";
import { guardadoNoMes, guardarMinimo } from "./envelopes.ts";
import { agoraLocal, brl } from "./util.ts";

const r2 = (v: number) => Math.round(v * 100) / 100;
const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
export const nomeMes = (mes: string) => new Date(`${mes}-15T12:00:00Z`).toLocaleDateString("pt-BR", { month: "long", timeZone: "UTC" });

/** limites a aplicar: categoria -> valor novo (usado pelo botão "Aplicar") */
export interface Ajuste { categoria: string; atual: number; sugerido: number; media: number }

export type Fechamento = ReturnType<typeof calcular>;

export function fechamentoDoMes(mesPedido?: string): Fechamento | { erro: string } {
  const atual = agoraLocal().data.slice(0, 7);
  const mes = mesPedido && /^\d{4}-\d{2}$/.test(mesPedido) && mesPedido < atual ? mesPedido : somaMes(atual, -1);
  const s = quantoPossoGastar(undefined, mes);
  if ("erro" in s) return { erro: String(s.erro) };
  return calcular(mes, s);
}

function calcular(mes: string, s: Exclude<ReturnType<typeof quantoPossoGastar>, { erro: string }>) {

  const entradas = r2(entradasReais(mes).reduce((t, e) => t + e.valor, 0));
  const guardado = guardadoNoMes(mes);
  // o que era para guardar no mês: a mesma conta da tela inicial, das metas e do chat (guardada pelas metas no mês)
  const plano = getParam(`metas_plano_${mes}`);
  const minimo = plano ? Number(JSON.parse(plano).a_guardar) || 0 : guardarMinimo();
  const categorias = s.categorias
    .map((c) => ({ categoria: c.categoria, limite: c.limite_num, gasto: c.gasto_num, saldo: r2(c.limite_num - c.gasto_num) }))
    .sort((a, b) => a.saldo - b.saldo);
  const semLimite = s.gastos_sem_limite.filter((g) => g.gasto_num > 0).sort((a, b) => b.gasto_num - a.gasto_num);

  // média dos últimos 3 meses fechados (este incluído), sem parcelas nem contas fixas, como nos envelopes
  const meses = [mes, somaMes(mes, -1), somaMes(mes, -2)];
  const historico = meses.map((m) => quantoPossoGastar(undefined, m));
  // categorias pagas também com o Caju: mês em que o Caju não estava no app tem o gasto incompleto
  const doCaju = new Set(CAJU_CATEGORIAS);
  const cajuNoMes = (m: string) => !!db.prepare("SELECT 1 FROM transacoes WHERE conta_id LIKE 'caju%' AND data LIKE ? LIMIT 1").get(`${m}-%`);
  const semCaju = meses.filter((m) => !cajuNoMes(m));
  const ajustes: Ajuste[] = [];
  for (const c of categorias) {
    const gastos = historico
      .map((h, i) => ("erro" in h || (doCaju.has(c.categoria) && semCaju.includes(meses[i])) ? null : (h.categorias.find((x) => x.categoria === c.categoria)?.gasto_num ?? 0)))
      .filter((g) => g != null) as number[];
    // mês sem nenhum lançamento costuma ser mês sem dados (antes de conectar o banco): não entra na média
    const comDados = gastos.filter((g) => g > 0);
    if (comDados.length < 2) continue;
    const media = r2(comDados.reduce((t, g) => t + g, 0) / comDados.length);
    const sugerido = Math.ceil((media * 1.05) / 10) * 10; // 5% de folga, arredondado para cima de 10 em 10
    if (Math.abs(sugerido - c.limite) >= Math.max(20, c.limite * 0.15)) ajustes.push({ categoria: c.categoria, atual: c.limite, sugerido, media });
  }

  return {
    mes,
    nome: nomeMes(mes),
    entradas,
    guardado,
    minimo,
    bateu_minimo: guardado >= minimo,
    gasto_envelopes: r2(categorias.reduce((t, c) => t + c.gasto, 0)),
    limite_envelopes: r2(categorias.reduce((t, c) => t + c.limite, 0)),
    estouraram: categorias.filter((c) => c.saldo < 0).map((c) => c.categoria),
    categorias,
    fora_do_plano: semLimite.slice(0, 4).map((g) => ({ categoria: g.categoria, gasto: g.gasto_num })),
    ajustes,
    ajustes_diferenca_mensal: r2(ajustes.reduce((t, a) => t + a.sugerido - a.atual, 0)),
    // o próprio mês sem o Caju: alimentação e transporte ficam incompletos
    caju_incompleto: semCaju.includes(mes),
  };
}

const CAJU_CATEGORIAS = ["alimentação", "transporte"];

/** Texto do WhatsApp (e do chat do painel). */
export function textoFechamento(f: Fechamento) {
  const guardou =
    f.guardado > 0
      ? `guardou *${brl(f.guardado)}* ${f.bateu_minimo ? "✅" : `(o plano era ${brl(f.minimo)} ⚠️)`}`
      : `não achei nada guardado como investimento ⚠️${f.guardado < 0 ? ` (resgate de ${brl(-f.guardado)})` : ""}`;
  const l: string[] = [`*Fechamento de ${f.nome}*`, `Entrou ${brl(f.entradas)} · ${guardou}`, "", "*Envelopes*"];
  for (const c of f.categorias)
    l.push(c.saldo < 0 ? `⚠️ ${cap(c.categoria)}: passou ${brl(-c.saldo)} (${brl(c.gasto)} de ${brl(c.limite)})` : `✅ ${cap(c.categoria)}: ${brl(c.gasto)} de ${brl(c.limite)}`);
  if (f.caju_incompleto) l.push(`_O Caju ainda não estava no app em ${f.nome}: ${CAJU_CATEGORIAS.join(" e ")} ficaram incompletos._`);
  if (f.fora_do_plano.length) l.push(`Fora do plano: ${f.fora_do_plano.map((g) => `${g.categoria} ${brl(g.gasto)}`).join(" · ")}`);
  if (f.ajustes.length) {
    l.push("", `*Sugestão de limites para ${nomeMes(somaMes(f.mes, 1))}*`);
    for (const a of f.ajustes) l.push(`- ${cap(a.categoria)}: ${brl(a.atual)} → ${brl(a.sugerido)} (média ${brl(a.media)})`);
    const d = f.ajustes_diferenca_mensal;
    if (d) l.push(d > 0 ? `Somam ${brl(d)} a mais por mês, que saem do que sobraria para guardar.` : `Liberam ${brl(-d)} por mês, que vão para guardar.`);
  } else l.push("", "Os limites estão de acordo com o que você gasta: nada a ajustar.");
  return l.join("\n");
}

/** Uma linha só, para o modelo pago do WhatsApp (sem quebra de linha) ou a notificação do app. */
export function resumoFechamento(f: Fechamento) {
  const est = f.estouraram.length ? `${f.estouraram.length} ${f.estouraram.length === 1 ? "envelope passou" : "envelopes passaram"}` : "todos os envelopes no limite";
  const g = f.guardado > 0 ? `guardou ${brl(f.guardado)}` : "nada guardado como investimento";
  return `fechamento de ${f.nome}: ${g} e ${est}${f.ajustes.length ? `; tenho ${f.ajustes.length} ${f.ajustes.length === 1 ? "ajuste" : "ajustes"} de limite para sugerir` : ""}. Mande "fechamento" para ver tudo`;
}

/** Aplica os limites sugeridos (o botão do fechamento). */
export function aplicarLimites(itens: { categoria: string; valor: number }[]) {
  const up = db.prepare(
    "INSERT INTO orcamentos (categoria, valor_mensal) VALUES (?, ?) ON CONFLICT(categoria) DO UPDATE SET valor_mensal = excluded.valor_mensal",
  );
  let n = 0;
  for (const i of itens) if (i.valor > 0 && db.prepare("SELECT 1 FROM orcamentos WHERE categoria = ?").get(i.categoria)) n += Number(up.run(i.categoria, i.valor).changes);
  return { ajustados: n };
}
