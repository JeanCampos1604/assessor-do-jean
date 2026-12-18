// Painel no navegador (e app instalado no iPhone). Escuta só em 127.0.0.1 por padrão: sem login,
// não exponha na rede. Acesso de fora só pelo endereço de PAINEL_URL, com o login Google ligado.
import { createServer, type IncomingMessage } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { cenarioRenda, contasComSaldo, db, getParam, setParam } from "./db.ts";
import { alterarGrupo, categoriaExiste, categoriasFora, criarCategoria, listarCategorias, PENDENTE, removerCategoria, renomearCategoria } from "./categorias.ts";
import { andamento, confirmar, conversar, conversarComImagem, limparConversa, listarConversa } from "./chat.ts";
import { aprenderDetalhado, desaprender } from "./categorizacao.ts";
import * as plano from "./planejamento.ts";
import * as caixa from "./caixa.ts";
import { envelopesDoMes, envelopesFuturos } from "./envelopes.ts";
import { saldoGrafico } from "./saldo.ts";
import { nomearParcela } from "./parcelas.ts";
import * as push from "./notificacoes.ts";
import * as whats from "./whatsapp.ts";
import { importarCaju, receberNotificacaoCaju, salvarSaldoCaju } from "./caju.ts";
import { atualizarNoBanco, estadoRobo, faseRobo, iniciarRobo, marcarBanco, pedidoEm } from "./robo.ts";
import { acompanharItens } from "./pluggy.ts";
import { agoraLocal, log } from "./util.ts";
import { emailLogin, exigirLogin, hostPublico, loginLigado } from "./login.ts";
import * as metas from "./metas.ts";
import * as agenda from "./agenda.ts";
import { receberNotificacaoNubank } from "./nubank.ts";
import * as vinc from "./vinculos.ts";
import * as notas from "./anotacoes.ts";
import * as bolsos from "./bolsos.ts";

const PORTA = Number(process.env.PAINEL_PORTA || 3333);
// no Docker o processo precisa ouvir em 0.0.0.0; o compose publica a porta só em 127.0.0.1 do host
const ENDERECO = process.env.PAINEL_HOST || "127.0.0.1";
const HOSTS = new Set([`localhost:${PORTA}`, `127.0.0.1:${PORTA}`]);
// outro endereço só é aceito com o login ligado
if (loginLigado && hostPublico) HOSTS.add(hostPublico);

