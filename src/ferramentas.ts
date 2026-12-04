// Ferramentas (tool use) que o Claude pode chamar. Cada uma = schema JSON + função executora.
import { db, CATEGORIAS } from "./db.ts";
import { aprender } from "./categorizacao.ts";
import * as plano from "./planejamento.ts";
import { has } from "./config.ts";
import * as gcal from "./gcal.ts";
import * as pluggy from "./pluggy.ts";
import { agoraLocal, brl } from "./util.ts";

export interface Contexto {
  numero: string; // quem está falando (para lembretes)
}

type Exec = (input: any, ctx: Contexto) => Promise<unknown> | unknown;
interface Ferramenta {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  exec: Exec;
}

const data = { type: "string", description: "Data YYYY-MM-DD" };
const dataHora = { type: "string", description: "Data/hora ISO 8601 com offset, ex: 2026-12-05T15:00:00-03:00" };

const ferramentas: Ferramenta[] = [
  // ---------------- FINANÇAS ----------------
  {
    name: "registrar_transacao",
    description:
      "Registra manualmente uma despesa ou receita (ex: dinheiro vivo, Pix recebido de alguém, gasto informado por foto de comprovante). Transações das contas conectadas via Open Finance já entram sozinhas.",
    input_schema: {
      type: "object",
      properties: {
        tipo: { type: "string", enum: ["despesa", "receita"] },
        valor: { type: "number", description: "Valor positivo em reais" },
        descricao: { type: "string" },
        categoria: { type: "string", enum: [...CATEGORIAS] },
        data: { ...data, description: "Data da transação (padrão: hoje)" },
        conta: { type: "string", description: "Conta/meio de pagamento, opcional" },
      },
      required: ["tipo", "valor", "descricao", "categoria"],
    },
    exec: (i) => {
      const d = i.data ?? agoraLocal().data;
      const r = db
        .prepare("INSERT INTO transacoes (tipo, valor, descricao, categoria, data, conta) VALUES (?, ?, ?, ?, ?, ?)")
        .run(i.tipo, Math.abs(i.valor), i.descricao, i.categoria.toLowerCase(), d, i.conta ?? null);
      return { ok: true, id: Number(r.lastInsertRowid), data: d };
    },
  },
  {
    name: "listar_transacoes",
    description: "Lista transações (manuais e do banco) num período, com filtros opcionais.",
    input_schema: {
      type: "object",
      properties: {
        de: data,
        ate: data,
        tipo: { type: "string", enum: ["despesa", "receita"] },
        categoria: { type: "string" },
        busca: { type: "string", description: "Trecho da descrição" },
        limite: { type: "integer", default: 30 },
      },
      required: ["de", "ate"],
    },
    exec: (i) => {
      const where = ["data BETWEEN ? AND ?"];
      const args: (string | number)[] = [i.de, i.ate];
      if (i.tipo) (where.push("tipo = ?"), args.push(i.tipo));
      if (i.categoria) (where.push("categoria = ?"), args.push(i.categoria.toLowerCase()));
      if (i.busca) (where.push("descricao LIKE ?"), args.push(`%${i.busca}%`));
      args.push(Math.min(i.limite ?? 30, 200));
      return db
        .prepare(
          `SELECT id, tipo, valor, descricao, categoria, data, conta, origem FROM transacoes
           WHERE ${where.join(" AND ")} ORDER BY data DESC, id DESC LIMIT ?`,
        )
        .all(...args);
    },
  },
  {
    name: "resumo_financeiro",
    description:
      "Totais de receitas e despesas por categoria num período, comparando com orçamentos mensais definidos.",
    input_schema: { type: "object", properties: { de: data, ate: data }, required: ["de", "ate"] },
    exec: (i) => {
      const porCat = db
        .prepare(
          `SELECT tipo, categoria, ROUND(SUM(valor),2) total, COUNT(*) qtd FROM transacoes
           WHERE data BETWEEN ? AND ? AND categoria NOT IN ('pagamento de fatura')
           GROUP BY tipo, categoria ORDER BY total DESC`,
        )
        .all(i.de, i.ate) as { tipo: string; categoria: string; total: number; qtd: number }[];
      const orc = Object.fromEntries(
        (db.prepare("SELECT categoria, valor_mensal FROM orcamentos").all() as any[]).map((o) => [
          o.categoria,
          o.valor_mensal,
        ]),
      );
      const receitas = porCat.filter((x) => x.tipo === "receita").reduce((s, x) => s + x.total, 0);
      const despesas = porCat.filter((x) => x.tipo === "despesa").reduce((s, x) => s + x.total, 0);
      return {
        periodo: `${i.de} a ${i.ate}`,
        receitas: brl(receitas),
        despesas: brl(despesas),
        saldo: brl(receitas - despesas),
        categorias: porCat.map((x) => ({
          ...x,
          orcamento_mensal: x.tipo === "despesa" ? (orc[x.categoria] ?? null) : undefined,
        })),
      };
    },
  },
  {
    name: "apagar_transacao",
    description: "Apaga uma transação pelo id (use listar_transacoes para achar o id). Confirme antes com o usuário.",
    input_schema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    exec: (i) => ({ apagadas: Number(db.prepare("DELETE FROM transacoes WHERE id = ?").run(i.id).changes) }),
  },
  {
    name: "editar_transacao",
    description:
      "Corrige categoria, descrição, valor ou data de uma transação. Ao corrigir a categoria, o sistema aprende: transações futuras e passadas do banco com a mesma descrição passam a usar essa categoria.",
    input_schema: {
      type: "object",
      properties: {
        id: { type: "integer" },
        categoria: { type: "string", enum: [...CATEGORIAS] },
        descricao: { type: "string" },
        valor: { type: "number" },
        data,
      },
      required: ["id"],
    },
    exec: (i) => {
      const atual = db.prepare("SELECT descricao FROM transacoes WHERE id = ?").get(i.id) as { descricao: string } | undefined;
      if (!atual) return { erro: "transação não encontrada" };
      const sets: string[] = [];
      const args: (string | number)[] = [];
      for (const k of ["categoria", "descricao", "valor", "data"] as const) {
        if (i[k] != null) (sets.push(`${k} = ?`), args.push(k === "categoria" ? i[k].toLowerCase() : i[k]));
      }
      if (!sets.length) return { erro: "nada para alterar" };
      db.prepare(`UPDATE transacoes SET ${sets.join(", ")} WHERE id = ?`).run(...args, i.id);
      const reclassificadas = i.categoria ? aprender(atual.descricao, i.categoria.toLowerCase()) : 0;
      return { ok: true, regra_aprendida: !!i.categoria, outras_reclassificadas: reclassificadas };
    },
  },
  {
    name: "definir_orcamento",
    description: "Define (ou remove, com valor 0) o orçamento mensal de uma categoria de despesa.",
    input_schema: {
      type: "object",
      properties: { categoria: { type: "string" }, valor_mensal: { type: "number" } },
      required: ["categoria", "valor_mensal"],
    },
    exec: (i) => {
      const cat = i.categoria.toLowerCase();
      if (!i.valor_mensal) db.prepare("DELETE FROM orcamentos WHERE categoria = ?").run(cat);
      else
        db.prepare(
          "INSERT INTO orcamentos (categoria, valor_mensal) VALUES (?, ?) ON CONFLICT(categoria) DO UPDATE SET valor_mensal = excluded.valor_mensal",
        ).run(cat, i.valor_mensal);
      return { ok: true };
    },
  },
  {
    name: "saldos_bancarios",
    description: "Saldo atual de cada conta conectada via Open Finance.",
    input_schema: { type: "object", properties: {} },
    exec: () => (has.pluggy() ? pluggy.saldos() : { erro: "Open Finance não configurado" }),
  },
  {
    name: "sincronizar_bancos",
    description: "Força a importação das transações recentes das contas conectadas via Open Finance.",
    input_schema: { type: "object", properties: { dias: { type: "integer", default: 30 } } },
    exec: (i) => (has.pluggy() ? pluggy.sincronizar(i.dias) : { erro: "Open Finance não configurado" }),
  },

  // ---------------- PLANEJAMENTO ----------------
  {
    name: "detectar_despesas_fixas",
    description:
      "Analisa os últimos 3 meses e sugere despesas que se repetem todo mês com valor parecido (aluguel, internet, academia, assinaturas). Mostre ao usuário e confirme antes de salvar.",
    input_schema: { type: "object", properties: {} },
    exec: () => plano.detectarFixas(),
  },
  {
    name: "salvar_despesa_fixa",
    description: "Cadastra/atualiza uma despesa fixa mensal. Use a 'chave' devolvida por detectar_despesas_fixas quando houver.",
    input_schema: {
      type: "object",
      properties: {
        nome: { type: "string" },
        valor: { type: "number" },
        categoria: { type: "string", enum: [...CATEGORIAS] },
        dia: { type: "integer", description: "Dia do vencimento" },
        chave: { type: "string" },
      },
      required: ["nome", "valor", "categoria"],
    },
    exec: (i) => plano.salvarFixa(i),
  },
  {
    name: "listar_despesas_fixas",
    description: "Lista as despesas fixas cadastradas, o total mensal e se cada uma já foi paga neste mês.",
    input_schema: { type: "object", properties: {} },
    exec: () => plano.listarFixas(),
  },
  {
    name: "remover_despesa_fixa",
    description: "Desativa uma despesa fixa pelo id.",
    input_schema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    exec: (i) => plano.removerFixa(i.id),
  },
  {
    name: "gerar_plano",
    description:
      "Monta o planejamento mensal: renda − despesas fixas − meta de poupança = disponível para gastos variáveis, distribuído em limites por categoria conforme o histórico. Primeiro rode com aplicar=false para mostrar a proposta; só aplique (aplicar=true) depois que o usuário aprovar. Sem renda informada, usa a salva ou a média dos últimos 3 meses.",
    input_schema: {
      type: "object",
      properties: {
        renda: { type: "number", description: "Renda líquida mensal" },
        meta_poupanca: { type: "number", description: "Quanto guardar por mês, em reais" },
        meta_poupanca_pct: { type: "number", description: "Ou: percentual da renda para guardar" },
        aplicar: { type: "boolean", default: false },
      },
    },
    exec: (i) => plano.gerarPlano(i),
  },
  {
    name: "quanto_posso_gastar",
    description:
      "Quanto ainda posso gastar neste mês (total do variável e por categoria), quanto por dia até o fim do mês e o percentual usado de cada limite.",
    input_schema: { type: "object", properties: { categoria: { type: "string" } } },
    exec: (i) => plano.quantoPossoGastar(i.categoria),
  },

  // ---------------- AGENDA ----------------
  {
    name: "criar_evento",
    description: "Cria um evento no Google Agenda. Para dia inteiro, use inicio=YYYY-MM-DD.",
    input_schema: {
      type: "object",
      properties: {
        titulo: { type: "string" },
        inicio: dataHora,
        fim: { ...dataHora, description: "Fim (padrão: 1h após o início)" },
        descricao: { type: "string" },
        local: { type: "string" },
        lembrete_minutos: { type: "integer", description: "Notificação X minutos antes" },
      },
      required: ["titulo", "inicio"],
    },
    exec: (i) => gcal.criarEvento(i),
  },
  {
    name: "listar_eventos",
    description: "Lista eventos do Google Agenda entre duas datas/horas.",
    input_schema: {
      type: "object",
      properties: { de: dataHora, ate: dataHora, busca: { type: "string" } },
      required: ["de", "ate"],
    },
    exec: (i) => gcal.listarEventos(i.de, i.ate, i.busca),
  },
  {
    name: "atualizar_evento",
    description: "Altera título, horário, descrição ou local de um evento (precisa do id).",
    input_schema: {
      type: "object",
      properties: {
        id: { type: "string" },
        titulo: { type: "string" },
        inicio: dataHora,
        fim: dataHora,
        descricao: { type: "string" },
        local: { type: "string" },
      },
      required: ["id"],
    },
    exec: (i) => gcal.atualizarEvento(i.id, i),
  },
  {
    name: "apagar_evento",
    description: "Remove um evento do Google Agenda. Confirme antes com o usuário.",
    input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    exec: async (i) => (await gcal.apagarEvento(i.id), { ok: true }),
  },

  // ---------------- LEMBRETES (enviados pelo próprio WhatsApp) ----------------
  {
    name: "criar_lembrete",
    description: "Agenda uma mensagem de lembrete no WhatsApp do usuário para um horário específico.",
    input_schema: {
      type: "object",
      properties: { texto: { type: "string" }, quando: dataHora },
      required: ["texto", "quando"],
    },
    exec: (i, ctx) => {
      const quando = new Date(i.quando);
      if (isNaN(+quando)) return { erro: "data inválida" };
      if (+quando < Date.now()) return { erro: "horário já passou" };
      const r = db
        .prepare("INSERT INTO lembretes (numero, texto, quando) VALUES (?, ?, ?)")
        .run(ctx.numero, i.texto, quando.toISOString());
      return { ok: true, id: Number(r.lastInsertRowid) };
    },
  },
  {
    name: "listar_lembretes",
    description: "Lista lembretes pendentes.",
    input_schema: { type: "object", properties: {} },
    exec: (_i, ctx) =>
      db
        .prepare("SELECT id, texto, quando FROM lembretes WHERE enviado = 0 AND numero = ? ORDER BY quando")
        .all(ctx.numero),
  },
  {
    name: "cancelar_lembrete",
    description: "Cancela um lembrete pendente pelo id.",
    input_schema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    exec: (i, ctx) => ({
      cancelados: Number(
        db.prepare("DELETE FROM lembretes WHERE id = ? AND numero = ? AND enviado = 0").run(i.id, ctx.numero).changes,
      ),
    }),
  },
];

/** Schemas no formato da API do Claude (sem a função exec). */
export function definicoes() {
  const ativas = ferramentas.filter((f) => {
    if (["criar_evento", "listar_eventos", "atualizar_evento", "apagar_evento"].includes(f.name)) return has.google();
    return true;
  });
  return ativas.map(({ name, description, input_schema }) => ({ name, description, input_schema }));
}

export async function executar(nome: string, input: unknown, ctx: Contexto): Promise<string> {
  const f = ferramentas.find((x) => x.name === nome);
  if (!f) return JSON.stringify({ erro: `ferramenta desconhecida: ${nome}` });
  try {
    return JSON.stringify(await f.exec(input ?? {}, ctx));
  } catch (e) {
    return JSON.stringify({ erro: (e as Error).message });
  }
}
