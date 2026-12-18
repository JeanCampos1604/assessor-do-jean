// Ferramentas financeiras que o chat do painel pode pedir. Cada uma = schema JSON + função executora.
// O modelo só devolve JSON pedindo a ferramenta; quem valida e executa é o servidor (chat.ts).
// Para criar uma capacidade nova, adicione uma entrada aqui.
import { contasComSaldo, db } from "./db.ts";
import { aprender } from "./categorizacao.ts";
import { categoriaExiste, categoriasFora, criarCategoria, listarCategorias, nomesCategorias } from "./categorias.ts";
import * as plano from "./planejamento.ts";
import * as caixa from "./caixa.ts";
import { agoraLocal, brl } from "./util.ts";
import { lancarDoPrint, type ItemPrint, type SaldoPrint } from "./print.ts";
import { simularCompra } from "./simulacao.ts";
import { aplicarLimites, fechamentoDoMes } from "./fechamento.ts";
import * as metas from "./metas.ts";
import * as agenda from "./agenda.ts";
import { pesquisar } from "./pesquisa.ts";
import * as vinc from "./vinculos.ts";
import * as bolsos from "./bolsos.ts";
import * as notas from "./anotacoes.ts";
import { registrarAplicacao } from "./aplicacoes.ts";
import { saldoGrafico } from "./saldo.ts";
import { fmtGasto, fmtGuardar, fmtSaldo, perguntaAplicacaoRepetida } from "./respostas.ts";
import { simularGasto } from "./saldo.ts";

type Schema = { type: "object"; properties: Record<string, any>; required?: string[] };
export interface Ferramenta {
  name: string;
  description: string;
  /** rótulo curto mostrado no chat ("Consultou lançamentos") */
  rotulo: string;
  input_schema: () => Schema;
  /** altera dados (o painel recarrega depois) */
  escreve?: boolean;
  /** uso interno do servidor (ex.: lançamentos de um print): não é oferecida ao modelo */
  interna?: boolean;
  /** só executa depois que o usuário aperta o botão de confirmação no painel; devolve o texto do botão */
  confirmar?: (input: any) => string | Promise<string>;
  exec: (input: any) => unknown;
}

const data = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Data YYYY-MM-DD" };
const categoria = () => ({ type: "string", enum: nomesCategorias() });
const id = { type: "integer", minimum: 1 };

function transacao(id: number) {
  return db.prepare("SELECT id, tipo, valor, descricao, categoria, data, conta FROM transacoes WHERE id = ?").get(id) as
    | { id: number; tipo: string; valor: number; descricao: string; categoria: string; data: string; conta: string | null }
    | undefined;
}
const dataBr = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;