function dados(mes: string) {
  const transacoes = db
    .prepare("SELECT id, tipo, valor, descricao, categoria, data, conta, pendente, fatura, origem, reembolso_quem, max(coalesce(reembolso, 0), coalesce((SELECT sum(rp.valor) FROM reembolso_partes rp JOIN transacoes e ON e.id = rp.receita_id WHERE rp.despesa_id = transacoes.id), 0)) reembolso, reembolso_de FROM transacoes WHERE data LIKE ? ORDER BY data DESC, id DESC")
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
    contas: contasComSaldo(),
    sincronizado: getParam("ultima_sincronizacao") ?? null,
    // muda quando a página é atualizada: o app aberto no celular se recarrega sozinho
    versao: String(statSync(new URL("../web/painel.html", import.meta.url)).mtimeMs),
    investimentos: db.prepare("SELECT nome, saldo, atualizado FROM investimentos ORDER BY saldo DESC").all(),
    faturas,
    mes,
    mesAtual: agoraLocal().data.slice(0, 7),
    meses,
    categorias: listarCategorias(),
    fora: categoriasFora(),
    transacoes,
    orcamentos,
    situacao: orcamentos.length ? plano.quantoPossoGastar() : null,
    envelopes: orcamentos.length ? envelopesDoMes() : null,
    futuros: envelopesFuturos(3),
    saldoDias: (() => {
      try {
        return saldoGrafico();
      } catch (e) {
        log("saldo dia a dia:", (e as Error).message);
        return null;
      }
    })(),
    fixas: plano.listarFixas().itens,
    candidatas: plano.detectarFixas(),
    renda: getParam("renda_mensal") ?? "",
    caju: getParam("caju_mensal") ?? "",
    avisos: caixa.avisos(),
    // o que vence nos próximos 20 dias (este mês e o seguinte), para o Início
    proximos: (() => {
      const hoje = agoraLocal().data, limite = new Date(Date.parse(hoje) + 20 * 86_400_000).toISOString().slice(0, 10);
      return [...caixa.calendario(hoje.slice(0, 7)).eventos, ...caixa.calendario(caixa.somaMes(hoje.slice(0, 7), 1)).eventos]
        .filter((e) => !e.pago && e.data >= hoje && e.data <= limite);
    })(),
    caixa: caixa.resumoCartoes(),
    // o que ainda entra e sai neste mês: base do saldo previsto no fim do mês
    pendentesDoMes: caixa.calendario(agoraLocal().data.slice(0, 7)).eventos.filter((e) => !e.pago && (e.tipo === "entrada" || e.tipo === "saida")),
    previstos: db.prepare(
      `SELECT p.id, p.tipo, p.nome, p.valor, p.data, p.mensal, p.categoria, p.cartao, g.valor_real FROM previstos p
       LEFT JOIN pagos g ON g.ref = 'previsto:' || p.id AND g.mes = ? WHERE p.ativo = 1 AND (p.mensal = 1 OR p.data >= ?) ORDER BY p.data`,
    ).all(agoraLocal().data.slice(0, 7), `${agoraLocal().data.slice(0, 7)}-01`),
    conta: loginLigado ? { email: emailLogin } : null,
    whatsapp: whats.estado(),
    agenda: agenda.estadoAgenda(),
    ligacoes: vinc.ligacoesDoMes(mes),
    bolsos: bolsos.listarBolsos(),
    anotacoes: notas.listarAnotacoes({ feitas: true }),
    metas: (() => { try { return metas.estadoMetas(); } catch (e) { console.error("metas:", e); return null; } })(),
    rendaEstimada: Math.round(plano.rendaMedia() * 100) / 100,
    meta: getParam("meta_poupanca") ?? "",
    perfilNotas: getParam("perfil_notas") ?? "",
    rendaComHE: getParam("renda_com_he") ?? "",
    cenarioRenda: cenarioRenda(),
  };
}

async function corpo(req: IncomingMessage): Promise<any> {
  // o print do chat vem como imagem (já reduzida no celular); o resto é texto curto
  const limite = req.url === "/api/chat/imagem" ? 6_000_000 : 100_000;
  let s = "";
  for await (const parte of req) {
    s += parte;
    if (s.length > limite) throw new Error("Pedido grande demais");
  }
  return s ? JSON.parse(s) : {};
}

