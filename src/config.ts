// Configuração lida do ambiente (.env carregado pelo docker compose ou por `node --env-file`).
// Nada aqui é obrigatório: sem Pluggy o painel funciona só com lançamentos manuais e do Caju.

const opt = (name: string, def = "") => process.env[name] || def;

export const config = {
  dbPath: opt("DB_PATH", "./data/assessor.db"),
  tz: opt("TZ", "America/Sao_Paulo"),

  // modelos usados pelo `claude -p` (assinatura do Claude Code, sem chave de API)
  claude: {
    // classificação em lote: barato e rápido
    modelo: opt("CLAUDE_MODEL", "haiku"),
    // conversa do painel: precisa raciocinar sobre ferramentas
    modeloChat: opt("CLAUDE_MODEL_CHAT", opt("CLAUDE_MODEL_PESADO", "sonnet")),
  },

  pluggy: {
    clientId: opt("PLUGGY_CLIENT_ID"),
    clientSecret: opt("PLUGGY_CLIENT_SECRET"),
    itemIds: opt("PLUGGY_ITEM_IDS").split(",").map((s) => s.trim()).filter(Boolean),
    syncDias: Number(opt("PLUGGY_SYNC_DIAS", "30")),
  },
};

export const has = {
  pluggy: () => !!(config.pluggy.clientId && config.pluggy.clientSecret && config.pluggy.itemIds.length),
};
