// Agendador interno: lembretes, resumo diário, relatório semanal e sync de bancos.
import { config, has } from "./config.ts";
import { db, marcarRotina } from "./db.ts";
import { enviarTexto } from "./evolution.ts";
import { responder } from "./agente.ts";
import * as pluggy from "./pluggy.ts";
import { alertasOrcamento } from "./planejamento.ts";
import { agoraLocal, log } from "./util.ts";

const dono = () => config.allowedNumbers[0];

async function lembretesVencidos() {
  const pend = db
    .prepare("SELECT id, numero, texto FROM lembretes WHERE enviado = 0 AND quando <= ? ORDER BY quando LIMIT 20")
    .all(new Date().toISOString()) as { id: number; numero: string; texto: string }[];
  for (const l of pend) {
    try {
      await enviarTexto(l.numero, `⏰ *Lembrete:* ${l.texto}`);
      db.prepare("UPDATE lembretes SET enviado = 1 WHERE id = ?").run(l.id);
    } catch (e) {
      log("falha ao enviar lembrete", l.id, (e as Error).message);
    }
  }
}

async function resumoDiario() {
  const { data, hora } = agoraLocal();
  if (!config.rotinas.resumoDiario || hora < config.rotinas.resumoDiario) return;
  if (!marcarRotina(`resumo:${data}`)) return;
  const texto = await responder(
    [
      {
        role: "user",
        content:
          "[rotina automática] Me mande o resumo da manhã: compromissos de hoje (se a agenda estiver configurada), lembretes pendentes de hoje, quanto gastei ontem, despesas fixas que vencem nos próximos 3 dias e ainda não foram pagas, e (se houver plano) quanto posso gastar hoje no total e as categorias mais apertadas. Seja breve.",
      },
    ],
    { numero: dono() },
  );
  await enviarTexto(dono(), texto);
}

async function relatorioSemanal() {
  if (!config.rotinas.relatorioSemanal) return;
  const [dia, horario] = config.rotinas.relatorioSemanal.split(" ");
  const { data, hora, diaSemana } = agoraLocal();
  if (diaSemana !== Number(dia) || hora < horario) return;
  if (!marcarRotina(`semanal:${data}`)) return;
  const texto = await responder(
    [
      {
        role: "user",
        content:
          "[rotina automática] Relatório semanal: compare gastos desta semana (últimos 7 dias) com a anterior, destaque as 3 maiores categorias, alerte sobre orçamentos estourados ou perto de estourar no mês e dê 1 sugestão prática. Inclua a agenda da próxima semana se houver.",
      },
    ],
    { numero: dono() },
    config.anthropic.modelPesado,
  );
  await enviarTexto(dono(), texto);
}

let ultimoAlerta = 0;
async function alertas() {
  if (Date.now() - ultimoAlerta < 2 * 60_000) return;
  ultimoAlerta = Date.now();
  for (const a of alertasOrcamento()) {
    if (marcarRotina(a.chave)) await enviarTexto(dono(), a.texto);
  }
}

let ultimoSync = 0;
async function syncBancos() {
  if (!has.pluggy() || !config.rotinas.syncBancosHoras) return;
  if (Date.now() - ultimoSync < config.rotinas.syncBancosHoras * 3_600_000) return;
  ultimoSync = Date.now();
  await pluggy.sincronizar();
}

export function iniciarRotinas() {
  const tick = async () => {
    for (const [nome, f] of [
      ["lembretes", lembretesVencidos],
      ["resumo", resumoDiario],
      ["semanal", relatorioSemanal],
      ["sync", syncBancos],
      ["alertas", alertas],
    ] as const) {
      try {
        await f();
      } catch (e) {
        log(`rotina ${nome} falhou:`, (e as Error).message);
      }
    }
  };
  setInterval(tick, 30_000);
  setTimeout(tick, 5_000);
  log("rotinas iniciadas");
}
