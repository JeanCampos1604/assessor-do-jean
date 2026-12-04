// Classificação automática das transações importadas do banco.
// 1) regra aprendida (você corrigiu uma vez → vale para sempre)  2) Claude Haiku em lote  3) fallback "outros"
import { config } from "./config.ts";
import { db, chaveDescricao, CATEGORIAS } from "./db.ts";
import { log } from "./util.ts";

export const PENDENTE = "a classificar";

export function categoriaPorRegra(descricao: string): string | undefined {
  const r = db.prepare("SELECT categoria FROM regras_categoria WHERE chave = ?").get(chaveDescricao(descricao)) as
    | { categoria: string }
    | undefined;
  return r?.categoria;
}

/**
 * Aprende com uma correção: grava a regra e reclassifica as outras transações do banco
 * com a mesma descrição normalizada. Retorna quantas foram reclassificadas.
 */
export function aprender(descricao: string, categoria: string): number {
  const chave = chaveDescricao(descricao);
  if (!chave) return 0;
  db.prepare(
    "INSERT INTO regras_categoria (chave, categoria) VALUES (?, ?) ON CONFLICT(chave) DO UPDATE SET categoria = excluded.categoria",
  ).run(chave, categoria);
  const ids = (db.prepare("SELECT id, descricao FROM transacoes WHERE origem = 'pluggy'").all() as {
    id: number;
    descricao: string;
  }[]).filter((t) => chaveDescricao(t.descricao) === chave);
  const upd = db.prepare("UPDATE transacoes SET categoria = ? WHERE id = ?");
  for (const t of ids) upd.run(categoria, t.id);
  return ids.length;
}

/** Classifica com o Claude as transações pendentes (lotes de até 80). */
export async function classificarPendentes(): Promise<number> {
  let total = 0;
  for (let lote = 0; lote < 10; lote++) {
    const pend = db
      .prepare(
        `SELECT id, tipo, valor, descricao, categoria_banco FROM transacoes WHERE categoria = ? ORDER BY data DESC LIMIT 80`,
      )
      .all(PENDENTE) as { id: number; tipo: string; valor: number; descricao: string; categoria_banco: string | null }[];
    if (!pend.length) break;

    const res = await fetch(`${config.anthropic.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": config.anthropic.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: config.anthropic.model,
        max_tokens: 4096,
        system:
          "Você classifica transações bancárias de uma pessoa física no Brasil. Use a descrição (nomes de estabelecimentos, Pix, boletos) e a dica de categoria do banco. Pix/TED entre pessoas sem pista clara = transferências. Pagamento de fatura de cartão = pagamento de fatura.",
        tools: [
          {
            name: "classificar",
            description: "Devolve a categoria de cada transação.",
            input_schema: {
              type: "object",
              properties: {
                itens: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: { id: { type: "integer" }, categoria: { type: "string", enum: [...CATEGORIAS] } },
                    required: ["id", "categoria"],
                  },
                },
              },
              required: ["itens"],
            },
          },
        ],
        tool_choice: { type: "tool", name: "classificar" },
        messages: [{ role: "user", content: JSON.stringify(pend) }],
      }),
    });
    if (!res.ok) throw new Error(`classificação falhou ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const json = (await res.json()) as { content: { type: string; input?: { itens?: { id: number; categoria: string }[] } }[] };
    const itens = json.content.find((b) => b.type === "tool_use")?.input?.itens ?? [];

    const upd = db.prepare("UPDATE transacoes SET categoria = ? WHERE id = ? AND categoria = ?");
    const validas = new Set<string>(CATEGORIAS);
    const vistos = new Set<number>();
    for (const it of itens) {
      if (!validas.has(it.categoria)) continue;
      upd.run(it.categoria, it.id, PENDENTE);
      vistos.add(it.id);
    }
    // o que o modelo não devolveu vira "outros" para não travar o loop
    for (const p of pend) if (!vistos.has(p.id)) upd.run("outros", p.id, PENDENTE);
    total += pend.length;
  }
  if (total) log(`classificadas ${total} transações`);
  return total;
}
