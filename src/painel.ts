// Painel local no navegador. Escuta só em 127.0.0.1: não há login, então não exponha na rede.
import { createServer, type IncomingMessage } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { db, CATEGORIAS, getParam } from "./db.ts";
import { aprender } from "./categorizacao.ts";
import * as plano from "./planejamento.ts";
import { sincronizar } from "./pluggy.ts";
import { importarCaju, receberNotificacaoCaju, salvarSaldoCaju } from "./caju.ts";
import { atualizarNoBanco } from "./robo.ts";
import { agoraLocal, log } from "./util.ts";
import { exigirLogin, hostPublico, loginLigado } from "./login.ts";

const PORTA = Number(process.env.PAINEL_PORTA ?? 3333);
const HOSTS = new Set([`localhost:${PORTA}`, `127.0.0.1:${PORTA}`]);
// outro endereço só é aceito com o login ligado
if (loginLigado && hostPublico) HOSTS.add(hostPublico);
let sincronizando = false;

function dados(mes: string) {
  const transacoes = db
    .prepare("SELECT id, tipo, valor, descricao, categoria, data, conta, pendente, fatura FROM transacoes WHERE data LIKE ? ORDER BY data DESC, id DESC")
    .all(`${mes}-%`);
  const meses = (db.prepare("SELECT DISTINCT substr(data,1,7) m FROM transacoes ORDER BY m DESC").all() as { m: string }[]).map((r) => r.m).filter((m) => m <= agoraLocal().data.slice(0, 7));
  const orcamentos = db.prepare("SELECT categoria, valor_mensal FROM orcamentos").all();
  // fatura = compras menos estornos; o pagamento da fatura anterior não entra
  const faturas = db
    .prepare(
      `SELECT conta_id, fatura, SUM(CASE WHEN tipo = 'despesa' THEN valor ELSE -valor END) total FROM transacoes
       WHERE fatura IS NOT NULL AND NOT (tipo = 'receita' AND lower(descricao) LIKE 'pagamento%')
       GROUP BY conta_id, fatura`,
    )
    .all();
  return {
    contas: db.prepare("SELECT * FROM contas ORDER BY nome").all(),
    investimentos: db.prepare("SELECT nome, saldo, atualizado FROM investimentos ORDER BY saldo DESC").all(),
    faturas,
    mes,
    mesAtual: agoraLocal().data.slice(0, 7),
    meses,
    categorias: CATEGORIAS,
    transacoes,
    orcamentos,
    situacao: orcamentos.length ? plano.quantoPossoGastar() : null,
    fixas: plano.listarFixas().itens,
    candidatas: plano.detectarFixas(),
    renda: getParam("renda_mensal") ?? "",
    meta: getParam("meta_poupanca") ?? "",
  };
}

async function corpo(req: IncomingMessage): Promise<any> {
  let s = "";
  for await (const parte of req) {
    s += parte;
    if (s.length > 100_000) throw new Error("Pedido grande demais");
  }
  return s ? JSON.parse(s) : {};
}

