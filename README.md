# Meu Assessor

Painel pessoal de finanças, feito para o navegador e para o iPhone (app web instalado na tela de início):
saldos e faturas via **Open Finance (MeuPluggy)**, carteiras do **Caju**, classificação automática dos lançamentos,
planejamento mensal e uma **conversa com o assessor**, tudo usando a assinatura do **Claude Code** (sem chave de API).

```
navegador / iPhone ──► painel (Node 24, node:http) ──► SQLite (data/assessor.db)
                              │
                              ├──► claude -p (assinatura): classificação e conversa, sem ferramentas próprias
                              └──► Pluggy (MeuPluggy / Open Finance), só leitura
```

## Rodando
```bash
cp .env.example .env      # preencha Pluggy e, se quiser acesso pelo celular, o login Google
npm i                     # só TypeScript para o typecheck; não há dependências de runtime
npm run painel            # http://localhost:3333
npm run typecheck
```
O comando `claude` (Claude Code) precisa estar instalado e logado na sua assinatura. Em servidor, gere um token com
`claude setup-token` e coloque em `CLAUDE_CODE_OAUTH_TOKEN`.

## O que o painel faz
- **Visão geral:** saldo por conta, cartões e faturas, resumo do mês (entradas, saídas realizadas e previstas), evolução dos gastos, divisão por categoria, orçamento e contas fixas.
- **Transações:** busca e filtros; toque num lançamento para trocar a categoria. A correção vira regra para os próximos lançamentos **com a mesma descrição** (o destinatário do Pix ou a loja fazem parte da descrição). A revisão guiada classifica os lançamentos sem categoria clara, um por vez.
- **Categorias:** criar, renomear, mudar o tipo (gasto, entrada ou fora dos totais) e remover escolhendo para onde vão os lançamentos, regras, contas fixas e limite. Transferências, pagamento de fatura e investimentos são do sistema e ficam fora dos totais.
- **Planejamento:** renda − contas fixas − meta de poupança = disponível para o variável, distribuído em limites por categoria a partir da média dos últimos 3 meses.
- **Assessor (conversa):** "quanto ainda posso gastar?", "onde mais gastei em novembro?", "gastei 32 no almoço em dinheiro", "isso é mercado, não compras", "aumenta o limite de lazer para 400". Ele consulta, registra gastos, corrige categorias, ajusta orçamento e plano e cuida das contas fixas. **Apagar** um lançamento ou remover uma conta fixa só acontece quando você toca em Confirmar. Ele não movimenta dinheiro.
- **Perfil** (avatar no topo): conta, tema claro/escuro/automático, sincronizar, atualizar no banco, Caju, categorias e sair.

### Como a conversa funciona
O servidor chama `claude -p` sem nenhuma ferramenta do CLI (`--tools ""`, sem MCP, skills ou comandos) e com `--json-schema`:
a cada passo o modelo devolve JSON pedindo ferramentas financeiras (`src/ferramentas.ts`) ou a resposta final.
O servidor valida os argumentos, executa e devolve o resultado no passo seguinte (até 6 passos). Descrições de lançamentos
vêm de bancos e lojas: entram no prompt como dados e nunca são exibidas como HTML.

## Open Finance (MeuPluggy, gratuito para uso pessoal)
1. Crie conta em meu.pluggy.ai e conecte seus bancos (cada banco autoriza separado).
2. No Dashboard da Pluggy (mesmo login): Applications → sua aplicação → Demo → Connect Account → **MeuPluggy**.
3. Copie os ids em *Connected Items* para `PLUGGY_ITEM_IDS` e o Client ID/Secret para o `.env`.
4. Teste: `npm run sync:bancos 90`

Limites: até 5 conexões, dados atualizados a cada 24 h, autorização vale 1 ano (depois reconecte; o itemId pode mudar).

## Acesso pelo celular
O painel ouve só em `127.0.0.1`. Para abrir no iPhone, publique a porta com um túnel HTTPS (por exemplo Tailscale Serve),
ponha o endereço em `PAINEL_URL` e ligue o login Google (`GOOGLE_LOGIN_CLIENT_ID`, `GOOGLE_LOGIN_SECRET`, `PAINEL_EMAIL`):
só esse e-mail entra. No Safari, Compartilhar → Adicionar à Tela de Início.

## Docker
```bash
docker compose up -d --build     # painel em http://127.0.0.1:3333 do host
```
O contêiner instala o Claude Code; defina `CLAUDE_CODE_OAUTH_TOKEN` no `.env`. O robô "Atualizar no banco" usa o Edge
deste computador e não funciona dentro do contêiner.

## Segurança
- Sem login configurado, o painel só atende `localhost`; outro nome de host é recusado (proteção contra DNS rebinding).
- Ações só por `POST` com JSON (um formulário de outro site não consegue disparar).
- Acesso bancário é somente leitura. Faça backup de `data/assessor.db`.
