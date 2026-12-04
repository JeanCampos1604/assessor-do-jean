# Assessor pessoal no WhatsApp

Bot pessoal: WhatsApp (Evolution API/Baileys) → webhook → agente Claude com tool use → SQLite / Google Agenda / Pluggy.

## Stack e convenções
- Node 22 rodando TypeScript direto (`--experimental-strip-types`). **Sem dependências de runtime**: `fetch` nativo, `node:sqlite`, `node:http`. Não adicione SDKs sem necessidade.
- Só sintaxe TS "apagável" (sem `enum`, `namespace`, parameter properties). Imports com extensão `.ts`.
- Rode `npm run typecheck` depois de qualquer mudança.
- Código e mensagens em português; o bot fala em pt-BR, estilo WhatsApp (sem markdown de títulos/tabelas).
- Fuso: `America/Sao_Paulo`. Datas de transação em `YYYY-MM-DD`; horários de agenda em ISO com offset.

## Mapa
- `src/index.ts` — servidor do webhook, extração de texto/áudio/imagem, fila por número.
- `src/agente.ts` — loop da Messages API com tool use (máx. 8 passos) e system prompt.
- `src/ferramentas.ts` — schemas + executores das ferramentas. **Para criar uma capacidade nova, adicione uma entrada aqui.**
- `src/rotinas.ts` — tick de 30 s: lembretes, resumo diário, relatório semanal, sync Pluggy.
- `src/pluggy.ts` — MeuPluggy: `/auth`, `/accounts?itemId`, `/v2/transactions` (cursor).
- `src/categorizacao.ts` — regras aprendidas (`regras_categoria`) + classificação em lote via tool_choice forçado.
- `src/planejamento.ts` — despesas fixas, gerar plano, quanto posso gastar, alertas de orçamento. Categorias fora do consumo: pagamento de fatura, investimentos.
- `src/gcal.ts` — Google Calendar REST com refresh token.
- `src/evolution.ts` — envio de texto, presença, download de mídia, setup de instância/webhook.

## Pontos a validar com dados reais
- Sinal das transações da Pluggy em cartão de crédito (`type` DEBIT/CREDIT) — conferir em `pluggy.ts`.
- Payload `messages.upsert` com `@lid`: o número real vem em `key.remoteJidAlt`/`senderPn` dependendo da versão da Evolution.
- Duplicidade entre gasto registrado manualmente e o mesmo gasto importado do banco.

## Ideias de próximos passos
- Ferramenta de metas de economia; alerta imediato quando um orçamento passar de 80%.
- Plano com sazonalidade (IPVA, IPTU, material escolar) como "fixas anuais" provisionadas por mês.
- Backup diário do `data/assessor.db`.
