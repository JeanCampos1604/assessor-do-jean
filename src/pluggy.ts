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

/** Guarda saldos, limites e investimentos ativos, com a data em que a Pluggy atualizou cada banco. */
async function guardarPosicao() {
  const contasNovas: any[][] = [];
  const invNovos: any[][] = [];
  for (const itemId of config.pluggy.itemIds) {
    const item = await papi<{ lastUpdatedAt?: string }>(`/items/${itemId}`);
    const quando = item.lastUpdatedAt ?? null;
    for (const c of (await papi<{ results: any[] }>(`/accounts?itemId=${itemId}`)).results)
      contasNovas.push([c.id, c.marketingName || c.name, c.type, c.balance, c.creditData?.creditLimit ?? null, c.creditData?.availableCreditLimit ?? null, quando]);
    for (const i of (await papi<{ results: any[] }>(`/investments?itemId=${itemId}`)).results)
      if (i.balance > 0) invNovos.push([i.id, i.name, i.balance, quando]);
  }
  // só troca a foto depois de ler tudo com sucesso
  db.exec("DELETE FROM contas WHERE id NOT LIKE 'caju-%'; DELETE FROM investimentos");
  const c = db.prepare("INSERT OR REPLACE INTO contas VALUES (?, ?, ?, ?, ?, ?, ?)");
  for (const l of contasNovas) c.run(...l);
  const i = db.prepare("INSERT OR REPLACE INTO investimentos VALUES (?, ?, ?, ?)");
  for (const l of invNovos) i.run(...l);
}

function somaMeses(dataISO: string, meses: number): string {
  const [a, m, d] = dataISO.split("-").map(Number);
  const ultimo = new Date(Date.UTC(a, m + meses, 0)).getUTCDate();
  return new Date(Date.UTC(a, m - 1 + meses, Math.min(d, ultimo))).toISOString().slice(0, 10);
}

/**
 * Importa para o SQLite (upsert por external_id), inclusive os pendentes.
 * Cartão busca um período maior, porque parcelas podem vir com a data da compra.
 * Usa GET /v2/transactions (paginação por cursor) — o endpoint v1 está sendo descontinuado.
 */
export async function sincronizar(dias = config.pluggy.syncDias): Promise<{ novas: number; classificadas: number; contas: number }> {
  if (!has.pluggy()) throw new Error("Pluggy não configurada (PLUGGY_* no .env).");
  const lista = await contas();

  const upsert = db.prepare(`
    INSERT INTO transacoes (tipo, valor, descricao, categoria, categoria_banco, data, conta, origem, external_id, conta_id, fatura, pendente)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'pluggy', ?, ?, ?, ?)
    ON CONFLICT(external_id) DO UPDATE SET
      tipo = excluded.tipo, valor = excluded.valor, descricao = excluded.descricao, data = excluded.data,
      conta_id = excluded.conta_id, fatura = excluded.fatura, pendente = excluded.pendente
  `);
  const existe = db.prepare("SELECT 1 FROM transacoes WHERE external_id = ?");

  let novas = 0;
  for (const c of lista) {
    const dateFrom = somaDias(agoraLocal().data, -(c.type === "CREDIT" ? Math.max(dias, 400) : dias));
    const recebidas: any[] = [];
    let after: string | null = null;
    do {
      const q = new URLSearchParams({ accountId: c.id, dateFrom });
      if (after) q.set("after", after);
      const r: { results: any[]; next: string | null } = await papi(`/v2/transactions?${q}`);
      recebidas.push(...r.results);
      after = r.next ? new URLSearchParams(r.next.replace(/^[^?]*\?/, "")).get("after") : null;
    } while (after);

    const vistos = new Set(recebidas.map((t) => t.id));
    // pendente que virou efetivado pode mudar de id: remove o que a Pluggy não devolve mais
    const antigas = db
      .prepare("SELECT id, external_id, categoria, descricao, valor FROM transacoes WHERE conta_id = ? AND (pendente = 1 OR data >= ?)")
      .all(c.id, dateFrom) as { id: number; external_id: string; categoria: string; descricao: string; valor: number }[];
    const sumidas = antigas.filter((t) => !vistos.has(t.external_id));
    const apagar = db.prepare("DELETE FROM transacoes WHERE id = ?");
    for (const t of sumidas) apagar.run(t.id);

    for (const t of recebidas) {
      const cartao = t.creditCardMetadata ?? {};
      // Convenção: tipo DEBIT = saída de dinheiro. Em cartão, compras vêm como DEBIT e pagamentos como CREDIT.
      const tipo = t.type === "CREDIT" ? "receita" : "despesa";
      // compra em outra moeda: amount vem na moeda original, o valor em reais vem à parte
      const valor = Math.abs(Number(t.amountInAccountCurrency ?? t.amount));
      const descricao = t.description || t.descriptionRaw || "(sem descrição)";
      let data = String(t.date).slice(0, 10);
      // alguns bancos datam todas as parcelas no dia da compra
      if (cartao.installmentNumber > 1 && String(cartao.purchaseDate ?? "").slice(0, 10) === data)
        data = somaMeses(data, cartao.installmentNumber - 1);
      const nova = !existe.get(t.id);
      // herda a categoria do lançamento pendente que este substitui
      const anterior = nova ? sumidas.find((x) => x.descricao === descricao && x.valor === valor) : undefined;
      upsert.run(
        tipo,
        valor,
        descricao,
        categoriaPorRegra(descricao) ?? anterior?.categoria ?? PENDENTE,
        t.category ?? null,
        data,
        c.marketingName || c.name,
        t.id,
        c.id,
        cartao.billForecastDate ?? null,
        t.status === "PENDING" ? 1 : 0,
      );
      if (nova) novas++;
    }
  }
  await guardarPosicao();
  log(`Pluggy: ${novas} transações novas em ${lista.length} contas`);
  const classificadas = await classificarPendentes();
  return { novas, classificadas, contas: lista.length };
}