export const ferramentas: Ferramenta[] = [
  {
    name: "listar_transacoes",
    rotulo: "Consultou lançamentos",
    description: "Lista lançamentos (manuais, do banco e do Caju) num período, com filtros opcionais. Devolve o id, que as outras ferramentas usam.",
    input_schema: () => ({
      type: "object",
      properties: {
        de: data,
        ate: data,
        tipo: { type: "string", enum: ["despesa", "receita"] },
        categoria: { type: "string" },
        busca: { type: "string", maxLength: 80, description: "Trecho da descrição" },
        limite: { type: "integer", minimum: 1, maximum: 200 },
      },
      required: ["de", "ate"],
    }),
    exec: (i) => {
      const where = ["data BETWEEN ? AND ?"];
      const args: (string | number)[] = [i.de, i.ate];
      if (i.tipo) (where.push("tipo = ?"), args.push(i.tipo));
      if (i.categoria) (where.push("categoria = ?"), args.push(i.categoria));
      if (i.busca) (where.push("descricao LIKE ?"), args.push(`%${i.busca}%`));
      args.push(Math.min(i.limite ?? 40, 200));
      return db
        .prepare(
          `SELECT id, tipo, valor, descricao, categoria, data, conta, origem, pendente FROM transacoes
           WHERE ${where.join(" AND ")} ORDER BY data DESC, id DESC LIMIT ?`,
        )
        .all(...args);
    },
  },
  {
    name: "resumo_financeiro",
    rotulo: "Somou o período",
    description:
      "Totais de entradas e saídas por categoria num período, com o orçamento mensal de cada categoria. Categorias do grupo 'fora' (transferências, pagamento de fatura, investimentos) aparecem à parte e não entram nos totais.",
    input_schema: () => ({ type: "object", properties: { de: data, ate: data }, required: ["de", "ate"] }),
    exec: (i) => {
      const fora = new Set(categoriasFora());
      const porCat = db
        .prepare(
          `SELECT tipo, categoria, ROUND(SUM(valor),2) total, COUNT(*) qtd FROM transacoes
           WHERE data BETWEEN ? AND ? GROUP BY tipo, categoria ORDER BY total DESC`,
        )
        .all(i.de, i.ate) as { tipo: string; categoria: string; total: number; qtd: number }[];
      const orc = Object.fromEntries(
        (db.prepare("SELECT categoria, valor_mensal FROM orcamentos").all() as any[]).map((o) => [o.categoria, o.valor_mensal]),
      );
      const dentro = porCat.filter((x) => !fora.has(x.categoria));
      const receitas = dentro.filter((x) => x.tipo === "receita").reduce((s, x) => s + x.total, 0);
      const despesas = dentro.filter((x) => x.tipo === "despesa").reduce((s, x) => s + x.total, 0);
      return {
        periodo: `${i.de} a ${i.ate}`,
        entradas: brl(receitas),
        saidas: brl(despesas),
        saldo: brl(receitas - despesas),
        categorias: dentro.map((x) => ({ ...x, orcamento_mensal: x.tipo === "despesa" ? (orc[x.categoria] ?? null) : undefined })),
        fora_dos_totais: porCat.filter((x) => fora.has(x.categoria)),
      };
    },
  },
  {
    name: "registrar_transacao",
    rotulo: "Registrou lançamento",
    escreve: true,
    description:
      "Registra manualmente uma despesa ou receita (dinheiro vivo, Pix recebido de alguém...). Lançamentos das contas conectadas entram sozinhos: só registre o que não vai aparecer no extrato, ou quando o usuário pedir.",
    input_schema: () => ({
      type: "object",
      properties: {
        tipo: { type: "string", enum: ["despesa", "receita"] },
        valor: { type: "number", exclusiveMinimum: 0, maximum: 1_000_000, description: "Valor positivo em reais" },
        descricao: { type: "string", maxLength: 120 },
        categoria: categoria(),
        data: { ...data, description: "Data do lançamento (padrão: hoje)" },
        conta: { type: "string", maxLength: 60, description: "Conta ou meio de pagamento, opcional" },
      },
      required: ["tipo", "valor", "descricao", "categoria"],
    }),
    exec: (i) => {
      const d = i.data ?? agoraLocal().data;
      const r = db
        .prepare("INSERT INTO transacoes (tipo, valor, descricao, categoria, data, conta) VALUES (?, ?, ?, ?, ?, ?)")
        .run(i.tipo, Math.round(i.valor * 100) / 100, i.descricao, i.categoria, d, i.conta ?? null);
      return { ok: true, id: Number(r.lastInsertRowid), data: d };
    },
  },
  {
    name: "editar_transacao",
    rotulo: "Corrigiu lançamento",
    escreve: true,
    description:
      "Corrige categoria, descrição, valor ou data de um lançamento. Ao corrigir a categoria, o sistema aprende: lançamentos importados com a mesma descrição passam a usar essa categoria.",
    input_schema: () => ({
      type: "object",
      properties: {
        id,
        categoria: categoria(),
        descricao: { type: "string", maxLength: 120 },
        valor: { type: "number", exclusiveMinimum: 0, maximum: 1_000_000 },
        data,
      },
      required: ["id"],
    }),
    exec: (i) => {
      const atual = transacao(i.id);
      if (!atual) return { erro: "lançamento não encontrado" };
      const sets: string[] = [];
      const args: (string | number)[] = [];
      for (const k of ["categoria", "descricao", "valor", "data"] as const) if (i[k] != null) (sets.push(`${k} = ?`), args.push(i[k]));
      if (!sets.length) return { erro: "nada para alterar" };
      db.prepare(`UPDATE transacoes SET ${sets.join(", ")} WHERE id = ?`).run(...args, i.id);
      const outras = i.categoria ? aprender(atual.descricao, i.categoria, i.id) : 0;
      return { ok: true, regra_aprendida: !!i.categoria, outros_iguais_reclassificados: outras };
    },
  },
  {
    name: "apagar_transacao",
    rotulo: "Pediu para apagar lançamento",
    escreve: true,
    description: "Apaga um lançamento pelo id. Não apaga na hora: o usuário confirma num botão do painel.",
    input_schema: () => ({ type: "object", properties: { id }, required: ["id"] }),
    confirmar: (i) => {
      const t = transacao(i.id);
      if (!t) throw new Error("lançamento não encontrado");
      return `Apagar "${t.descricao}" · ${brl(t.valor)} em ${dataBr(t.data)}`;
    },
    exec: (i) => ({ apagadas: Number(db.prepare("DELETE FROM transacoes WHERE id = ?").run(i.id).changes) }),
  },
  {
    name: "definir_orcamento",
    rotulo: "Ajustou orçamento",
    escreve: true,
    description: "Define o limite mensal de uma categoria de gasto (valor 0 tira o limite).",
    input_schema: () => ({
      type: "object",
      properties: { categoria: categoria(), valor_mensal: { type: "number", minimum: 0, maximum: 1_000_000 } },
      required: ["categoria", "valor_mensal"],
    }),
    exec: (i) => {
      if (!i.valor_mensal) db.prepare("DELETE FROM orcamentos WHERE categoria = ?").run(i.categoria);
      else
        db.prepare(
          "INSERT INTO orcamentos (categoria, valor_mensal) VALUES (?, ?) ON CONFLICT(categoria) DO UPDATE SET valor_mensal = excluded.valor_mensal",
        ).run(i.categoria, i.valor_mensal);
      return { ok: true };
    },
  },
  {
    name: "saldos_bancarios",
    rotulo: "Viu os saldos",
    description: "Saldo das contas, limites dos cartões e investimentos, conforme a última sincronização.",
    input_schema: () => ({ type: "object", properties: {} }),
    exec: () => ({
      // saldo já desconta o que foi pago por comprovante depois da sincronização (pendente; saldo_banco é o do banco)
      contas: contasComSaldo().map(({ nome, tipo, saldo, limite, disponivel, atualizado, pendente, saldo_banco }: any) => ({ nome, tipo, saldo, limite, disponivel, atualizado, pendente, saldo_banco })),
      investimentos: db.prepare("SELECT nome, saldo, atualizado FROM investimentos ORDER BY saldo DESC").all(),
    }),
  },
  {
    name: "listar_categorias",
    rotulo: "Viu as categorias",
    description: "Lista as categorias com o grupo (despesa, receita ou fora dos totais) e quantos lançamentos cada uma tem.",
    input_schema: () => ({ type: "object", properties: {} }),
    exec: () => listarCategorias(),
  },
  {
    name: "criar_categoria",
    rotulo: "Criou categoria",
    escreve: true,
    description: "Cria uma categoria nova. Use só quando o usuário pedir ou concordar.",
    input_schema: () => ({
      type: "object",
      properties: { nome: { type: "string", maxLength: 40 }, grupo: { type: "string", enum: ["despesa", "receita", "fora"] } },
      required: ["nome"],
    }),
    exec: (i) => criarCategoria(i),
  },

  // ---------------- PLANEJAMENTO ----------------
  {
    name: "ver_calendario",
    rotulo: "Abriu o calendário",
    description: "Saídas e entradas de um mês (YYYY-MM) na data em que o dinheiro realmente sai: faturas no vencimento, contas fixas e previstos.",
    input_schema: () => ({ type: "object", properties: { mes: { type: "string", pattern: "^\\d{4}-\\d{2}$" } } }),
    exec: (i) => {
      const c = caixa.calendario(i.mes ?? agoraLocal().data.slice(0, 7));
      return { ...c, eventos: c.eventos.map(({ itens, ...e }) => e) };
    },
  },
  {
    name: "ver_cartoes",
    rotulo: "Conferiu os cartões",
    description: "Por cartão: fatura aberta, fechamento, vencimento, melhor dia de compra, limite disponível e 'limiteReal' (quanto cabe sem apertar o mês em que a fatura vence). Inclui a projeção dos próximos 3 meses.",
    input_schema: () => ({ type: "object", properties: {} }),
    exec: () => caixa.resumoCartoes(),
  },
  {
    name: "salvar_previsto",
    rotulo: "Anotou no calendário",
    escreve: true,
    description: "Anota uma entrada esperada (13º, reembolso, venda), um gasto que a pessoa acha que vai ter (aniversário, presente, passeio) ou uma conta a pagar, com data. Preencha a categoria do gasto. Se disser que vai pagar no cartão, informe cartao (nome); sem isso conta como saída da conta. mensal=true repete todo mês. Para corrigir um que já existe (valor do boleto, data), mande o id dele (de listar_previstos) e só os campos que mudam; nunca crie outro igual.",
    input_schema: () => ({
      type: "object",
      properties: {
        id: { type: "integer", minimum: 1 },
        tipo: { type: "string", enum: ["receita", "despesa"] },
        nome: { type: "string", maxLength: 80 },
        valor: { type: "number", exclusiveMinimum: 0, maximum: 1_000_000 },
        data,
        mensal: { type: "boolean" },
        categoria: categoria(),
        cartao: { type: "string", maxLength: 60 },
      },
      required: [],
    }),
    exec: (i) => caixa.salvarPrevisto(i),
  },
  {
    name: "marcar_conta_paga",
    rotulo: "Deu baixa na conta",
    escreve: true,
    description:
      "Marca (ou desmarca, pago=false) uma conta do calendário como paga no mês: conta fixa (ref fixa:ID), previsto (previsto:ID) ou fatura (fatura:ID); a ref vem de ver_calendario. Use para comprovante de pagamento ou 'já paguei o aluguel' quando o banco ainda não trouxe o lançamento. A conta já conta como paga na categoria e na agenda; quando o lançamento do banco chegar, ele entra no lugar.",
    input_schema: () => ({
      type: "object",
      properties: { ref: { type: "string", pattern: "^(fixa|previsto|fatura):[\\w-]+$" }, mes: { type: "string", pattern: "^\\d{4}-\\d{2}$" }, pago: { type: "boolean" } },
      required: ["ref"],
    }),
    exec: (i) => caixa.marcarPago({ ref: i.ref, mes: i.mes ?? agoraLocal().data.slice(0, 7), pago: i.pago !== false }),
  },
  {
    name: "listar_previstos",
    rotulo: "Viu os previstos",
    description:
      "Entradas e gastos previstos ativos (com id), inclusive os que serão pagos no cartão. gasto_ligado = soma dos gastos já ligados a ele (todos os meses); qtd_ligados = quantos. Use antes de corrigir um previsto. Para saber QUAIS gastos são de um previsto, use gastos_do_previsto.",
    input_schema: () => ({ type: "object", properties: {} }),
    exec: () =>
      db
        .prepare(
          `SELECT p.id, p.tipo, p.nome, p.valor, p.data, p.mensal, p.categoria, p.cartao,
                  round(coalesce(sum(pp.valor), 0), 2) gasto_ligado, count(pp.tx_id) qtd_ligados
           FROM previstos p LEFT JOIN previsto_partes pp ON pp.previsto_id = p.id
           WHERE p.ativo = 1 GROUP BY p.id ORDER BY p.data`,
        )
        .all(),
  },
  {
    name: "gastos_do_previsto",
    rotulo: "Abriu o previsto",
    description:
      "Um gasto previsto por dentro: 'ligados' são os gastos já colocados nele (cada um com id, data, loja e valor), gasto_ligado/falta/passou_do_previsto são a conta exata, e 'candidatos' são os gastos de 3 dias antes até 1 dia depois da data que ainda não estão em previsto nenhum e podem ser dele. Use para 'quanto gastei no aniversário', 'quanto economizei na viagem', 'o que já entrou no previsto X'.",
    input_schema: () => ({
      type: "object",
      properties: { previsto: id, mes: { type: "string", pattern: "^[0-9]{4}-[0-9]{2}$", description: "só para previsto mensal" } },
      required: ["previsto"],
    }),
    exec: (i) => vinc.gastosDoPrevisto(i),
  },
  {
    name: "quanto_posso_gastar",
    rotulo: "Conferiu o plano do mês",
    description: "Quanto ainda dá para gastar neste mês (total e por categoria), quanto por dia até o fim do mês e o percentual usado de cada limite. O limite e o restante são só o dia a dia (variável); fixas_num são as contas fixas da categoria (ex.: moradia = aluguel e internet) e fixas_pagas_num o que delas já saiu. Custo da categoria no mês = limite + fixas_num. Ao mudar um limite, mude só a parte do dia a dia.",
    input_schema: () => ({ type: "object", properties: { categoria: { type: "string" } } }),
    exec: (i) => plano.quantoPossoGastar(i.categoria),
  },
  {
    name: "gerar_plano",
    rotulo: "Montou o plano",
    escreve: true,
    description:
      "Planejamento mensal: renda − despesas fixas − meta de poupança = disponível para o variável, distribuído em limites por categoria conforme o histórico. Rode com aplicar=false para mostrar a proposta; só use aplicar=true depois que o usuário aprovar (substitui todos os limites).",
    input_schema: () => ({
      type: "object",
      properties: {
        renda: { type: "number", exclusiveMinimum: 0 },
        meta_poupanca: { type: "number", minimum: 0, description: "Quanto guardar por mês, em reais" },
        meta_poupanca_pct: { type: "number", minimum: 0, maximum: 100 },
        aplicar: { type: "boolean" },
      },
    }),
    exec: (i) => plano.gerarPlano(i),
  },
  {
    name: "listar_despesas_fixas",
    rotulo: "Viu as contas fixas",
    description: "Despesas fixas cadastradas (com id), o total mensal e se cada uma já foi paga neste mês.",
    input_schema: () => ({ type: "object", properties: {} }),
    exec: () => plano.listarFixas(),
  },
  {
    name: "detectar_despesas_fixas",
    rotulo: "Procurou contas fixas",
    description: "Sugere despesas que se repetem todo mês com valor parecido. Mostre e confirme com o usuário antes de salvar.",
    input_schema: () => ({ type: "object", properties: {} }),
    exec: () => plano.detectarFixas(),
  },
  {
    name: "salvar_despesa_fixa",
    rotulo: "Salvou conta fixa",
    escreve: true,
    description:
      "Cadastra ou atualiza uma despesa fixa mensal. Para mudar uma que já existe (valor, dia do vencimento), mande o id dela (de listar_despesas_fixas) e só os campos que mudam. Para cadastrar, mande nome, valor e categoria (e a 'chave' devolvida por detectar_despesas_fixas, quando houver). Conta que tem fim (faculdade, financiamento): ate = último mês de cobrança (AAAA-MM); \"\" tira o fim.",
    input_schema: () => ({
      type: "object",
      properties: {
        id: { type: "integer", minimum: 1 },
        nome: { type: "string", maxLength: 120 },
        valor: { type: "number", exclusiveMinimum: 0, maximum: 1_000_000 },
        categoria: categoria(),
        dia: { type: "integer", minimum: 1, maximum: 31 },
        chave: { type: "string", maxLength: 120 },
        ate: { type: "string", pattern: "^([0-9]{4}-[0-9]{2})?$" },
      },
      required: [],
    }),
    exec: (i) => plano.salvarFixa(i),
  },
  {
    name: "remover_despesa_fixa",
    rotulo: "Pediu para remover conta fixa",
    escreve: true,
    description: "Tira uma despesa fixa do planejamento pelo id. Não remove na hora: o usuário confirma num botão do painel.",
    input_schema: () => ({ type: "object", properties: { id }, required: ["id"] }),
    confirmar: (i) => {
      const f = db.prepare("SELECT nome, valor FROM despesas_fixas WHERE id = ? AND ativa = 1").get(i.id) as { nome: string; valor: number } | undefined;
      if (!f) throw new Error("despesa fixa não encontrada");
      return `Remover a conta fixa "${f.nome}" · ${brl(f.valor)}/mês`;
    },
    exec: (i) => plano.removerFixa(i.id),
  },
];

