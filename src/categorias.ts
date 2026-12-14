// Gestão das categorias (tabela `categorias`). Tudo que valida ou lista categoria passa por aqui:
// painel, classificação automática, orçamento, regras aprendidas e o chat.
import { db, CATEGORIAS_SISTEMA } from "./db.ts";

export type Grupo = "despesa" | "receita" | "fora";
export interface Categoria {
  nome: string;
  grupo: Grupo;
  sistema: number;
  qtd: number;
}
export const GRUPOS: Grupo[] = ["despesa", "receita", "fora"];
/** Lançamento importado que ainda espera o classificador; não é uma categoria de verdade. */
export const PENDENTE = "a classificar";

export function listarCategorias(): Categoria[] {
  return db
    .prepare(
      `SELECT c.nome, c.grupo, c.sistema, COUNT(t.id) qtd FROM categorias c
       LEFT JOIN transacoes t ON t.categoria = c.nome
       GROUP BY c.nome ORDER BY c.ordem, c.nome`,
    )
    .all() as unknown as Categoria[];
}

export const nomesCategorias = () => (db.prepare("SELECT nome FROM categorias ORDER BY ordem, nome").all() as { nome: string }[]).map((r) => r.nome);

/** Categorias que ficam fora dos totais de entradas e saídas (transferências, fatura, investimentos...). */
export const categoriasFora = () => (db.prepare("SELECT nome FROM categorias WHERE grupo = 'fora'").all() as { nome: string }[]).map((r) => r.nome);

export function categoriaExiste(nome: unknown): nome is string {
  return typeof nome === "string" && !!db.prepare("SELECT 1 FROM categorias WHERE nome = ?").get(nome);
}

/** Nome limpo: minúsculas, espaços simples, até 40 caracteres, só letras/números/pontuação simples. */
export function limparNome(nome: unknown): string {
  const s = String(nome ?? "")
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  if (!s) throw new Error("Informe o nome da categoria");
  if (s.length > 40) throw new Error("Nome longo demais (até 40 letras)");
  if (s === PENDENTE) throw new Error("Esse nome é reservado");
  return s;
}

function exigirEditavel(nome: string) {
  if (!categoriaExiste(nome)) throw new Error("Categoria não encontrada");
  if (CATEGORIAS_SISTEMA.includes(nome)) throw new Error(`"${nome}" é usada pelo sistema e não pode ser alterada`);
}

function emTransacao<T>(f: () => T): T {
  db.exec("BEGIN");
  try {
    const r = f();
    db.exec("COMMIT");
    return r;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export function criarCategoria(p: { nome: unknown; grupo?: unknown }) {
  const nome = limparNome(p.nome);
  const grupo = (GRUPOS as unknown[]).includes(p.grupo) ? (p.grupo as Grupo) : "despesa";
  if (categoriaExiste(nome)) throw new Error(`Já existe a categoria "${nome}"`);
  const ordem = (db.prepare("SELECT COALESCE(MAX(ordem), 0) + 1 o FROM categorias").get() as { o: number }).o;
  db.prepare("INSERT INTO categorias (nome, grupo, ordem) VALUES (?, ?, ?)").run(nome, grupo, ordem);
  return { ok: true, nome, grupo };
}

export function alterarGrupo(p: { nome: unknown; grupo: unknown }) {
  const nome = String(p.nome ?? "");
  exigirEditavel(nome);
  if (!(GRUPOS as unknown[]).includes(p.grupo)) throw new Error("Tipo inválido");
  db.prepare("UPDATE categorias SET grupo = ? WHERE nome = ?").run(p.grupo as string, nome);
  return { ok: true };
}

/** Renomeia em todo lugar: lançamentos, regras aprendidas, despesas fixas e orçamento. */
export function renomearCategoria(p: { de: unknown; para: unknown }) {
  const de = String(p.de ?? "");
  exigirEditavel(de);
  const para = limparNome(p.para);
  if (para === de) return { ok: true, nome: para, lancamentos: 0 };
  if (categoriaExiste(para)) throw new Error(`Já existe "${para}". Para juntar as duas, remova "${de}" e escolha "${para}" como destino.`);
  return emTransacao(() => {
    db.prepare("UPDATE categorias SET nome = ? WHERE nome = ?").run(para, de);
    const n = db.prepare("UPDATE transacoes SET categoria = ? WHERE categoria = ?").run(para, de).changes;
    db.prepare("UPDATE regras_categoria SET categoria = ? WHERE categoria = ?").run(para, de);
    db.prepare("UPDATE despesas_fixas SET categoria = ? WHERE categoria = ?").run(para, de);
    db.prepare("UPDATE previstos SET categoria = ? WHERE categoria = ?").run(para, de);
    db.prepare("UPDATE orcamentos SET categoria = ? WHERE categoria = ?").run(para, de);
    return { ok: true, nome: para, lancamentos: Number(n) };
  });
}

/** Remove e leva lançamentos, regras e fixas para `destino`; o limite do orçamento soma no destino. */
export function removerCategoria(p: { nome: unknown; destino: unknown }) {
  const nome = String(p.nome ?? "");
  exigirEditavel(nome);
  const destino = String(p.destino ?? "");
  if (!categoriaExiste(destino) || destino === nome) throw new Error("Escolha para onde vão os lançamentos");
  return emTransacao(() => {
    const n = db.prepare("UPDATE transacoes SET categoria = ? WHERE categoria = ?").run(destino, nome).changes;
    db.prepare("UPDATE regras_categoria SET categoria = ? WHERE categoria = ?").run(destino, nome);
    db.prepare("UPDATE despesas_fixas SET categoria = ? WHERE categoria = ?").run(destino, nome);
    db.prepare("UPDATE previstos SET categoria = ? WHERE categoria = ?").run(destino, nome);
    const lim = db.prepare("SELECT valor_mensal FROM orcamentos WHERE categoria = ?").get(nome) as { valor_mensal: number } | undefined;
    if (lim) {
      db.prepare(
        "INSERT INTO orcamentos (categoria, valor_mensal) VALUES (?, ?) ON CONFLICT(categoria) DO UPDATE SET valor_mensal = valor_mensal + excluded.valor_mensal",
      ).run(destino, lim.valor_mensal);
      db.prepare("DELETE FROM orcamentos WHERE categoria = ?").run(nome);
    }
    db.prepare("DELETE FROM categorias WHERE nome = ?").run(nome);
    return { ok: true, movidos: Number(n), destino };
  });
}
