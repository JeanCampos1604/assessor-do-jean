// Google Agenda: o Assessor lê e cria compromissos e tarefas na agenda principal e lembra antes
// (WhatsApp se a conversa estiver aberta, senão notificação). Usa o mesmo cliente OAuth do login,
// com a permissão só de eventos (calendar.events). O token de renovação fica na base.
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { db, getParam, setParam } from "./db.ts";
import { agoraLocal, log } from "./util.ts";

const ID = process.env.GOOGLE_LOGIN_CLIENT_ID ?? "";
const SEGREDO = process.env.GOOGLE_LOGIN_SECRET ?? "";
const PUBLICA = process.env.PAINEL_URL ? new URL(process.env.PAINEL_URL) : undefined;
const FUSO = "America/Sao_Paulo";
const ESCOPO = "openid email https://www.googleapis.com/auth/calendar.events";
const API = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
export const LEMBRETE_PADRAO = 30;

export const agendaLigada = () => !!(ID && SEGREDO);
export const agendaConectada = () => !!getParam("agenda_refresh");
export const estadoAgenda = () => ({ ligada: agendaLigada(), conectada: agendaConectada(), conta: getParam("agenda_email") ?? null });

// ---------- autorização ----------
const lerCookie = (req: IncomingMessage, nome: string) => new RegExp(`(?:^|;\\s*)${nome}=([^;]*)`).exec(req.headers.cookie ?? "")?.[1] ?? "";
const https = (req: IncomingMessage) => PUBLICA?.protocol === "https:" && req.headers.host === PUBLICA.host;
const cookie = (req: IncomingMessage, valor: string, segundos: number) =>
  `estado_agenda=${valor}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${segundos}${https(req) ? "; Secure" : ""}`;
export const retornoAgenda = (req: IncomingMessage) => `${https(req) ? "https" : "http"}://${req.headers.host}/agenda/callback`;
const ir = (res: ServerResponse, para: string, cookies: string[] = []) => {
  res.writeHead(302, { location: para, "set-cookie": cookies, "cache-control": "no-store" });
  res.end();
};

/** /agenda/conectar e /agenda/callback (só depois do login do painel). Devolve true quando respondeu. */
export async function rotasAgenda(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (url.pathname === "/agenda/conectar" && req.method === "GET") {
    if (!agendaLigada()) return ir(res, "/"), true;
    const estado = randomBytes(24).toString("base64url");
    const d = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    d.search = new URLSearchParams({
      client_id: ID,
      redirect_uri: retornoAgenda(req),
      response_type: "code",
      scope: ESCOPO,
      access_type: "offline", // devolve o token de renovação
      prompt: "consent", // sempre devolve, mesmo se já autorizou antes
      include_granted_scopes: "true",
      state: estado,
    }).toString();
    ir(res, d.href, [cookie(req, estado, 600)]);
    return true;
  }
  if (url.pathname === "/agenda/callback" && req.method === "GET") {
    const estado = lerCookie(req, "estado_agenda");
    const st = url.searchParams.get("state") ?? "";
    const code = url.searchParams.get("code");
    const ok = !!estado && !!code && estado.length === st.length && timingSafeEqual(Buffer.from(estado), Buffer.from(st));
    if (!ok) return ir(res, "/?agenda=erro", [cookie(req, "", 0)]), true;
    try {
      const r = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        body: new URLSearchParams({ code: code!, client_id: ID, client_secret: SEGREDO, redirect_uri: retornoAgenda(req), grant_type: "authorization_code" }),
        signal: AbortSignal.timeout(15_000),
      });
      const t = (await r.json()) as { refresh_token?: string; access_token?: string; expires_in?: number; scope?: string; id_token?: string };
      if (!r.ok || !t.refresh_token || !String(t.scope).includes("calendar.events")) throw new Error(`autorização incompleta (${r.status})`);
      setParam("agenda_refresh", t.refresh_token);
      const miolo = String(t.id_token ?? "").split(".")[1];
      const email = miolo ? JSON.parse(Buffer.from(miolo, "base64url").toString("utf8")).email : "";
      if (email) setParam("agenda_email", email);
      acesso = { token: t.access_token!, ate: Date.now() + (t.expires_in ?? 3600) * 1000 - 60_000 };
      cache = null;
      log("agenda: conectada");
      ir(res, "/?agenda=ok", [cookie(req, "", 0)]);
    } catch (e) {
      log("agenda:", (e as Error).message);
      ir(res, "/?agenda=erro", [cookie(req, "", 0)]);
    }
    return true;
  }
  return false;
}