const acoes: Record<string, (p: any) => unknown> = {
  "/api/categoria": ({ id, categoria }) => {
    // voltar para "a classificar" é permitido (desfazer da revisão), mas não vira regra
    if (categoria !== PENDENTE && !categoriaExiste(categoria)) throw new Error("Essa categoria não existe mais. Atualize a página.");
    const t = db.prepare("SELECT descricao FROM transacoes WHERE id = ?").get(Number(id)) as { descricao: string } | undefined;
    if (!t) throw new Error("Esse lançamento mudou desde que a página abriu (o banco atualizou). Atualize a página e tente de novo.");
    const anterior = (db.prepare("SELECT categoria FROM transacoes WHERE id = ?").get(Number(id)) as { categoria: string }).categoria;
    db.prepare("UPDATE transacoes SET categoria = ? WHERE id = ?").run(categoria, Number(id));
    if (categoria === PENDENTE) return { reclassificadas: 0 };
    const a = aprenderDetalhado(t.descricao, categoria, Number(id));
    // "desfazer" devolve isto para /api/categoria/desfazer
    return { reclassificadas: a.outros.length, desfazer: { id: Number(id), categoria: anterior, outros: a.outros, chave: a.chave, regra: a.regraAnterior } };
  },
  "/api/categoria/desfazer": (p) => {
    const itens = [{ id: p?.id, categoria: p?.categoria }, ...(Array.isArray(p?.outros) ? p.outros : [])];
    const upd = db.prepare("UPDATE transacoes SET categoria = ? WHERE id = ?");
    db.exec("BEGIN");
    try {
      for (const i of itens) if (Number.isInteger(i?.id) && (i.categoria === PENDENTE || categoriaExiste(i.categoria))) upd.run(i.categoria, i.id);
      if (typeof p?.chave === "string") desaprender(p.chave, categoriaExiste(p.regra) ? p.regra : null);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    return { ok: true };
  },
  "/api/categorias/criar": (p) => criarCategoria(p),
  "/api/categorias/renomear": (p) => renomearCategoria(p),
  "/api/categorias/grupo": (p) => alterarGrupo(p),
  "/api/categorias/remover": (p) => removerCategoria(p),
  "/api/chat": ({ texto }) => conversar(texto),
  "/api/chat/confirmar": (p) => confirmar(p),
  "/api/chat/imagem": (p) => conversarComImagem(p),
  "/api/chat/limpar": () => limparConversa(),
  "/api/agenda/desconectar": () => agenda.desconectarAgenda(),
  "/api/anotacao": (p) => notas.anotar(p),
  "/api/anotacao/editar": (p) => notas.editarAnotacao(p),
  "/api/anotacao/apagar": ({ id }) => notas.apagarAnotacao(id),
  "/api/reembolso": (p) => vinc.marcarReembolso(p),
  "/api/reembolso/ligar": (p) => vinc.ligarReembolso(p),
  "/api/reembolso/desligar": ({ id }) => vinc.desligarReembolso(id),
  "/api/reembolso/candidatos": ({ id }) => vinc.candidatosReembolso(Number(id)),
  "/api/reembolso/entradas": () => vinc.entradasParaEncontro(),
  "/api/reembolso/encontro": ({ id }) => vinc.encontroDeContas(id),
  "/api/reembolso/abater": (p) => vinc.abater(p),
  "/api/reembolso/desfazer": (p) => vinc.desfazerAbate(p),
  "/api/reembolsos": () => vinc.resumoReembolsos(),
  "/api/reembolso/confirmar": (p) => vinc.confirmarReembolso(p),
  "/api/reembolso/nao": ({ entrada }) => vinc.naoEhReembolso(entrada),
  "/api/previsto/gastos": (p) => vinc.gastosDoPrevisto(p),
  "/api/bolso/abrir": (p) => bolsos.abrirBolso(p),
  "/api/bolso/fechar": (p) => bolsos.fecharBolso(p),
  "/api/bolso/reabrir": (p) => bolsos.reabrirBolso(p),
  "/api/bolso/transferencia/cancelar": (p) => bolsos.cancelarTransferencia(p),
  "/api/previsto/opcoes": ({ id }) => vinc.previstosParaVincular(id),
  "/api/previsto/vincular": (p) => vinc.vincularPrevisto(p),
  "/api/previsto/desvincular": ({ id }) => vinc.desvincularPrevisto(id),
  "/api/fixa": (p) => plano.salvarFixa(p),
  "/api/fixa/desconto": (p) => plano.salvarDesconto(p),
  "/api/previsto": (p) => caixa.salvarPrevisto(p),
  "/api/previsto/remover": ({ id }) => caixa.removerPrevisto(Number(id)),
  "/api/pago": (p) => caixa.marcarPago(p),
  "/api/encontro": (p) => caixa.confirmarEncontro(p),
  "/api/boleto": (p) => caixa.salvarBoleto(p),
  "/api/cartao": (p) => caixa.salvarCartao(p),
  "/api/fixa/remover": ({ id }) => plano.removerFixa(Number(id)),
  "/api/plano": ({ renda, caju, meta, aplicar }) =>
    plano.gerarPlano({
      renda: Number(renda) > 0 ? Number(renda) : undefined,
      caju: caju === "" || caju == null ? undefined : Math.max(Number(caju) || 0, 0),
      meta_poupanca: meta === "" || meta == null ? undefined : Number(meta),
      aplicar: !!aplicar,
    }),
  // guardar no mínimo e salário base (sem hora extra), sem refazer o plano
  "/api/parcela/nome": (p) => nomearParcela(p),
  // cenário das projeções dos próximos meses: com ou sem hora extra
  "/api/cenario": ({ cenario }) => {
    if (cenario !== "com_he" && cenario !== "sem_he") throw new Error("Cenário inválido");
    setParam("cenario_renda", cenario);
    return { ok: true };
  },
  "/api/guardar": ({ minimo, salario, salario_he, notas }) => {
    const n = (v: unknown, nome: string) => {
      const x = Number(String(v).replace(/\./g, "").replace(",", "."));
      if (!Number.isFinite(x) || x < 0 || x > 1_000_000) throw new Error(`${nome} inválido`);
      return Math.round(x * 100) / 100;
    };
    if (minimo != null && minimo !== "") setParam("meta_poupanca", n(minimo, "Valor a guardar"));
    if (salario != null && salario !== "") setParam("renda_mensal", n(salario, "Salário base"));
    if (salario_he != null) setParam("renda_com_he", salario_he === "" ? 0 : n(salario_he, "Média com hora extra"));
    if (typeof notas === "string") setParam("perfil_notas", notas.replace(/\r/g, "").slice(0, 4000));
    return { ok: true };
  },
  // limites ajustados à mão: substitui o orçamento inteiro
  "/api/orcamento": ({ itens }) => {
    if (!Array.isArray(itens) || !itens.length) throw new Error("Nenhum limite informado");
    const limpos = itens.map((i: any) => {
      const valor = Number(i?.valor);
      if (!categoriaExiste(i?.categoria) || !Number.isFinite(valor) || valor < 0)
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
  // o robô pede no computador; o MeuPluggy busca no banco e depois esta conexão traz os dados para cá
  "/api/robo/atualizar": () => iniciarRobo(trazerDepoisDoRobo),
  "/api/robo/estado": () => estadoRobo(),
  // botão único: traz agora o que já chegou e, em segundo plano, pede dados novos ao Nubank e ao Inter
  "/api/atualizar": async () => {
    const r = (await push.sincronizarEAvisar(90).catch((e) => {
      if (/andamento/.test((e as Error).message)) return { novas: 0, classificadas: 0 };
      throw e;
    })) as { novas: number; classificadas: number };
    const robo = estadoRobo().rodando ? estadoRobo() : iniciarRobo(trazerDepoisDoRobo);
    return { novas: r.novas, robo };
  },
  "/api/sincronizar": () => push.sincronizarEAvisar(90),
  "/api/push/inscrever": (p) => push.inscrever(p),
  "/api/push/sair": (p) => push.desinscrever(p),
  "/api/push/teste": () => push.enviar({ titulo: "Notificações ligadas", texto: "É assim que os avisos do Assessor vão chegar.", tag: "teste" }),
};

// depois do clique no meu.pluggy.ai: espera o MeuPluggy repassar (até 8 min) e guarda o que chegou
async function trazerDepoisDoRobo(bancos: string[]) {
  try {
    await acompanharItens(bancos, pedidoEm, marcarBanco);
    faseRobo("Guardando as transações");
    const r = (await push.sincronizarEAvisar(90)) as { novas: number };
    return `Dados trazidos: ${r.novas} ${r.novas === 1 ? "transação nova" : "transações novas"}.`;
  } catch (e) {
    return `Não consegui trazer os dados: ${(e as Error).message.replace(/\.$/, "")}.`;
  }
}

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
  "/sw.js": "text/javascript",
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
      // registra só o resultado (sem o texto da notificação), para saber se o Atalho está chegando
      if (!chaveValida(req)) {
        log("caju: Atalho chamou com chave inválida ou sem chave");
        return json(401, { erro: "Chave inválida" });
      }
      const p = await corpo(req);
      const r = await receberNotificacaoCaju(String(p.titulo ?? ""), String(p.texto ?? ""), String(p.data ?? ""));
      log(`caju: Atalho chegou · ${r.compra ? ("nova" in r && r.nova ? "compra lançada" : "compra repetida") : `não é compra (texto com ${String(p.texto ?? "").length} caracteres)`}`);
      return json(200, r);
    }
    // Nubank pela notificação do iPhone: mesma chave do Atalho do Caju
    if (req.method === "POST" && req.url === "/api/entrada/nubank") {
      if (!chaveValida(req)) {
        log("nubank: Atalho chamou com chave inválida ou sem chave");
        return json(401, { erro: "Chave inválida" });
      }
      const p = await corpo(req);
      const r = await receberNotificacaoNubank(String(p.titulo ?? ""), String(p.texto ?? ""), String(p.data ?? ""));
      const b = "boleto" in r ? r.boleto : undefined;
      if (b) {
        log(`nubank: Atalho chegou · boleto novo${b.fixa ? ` · conta fixa ${b.fixa.id} de ${b.fixa.de} para ${b.fixa.para}` : " sem conta fixa"}${b.repetido ? " (repetido)" : ""}`);
        await push.boletoChegou(b).catch(() => {});
        return json(200, { lancada: false, boleto: true });
      }
      log(`nubank: Atalho chegou · ${r.lancada ? "lançado" : "ja_no_banco" in r ? "já estava no banco" : "repetida" in r ? "repetido" : "não é gasto nem entrada"}`);
      if (r.lancada) await push.lancadoPeloCelular(r).catch(() => {});
      return json(200, { lancada: r.lancada });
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
    if (await agenda.rotasAgenda(req, res, url)) return;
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
    if (req.method === "GET" && url.pathname === "/api/calendario") {
      const mes = url.searchParams.get("mes") ?? "";
      return json(200, caixa.calendario(/^\d{4}-\d{2}$/.test(mes) ? mes : agoraLocal().data.slice(0, 7)));
    }
    if (req.method === "GET" && url.pathname === "/api/candidatos")
      return json(200, caixa.candidatos(Number(url.searchParams.get("id")), url.searchParams.get("mes") ?? ""));
    if (req.method === "GET" && url.pathname === "/api/push/chave") return json(200, { chave: push.chavePublica() });
    if (req.method === "GET" && url.pathname === "/api/chat")
      return json(200, { mensagens: listarConversa(), andamento: andamento.ativo ? { rotulo: andamento.rotulo, segundos: Math.round((Date.now() - andamento.desde) / 1000) } : null });
    const acao = acoes[url.pathname];
    if (req.method === "POST" && acao) {
      // exigir JSON impede que outro site dispare ações por formulário
      if (!req.headers["content-type"]?.startsWith("application/json")) return json(415, { erro: "Envie JSON" });
      return json(200, await acao(await corpo(req)));
    }
    json(404, { erro: "Não encontrado" });
  } catch (e) {
    const err = e as Error & { status?: number; errcode?: number };
    log("painel:", err.message);
    if (res.headersSent) return res.end();
    // SQLITE_BUSY/LOCKED: outro processo gravando há mais de 5 s (sincronização, script)
    if (err.errcode === 5 || err.errcode === 6) return json(503, { erro: "O banco está ocupado com outra gravação (provavelmente a sincronização). Tente de novo em alguns segundos." });
    if (err instanceof SyntaxError) return json(400, { erro: "Pedido inválido" });
    json(err.status ?? (req.method === "POST" ? 400 : 500), { erro: err.message });
  }
}).listen(PORTA, ENDERECO, () => {
  log(`Painel em http://localhost:${PORTA}`);
  // PAINEL_ROTINA=0 desliga (cópias de teste)
  if (process.env.PAINEL_ROTINA !== "0") push.iniciarRotina();
  whats.iniciarWhatsapp();
  // no servidor, o robô visita o meu.pluggy.ai a cada 12 h para a sessão não vencer por falta de uso
  if (process.env.PAINEL_ROTINA !== "0" && process.platform === "linux") {
    const visitar = async () => {
      if (estadoRobo().rodando) return;
      try {
        const r = await atualizarNoBanco({ soVisitar: true });
        if (!r.precisaLogin) return log("robô: sessão do meu.pluggy.ai em dia");
        log("robô: perdeu o login do meu.pluggy.ai");
        await push.enviar({ titulo: "O robô perdeu o login", texto: "No PC, rode o tela-vps.ps1 e entre no meu.pluggy.ai com o Google.", url: "/", tag: "robo-login" });
      } catch (e) {
        log("robô:", (e as Error).message);
      }
    };
    setTimeout(visitar, 10 * 60_000);
    setInterval(visitar, 12 * 3_600_000);
  }
});