const acoes: Record<string, (p: any) => unknown> = {
  "/api/categoria": ({ id, categoria }) => {
    if (!(CATEGORIAS as readonly string[]).includes(categoria)) throw new Error("Categoria inválida");
    const t = db.prepare("SELECT descricao FROM transacoes WHERE id = ?").get(Number(id)) as { descricao: string } | undefined;
    if (!t) throw new Error("Transação não encontrada");
    db.prepare("UPDATE transacoes SET categoria = ? WHERE id = ?").run(categoria, Number(id));
    return { reclassificadas: aprender(t.descricao, categoria) };
  },
  "/api/fixa": (p) => plano.salvarFixa(p),
  "/api/fixa/remover": ({ id }) => plano.removerFixa(Number(id)),
  "/api/plano": ({ renda, meta, aplicar }) =>
    plano.gerarPlano({
      renda: Number(renda) > 0 ? Number(renda) : undefined,
      meta_poupanca: meta === "" || meta == null ? undefined : Number(meta),
      aplicar: !!aplicar,
    }),
  // limites ajustados à mão: substitui o orçamento inteiro
  "/api/orcamento": ({ itens }) => {
    if (!Array.isArray(itens) || !itens.length) throw new Error("Nenhum limite informado");
    const limpos = itens.map((i: any) => {
      const valor = Number(i?.valor);
      if (!(CATEGORIAS as readonly string[]).includes(i?.categoria) || !Number.isFinite(valor) || valor < 0)
        throw new Error("Limite inválido");
      return [i.categoria as string, valor] as const;
    });
    db.exec("BEGIN");
    try {
      db.exec("DELETE FROM orcamentos");
      const ins = db.prepare("INSERT OR REPLACE INTO orcamentos (categoria, valor_mensal) VALUES (?, ?)");
      for (const [categoria, valor] of limpos) if (valor > 0) ins.run(categoria, valor);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    return { salvos: limpos.filter(([, v]) => v > 0).length };
  },
  "/api/caju/saldo": ({ carteira, saldo }) => salvarSaldoCaju(String(carteira ?? ""), String(saldo ?? "")),
  "/api/caju": ({ texto, data }) => importarCaju(String(texto ?? ""), String(data ?? "")),
  "/api/robo/atualizar": () => atualizarNoBanco(),
  "/api/sincronizar": async () => {
    if (sincronizando) throw new Error("Já existe uma sincronização em andamento");
    sincronizando = true;
    try {
      return await sincronizar(90);
    } finally {
      sincronizando = false;
    }
  },
};

// chave do Atalho do iPhone; sem CAJU_TOKEN no .env a entrada fica desligada
function chaveValida(req: IncomingMessage) {
  const chave = process.env.CAJU_TOKEN ?? "";
  const resumo = (s: string) => createHash("sha256").update(s).digest();
  return chave.length >= 32 && timingSafeEqual(resumo(req.headers.authorization ?? ""), resumo(`Bearer ${chave}`));
}

// ícone e manifesto do app instalado: sem dados, por isso não pedem login
const PUBLICOS: Record<string, string> = {
  "/manifest.webmanifest": "application/manifest+json",
  "/icone-180.png": "image/png",
  "/icone-512.png": "image/png",
};

createServer(async (req, res) => {
  const responder = (status: number, tipo: string, texto: string | Buffer) => {
    res.writeHead(status, { "content-type": `${tipo}; charset=utf-8`, "cache-control": "no-store" });
    res.end(texto);
  };
  const json = (status: number, v: unknown) => responder(status, "application/json", JSON.stringify(v));
  try {
    // única rota que aceita outro nome de host, porque exige a chave
    if (req.method === "POST" && req.url === "/api/entrada/caju") {
      if (!chaveValida(req)) return json(401, { erro: "Chave inválida" });
      const p = await corpo(req);
      return json(200, await receberNotificacaoCaju(String(p.titulo ?? ""), String(p.texto ?? ""), String(p.data ?? "")));
    }
    // bloqueia acesso por outro nome de host (DNS rebinding)
    if (!HOSTS.has(req.headers.host ?? "")) return json(403, { erro: "Host não permitido" });
    const publico = req.method === "GET" ? PUBLICOS[req.url ?? ""] : undefined;
    if (publico) {
      res.writeHead(200, { "content-type": publico });
      return res.end(await readFile(new URL(`../web${req.url}`, import.meta.url)));
    }
    if (await exigirLogin(req, res)) return;
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    if (req.method === "GET" && url.pathname === "/")
      return responder(200, "text/html", await readFile(new URL("../web/painel.html", import.meta.url)));
    if (req.method === "GET" && url.pathname === "/api/dados") {
      const mes = url.searchParams.get("mes") ?? "";
      return json(200, dados(/^\d{4}-\d{2}$/.test(mes) ? mes : agoraLocal().data.slice(0, 7)));
    }
    if (req.method === "GET" && url.pathname === "/api/fatura") {
      // itens de uma fatura podem ter datas de outros meses, por isso a consulta é própria
      return json(200, db
        .prepare(
          "SELECT id, tipo, valor, descricao, categoria, data, conta, pendente, fatura FROM transacoes WHERE conta_id = ? AND fatura = ? AND NOT (tipo = 'receita' AND lower(descricao) LIKE 'pagamento%') ORDER BY data DESC, id DESC",
        )
        .all(url.searchParams.get("conta") ?? "", url.searchParams.get("mes") ?? ""));
    }
    const acao = acoes[url.pathname];
    if (req.method === "POST" && acao) {
      // exigir JSON impede que outro site dispare ações por formulário
      if (!req.headers["content-type"]?.startsWith("application/json")) return json(415, { erro: "Envie JSON" });
      return json(200, await acao(await corpo(req)));
    }
    json(404, { erro: "Não encontrado" });
  } catch (e) {
    log("painel:", (e as Error).message);
    json(500, { erro: (e as Error).message });
  }
}).listen(PORTA, "127.0.0.1", () => log(`Painel em http://localhost:${PORTA}`));
