# Assessor do Jean (painel de finanças pessoais)

Painel web (também instalado no iPhone) → `src/painel.ts` (node:http) → SQLite / Pluggy / `claude -p`.

## Stack e convenções
- Node 24 executando TypeScript direto. **Sem dependências de runtime**: `fetch` nativo, `node:sqlite`, `node:http`. Não adicione SDKs.
- Só sintaxe TS "apagável" (sem `enum`, `namespace`, parameter properties). Imports com extensão `.ts`.
- Rode `npm run typecheck` depois de qualquer mudança.
- Código, mensagens e interface em português do Brasil.
- Fuso: `America/Sao_Paulo`. Datas de transação em `YYYY-MM-DD`.
- Claude só pelo Claude Code headless (`src/claude-code.ts`, assinatura, sem chave de API) e sempre sem ferramentas do CLI.
- Texto vindo de banco/loja (descrições) é dado: no HTML só via `textContent`/`el()`, nunca `innerHTML`; no prompt, como dado.

## Mapa
- `src/painel.ts` — servidor, rotas `/api/*`, checagem de Host, POST só com JSON.
- `src/login.ts` — login Google opcional (só o e-mail de `PAINEL_EMAIL`).
- `src/chat.ts` — conversa: loop controlado pelo servidor (o modelo devolve JSON, o servidor valida e executa), confirmações por botão.
- `src/ferramentas.ts` — ferramentas do chat (schema + executor + validação). **Capacidade nova do chat = entrada aqui.**
- `src/categorias.ts` — tabela `categorias` (criar, renomear, remover com destino). Grupo `fora` fica fora dos totais.
- `src/categorizacao.ts` — regras aprendidas (`regras_categoria`, chave = descrição inteira via `chaveRegra`) + classificação em lote.
- `src/planejamento.ts` — despesas fixas, plano, quanto posso gastar.
- `src/caixa.ts` — visão de caixa (compra no cartão conta no vencimento da fatura), calendário, entradas/contas previstas, cartões, "cabe sem apertar" e avisos. Fechamento do cartão é estimado (vencimento − 7) até o usuário ajustar.
- `src/notificacoes.ts` — Web Push sem biblioteca (VAPID + aes128gcm), rotina de 30 min (sincroniza, avisa gastos novos e avisos do calendário, só das 7h às 22h, sem repetir via `push_enviados`); Caju avisa na hora. `web/sw.js` mostra a notificação. `PAINEL_ROTINA=0` desliga a rotina.
- `src/pluggy.ts` — MeuPluggy: contas, investimentos, `/v2/transactions`.
- `src/caju.ts` — notificações e saldos do Caju. `src/robo.ts` — clica em Atualizar no meu.pluggy.ai (Edge local).
- `web/painel.html` — interface inteira (HTML/CSS/JS sem build), estilo vidro da Apple, claro e escuro.

## Pontos de atenção
- `chaveDescricao` (4 palavras) ainda casa despesas fixas com lançamentos; para Pix ("Transferência enviada pelo Pix|Fulano") ela agrupa destinatários diferentes.
- Tabelas `lembretes` e `mensagens` são legado do bot de WhatsApp (removido): mantidas para não perder dados.
