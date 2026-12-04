FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
# Sem dependências de runtime: usa fetch nativo, node:sqlite e type stripping do Node 22.
COPY package.json tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN mkdir -p /app/data
EXPOSE 3000
CMD ["node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning", "src/index.ts"]
