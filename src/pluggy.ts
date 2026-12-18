// Open Finance via Pluggy, usando o conector MeuPluggy (uso pessoal, gratuito, até 5 conexões).
// Docs: https://docs.pluggy.ai/en/docs/guides/meu-pluggy-personal-use
import { config, has } from "./config.ts";
import { db, setParam } from "./db.ts";
import { fetchJson, log, agoraLocal, somaDias } from "./util.ts";
import { setTimeout as esperar } from "node:timers/promises";
import { categoriaPorRegra, classificarPendentes, PENDENTE } from "./categorizacao.ts";
import { encontrarNotificacoes } from "./nubank.ts";
import { encontrarAplicacoes } from "./aplicacoes.ts";
import { encontrarReembolsos, moverLigacoes } from "./vinculos.ts";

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

// cada conexão do MeuPluggy é um banco; o nome da conta diz qual
const BANCO_DA_CONTA: [string, RegExp][] = [["nubank", /\bnu\b|nubank/i], ["inter", /\binter\b/i], ["santander", /santander/i]];

/**
 * O robô pede ao MeuPluggy que busque no banco; quando ele termina, a conexão deste app
 * (que espelha o MeuPluggy e não aceita pedido de atualização pela API) muda a data de atualização.
 * Acompanha cada banco até essa data passar do momento do pedido.
 */
export async function acompanharItens(
  bancos: string[],
  desde: (banco: string) => number,
  aviso: (banco: string, s: "trazendo" | "atualizado" | "falhou" | "demorou") => void,
  prazo = 8 * 60_000,
) {
  const pendentes = new Map<string, string>();
  for (const itemId of config.pluggy.itemIds) {
    const nomes = (await papi<{ results: Conta[] }>(`/accounts?itemId=${itemId}`)).results.map((c) => c.marketingName || c.name).join(" ");
    const banco = BANCO_DA_CONTA.find(([, re]) => re.test(nomes))?.[0];
    if (banco && bancos.includes(banco)) pendentes.set(itemId, banco);
  }
  const fim = Date.now() + prazo;
  while (pendentes.size && Date.now() < fim) {
    for (const [itemId, banco] of pendentes) {
      const i = await papi<{ status: string; lastUpdatedAt?: string }>(`/items/${itemId}`).catch(() => null);
      if (!i) continue;
      if (i.status === "UPDATING") aviso(banco, "trazendo");
      else if (Date.parse(i.lastUpdatedAt ?? "") >= desde(banco)) {
        pendentes.delete(itemId);
        aviso(banco, i.status === "UPDATED" ? "atualizado" : "falhou");
      }
    }
    if (pendentes.size) await esperar(10_000);
  }
  for (const banco of pendentes.values()) aviso(banco, "demorou");
}

/** Guarda saldos, limites e investimentos ativos, com a data em que a Pluggy atualizou cada banco. */
async function guardarPosicao() {
  const contasNovas: any[][] = [];
  const invNovos: any[][] = [];
  const cartoesNovos: any[][] = [];
  const bancoDaConta: Record<string, string> = {};
  for (const itemId of config.pluggy.itemIds) {
    const item = await papi<{ lastUpdatedAt?: string }>(`/items/${itemId}`);
    const quando = item.lastUpdatedAt ?? null;
    const doItem = (await papi<{ results: any[] }>(`/accounts?itemId=${itemId}`)).results;
    // o cartão vem com nome de produto ("platinum"): o banco sai dos nomes de todas as contas da conexão
    const banco = BANCO_DA_CONTA.find(([, re]) => re.test(doItem.map((c) => c.marketingName || c.name).join(" ")))?.[0];
    if (banco) for (const c of doItem) bancoDaConta[c.id] = banco;
    for (const c of doItem)
{
      if (c.type === "CREDIT") {
        const d = c.creditData ?? {};
        // o limite que a pessoa definiu no app do banco vale mais que o limite aprovado
        const proprio = d.disaggregatedCreditLimits?.find((l: any) => l.consolidationType === "CONSOLIDADO")?.customizedLimitAmount;
        cartoesNovos.push([c.id, d.balanceDueDate ? Number(String(d.balanceDueDate).slice(8, 10)) : null, proprio ?? d.creditLimit ?? null]);
      }
      contasNovas.push([c.id, c.marketingName || c.name, c.type, c.balance, c.creditData?.creditLimit ?? null, c.creditData?.availableCreditLimit ?? null, quando]);
    }
    for (const i of (await papi<{ results: any[] }>(`/investments?itemId=${itemId}`)).results)
      if (i.balance > 0) invNovos.push([i.id, i.name, i.balance, quando]);
  }
  setParam("banco_da_conta", JSON.stringify(bancoDaConta));
  // só troca a foto depois de ler tudo com sucesso
  db.exec("DELETE FROM contas WHERE id NOT LIKE 'caju-%'; DELETE FROM investimentos");
  const c = db.prepare("INSERT OR REPLACE INTO contas VALUES (?, ?, ?, ?, ?, ?, ?)");
  for (const l of contasNovas) c.run(...l);
  const k = db.prepare(
    `INSERT INTO cartoes (conta_id, venc_banco, limite_banco) VALUES (?, ?, ?)
     ON CONFLICT(conta_id) DO UPDATE SET venc_banco = excluded.venc_banco, limite_banco = excluded.limite_banco`,
  );
  for (const l of cartoesNovos) k.run(...l);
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
  const idPorExterno = db.prepare("SELECT id FROM transacoes WHERE external_id = ?");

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
      // só o que veio da Pluggy: lançamento do print ou à mão na mesma conta não é dela (some só quando o do banco chegar)
      .prepare("SELECT id, external_id, categoria, descricao, valor, reembolso, reembolso_de FROM transacoes WHERE conta_id = ? AND origem = 'pluggy' AND (pendente = 1 OR data >= ?)")
      .all(c.id, dateFrom) as { id: number; external_id: string; categoria: string; descricao: string; valor: number; reembolso: number | null; reembolso_de: number | null }[];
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
      // o pendente apagado acima tinha ligações (previsto, reembolso): passam para o efetivado
      if (anterior) moverLigacoes(anterior.id, (idPorExterno.get(t.id) as { id: number }).id);
    }
  }
  await guardarPosicao();
  const enc = encontrarNotificacoes();
  encontrarAplicacoes();
  encontrarReembolsos();
  log(`Pluggy: ${novas} transações novas em ${lista.length} contas${enc ? ` · ${enc} do celular encontradas no banco` : ""}`);
  const classificadas = await classificarPendentes();
  return { novas, classificadas, contas: lista.length };
}