ferramentas.push(
  {
    name: "simular_compra",
    rotulo: "Simulou a compra",
    description:
      "\"Posso comprar?\": impacto de uma compra ANTES de fazer. À vista: sai do envelope da categoria (ou do que sobraria para guardar). Parcelada no cartão: a parcela entra em cada mês até a última, e mostra a sobra mês a mês. Não grava nada.",
    input_schema: () => ({
      type: "object",
      properties: {
        valor: { type: "number", exclusiveMinimum: 0, maximum: 1_000_000, description: "Valor total da compra" },
        parcelas: { type: "integer", minimum: 1, maximum: 24, description: "1 = à vista" },
        categoria: categoria(),
        descricao: { type: "string", maxLength: 120 },
      },
      required: ["valor"],
    }),
    exec: (i) => simularCompra(i),
  },
  {
    name: "fechamento_do_mes",
    rotulo: "Fez o fechamento do mês",
    description:
      "Fechamento de um mês que já acabou (padrão: o mês passado): quanto entrou, quanto guardou, gasto de cada envelope e sugestão de novos limites pela média dos últimos 3 meses. Para aplicar as sugestões, chame aplicar_limites_sugeridos.",
    input_schema: () => ({ type: "object", properties: { mes: { type: "string", pattern: "^\\d{4}-\\d{2}$" } } }),
    exec: (i) => fechamentoDoMes(i.mes),
  },
  {
    name: "aplicar_limites_sugeridos",
    rotulo: "Pediu para ajustar limites",
    escreve: true,
    description: "Aplica os novos limites sugeridos no fechamento do mês. Não aplica na hora: o usuário confirma num botão.",
    // itens: preenchido pelo servidor no confirmar (o que o botão aplica), não pelo modelo
    input_schema: () => ({ type: "object", properties: { mes: { type: "string", pattern: "^\\d{4}-\\d{2}$" }, itens: { type: "array" } } }),
    confirmar: (i) => {
      const f = fechamentoDoMes(i.mes);
      if ("erro" in f || !f.ajustes.length) throw new Error("não há ajustes sugeridos");
      // guarda os valores no pedido: o botão aplica exatamente o que foi mostrado
      i.itens = f.ajustes.map((a) => ({ categoria: a.categoria, valor: a.sugerido }));
      return `Ajustar ${f.ajustes.length} ${f.ajustes.length === 1 ? "limite" : "limites"}: ${f.ajustes.map((a) => `${a.categoria} ${brl(a.sugerido)}`).join(", ")}`;
    },
    exec: (i) => aplicarLimites((i.itens ?? []) as { categoria: string; valor: number }[]),
  },
);

