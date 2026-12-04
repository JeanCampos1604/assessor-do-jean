import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { config } from "./config.ts";

mkdirSync(dirname(config.dbPath), { recursive: true });
export const db = new DatabaseSync(config.dbPath);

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
`);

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

export const CATEGORIAS = [
  "mercado", "alimentação", "transporte", "moradia", "contas da casa", "saúde", "educação", "lazer",
  "compras", "assinaturas", "cuidados pessoais", "pets", "presentes e doações", "taxas e impostos",
  "salário", "renda extra", "investimentos", "transferências", "pagamento de fatura", "outros",
] as const;

// ---------- histórico de conversa ----------
export function salvarMensagem(numero: string, papel: "user" | "assistant", texto: string) {
  db.prepare("INSERT INTO mensagens (numero, papel, texto) VALUES (?, ?, ?)").run(numero, papel, texto);
}

export function historico(numero: string, limite = 16): { papel: "user" | "assistant"; texto: string }[] {
  const rows = db
    .prepare("SELECT papel, texto FROM mensagens WHERE numero = ? ORDER BY id DESC LIMIT ?")
    .all(numero, limite) as { papel: "user" | "assistant"; texto: string }[];
  return rows.reverse();
}

export function limparHistorico(numero: string) {
  db.prepare("DELETE FROM mensagens WHERE numero = ?").run(numero);
}

// ---------- rotinas idempotentes ----------
export function marcarRotina(chave: string): boolean {
  const r = db.prepare("INSERT OR IGNORE INTO rotinas (chave) VALUES (?)").run(chave);
  return r.changes > 0; // true = primeira vez (deve executar)
}
