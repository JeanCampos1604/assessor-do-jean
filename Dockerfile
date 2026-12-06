FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production TZ=America/Sao_Paulo
# Chromium para o robô do meu.pluggy.ai, com fontes e certificados; xvfb/x11vnc/novnc dão uma tela
# temporária para você entrar no site com o Google (scripts/tela-login.sh)
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-liberation fonts-noto-color-emoji ca-certificates tzdata xvfb x11vnc novnc websockify procps \
 && rm -rf /var/lib/apt/lists/*
# Sem dependências de runtime: fetch nativo, node:sqlite e TypeScript executado direto pelo Node 24.
# O Claude Code (comando claude) faz a classificação e a conversa com a sua assinatura:
# no servidor, defina CLAUDE_CODE_OAUTH_TOKEN (gere com `claude setup-token`).
RUN npm install -g @anthropic-ai/claude-code && npm cache clean --force
COPY package.json tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
COPY web ./web
RUN mkdir -p /app/data
# o painel ouve em 127.0.0.1 por padrão; dentro do contêiner precisa de 0.0.0.0
ENV PAINEL_HOST=0.0.0.0 PAINEL_PORTA=3333 ROBO_PORTA_LOGIN=9222
EXPOSE 3333
CMD ["node", "--disable-warning=ExperimentalWarning", "src/painel.ts"]
