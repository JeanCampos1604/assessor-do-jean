// Open Finance via Pluggy, usando o conector MeuPluggy (uso pessoal, gratuito, até 5 conexões).
// Docs: https://docs.pluggy.ai/en/docs/guides/meu-pluggy-personal-use
import { config, has } from "./config.ts";
import { db } from "./db.ts";
import { fetchJson, log, agoraLocal, somaDias } from "./util.ts";
import { categoriaPorRegra, classificarPendentes, PENDENTE } from "./categorizacao.ts";

const API = "https://api.pluggy.ai";
let apiKey: { valor: string; obtido: number } | null = null;

async function key(): Promise<string> {
  // A API key da Pluggy é de curta duração; renovamos a cada 90 min por segurança.
  if (apiKey && Date.now() - apiKey.obtido < 90 * 60_000) return apiKey.valor;
  const r = await fetchJson<{ apiKey: string }>(`${API}/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clientId: config.pluggy.clientId, clientSecret: config.pluggy.clientSecret }),
  });
  apiKey = { valor: r.apiKey, obtido: Date.now() };
  return r.apiKey;
}

async function papi<T = any>(path: string): Promise<T> {
  return fetchJson<T>(`${API}${path}`, { headers: { "X-API-KEY": await key(), "Content-Type": "application/json" } });
}

interface Conta {
  id: string;
  name: string;
  marketingName?: string;
  type: string; // BANK | CREDIT
  subtype?: string;
  balance: number;
  currencyCode?: string;
}

export async function contas(): Promise<Conta[]> {
  const todas: Conta[] = [];
  for (const itemId of config.pluggy.itemIds) {
    const r = await papi<{ results: Conta[] }>(`/accounts?itemId=${itemId}`);
    todas.push(...r.results);
  }
  return todas;
}

export async function saldos(): Promise<{ conta: string; tipo: string; saldo: number }[]> {
  return (await contas()).map((c) => ({ conta: c.marketingName || c.name, tipo: c.type, saldo: c.balance }));
}

/**
 * Importa transações dos últimos N dias para o SQLite (upsert por external_id).
 * Usa GET /v2/transactions (paginação por cursor) — o endpoint v1 está sendo descontinuado.
 */
export async function sincronizar(dias = config.pluggy.syncDias): Promise<{ novas: number; classificadas: number; contas: number }> {
  if (!has.pluggy()) throw new Error("Pluggy não configurada (PLUGGY_* no .env).");
  const dateFrom = somaDias(agoraLocal().data, -dias);
  const lista = await contas();

  const upsert = db.prepare(`
    INSERT INTO transacoes (tipo, valor, descricao, categoria, categoria_banco, data, conta, origem, external_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'pluggy', ?)
    ON CONFLICT(external_id) DO UPDATE SET
      valor = excluded.valor, descricao = excluded.descricao, data = excluded.data
  `);
  const existe = db.prepare("SELECT 1 FROM transacoes WHERE external_id = ?");

  let novas = 0;
  for (const c of lista) {
    let after: string | null = null;
    do {
      const q = new URLSearchParams({ accountId: c.id, dateFrom });
      if (after) q.set("after", after);
      const r: { results: any[]; next: string | null } = await papi(`/v2/transactions?${q}`);
      for (const t of r.results) {
        if (t.status && t.status !== "POSTED") continue; // ignora pendentes
        // Convenção: tipo DEBIT = saída de dinheiro. Em cartão de crédito, compras vêm como DEBIT
        // e pagamentos de fatura como CREDIT. Valide com seus dados (ver CLAUDE.md).
        const tipo = t.type === "CREDIT" ? "receita" : "despesa";
        const nova = !existe.get(t.id);
        const descricao = t.description || t.descriptionRaw || "(sem descrição)";
        upsert.run(
          tipo,
          Math.abs(Number(t.amount)),
          descricao,
          categoriaPorRegra(descricao) ?? PENDENTE, // regra aprendida, senão o Claude classifica depois
          t.category ?? null,
          String(t.date).slice(0, 10),
          c.marketingName || c.name,
          t.id,
        );
        if (nova) novas++;
      }
      after = r.next ? new URLSearchParams(r.next.replace(/^\?/, "")).get("after") : null;
    } while (after);
  }
  log(`Pluggy: ${novas} transações novas em ${lista.length} contas`);
  const classificadas = await classificarPendentes();
  return { novas, classificadas, contas: lista.length };
}
