// Google Agenda via REST + OAuth (refresh token gerado uma vez por scripts/google-auth.ts).
import { config, has } from "./config.ts";
import { fetchJson } from "./util.ts";

let token: { valor: string; expira: number } | null = null;

async function accessToken(): Promise<string> {
  if (!has.google()) throw new Error("Google Agenda não configurado (GOOGLE_* no .env).");
  if (token && Date.now() < token.expira - 60_000) return token.valor;
  const r = await fetchJson<{ access_token: string; expires_in: number }>("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: config.google.clientId,
      client_secret: config.google.clientSecret,
      refresh_token: config.google.refreshToken,
      grant_type: "refresh_token",
    }),
  });
  token = { valor: r.access_token, expira: Date.now() + r.expires_in * 1000 };
  return token.valor;
}

const base = () =>
  `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(config.google.calendarId)}/events`;

async function gapi<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  return fetchJson<T>(`${base()}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${await accessToken()}`, "Content-Type": "application/json", ...init.headers },
  });
}

export interface Evento {
  id: string;
  titulo: string;
  inicio: string;
  fim: string;
  local?: string;
  link?: string;
}

function mapear(e: any): Evento {
  return {
    id: e.id,
    titulo: e.summary ?? "(sem título)",
    inicio: e.start?.dateTime ?? e.start?.date,
    fim: e.end?.dateTime ?? e.end?.date,
    local: e.location,
    link: e.htmlLink,
  };
}

export async function criarEvento(p: {
  titulo: string;
  inicio: string; // ISO com offset, ou YYYY-MM-DD para dia inteiro
  fim?: string;
  descricao?: string;
  local?: string;
  lembrete_minutos?: number;
}): Promise<Evento> {
  const diaInteiro = /^\d{4}-\d{2}-\d{2}$/.test(p.inicio);
  let start: object, end: object;
  if (diaInteiro) {
    const fimDia = p.fim ?? new Date(Date.parse(`${p.inicio}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    start = { date: p.inicio };
    end = { date: fimDia };
  } else {
    const fim = p.fim ?? new Date(Date.parse(p.inicio) + 60 * 60_000).toISOString();
    start = { dateTime: p.inicio, timeZone: config.tz };
    end = { dateTime: fim, timeZone: config.tz };
  }
  const body: any = { summary: p.titulo, description: p.descricao, location: p.local, start, end };
  if (p.lembrete_minutos != null) {
    body.reminders = { useDefault: false, overrides: [{ method: "popup", minutes: p.lembrete_minutos }] };
  }
  return mapear(await gapi("", { method: "POST", body: JSON.stringify(body) }));
}

export async function listarEventos(de: string, ate: string, busca?: string): Promise<Evento[]> {
  const q = new URLSearchParams({
    timeMin: new Date(de).toISOString(),
    timeMax: new Date(ate).toISOString(),
    singleEvents: "true",
    orderBy: "startTime",
    maxResults: "50",
  });
  if (busca) q.set("q", busca);
  const r = await gapi<{ items?: any[] }>(`?${q}`);
  return (r.items ?? []).map(mapear);
}

export async function atualizarEvento(
  id: string,
  p: { titulo?: string; inicio?: string; fim?: string; descricao?: string; local?: string },
): Promise<Evento> {
  const body: any = {};
  if (p.titulo) body.summary = p.titulo;
  if (p.descricao) body.description = p.descricao;
  if (p.local) body.location = p.local;
  if (p.inicio) body.start = { dateTime: p.inicio, timeZone: config.tz };
  if (p.fim) body.end = { dateTime: p.fim, timeZone: config.tz };
  return mapear(await gapi(`/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(body) }));
}

export async function apagarEvento(id: string): Promise<void> {
  await gapi(`/${encodeURIComponent(id)}`, { method: "DELETE" });
}
