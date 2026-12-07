// Anotações rápidas: ideia, lista, "lembra de ver aquilo depois". Ficam no app; com data, o Assessor lembra.
import { db } from "./db.ts";
import { agoraLocal } from "./util.ts";

export interface Anotacao { id: number; texto: string; criada: string; lembrar_em: string | null; lembrada: number; feita: number }

/** lembrar_em em Brasília: 'YYYY-MM-DD HH:MM'. Sem hora, 09:00. */
function quando(data?: unknown, hora?: unknown) {
  if (!data) return null;
  const d = String(data);
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(d)) throw new Error("Data inválida");
  const h = hora ? String(hora) : "09:00";
  if (!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(h)) throw new Error("Hora inválida");
  return `${d} ${h}`;
}

export function anotar(p: { texto?: unknown; data?: unknown; hora?: unknown }) {
  const texto = String(p.texto ?? "").trim();
  if (!texto) throw new Error("Anotação vazia");
  const lembrar = quando(p.data, p.hora);
  const id = Number(db.prepare("INSERT INTO anotacoes (texto, lembrar_em) VALUES (?, ?)").run(texto.slice(0, 2000), lembrar).lastInsertRowid);
  return { ok: true, id, lembrar_em: lembrar };
}

export function listarAnotacoes(p: { busca?: unknown; feitas?: unknown } = {}) {
  const busca = p.busca ? `%${String(p.busca).toLowerCase()}%` : null;
  const linhas = db
    .prepare(
      `SELECT id, texto, criada, lembrar_em, lembrada, feita FROM anotacoes
       WHERE (? = 1 OR feita = 0) AND (? IS NULL OR lower(texto) LIKE ?)
       ORDER BY feita, id DESC LIMIT 50`,
    )
    .all(p.feitas ? 1 : 0, busca, busca) as unknown as Anotacao[];
  return linhas.map((a) => ({ ...a, criada: brasilia(a.criada) }));
}

/** criada vem em UTC (datetime('now')): mostra em Brasília */
function brasilia(utc: string) {
  const l = agoraLocal(new Date(utc.replace(" ", "T") + "Z"));
  return `${l.data} ${l.hora}`;
}

export function anotacaoPorId(id: unknown) {
  return db.prepare("SELECT id, texto, criada, lembrar_em, lembrada, feita FROM anotacoes WHERE id = ?").get(Number(id)) as Anotacao | undefined;
}

export function editarAnotacao(p: { id?: unknown; texto?: unknown; data?: unknown; hora?: unknown; sem_lembrete?: unknown; feita?: unknown }) {
  const a = anotacaoPorId(p.id);
  if (!a) throw new Error("Anotação não encontrada");
  const texto = p.texto != null && String(p.texto).trim() ? String(p.texto).trim().slice(0, 2000) : a.texto;
  let lembrar = a.lembrar_em;
  let lembrada = a.lembrada;
  if (p.sem_lembrete) lembrar = null;
  else if (p.data) ((lembrar = quando(p.data, p.hora)), (lembrada = 0));
  const feita = p.feita == null ? a.feita : p.feita ? 1 : 0;
  db.prepare("UPDATE anotacoes SET texto = ?, lembrar_em = ?, lembrada = ?, feita = ? WHERE id = ?").run(texto, lembrar, lembrada, feita, a.id);
  return { ok: true, id: a.id, texto, lembrar_em: lembrar, feita: !!feita };
}

export function apagarAnotacao(id: unknown) {
  return { apagadas: Number(db.prepare("DELETE FROM anotacoes WHERE id = ?").run(Number(id)).changes) };
}

/** Anotações cujo lembrete já passou e ainda não foram lembradas: marca como lembradas. */
export function lembretesDeAnotacao() {
  const { data, hora } = agoraLocal();
  const agora = `${data} ${hora}`;
  const l = db.prepare("SELECT id, texto, lembrar_em FROM anotacoes WHERE feita = 0 AND lembrada = 0 AND lembrar_em IS NOT NULL AND lembrar_em <= ?").all(agora) as { id: number; texto: string; lembrar_em: string }[];
  const marca = db.prepare("UPDATE anotacoes SET lembrada = 1 WHERE id = ?");
  for (const a of l) marca.run(a.id);
  return l;
}
