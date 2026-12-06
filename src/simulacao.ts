// "Posso comprar?": o impacto de uma compra antes de fazer, nos envelopes deste mês e nos próximos meses.
// À vista sai do envelope da categoria; parcelada no cartão vira compromisso nos meses seguintes,
// como as outras parcelas (ficam fora dos envelopes e saem do que sobraria para guardar).
import { envelopesDoMes, envelopesFuturos } from "./envelopes.ts";
import { brl } from "./util.ts";

const r2 = (v: number) => Math.round(v * 100) / 100;
const nomeMes = (mes: string) =>
  new Date(`${mes}-15T12:00:00Z`).toLocaleDateString("pt-BR", { month: "long", year: "numeric", timeZone: "UTC" });

export function simularCompra(p: { valor: number; parcelas?: number; categoria?: string; descricao?: string }) {
  const v = envelopesDoMes();
  if (!v) return { erro: "Ainda não há plano com limites por categoria." };
  const valor = r2(p.valor);
  const n = Math.max(1, Math.min(Math.round(p.parcelas ?? 1), 24));
  const extra = Math.max(v.sem_destino, 0); // o que sobra além do mínimo de guardar este mês
  const minimo = v.guardar.minimo;

  // ---- à vista (débito, Pix ou 1x no cartão): sai do envelope da categoria ----
  const cat = p.categoria ? v.categorias.find((c) => c.categoria === p.categoria) : undefined;
  const aVista = (() => {
    const base = cat ? cat.resta : 0;
    const falta = r2(Math.max(valor - Math.max(base, 0), 0));
    if (cat && !falta)
      return {
        veredito: "cabe" as const,
        de_onde: `envelope ${cat.categoria}`,
        resta_no_envelope: r2(cat.resta - valor),
        por_dia_depois: r2((cat.resta - valor) / v.dias_restantes),
      };
    if (falta <= extra)
      return {
        veredito: "cabe_guardando_menos" as const,
        de_onde: cat ? `envelope ${cat.categoria} (até zerar) e o resto do que sobraria para guardar` : "do que sobraria para guardar (categoria sem limite)",
        falta_no_envelope: cat ? falta : null,
        guardar_antes: v.guardar.a_guardar,
        guardar_depois: r2(v.guardar.a_guardar - falta),
      };
    const outros = r2(v.categorias.filter((c) => c !== cat).reduce((s, c) => s + Math.max(c.resta, 0), 0));
    return {
      veredito: falta - extra <= outros ? ("so_apertando_outros" as const) : ("nao_cabe" as const),
      falta: r2(falta - extra),
      outros_envelopes_somam: outros,
      guardar_depois: minimo,
    };
  })();

  // ---- parcelado no cartão: uma parcela por mês, a partir deste ----
  const parcelado = (() => {
    if (n === 1) return null;
    const parcela = r2(valor / n);
    const futuros = envelopesFuturos(n - 1).slice(0, n - 1);
    const meses = [
      { mes: v.mes, sobra_antes: v.sem_destino },
      ...futuros.map((f) => ({ mes: f.mes, sobra_antes: f.sobra })),
    ].map((m) => {
      const depois = r2(m.sobra_antes - parcela);
      // sobra já desconta o mínimo de guardar: abaixo de zero, guarda menos que o mínimo; abaixo de -mínimo, falta dinheiro.
      // mês que já não fecha sem a compra é problema do plano (limites altos para o salário base), não da parcela
      const situacao =
        m.sobra_antes < 0 ? "mes_ja_nao_fechava" : depois >= 0 ? "ok" : depois >= -minimo ? "guarda_menos_que_o_minimo" : "falta_dinheiro";
      return { mes: nomeMes(m.mes), sobra_antes: r2(m.sobra_antes), sobra_depois: depois, situacao };
    });
    const causados = meses.filter((m) => m.situacao === "guarda_menos_que_o_minimo" || m.situacao === "falta_dinheiro");
    const jaApertados = meses.filter((m) => m.situacao === "mes_ja_nao_fechava");
    return {
      parcela,
      parcelas: n,
      ultima: meses.at(-1)?.mes,
      // veredito só pelo que a compra causa; meses que já não fechavam vão à parte
      veredito: causados.some((m) => m.situacao === "falta_dinheiro")
        ? "nao_cabe"
        : jaApertados.length
          ? "piora_meses_que_ja_nao_fecham"
          : causados.length
            ? "cabe_guardando_menos"
            : "cabe",
      meses_que_ja_nao_fechavam: jaApertados.map((m) => `${m.mes} (falta ${brl(-m.sobra_antes)} antes da compra)`),
      aviso_meses_apertados: jaApertados.length
        ? "Esses meses já não fecham sem a compra: o plano (limites dos envelopes) passa do salário base. A parcela aumenta a falta, mas o ajuste de verdade é nos limites."
        : null,
      meses,
      menor_sobra: meses.reduce((a, m) => (m.sobra_depois < a.sobra_depois ? m : a)),
      parcelas_por_mes_depois: r2(v.parcelas.total + parcela),
    };
  })();

  return {
    compra: { valor, parcelas: n, categoria: cat?.categoria ?? p.categoria ?? null, descricao: p.descricao ?? null },
    mes_atual: {
      livre_para_gastar: v.livre,
      dias_restantes: v.dias_restantes,
      envelope: cat ? { categoria: cat.categoria, limite: cat.limite, gasto: cat.gasto, resta: cat.resta } : null,
      guardar: { minimo, previsto_guardar: v.guardar.a_guardar },
      parcelas_ja_no_mes: v.parcelas.total,
    },
    a_vista: aVista,
    parcelado,
    observacao:
      "Meses futuros usam o salário base (sem hora extra) e o que está previsto. 'sobra' já desconta contas fixas, parcelas, limites dos envelopes e o mínimo de guardar.",
    resumo_para_resposta: [
      aVista.veredito === "cabe" ? `À vista cabe no envelope (${brl(valor)}).` : aVista.veredito === "nao_cabe" ? "À vista não cabe este mês." : "",
      parcelado ? `Parcelado: ${n}x de ${brl(parcelado.parcela)}, menor sobra ${brl(parcelado.menor_sobra.sobra_depois)} em ${parcelado.menor_sobra.mes}.` : "",
    ]
      .filter(Boolean)
      .join(" "),
  };
}
