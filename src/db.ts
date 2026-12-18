import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { config } from "./config.ts";

mkdirSync(dirname(config.dbPath), { recursive: true });
// timeout: espera até 5 s quando outro processo (sincronização, script) está gravando, em vez de falhar na hora
export const db = new DatabaseSync(config.dbPath, { timeout: 5000 });

db.exec(`
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS transacoes (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  tipo         TEXT NOT NULL CHECK (tipo IN ('despesa','receita')),
  valor        REAL NOT NULL CHECK (valor >= 0),
  descricao    TEXT NOT NULL,
  categoria    TEXT NOT NULL DEFAULT 'outros',
  data         TEXT NOT NULL,              -- YYYY-MM-DD
  conta        TEXT,                       -- nome da conta/banco
  origem       TEXT NOT NULL DEFAULT 'manual', -- manual | pluggy
  external_id  TEXT UNIQUE,                -- id da transação na Pluggy
  criado_em    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tx_data ON transacoes(data);

CREATE TABLE IF NOT EXISTS orcamentos (
  categoria    TEXT PRIMARY KEY,
  valor_mensal REAL NOT NULL
);

-- lembretes e mensagens: legado do bot de WhatsApp (removido); as tabelas ficam para não perder dados
CREATE TABLE IF NOT EXISTS lembretes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  numero     TEXT NOT NULL,
  texto      TEXT NOT NULL,
  quando     TEXT NOT NULL,                -- ISO 8601 UTC
  enviado    INTEGER NOT NULL DEFAULT 0,
  criado_em  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_lemb_pend ON lembretes(enviado, quando);

CREATE TABLE IF NOT EXISTS mensagens (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  numero    TEXT NOT NULL,
  papel     TEXT NOT NULL CHECK (papel IN ('user','assistant')),
  texto     TEXT NOT NULL,
  criado_em TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_msg_num ON mensagens(numero, id);

CREATE TABLE IF NOT EXISTS rotinas (
  chave      TEXT PRIMARY KEY,             -- ex: resumo:2026-12-04
  executado  TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

db.exec(`
-- regras aprendidas: chave normalizada da descrição -> categoria (vem das correções do usuário)
CREATE TABLE IF NOT EXISTS regras_categoria (
  chave      TEXT PRIMARY KEY,
  categoria  TEXT NOT NULL,
  criado_em  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- despesas fixas mensais (aluguel, internet, academia, assinaturas...)
CREATE TABLE IF NOT EXISTS despesas_fixas (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  nome        TEXT NOT NULL,
  valor       REAL NOT NULL,
  categoria   TEXT NOT NULL,
  dia         INTEGER,                     -- dia típico de vencimento
  chave       TEXT UNIQUE,                 -- casa com transações (descrição normalizada)
  ativa       INTEGER NOT NULL DEFAULT 1
);

-- parâmetros do planejamento (renda_mensal, meta_poupanca)
CREATE TABLE IF NOT EXISTS parametros (
  nome  TEXT PRIMARY KEY,
  valor TEXT NOT NULL
);
`);

// migração: coluna com a categoria original do banco (dica para o classificador)
const colunas = (db.prepare("PRAGMA table_info(transacoes)").all() as { name: string }[]).map((c) => c.name);
if (!colunas.includes("categoria_banco")) db.exec("ALTER TABLE transacoes ADD COLUMN categoria_banco TEXT");
if (!colunas.includes("conta_id")) db.exec("ALTER TABLE transacoes ADD COLUMN conta_id TEXT");
if (!colunas.includes("fatura")) db.exec("ALTER TABLE transacoes ADD COLUMN fatura TEXT"); // mês da fatura do cartão (YYYY-MM)
if (!colunas.includes("pendente")) db.exec("ALTER TABLE transacoes ADD COLUMN pendente INTEGER NOT NULL DEFAULT 0");

// última foto das contas e investimentos informada pela Pluggy
db.exec(`
CREATE TABLE IF NOT EXISTS contas (
  id TEXT PRIMARY KEY, nome TEXT NOT NULL, tipo TEXT NOT NULL, saldo REAL,
  limite REAL, disponivel REAL, atualizado TEXT
);
CREATE TABLE IF NOT EXISTS investimentos (id TEXT PRIMARY KEY, nome TEXT NOT NULL, saldo REAL NOT NULL, atualizado TEXT);
-- "apliquei X" no chat: conta como aplicado até a sincronização trazer o lançamento (tx_id), que entra no lugar
CREATE TABLE IF NOT EXISTS aplicacoes_manuais (
  id INTEGER PRIMARY KEY, valor REAL NOT NULL, data TEXT NOT NULL, conta_id TEXT,
  criado_em TEXT NOT NULL DEFAULT (datetime('now')), tx_id INTEGER
);
-- o último saldo previsto para cada dia (fim do dia), antes de ele chegar: para comparar com o real
CREATE TABLE IF NOT EXISTS saldo_previsto (dia TEXT PRIMARY KEY, saldo REAL NOT NULL, em TEXT NOT NULL DEFAULT (datetime('now')));
`);

// planejamento de caixa: ajustes de cartão, entradas e contas previstas, pagamentos marcados à mão
db.exec(`
CREATE TABLE IF NOT EXISTS cartoes (
  conta_id TEXT PRIMARY KEY, venc_banco INTEGER, limite_banco REAL, venc INTEGER, fecha INTEGER
);
CREATE TABLE IF NOT EXISTS previstos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tipo TEXT NOT NULL CHECK (tipo IN ('receita','despesa')),
  nome TEXT NOT NULL, valor REAL NOT NULL, data TEXT NOT NULL,
  mensal INTEGER NOT NULL DEFAULT 0, ativo INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS pagos (ref TEXT NOT NULL, mes TEXT NOT NULL, PRIMARY KEY (ref, mes));
`);
{
  const fx = (db.prepare("PRAGMA table_info(despesas_fixas)").all() as { name: string }[]).map((c) => c.name);
  // dia = vencimento; dia_desconto = último dia para pagar `valor`; depois disso custa `valor_cheio`
  if (!fx.includes("dia_desconto")) db.exec("ALTER TABLE despesas_fixas ADD COLUMN dia_desconto INTEGER");
  if (!fx.includes("valor_cheio")) db.exec("ALTER TABLE despesas_fixas ADD COLUMN valor_cheio REAL");
  // último mês em que a conta é cobrada (faculdade que termina): 'YYYY-MM'; nulo = sem fim
  if (!fx.includes("ate")) db.exec("ALTER TABLE despesas_fixas ADD COLUMN ate TEXT");
}

// gasto/entrada prevista: categoria, cartão em que será pago e o lançamento real que a confirmou
{
  const coluna = (tabela: string, nome: string, tipo: string) => {
    if (!(db.prepare(`PRAGMA table_info(${tabela})`).all() as { name: string }[]).some((c) => c.name === nome))
      db.exec(`ALTER TABLE ${tabela} ADD COLUMN ${nome} ${tipo}`);
  };
  coluna("previstos", "categoria", "TEXT");
  coluna("previstos", "cartao", "TEXT");
  coluna("pagos", "tx_id", "INTEGER");
  coluna("pagos", "valor_real", "REAL");
  coluna("pagos", "no_cartao", "INTEGER");
  // gasto que vai voltar (paguei por alguém, empresa reembolsa): quanto volta; e a entrada que devolveu
  coluna("transacoes", "reembolso", "REAL");
  coluna("transacoes", "reembolso_de", "INTEGER");
  // de quem o reembolso vai voltar ("Paulo", "empresa"): ajuda a reconhecer o Pix quando ele chegar
  coluna("transacoes", "reembolso_quem", "TEXT");
}
// encontro de contas: quanto de cada entrada (reembolso, adiantamento) abate cada gasto. Uma entrada pode
// cobrir vários gastos (R$ 500 para os almoços da semana) e um gasto pode ser pago por várias entradas.
// transacoes.reembolso_de continua marcando a entrada como reembolso (não é renda); é mantido por vinculos.ts.
if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'reembolso_partes'").get()) {
  db.exec("CREATE TABLE reembolso_partes (receita_id INTEGER NOT NULL, despesa_id INTEGER NOT NULL, valor REAL NOT NULL, criado_em TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (receita_id, despesa_id))");
  db.exec("CREATE INDEX idx_reemb_desp ON reembolso_partes(despesa_id)");
  // ligações antigas (uma entrada -> um gasto) viram partes
  db.exec(`INSERT OR IGNORE INTO reembolso_partes (receita_id, despesa_id, valor)
           SELECT e.id, g.id, round(min(e.valor, coalesce(g.reembolso, g.valor)), 2) FROM transacoes e JOIN transacoes g ON g.id = e.reembolso_de`);
}
// pedaço de um previsto já pago antes ou fora do dia (ingresso pago agora de um passeio previsto para o dia 12)
db.exec("CREATE TABLE IF NOT EXISTS previsto_partes (tx_id INTEGER PRIMARY KEY, previsto_id INTEGER NOT NULL, mes TEXT NOT NULL, valor REAL NOT NULL)");
// anotações rápidas (ideias, listas) mandadas pelo chat ou WhatsApp; lembrar_em = 'YYYY-MM-DD HH:MM' em Brasília
db.exec("CREATE TABLE IF NOT EXISTS anotacoes (id INTEGER PRIMARY KEY AUTOINCREMENT, texto TEXT NOT NULL, criada TEXT NOT NULL DEFAULT (datetime('now')), lembrar_em TEXT, lembrada INTEGER NOT NULL DEFAULT 0, feita INTEGER NOT NULL DEFAULT 0)");
db.exec("CREATE TABLE IF NOT EXISTS boletos (ref TEXT NOT NULL, mes TEXT NOT NULL, codigo TEXT NOT NULL, PRIMARY KEY (ref, mes))");

export function getParam(nome: string): string | undefined {
  return (db.prepare("SELECT valor FROM parametros WHERE nome = ?").get(nome) as { valor: string } | undefined)?.valor;
}
export function setParam(nome: string, valor: string | number) {
  db.prepare(
    "INSERT INTO parametros (nome, valor) VALUES (?, ?) ON CONFLICT(nome) DO UPDATE SET valor = excluded.valor",
  ).run(nome, String(valor));
}

/** "PIX ENVIADO JOAO SILVA 12/11 *123" -> "pix enviado joao silva" (usada para regras e fixas) */
export function chaveDescricao(desc: string): string {
  return desc
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z ]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1)
    .slice(0, 4)
    .join(" ");
}

/**
 * Chave das regras aprendidas: a descrição inteira normalizada, sem números de parcela.
 * "Transferência enviada pelo Pix|FULANO" e "Compra no débito|LOJA" precisam do destinatário/loja,
 * senão uma correção em um Pix vira regra para todos os Pix.
 */
export function chaveRegra(desc: string): string {
  return desc
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z ]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1)
    .slice(0, 8)
    .join(" ");
}

// Categorias iniciais. A lista viva fica na tabela `categorias` (gestão pelo painel).
// grupo: despesa | receita | fora (fora dos totais de entradas e saídas)
// poucas e largas: mercado entra em alimentação, contas da casa em moradia, cuidados pessoais em saúde
export const CATEGORIAS_PADRAO: [string, "despesa" | "receita" | "fora"][] = [
  ["alimentação", "despesa"], ["transporte", "despesa"], ["moradia", "despesa"],
  ["saúde", "despesa"], ["educação", "despesa"], ["lazer", "despesa"],
  ["compras", "despesa"], ["assinaturas", "despesa"], ["pets", "despesa"],
  ["salário", "receita"], ["renda extra", "receita"],
  ["investimentos", "fora"], ["transferências", "fora"], ["pagamento de fatura", "fora"], ["outros", "despesa"],
];
// não podem ser renomeadas nem removidas: o código e o classificador dependem delas
export const CATEGORIAS_SISTEMA = ["investimentos", "transferências", "pagamento de fatura", "outros"];

db.exec(`
CREATE TABLE IF NOT EXISTS categorias (
  nome      TEXT PRIMARY KEY,
  grupo     TEXT NOT NULL DEFAULT 'despesa' CHECK (grupo IN ('despesa','receita','fora')),
  sistema   INTEGER NOT NULL DEFAULT 0,
  ordem     INTEGER NOT NULL DEFAULT 100,
  criado_em TEXT NOT NULL DEFAULT (datetime('now'))
);

-- conversa do painel (uma só, do dono)
CREATE TABLE IF NOT EXISTS conversa (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  papel     TEXT NOT NULL CHECK (papel IN ('user','assistant')),
  texto     TEXT NOT NULL,
  dados     TEXT,                          -- JSON: ações feitas, confirmações pedidas
  criado_em TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ações perigosas pedidas pelo chat: só executam quando o usuário aperta o botão
CREATE TABLE IF NOT EXISTS chat_confirmacoes (
  token      TEXT PRIMARY KEY,
  ferramenta TEXT NOT NULL,
  argumentos TEXT NOT NULL,
  resumo     TEXT NOT NULL,
  estado     TEXT NOT NULL DEFAULT 'pendente', -- pendente | feito | cancelado
  criado_em  TEXT NOT NULL DEFAULT (datetime('now'))
);
`);
{
  const ins = db.prepare("INSERT OR IGNORE INTO categorias (nome, grupo, sistema, ordem) VALUES (?, ?, ?, ?)");
  // a lista padrão só entra na primeira vez: depois, categoria removida pelo painel não pode voltar sozinha.
  // as do sistema sempre existem (o código depende delas).
  const vazia = !db.prepare("SELECT 1 FROM categorias LIMIT 1").get();
  CATEGORIAS_PADRAO.forEach(([nome, grupo], i) => {
    const sistema = CATEGORIAS_SISTEMA.includes(nome);
    if (vazia || sistema) ins.run(nome, grupo, sistema ? 1 : 0, i);
  });
  // categoria usada por algum lançamento e que não está na tabela (ex.: criada por versão antiga)
  db.exec(`INSERT OR IGNORE INTO categorias (nome) SELECT DISTINCT categoria FROM transacoes WHERE categoria <> 'a classificar'`);
}

// migração única: regras antigas usavam só as 4 primeiras palavras (ex.: "transferencia enviada pelo pix").
// Converte cada uma nas chaves completas dos lançamentos que já estavam nessa categoria; a antiga fica
// e só volta a valer para descrições curtas, em que as duas chaves coincidem.
if (getParam("regras_v2") !== "1") {
  const antigas = db.prepare("SELECT chave, categoria FROM regras_categoria").all() as { chave: string; categoria: string }[];
  const tx = db.prepare("SELECT descricao, categoria FROM transacoes").all() as { descricao: string; categoria: string }[];
  const ins = db.prepare("INSERT OR IGNORE INTO regras_categoria (chave, categoria) VALUES (?, ?)");
  for (const r of antigas)
    for (const t of tx) if (t.categoria === r.categoria && chaveDescricao(t.descricao) === r.chave) ins.run(chaveRegra(t.descricao), r.categoria);
  setParam("regras_v2", "1");
}

/**
 * Contas com o saldo de agora: o do banco vem da última sincronização, e o que foi lançado depois dela por comprovante
 * (origem print, na própria conta), pela notificação do Nubank na conta ou pela aplicação contada no chat ainda não está
 * nele. saldo = do banco com essas entradas e saídas; saldo_banco e
 * pendente mostram a conta. Quando a sincronização trouxer o lançamento, o do comprovante some e o saldo novo já o tem.
 */
export function contasComSaldo() {
  const l = db
    .prepare(
      `SELECT c.*, CASE WHEN c.tipo = 'BANK' THEN coalesce((SELECT sum(CASE WHEN t.tipo = 'despesa' THEN -t.valor ELSE t.valor END) FROM transacoes t
         WHERE t.criado_em > datetime(c.atualizado) AND (
           (t.origem = 'print' AND t.conta_id = c.id)
           -- notificação do Nubank na conta (não no cartão): o Atalho grava o nome da conta em "conta"
           OR (t.origem = 'notificacao' AND t.conta_id = 'notif-nubank' AND t.conta = c.nome))), 0)
         -- aplicação contada pelo chat ("apliquei 500") que o banco ainda não trouxe: o dinheiro já saiu da conta
         - coalesce((SELECT sum(a.valor) FROM aplicacoes_manuais a WHERE a.tx_id IS NULL AND a.conta_id = c.id AND a.criado_em > datetime(c.atualizado)), 0)
         ELSE 0 END pendente
       FROM contas c ORDER BY c.nome`,
    )
    .all() as { saldo: number | null; pendente: number }[];
  return l.map((c) =>
    c.pendente && c.saldo != null ? { ...c, saldo_banco: c.saldo, saldo: Math.round((c.saldo + c.pendente) * 100) / 100 } : { ...c, pendente: 0 },
  );
}

/** primeiro mês com dados completos ('YYYY-MM'): meses antes dele ficam fora das médias */
export const dadosDesde = () => getParam("dados_desde") ?? "";

// ---------- salário nos meses que ainda não chegaram: com ou sem hora extra ----------
/** líquido sem hora extra (renda_mensal) */
export const salarioSemHE = () => Number(getParam("renda_mensal")) || 0;
/** média líquida com hora extra; sem ela informada, é o próprio salário base */
export const salarioComHE = () => Number(getParam("renda_com_he")) || salarioSemHE();
/** cenário das projeções; padrão: com hora extra */
export const cenarioRenda = (): "com_he" | "sem_he" => (getParam("cenario_renda") === "sem_he" ? "sem_he" : "com_he");
/** o salário que as projeções usam */
export const salarioProjetado = () => (cenarioRenda() === "com_he" ? salarioComHE() : salarioSemHE());
/** quanto da projeção depende da hora extra (0 no cenário sem hora extra) */
export const parteHoraExtra = () => (cenarioRenda() === "com_he" ? Math.max(salarioComHE() - salarioSemHE(), 0) : 0);
/** mês que fecha no cenário com hora extra, mas não fecharia sem ela */
export const soFechaComHE = (sobra: number) => {
  const he = parteHoraExtra();
  return he > 0 && sobra >= 0 && sobra - he < 0 ? { so_com_he: true, sobra_sem_he: Math.round((sobra - he) * 100) / 100 } : { so_com_he: false, sobra_sem_he: null };
};