// ---------- metas (divisão do guardado, só no app) ----------
const mesPrazo = { type: "string", pattern: "^\\d{4}-\\d{2}$", description: "Mês limite AAAA-MM" };
ferramentas.push(
  {
    name: "ver_saldo_dia_a_dia",
    rotulo: "Viu o saldo dia a dia",
    description:
      "Saldo da conta (bancos) de hoje até 45 dias: o de agora (já com o que entrou e saiu depois da sincronização), o menor saldo previsto e o dia, se fica negativo e quanto resgatar até quando, e as entradas e saídas grandes de cada dia. Respeita a chave com/sem hora extra. resposta_padrao é o resumo no formato certo.",
    input_schema: () => ({ type: "object", properties: {} }),
    exec: () => {
      const g = saldoGrafico();
      return {
        resposta_padrao: fmtSaldo(),
        saldo_hoje: g.saldo_hoje, minimo: g.minimo, dia_minimo: g.dia_minimo, fica_negativo_em: g.fica_negativo_em, resgatar: g.resgatar, ate: g.ate, cenario: g.cenario,
        dias_com_movimento_grande: g.dias.filter((d) => d.entradas.length || d.saidas.length).map((d) => ({ data: d.data, saldo: d.saldo, entradas: d.entradas, saidas: d.saidas })),
      };
    },
  },
  {
    name: "simular_gasto",
    rotulo: "Simulou o gasto",
    description:
      "\"Posso gastar X?\" à vista (sai da conta): refaz o saldo dia a dia com o gasto na data, até o fim do último mês negativo à frente. Diz se o saldo fica negativo, o novo menor saldo, quanto falta para fechar os meses negativos (antes e depois) e quanto resgatar até quando. resposta_padrao é a resposta pronta.",
    input_schema: () => ({
      type: "object",
      properties: { valor: { type: "number", exclusiveMinimum: 0, maximum: 1_000_000 }, data },
      required: ["valor"],
    }),
    exec: (i) => ({ ...simularGasto(i.valor, i.data), resposta_padrao: fmtGasto(i.valor, i.data) }),
  },
  {
    name: "registrar_aplicacao",
    rotulo: "Contou a aplicação",
    escreve: true,
    description:
      "\"Apliquei X\": conta uma aplicação (caixinha, CDB, RDB) feita pelo usuário. Se o banco já trouxe uma aplicação desse valor no mês, só liga as duas; senão conta como aplicada (guardado do mês, metas e saldo da conta) até a sincronização trazer o lançamento, que entra no lugar sem duplicar. Só quando o usuário conta uma aplicação NOVA; nunca por algo já dito antes na conversa nem numa pergunta (\"quanto guardar?\"). Se já há uma aplicação do mesmo valor no mês, não grava (duplicada: true) e resposta_padrao pergunta se foi outra; confirmado: true só depois de o usuário dizer que foi outra. resposta_padrao é o resumo do quanto guardar.",
    input_schema: () => ({
      type: "object",
      properties: { valor: { type: "number", exclusiveMinimum: 0, maximum: 1_000_000 }, data, confirmado: { type: "boolean" } },
      required: ["valor"],
    }),
    exec: (i) => {
      const r = registrarAplicacao(i);
      return { ...r, resposta_padrao: r.duplicada ? perguntaAplicacaoRepetida(r.valor, r.data) : fmtGuardar() };
    },
  },
  {
    name: "ver_metas",
    rotulo: "Consultou as metas",
    description:
      "Metas do dinheiro guardado: reserva de emergência (alvo automático = 3 meses de custo: fixas + limites + parcelas), objetivos com valor e prazo (ex.: carro) e investimentos (o resto). O total real das caixinhas é dividido entre elas só no app (o dinheiro não se move). Mostra saldo, quanto falta, quanto aplicar este mês em cada uma e a previsão de chegar lá.",
    input_schema: () => ({ type: "object", properties: {} }),
    exec: () => metas.estadoMetas(),
  },
  {
    name: "criar_meta",
    rotulo: "Criou uma meta",
    escreve: true,
    description: "Cria um objetivo (ex.: 'Carro', 15000, prazo 2027-12). Sem prazo, fica 12 meses. A divisão do que guardar no mês passa a incluir a meta.",
    input_schema: () => ({
      type: "object",
      properties: { nome: { type: "string", maxLength: 40 }, alvo: { type: "number", exclusiveMinimum: 0, maximum: 10_000_000 }, prazo: mesPrazo },
      required: ["nome", "alvo"],
    }),
    exec: (i) => metas.criarMeta(i),
  },
  {
    name: "editar_meta",
    rotulo: "Ajustou uma meta",
    escreve: true,
    description: "Muda nome, valor ou prazo de uma meta pelo id (de ver_metas). Na reserva, alvo 0 volta ao automático (3 meses de custo).",
    input_schema: () => ({
      type: "object",
      properties: { id, nome: { type: "string", maxLength: 40 }, alvo: { type: "number", minimum: 0, maximum: 10_000_000 }, prazo: mesPrazo },
      required: ["id"],
    }),
    exec: (i) => metas.editarMeta(i),
  },
  {
    name: "remover_meta",
    rotulo: "Pediu para remover meta",
    escreve: true,
    description: "Tira um objetivo; o que ele tinha guardado passa para investimentos. Não remove na hora: o usuário confirma num botão.",
    input_schema: () => ({ type: "object", properties: { id }, required: ["id"] }),
    confirmar: (i) => {
      const m = metas.metaPorId(i.id);
      if (!m) throw new Error("meta não encontrada");
      if (m.tipo !== "objetivo") throw new Error("a reserva e os investimentos não podem ser removidos");
      return `Remover a meta "${m.nome}" (o guardado dela vai para investimentos)`;
    },
    exec: (i) => metas.removerMeta(i.id),
  },
);