export async function desconectarAgenda() {
  const rt = getParam("agenda_refresh");
  if (rt) await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(rt)}`, { method: "POST", signal: AbortSignal.timeout(10_000) }).catch(() => {});
  db.prepare("DELETE FROM parametros WHERE nome IN ('agenda_refresh', 'agenda_email')").run();
  acesso = null;
  cache = null;
  return { ok: true };
}

let acesso: { token: string; ate: number } | null = null;
async function token() {
  if (acesso && acesso.ate > Date.now()) return acesso.token;
  const rt = getParam("agenda_refresh");
  if (!rt) throw new Error("A agenda do Google não está conectada. Conecte em Perfil → Google Agenda.");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({ client_id: ID, client_secret: SEGREDO, refresh_token: rt, grant_type: "refresh_token" }),
    signal: AbortSignal.timeout(15_000),
  });
  const t = (await r.json()) as { access_token?: string; expires_in?: number; error?: string };
  if (!r.ok || !t.access_token) {
    // invalid_grant: o usuário tirou o acesso ou o token expirou (app do Google em modo de teste dura 7 dias)
    if (t.error === "invalid_grant") db.prepare("DELETE FROM parametros WHERE nome = 'agenda_refresh'").run();
    throw new Error(`A agenda do Google pediu para conectar de novo (${t.error ?? r.status}). Conecte em Perfil → Google Agenda.`);
  }
  acesso = { token: t.access_token, ate: Date.now() + (t.expires_in ?? 3600) * 1000 - 60_000 };
  return acesso.token;
}

async function api(caminho: string, init: RequestInit = {}) {
  const r = await fetch(API + caminho, {
    ...init,
    headers: { authorization: `Bearer ${await token()}`, "content-type": "application/json", ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(15_000),
  });
  if (r.status === 204) return null;
  const j = (await r.json().catch(() => ({}))) as any;
  if (!r.ok) throw new Error(`Google Agenda: ${j?.error?.message ?? r.status}`);
  return j;
}

// ---------- eventos ----------
export interface Evento { id: string; titulo: string; inicio: string; fim: string; dia_todo: boolean; local: string | null; lembrete_min: number | null; link: string | null }

/** offset de São Paulo numa data (hoje -03:00, sem horário de verão; calcula para não depender disso) */
function offset(dataHora: string) {
  const d = new Date(`${dataHora}Z`);
  const local = new Date(d.toLocaleString("en-US", { timeZone: FUSO }));
  const utc = new Date(d.toLocaleString("en-US", { timeZone: "UTC" }));
  const min = Math.round((local.getTime() - utc.getTime()) / 60_000);
  const s = min < 0 ? "-" : "+";
  const a = Math.abs(min);
  return `${s}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
}
const iso = (data: string, hora = "00:00") => `${data}T${hora}:00${offset(`${data}T${hora}:00`)}`;
const local = (s: string) => {
  const d = new Date(s);
  const f = (o: Intl.DateTimeFormatOptions) => d.toLocaleString("pt-BR", { timeZone: FUSO, ...o });
  return `${f({ year: "numeric" })}-${f({ month: "2-digit" })}-${f({ day: "2-digit" })} ${f({ hour: "2-digit", minute: "2-digit", hour12: false })}`;
};

function evento(e: any): Evento {
  const diaTodo = !!e.start?.date;
  const lemb = e.extendedProperties?.private?.lembrete_min;
  return {
    id: e.id,
    titulo: e.summary ?? "(sem título)",
    inicio: diaTodo ? e.start.date : local(e.start.dateTime),
    fim: diaTodo ? e.end.date : local(e.end.dateTime),
    dia_todo: diaTodo,
    local: e.location ?? null,
    lembrete_min: lemb != null ? Number(lemb) : diaTodo ? null : LEMBRETE_PADRAO,
    link: e.htmlLink ?? null,
  };
}

/** Eventos entre duas datas (YYYY-MM-DD, inclusivas), em ordem. */
export async function listarEventos(de?: string, ate?: string, busca?: string) {
  const hoje = agoraLocal().data;
  const d0 = de ?? hoje;
  const d1 = ate ?? d0;
  const fimDia = new Date(Date.parse(iso(d1)) + 86_400_000).toISOString();
  const q = new URLSearchParams({ timeMin: new Date(iso(d0)).toISOString(), timeMax: fimDia, singleEvents: "true", orderBy: "startTime", maxResults: "100", timeZone: FUSO });
  if (busca) q.set("q", busca);
  const j = await api(`?${q}`);
  return ((j?.items ?? []) as any[]).filter((e) => e.status !== "cancelled").map(evento);
}

