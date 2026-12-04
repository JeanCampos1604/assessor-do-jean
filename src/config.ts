// Configuração lida do ambiente (.env carregado pelo docker compose ou por `node --env-file`).

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Variável de ambiente obrigatória ausente: ${name}`);
  return v;
}
const opt = (name: string, def = "") => process.env[name] ?? def;

export const config = {
  port: Number(opt("PORT", "3000")),
  webhookToken: req("WEBHOOK_TOKEN"),
  dbPath: opt("DB_PATH", "./data/assessor.db"),
  tz: opt("TZ", "America/Sao_Paulo"),

  anthropic: {
    apiKey: opt("ANTHROPIC_API_KEY"), // ainda usada pela conversa (agente.ts)
    baseUrl: opt("ANTHROPIC_BASE_URL", "https://api.anthropic.com").replace(/\/$/, ""),
    model: opt("CLAUDE_MODEL", "claude-haiku-5-5"),
    // modelo mais forte para relatórios semanais / análises
    modelPesado: opt("CLAUDE_MODEL_PESADO", "claude-sonnet-5-5"),
    maxTokens: Number(opt("CLAUDE_MAX_TOKENS", "1024")),
  },

  evolution: {
    url: opt("EVOLUTION_URL", "http://evolution-api:8080").replace(/\/$/, ""),
    apiKey: req("EVOLUTION_API_KEY"),
    instance: opt("EVOLUTION_INSTANCE", "assessor"),
  },

  // Números (só dígitos, com DDI) autorizados a falar com o bot. Ex: 5511999998888
  allowedNumbers: req("ALLOWED_NUMBERS").split(",").map((s) => s.trim()).filter(Boolean),
  // true = o bot roda no SEU próprio WhatsApp e você fala com ele no chat "Você"/"Mensagem para mim"
  selfChat: opt("SELF_CHAT", "false") === "true",

  groq: { apiKey: opt("GROQ_API_KEY"), model: opt("GROQ_STT_MODEL", "whisper-large-v3-turbo") },

  google: {
    clientId: opt("GOOGLE_CLIENT_ID"),
    clientSecret: opt("GOOGLE_CLIENT_SECRET"),
    refreshToken: opt("GOOGLE_REFRESH_TOKEN"),
    calendarId: opt("GOOGLE_CALENDAR_ID", "primary"),
  },

  pluggy: {
    clientId: opt("PLUGGY_CLIENT_ID"),
    clientSecret: opt("PLUGGY_CLIENT_SECRET"),
    itemIds: opt("PLUGGY_ITEM_IDS").split(",").map((s) => s.trim()).filter(Boolean),
    syncDias: Number(opt("PLUGGY_SYNC_DIAS", "30")),
  },

  rotinas: {
    resumoDiario: opt("RESUMO_DIARIO_HORA", "07:30"), // "" desativa
    relatorioSemanal: opt("RELATORIO_SEMANAL", "0 20:00"), // dia(0=dom) HH:MM; "" desativa
    syncBancosHoras: Number(opt("SYNC_BANCOS_HORAS", "6")),
  },
};

export const has = {
  groq: () => !!config.groq.apiKey,
  google: () => !!(config.google.clientId && config.google.clientSecret && config.google.refreshToken),
  pluggy: () => !!(config.pluggy.clientId && config.pluggy.clientSecret && config.pluggy.itemIds.length),
};