// ---------- Google Agenda ----------
const hora = { type: "string", pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$", description: "HH:MM (24 h)" };
ferramentas.push(
  {
    name: "ver_agenda",
    rotulo: "Consultou a agenda",
    description:
      "Compromissos e tarefas da agenda do Google entre duas datas (padrão: hoje). Use para 'o que tenho hoje/amanhã/esta semana' e para achar o id antes de remover. Horários em Brasília.",
    input_schema: () => ({ type: "object", properties: { de: data, ate: data, busca: { type: "string", maxLength: 80, description: "texto no título" } } }),
    exec: (i) => agenda.listarEventos(i.de, i.ate ?? i.de, i.busca),
  },
  {
    name: "criar_compromisso",
    rotulo: "Marcou na agenda",
    escreve: true,
    description:
      "Cria um compromisso (com hora) ou tarefa do dia (sem hora) na agenda do Google. O Assessor lembra antes pelo WhatsApp/notificação (padrão 30 min; tarefa sem hora vai no resumo da manhã). Duração padrão 60 min.",
    input_schema: () => ({
      type: "object",
      properties: {
        titulo: { type: "string", maxLength: 200 },
        data,
        hora,
        duracao_min: { type: "integer", minimum: 5, maximum: 1440 },
        local: { type: "string", maxLength: 200 },
        descricao: { type: "string", maxLength: 1000 },
        lembrete_min: { type: "integer", minimum: 0, maximum: 1440, description: "minutos antes para lembrar" },
      },
      required: ["titulo", "data"],
    }),
    exec: (i) => agenda.criarEvento(i),
  },
  {
    name: "remover_compromisso",
    rotulo: "Pediu para tirar da agenda",
    escreve: true,
    description: "Tira um compromisso da agenda do Google pelo id (de ver_agenda). Não remove na hora: o usuário confirma num botão.",
    input_schema: () => ({ type: "object", properties: { id: { type: "string", maxLength: 1024 } }, required: ["id"] }),
    confirmar: async (i) => {
      const e = await agenda.eventoPorId(i.id);
      const quando = e.dia_todo ? dataBr(e.inicio) : `${dataBr(e.inicio.slice(0, 10))} às ${e.inicio.slice(11, 16)}`;
      return `Remover da agenda "${e.titulo}" (${quando})`;
    },
    exec: (i) => agenda.removerEvento(i.id),
  },
);

// ---------- reembolso e gasto dentro de um previsto ----------
ferramentas.push(
  {
    name: "marcar_reembolso",
    rotulo: "Marcou reembolso",
    escreve: true,
    description:
      "Marca que um gasto (id de listar_transacoes) vai ser reembolsado: paguei por alguém, a empresa devolve, racharam a conta. Só a parte que fica com o usuário conta no mês e no gasto por dia. valor = quanto volta (sem valor: tudo; 0 desmarca). Quando a entrada do reembolso chegar com o mesmo valor, ela é ligada sozinha e não conta como renda.",
    input_schema: () => ({
      type: "object",
      properties: { id, valor: { type: "number", minimum: 0, maximum: 1_000_000 }, quem: { type: "string", description: "De quem volta (Paulo, empresa): ajuda a reconhecer o Pix" } },
      required: ["id"],
    }),
    exec: (i) => vinc.marcarReembolso(i),
  },
  {
    name: "ligar_reembolso",
    rotulo: "Ligou o reembolso",
    escreve: true,
    description: "Liga a entrada que devolveu o dinheiro (receita) a um gasto (despesa), abatendo o que der (o menor entre o que sobra da entrada e o que falta do gasto). Uma entrada pode cobrir vários gastos: chame uma vez para cada gasto. A entrada deixa de contar como renda.",
    input_schema: () => ({ type: "object", properties: { receita: id, despesa: id }, required: ["receita", "despesa"] }),
    exec: (i) => vinc.ligarReembolso(i),
  },
  {
    name: "confirmar_reembolso",
    rotulo: "Ligou o reembolso",
    escreve: true,
    description:
      "Confirma que uma entrada (receita) é a volta de um ou mais gastos marcados para reembolso: liga a entrada a cada gasto com o que falta dele. Use depois de um aviso 'Entrou R$ ... É a volta de ...?' com [reembolso sugerido: entrada X, gastos Y, Z] quando o usuário disser sim.",
    input_schema: () => ({ type: "object", properties: { entrada: id, gastos: { type: "array", items: { type: "integer" } } }, required: ["entrada", "gastos"] }),
    exec: (i) => vinc.confirmarReembolso(i),
  },
  {
    name: "reembolsos_pendentes",
    rotulo: "Viu os reembolsos",
    description: "Reembolsos: a_receber (gastos marcados que ainda não voltaram, com de quem), chegou (entradas que parecem ser a volta de algum deles) e recebidos nos últimos 90 dias.",
    input_schema: () => ({ type: "object", properties: {} }),
    exec: () => vinc.resumoReembolsos(),
  },
  {
    name: "encontro_de_contas",
    rotulo: "Abriu o encontro de contas",
    description:
      "Uma entrada que paga gastos (reembolso, adiantamento: 'recebi 500 para os almoços da semana'): quanto dela já abateu gastos (abatidos, com id, loja, data e valor), quanto sobra, e os gastos de 30 dias antes a 30 depois que ela ainda pode cobrir. Sem receita, lista as entradas dos últimos 60 dias com o que sobra de cada uma. Para abater, use ligar_reembolso (ou o valor exato com abater_valor).",
    input_schema: () => ({ type: "object", properties: { receita: id } }),
    exec: (i) => (i.receita ? vinc.encontroDeContas(i.receita) : { entradas: vinc.entradasParaEncontro() }),
  },
  {
    name: "notas_do_perfil",
    rotulo: "Atualizou o seu perfil",
    escreve: true,
    description:
      "Guarda o que o usuário contar sobre a vida financeira dele e que não tem campo próprio (salário bruto, média com hora extra, benefícios, quando uma conta acaba, planos). As notas entram em toda conversa. Mande o texto completo novo (as notas atuais estão no <perfil> do sistema): acrescente ou corrija linhas, não apague o resto sem ele pedir.",
    input_schema: () => ({ type: "object", properties: { notas: { type: "string", maxLength: 4000 } }, required: ["notas"] }),
    exec: (i) => {
      db.prepare("INSERT INTO parametros (nome, valor) VALUES ('perfil_notas', ?) ON CONFLICT(nome) DO UPDATE SET valor = excluded.valor").run(String(i.notas).slice(0, 4000));
      return { ok: true };
    },
  },
  {
    name: "ver_bolsos",
    rotulo: "Viu o dinheiro com destino",
    description:
      "Dinheiro com destino (bolsos): cada previsto de gasto (aniversário, viagem) e cada entrada com destino (R$ 500 para os almoços) com total, gasto, sobra, até quando, quanto dá por dia e se já acabou (acabou=true pede fechar). a_transferir = sobras mandadas para uma meta que ainda não foram aplicadas. Use para 'quanto posso gastar dos 500?', 'quanto sobrou do aniversário?'.",
    input_schema: () => ({ type: "object", properties: {} }),
    exec: () => bolsos.listarBolsos(),
  },
  {
    name: "abrir_bolso",
    rotulo: "Separou o dinheiro",
    escreve: true,
    description: "Transforma uma entrada (receita, id de listar_transacoes ou encontro_de_contas) em dinheiro com destino: nome ('Almoços da semana') e último dia (ate). Depois, ligar_reembolso põe os gastos dentro dela.",
    input_schema: () => ({
      type: "object",
      properties: { receita: id, nome: { type: "string", maxLength: 60 }, ate: data },
      required: ["receita"],
    }),
    exec: (i) => bolsos.abrirBolso(i),
  },
  {
    name: "fechar_bolso",
    rotulo: "Fechou o bolso",
    escreve: true,
    description:
      "Fecha um bolso (ref de ver_bolsos) e dá destino à sobra: destino='mes' devolve para o mês, ou o id de uma meta (ver_metas) para guardar. SEMPRE pergunte ao usuário o destino antes; nunca escolha sozinho. Previsto fechado deixa de reservar o que faltava.",
    input_schema: () => ({
      type: "object",
      properties: { ref: { type: "string", pattern: "^(previsto|entrada):[0-9]+$" }, destino: { description: "'mes' ou id da meta" } },
      required: ["ref", "destino"],
    }),
    exec: (i) => bolsos.fecharBolso(i),
  },
  {
    name: "abater_valor",
    rotulo: "Abateu no encontro",
    escreve: true,
    description: "Abate um valor exato de uma entrada num gasto (ex.: só R$ 20 dos R$ 34,98 do almoço). valor=0 desfaz esse abate.",
    input_schema: () => ({
      type: "object",
      properties: { receita: id, despesa: id, valor: { type: "number", minimum: 0 } },
      required: ["receita", "despesa", "valor"],
    }),
    exec: (i) => (Number(i.valor) === 0 ? vinc.desfazerAbate(i) : vinc.abater(i)),
  },
  {
    name: "vincular_ao_previsto",
    rotulo: "Ligou ao previsto",
    escreve: true,
    description:
      "Põe um gasto já feito dentro de um gasto previsto, mesmo em outra data (ex.: previsto 'Show' R$ 100 no dia 12; pagou o ingresso de R$ 50 ontem). O previsto fica só com o que falta e o gasto não conta duas vezes; o gasto passa para a categoria do previsto. Sem 'previsto', devolve as opções. valor: parte do gasto que entra (padrão: tudo, até o que falta).",
    input_schema: () => ({
      type: "object",
      properties: { tx: id, previsto: id, mes: { type: "string", pattern: "^[0-9]{4}-[0-9]{2}$", description: "mês do previsto (só para previsto mensal)" }, valor: { type: "number", exclusiveMinimum: 0 } },
      required: ["tx"],
    }),
    exec: (i) => (i.previsto ? vinc.vincularPrevisto(i) : { opcoes: vinc.previstosParaVincular(i.tx) }),
  },
  {
    name: "desvincular_do_previsto",
    rotulo: "Desligou do previsto",
    escreve: true,
    description: "Tira o gasto de dentro do previsto (o previsto volta a reservar o valor cheio).",
    input_schema: () => ({ type: "object", properties: { tx: id }, required: ["tx"] }),
    exec: (i) => vinc.desvincularPrevisto(i.tx),
  },
);

// ---------- anotações (ideias, listas, coisas para lembrar depois) ----------
ferramentas.push(
  {
    name: "anotar",
    rotulo: "Anotou",
    escreve: true,
    description:
      "Guarda uma anotação no app: ideia, lista, recado para si mesmo ('anota: ideia de presente para a mãe', 'salva essa ideia...'). Guarde o texto como a pessoa disse, sem resumir. Com data (e hora opcional, padrão 09:00), o Assessor lembra pelo WhatsApp/notificação nesse momento.",
    input_schema: () => ({
      type: "object",
      properties: { texto: { type: "string", maxLength: 2000 }, data, hora },
      required: ["texto"],
    }),
    exec: (i) => notas.anotar(i),
  },
  {
    name: "ver_anotacoes",
    rotulo: "Viu as anotações",
    description: "Lista as anotações (as mais novas primeiro), com id, quando foram criadas e o lembrete. busca filtra pelo texto; feitas=true inclui as já concluídas.",
    input_schema: () => ({ type: "object", properties: { busca: { type: "string", maxLength: 80 }, feitas: { type: "boolean" } } }),
    exec: (i) => notas.listarAnotacoes(i),
  },
  {
    name: "editar_anotacao",
    rotulo: "Mexeu numa anotação",
    escreve: true,
    description: "Muda o texto, põe/troca o lembrete (data e hora), tira o lembrete (sem_lembrete=true) ou marca como feita (feita=true; false reabre). Ache o id com ver_anotacoes.",
    input_schema: () => ({
      type: "object",
      properties: { id, texto: { type: "string", maxLength: 2000 }, data, hora, sem_lembrete: { type: "boolean" }, feita: { type: "boolean" } },
      required: ["id"],
    }),
    exec: (i) => notas.editarAnotacao(i),
  },
  {
    name: "apagar_anotacao",
    rotulo: "Pediu para apagar anotação",
    escreve: true,
    description: "Apaga uma anotação de vez pelo id. Não apaga na hora: o usuário confirma num botão. Para só tirar da lista, prefira editar_anotacao com feita=true.",
    input_schema: () => ({ type: "object", properties: { id }, required: ["id"] }),
    confirmar: (i) => {
      const a = notas.anotacaoPorId(i.id);
      if (!a) throw new Error("anotação não encontrada");
      return `Apagar a anotação "${a.texto.length > 60 ? a.texto.slice(0, 57) + "..." : a.texto}"`;
    },
    exec: (i) => notas.apagarAnotacao(i.id),
  },
);

// ---------- internet ----------
ferramentas.push({
  name: "pesquisar_na_internet",
  rotulo: "Pesquisou na internet",
  description:
    "Pesquisa na internet e devolve um resumo com as fontes. Use para o que muda ou que você não sabe com certeza: preços, cotações, taxas (Selic, CDI, poupança), horários, notícias, regras, comparação de produtos. Demora uns 30 a 60 s. Não mande dados pessoais nem financeiros do usuário na pergunta.",
  input_schema: () => ({ type: "object", properties: { pergunta: { type: "string", maxLength: 300 } }, required: ["pergunta"] }),
  exec: (i) => pesquisar(i.pergunta),
});

// Botão de confirmação dos lançamentos lidos de um print no chat (print.ts). Os itens já foram conferidos lá.
ferramentas.push({
  name: "lancar_compras_print",
  rotulo: "Leu o print",
  escreve: true,
  interna: true,
  description: "Interno: lança os itens lidos de um print depois da confirmação.",
  input_schema: () => ({ type: "object", properties: { itens: { type: "array" }, saldo: {} }, required: ["itens"] }),
  confirmar: (i) => {
    const l = i.itens as ItemPrint[];
    const s = i.saldo as SaldoPrint | null;
    if (!l.length) return `Atualizar o saldo de ${s!.conta} para ${brl(s!.valor)}`;
    return `Lançar ${l.length} ${l.length === 1 ? "item" : "itens"} do print · ${brl(l.reduce((t, x) => t + x.valor, 0))}${s ? ` · saldo ${brl(s.valor)}` : ""}`;
  },
  exec: (i) => lancarDoPrint(i.itens as ItemPrint[], (i.saldo as SaldoPrint | null) ?? null),
});

export const ferramenta = (nome: string) => ferramentas.find((f) => f.name === nome);
// só as que o modelo do chat pode pedir
export const ferramentasDoModelo = () => ferramentas.filter((f) => !f.interna);

/**
 * Confere o pedido do modelo contra o schema (tipos, enum, faixas, obrigatórios) e devolve
 * só os campos conhecidos. O erro volta para o modelo corrigir.
 */
export function validar(f: Ferramenta, entrada: unknown): Record<string, unknown> {
  const s = f.input_schema();
  if (entrada == null || typeof entrada !== "object" || Array.isArray(entrada)) throw new Error("argumentos devem ser um objeto");
  const e = entrada as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, p] of Object.entries(s.properties)) {
    let v = e[k];
    if (v == null || v === "") continue;
    if (p.type === "integer" || p.type === "number") {
      if (typeof v === "string" && /^-?\d+([.,]\d+)?$/.test(v.trim())) v = Number(v.trim().replace(",", "."));
      if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${k} deve ser número`);
      if (p.type === "integer" && !Number.isInteger(v)) throw new Error(`${k} deve ser inteiro`);
      if (p.minimum != null && v < p.minimum) throw new Error(`${k} abaixo do mínimo`);
      if (p.exclusiveMinimum != null && v <= p.exclusiveMinimum) throw new Error(`${k} deve ser maior que ${p.exclusiveMinimum}`);
      if (p.maximum != null && v > p.maximum) throw new Error(`${k} acima do máximo`);
    } else if (p.type === "boolean") {
      if (typeof v !== "boolean") throw new Error(`${k} deve ser true ou false`);
    } else if (p.type === "string") {
      if (typeof v !== "string") throw new Error(`${k} deve ser texto`);
      v = v.trim();
      if (p.enum && !p.enum.includes(v)) {
        const min = (v as string).toLowerCase();
        if (p.enum.includes(min)) v = min;
        else throw new Error(`${k} inválido: use um de ${p.enum.join(", ")}`);
      }
      if (p.pattern && !new RegExp(p.pattern).test(v as string)) throw new Error(`${k} em formato inválido`);
      if (p.maxLength && (v as string).length > p.maxLength) throw new Error(`${k} longo demais`);
      if (!v) continue;
    }
    out[k] = v;
  }
  for (const req of s.required ?? []) if (out[req] == null) throw new Error(`falta o campo ${req}`);
  // filtro de categoria livre (listar_transacoes, quanto_posso_gastar) precisa existir
  if (typeof out.categoria === "string") {
    out.categoria = out.categoria.toLowerCase();
    if (!categoriaExiste(out.categoria)) throw new Error(`categoria inexistente: ${out.categoria}`);
  }
  return out;
}
