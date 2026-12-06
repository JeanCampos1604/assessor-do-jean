// Compras do Caju a partir do texto das notificações do app (a Caju não está no Open Finance).
import { createHash } from "node:crypto";
import { compraCaju } from "./notificacoes.ts";
import { appendFile } from "node:fs/promises";
import { db } from "./db.ts";
import { categoriaPorRegra, classificarPendentes, PENDENTE } from "./categorizacao.ts";
import { agoraLocal } from "./util.ts";

const NAO_LIDAS = new URL("../data/caju-nao-lidas.log", import.meta.url);

/** Notificação enviada pelo Atalho do iPhone. O que não for compra (ex.: crédito) é guardado para revisar. */
export async function receberNotificacaoCaju(titulo: string, texto: string, data: string) {
  const completo = `${titulo} ${texto}`.trim();
  if (!texto.trim()) throw new Error("Notificação sem texto");
  if (!lerNotificacoes(completo).length) {
    await appendFile(NAO_LIDAS, JSON.stringify({ quando: new Date().toISOString(), titulo, texto }) + "\n");
    return { compra: false };
  }
  const dia = /^\d{4}-\d{2}-\d{2}/.exec(data)?.[0] ?? agoraLocal().data;
  const r = await importarCaju(completo, dia);
  // aviso na hora no iPhone; a falha do aviso não desfaz a compra salva
  if (r.novas > 0) for (const c of lerNotificacoes(completo)) await compraCaju(c).catch(() => {});
  return { compra: true, nova: r.novas > 0 };
}

// "Compra de R$ 15,50 em Mercado APROVADA no CRÉDITO, seu saldo em AUXÍLIO ALIMENTAÇÃO é R$ 100,00."
const COMPRA =
  /Compra\s+de\s+R\$\s*([\d.]+,\d{2})\s+em\s+(.+?)\s+APROVADA\s+no\s+[^,]+,\s*seu\s+saldo\s+em\s+(.+?)\s+é\s+(?:de\s+)?R\$\s*([\d.]+,\d{2})/gi;

const numero = (s: string) => Number(s.replace(/\./g, "").replace(",", "."));
const semAcento = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");

function carteiraCaju(carteira: string) {
  const nome = carteira.trim().toLowerCase().replace(/(^|\s)(\p{L})/gu, (_, a, b) => a + b.toUpperCase());
  const contaId = "caju-" + semAcento(carteira.trim()).replace(/[^a-z]+/g, "-");
  return { conta: `Caju ${nome}`, contaId };
}

/** Cadastra a carteira ou corrige o saldo à mão, como aparece no app da Caju. */
export function salvarSaldoCaju(carteira: string, valor: string) {
  if (!carteira.trim() || carteira.length > 60) throw new Error("Informe o nome da carteira");
  const limpo = valor.replace(/[R$\s]/g, "");
  if (!/^(\d{1,3}(\.\d{3})*|\d+)(,\d{1,2})?$/.test(limpo)) throw new Error("Saldo inválido. Use o formato 1.234,56");
  const { conta, contaId } = carteiraCaju(carteira);
  db.prepare(
    `INSERT INTO contas (id, nome, tipo, saldo, atualizado) VALUES (?, ?, 'BENEFICIO', ?, ?)
     ON CONFLICT(id) DO UPDATE SET saldo = excluded.saldo, atualizado = excluded.atualizado`,
  ).run(contaId, conta, numero(limpo), new Date().toISOString());
  return { conta };
}

export function lerNotificacoes(texto: string) {
  // o texto copiado do celular costuma quebrar linhas no meio da frase
  return [...texto.replace(/\s+/g, " ").matchAll(COMPRA)].map(([, valor, loja, carteira, saldo]) => {
    return { valor: numero(valor), loja: loja.trim(), ...carteiraCaju(carteira), saldo: numero(saldo) };
  });
}

export async function importarCaju(texto: string, data: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) throw new Error("Data inválida");
  const compras = lerNotificacoes(texto);
  if (!compras.length) throw new Error("Não encontrei nenhuma compra do Caju nesse texto");
  const inserir = db.prepare(`
    INSERT OR IGNORE INTO transacoes (tipo, valor, descricao, categoria, data, conta, origem, external_id, conta_id)
    VALUES ('despesa', ?, ?, ?, ?, ?, 'caju', ?, ?)`);
  // saldo: só substitui o guardado se a compra for do mesmo dia ou mais nova
  const saldo = db.prepare(`
    INSERT INTO contas (id, nome, tipo, saldo, atualizado) VALUES (?, ?, 'BENEFICIO', ?, ?)
    ON CONFLICT(id) DO UPDATE SET saldo = excluded.saldo, atualizado = excluded.atualizado
    WHERE excluded.atualizado >= contas.atualizado`);
  let novas = 0;
  // a lista de notificações mostra a mais recente primeiro: grava da última para a primeira
  for (const c of [...compras].reverse()) {
    // o saldo após a compra diferencia duas compras iguais, e colar de novo não duplica
    const id = "caju:" + createHash("sha256").update(`${c.contaId}|${c.loja}|${c.valor}|${c.saldo}`).digest("hex").slice(0, 24);
    const r = inserir.run(c.valor, c.loja, categoriaPorRegra(c.loja) ?? PENDENTE, data, c.conta, id, c.contaId);
    if (!r.changes) continue;
    novas++;
    // notificação perdida (app fora do ar, sem internet): o saldo de antes menos esta compra
    // tinha que dar o saldo de agora; a diferença são compras que não chegaram
    const antes = db.prepare("SELECT saldo, atualizado FROM contas WHERE id = ?").get(c.contaId) as { saldo: number; atualizado: string } | undefined;
    if (antes && `${data}T12:00:00-03:00` >= antes.atualizado) {
      const falta = Math.round((antes.saldo - c.valor - c.saldo) * 100) / 100;
      if (falta >= 0.01) {
        const idFalta = "caju-falta:" + createHash("sha256").update(`${c.contaId}|${falta}|${c.saldo}`).digest("hex").slice(0, 24);
        const cat = /alimenta/i.test(c.conta) ? "alimentação" : /mobilidade/i.test(c.conta) ? "transporte" : PENDENTE;
        if (inserir.run(falta, "Compras do Caju que não chegaram (confira no app da Caju)", cat, data, c.conta, idFalta, c.contaId).changes) novas++;
      }
    }
    saldo.run(c.contaId, c.conta, c.saldo, `${data}T12:00:00-03:00`);
  }
  let aviso: string | undefined;
  try {
    await classificarPendentes();
  } catch {
    aviso = "Compras salvas, mas a classificação automática falhou.";
  }
  return { lidas: compras.length, novas, aviso };
}
