import { config } from "./config.ts";

/** Data/hora local (fuso do config) no formato "sexta-feira, 04/12/2026 03:58". */
export function agoraExtenso(d = new Date()): string {
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: config.tz,
    weekday: "long",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

/** Partes da data local: { data: "2026-12-04", hora: "03:58", diaSemana: 5 } */
export function agoraLocal(d = new Date()) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: config.tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
      hourCycle: "h23",
    })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  const dias = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return { data: `${p.year}-${p.month}-${p.day}`, hora: `${p.hour}:${p.minute}`, diaSemana: dias.indexOf(p.weekday) };
}

/** Offset do fuso configurado no instante dado, ex: "-03:00". */
export function offsetFuso(d = new Date()): string {
  const s = new Intl.DateTimeFormat("en-US", { timeZone: config.tz, timeZoneName: "longOffset" })
    .formatToParts(d)
    .find((x) => x.type === "timeZoneName")?.value; // "GMT-03:00"
  const m = s?.match(/GMT([+-]\d{2}:\d{2})/);
  return m ? m[1] : "+00:00";
}

export function brl(v: number): string {
  return v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

export function somaDias(dataISO: string, dias: number): string {
  const d = new Date(`${dataISO}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}

export async function fetchJson<T = any>(url: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(url, init);
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} em ${url.split("?")[0]}: ${text.slice(0, 500)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

export const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);