const horaOk = (h: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(h);
const dataOk = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d);

/** Cria um compromisso (com hora) ou tarefa do dia (sem hora). */
export async function criarEvento(p: { titulo: string; data: string; hora?: string; duracao_min?: number; local?: string; descricao?: string; lembrete_min?: number }) {
  if (!dataOk(p.data)) throw new Error("data inválida");
  if (p.hora && !horaOk(p.hora)) throw new Error("hora inválida (HH:MM)");
  const corpo: any = { summary: p.titulo.slice(0, 200), description: p.descricao || undefined, location: p.local || undefined };
  if (p.hora) {
    const ini = Date.parse(iso(p.data, p.hora));
    const fim = new Date(ini + (p.duracao_min ?? 60) * 60_000);
    corpo.start = { dateTime: iso(p.data, p.hora), timeZone: FUSO };
    corpo.end = { dateTime: fim.toISOString(), timeZone: FUSO };
    const lemb = p.lembrete_min ?? LEMBRETE_PADRAO;
    corpo.extendedProperties = { private: { lembrete_min: String(lemb), criado_por: "assessor" } };
    // lembrete do próprio Google Agenda também, para quem usa o app dele
    corpo.reminders = { useDefault: false, overrides: [{ method: "popup", minutes: lemb }] };
  } else {
    const prox = new Date(Date.parse(`${p.data}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    corpo.start = { date: p.data };
    corpo.end = { date: prox };
    corpo.extendedProperties = { private: { criado_por: "assessor" } };
  }
  const e = evento(await api("", { method: "POST", body: JSON.stringify(corpo) }));
  cache = null;
  return { ok: true, evento: e };
}

export async function eventoPorId(id: string) {
  return evento(await api(`/${encodeURIComponent(id)}`));
}

export async function removerEvento(id: string) {
  await api(`/${encodeURIComponent(id)}`, { method: "DELETE" });
  cache = null;
  return { removidos: 1 };
}

// ---------- lembretes ----------
let cache: { quando: number; eventos: Evento[] } | null = null;

/** Eventos de hoje e amanhã, guardados por 5 min (o ticker roda a cada minuto). */
async function proximos() {
  if (cache && Date.now() - cache.quando < 5 * 60_000) return cache.eventos;
  const hoje = agoraLocal().data;
  const amanha = new Date(Date.parse(`${hoje}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  cache = { quando: Date.now(), eventos: await listarEventos(hoje, amanha) };
  return cache.eventos;
}

const hhmm = (s: string) => s.slice(11, 16);
export const linhaEvento = (e: Evento) => (e.dia_todo ? `• ${e.titulo}` : `• ${hhmm(e.inicio)} ${e.titulo}${e.local ? ` (${e.local})` : ""}`);

/** Compromissos cujo lembrete venceu e ainda não foram avisados (chave em push_enviados). */
export async function lembretesVencidos() {
  if (!agendaConectada()) return [];
  const agora = Date.now();
  const saida: { chave: string; titulo: string; texto: string }[] = [];
  for (const e of await proximos()) {
    if (e.dia_todo || e.lembrete_min == null) continue;
    const ini = Date.parse(iso(e.inicio.slice(0, 10), hhmm(e.inicio)));
    if (agora < ini - e.lembrete_min * 60_000 || agora >= ini) continue;
    const chave = `agenda:${e.id}:${e.inicio}`;
    if (db.prepare("SELECT 1 FROM push_enviados WHERE chave = ?").get(chave)) continue;
    db.prepare("INSERT OR IGNORE INTO push_enviados (chave) VALUES (?)").run(chave);
    const min = Math.max(Math.round((ini - agora) / 60_000), 1);
    saida.push({ chave, titulo: `⏰ ${e.titulo}`, texto: `Às ${hhmm(e.inicio)} (em ${min} min)${e.local ? ` · ${e.local}` : ""}` });
  }
  return saida;
}

/** Agenda do dia para o resumo da manhã (vazio quando não há nada ou a agenda não está conectada). */
export async function agendaDeHoje() {
  if (!agendaConectada()) return [];
  const hoje = agoraLocal().data;
  return (await proximos()).filter((e) => e.inicio.slice(0, 10) === hoje || (e.dia_todo && e.inicio <= hoje && e.fim > hoje));
}

export const erroAgenda = (e: unknown) => log("agenda:", (e as Error).message);
