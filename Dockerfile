# Leitor de áudio do WhatsApp: whisper.cpp compilado para esta máquina e o modelo "small" (português).
# Fica numa etapa separada: só é refeita quando a versão muda, não a cada deploy.
FROM node:24-slim AS whisper
ARG WHISPER_VERSAO=v1.9.6
ARG WHISPER_MODELO=small
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential cmake git ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 --branch ${WHISPER_VERSAO} https://github.com/ggml-org/whisper.cpp /w \
 && cmake -S /w -B /w/build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_OPENMP=OFF -DWHISPER_BUILD_TESTS=OFF \
 && cmake --build /w/build -j 2 --target whisper-cli \
 && cp /w/build/bin/whisper-cli /whisper-cli
# versão quantizada (q5_1): metade do tamanho e mais rápida no ARM, mesma transcrição nos testes
RUN curl -fL --retry 3 -o /ggml-${WHISPER_MODELO}-q5_1.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${WHISPER_MODELO}-q5_1.bin

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production TZ=America/Sao_Paulo
# Chromium para o robô do meu.pluggy.ai, com fontes e certificados; xvfb/x11vnc/novnc dão uma tela
# temporária para você entrar no site com o Google (scripts/tela-login.sh)
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-liberation fonts-noto-color-emoji ca-certificates tzdata xvfb x11vnc novnc websockify procps ffmpeg \
 && rm -rf /var/lib/apt/lists/*
COPY --from=whisper /whisper-cli /usr/local/bin/whisper-cli
COPY --from=whisper /ggml-small-q5_1.bin /opt/whisper/ggml-small-q5_1.bin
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
