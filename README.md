# Assessor do Jean

Assessor de finanças pessoais para uma pessoa só: um painel web que vira app no iPhone, mais uma conversa pelo WhatsApp.
Ele junta os bancos (Open Finance pelo MeuPluggy), as carteiras do Caju e o que você anota, e responde em português:
quanto ainda dá para gastar hoje, se uma compra cabe, o que vence esta semana.

O modelo é o Claude, usado pelo **Claude Code com a sua assinatura**, sem chave de API. O app **só lê** os bancos:
não faz pagamentos nem transferências.

```
iPhone / navegador ──► painel (Node 24, node:http) ──► SQLite (data/assessor.db)
WhatsApp ──► webhook ──┘        │
                                ├──► claude -p (assinatura), sem ferramentas do CLI
                                ├──► MeuPluggy (Open Finance), só leitura
                                └──► Google Agenda (opcional)
```

## O que ele faz

**Dinheiro do mês**
- **Envelopes:** o que entra no mês ganha destino (contas fixas, limite por categoria, quanto guardar). A tela inicial mostra quanto ainda está livre e quanto dá por dia.
- **Lançamentos:** chegam sozinhos do banco e são classificados pelo Claude. Quando você corrige uma categoria, ele aprende para os próximos com a mesma descrição.
- **Agenda do mês:** faturas (compra no cartão conta no vencimento), contas fixas, salário (pela base do plano até cair, depois o valor real) e entradas e gastos previstos.
- **Reembolso:** um gasto que vai voltar (paguei por alguém, a empresa devolve) conta só a sua parte. A entrada que devolve o dinheiro é ligada sozinha e não conta como renda.
- **Gasto dentro de um previsto:** o ingresso pago hoje de um passeio previsto para o dia 12 entra no previsto, que fica só com o que falta.
- **Metas:** reserva de emergência (3 meses de custo), objetivos com prazo e investimentos, divididos só no app.
- **Fechamento do mês:** o que sobrou ou faltou por envelope e sugestão de limites para o mês seguinte.

**Conversa (no app e no WhatsApp)**
- "quanto posso gastar hoje?", "posso comprar um tênis de 400 em 3x?", "gastei 32 no almoço", "isso é mercado".
- Print de comprovante ou da tela do banco vira lançamento. Áudio também vale: a transcrição roda no próprio servidor (whisper.cpp).
- **Anotações:** "anota essa ideia…", com lembrete na hora que você pedir.
- **Agenda Google:** "me lembra do dentista quinta às 15h"; o lembrete chega antes, pelo WhatsApp ou pela notificação.
- **Pesquisa na internet** para preço, taxa e cotação, numa chamada separada que não leva seus dados.
- Apagar ou remover qualquer coisa sempre pede um toque de confirmação.

**Chegando rápido**
- **Atalhos do iPhone:** a notificação do Nubank e a do Caju viram lançamento na hora. Quando o mesmo gasto chega pelo banco, o app junta os dois.
- **Botão Atualizar:** puxa o que já está na Pluggy e, em segundo plano, um robô pede atualização no meu.pluggy.ai.
- **Avisos:** Web Push no iPhone e WhatsApp (grátis dentro das 24 h da última conversa; fora disso, com teto mensal).

## Como a conversa funciona
O servidor chama `claude -p` **sem nenhuma ferramenta do CLI** (`--tools ""`, sem MCP nem skills) e com `--json-schema`.
A cada passo o modelo devolve JSON pedindo uma das ferramentas do app (`src/ferramentas.ts`) ou a resposta final.
O servidor valida os argumentos contra o schema, executa e devolve o resultado no passo seguinte.

Descrições de lançamentos vêm de bancos e lojas. No prompt elas entram como dados, e na tela nunca viram HTML.
A pesquisa na internet roda numa chamada à parte, só com WebSearch e WebFetch, e nunca recebe dados do usuário.

## Rodando
Precisa do Node 24 e do [Claude Code](https://claude.com/claude-code) instalado e logado.

```bash
cp .env.example .env   # tudo é opcional; sem Pluggy ele funciona com lançamentos manuais e do Caju
npm i                  # só TypeScript, para o typecheck: não há dependência de runtime
npm run painel         # http://localhost:3333
npm run typecheck
```

### Em servidor (Docker)
```bash
claude setup-token              # gere na sua máquina e ponha em CLAUDE_CODE_OAUTH_TOKEN no .env
docker compose up -d --build    # painel em 127.0.0.1:3333
```
A imagem já traz o Claude Code, o Chromium do robô, o ffmpeg e o whisper.cpp para os áudios. As portas ficam só em `127.0.0.1`.
Para abrir no celular, publique com um túnel HTTPS (por exemplo Tailscale Serve) e ligue o login Google.

## Configuração (`.env`)
| Bloco | Variáveis | Para quê |
|---|---|---|
| Claude | `CLAUDE_MODEL`, `CLAUDE_MODEL_CHAT`, `CLAUDE_CODE_OAUTH_TOKEN` | modelos da classificação e da conversa; o token só no servidor |
| Open Finance | `PLUGGY_CLIENT_ID`, `PLUGGY_CLIENT_SECRET`, `PLUGGY_ITEM_IDS` | bancos pelo MeuPluggy |
| Acesso | `PAINEL_URL`, `GOOGLE_LOGIN_CLIENT_ID`, `GOOGLE_LOGIN_SECRET`, `PAINEL_EMAIL` | login Google: só esse e-mail entra (o mesmo app do Google serve para a Agenda) |
| Atalhos | `CAJU_TOKEN` | chave dos Atalhos do iPhone (Caju e Nubank) |
| WhatsApp | `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_ID`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_NUMERO`, `WHATSAPP_MODELO`, `WHATSAPP_TETO` | WhatsApp Cloud API da Meta, atendendo só o seu número |
| Página pública | `ASSESSOR_NOME` | nome na página `/privacidade`, que a Meta pede |

### Open Finance pelo MeuPluggy (grátis para uso pessoal)
1. Crie a conta em meu.pluggy.ai e conecte seus bancos.
2. No Dashboard da Pluggy (mesmo login): Applications → sua aplicação → Demo → Connect Account → **MeuPluggy**.
3. Copie os ids de *Connected Items* para `PLUGGY_ITEM_IDS` e o Client ID/Secret para o `.env`.
4. Teste com `npm run sync:bancos 90`.

O Meu Pluggy atualiza cada banco uma vez por dia. O pedido de atualização vai ao banco, que pode levar horas para responder.
Por isso existem os Atalhos de notificação: o gasto aparece na hora, e o lançamento do banco se junta a ele depois.

## Segurança
- Sem login configurado, o painel só atende `localhost`, e outro nome de host é recusado (proteção contra DNS rebinding).
- Ações só por `POST` com JSON: um formulário de outro site não consegue disparar nada.
- O WhatsApp confere a assinatura de cada mensagem e só atende o número configurado.
- Acesso aos bancos é só leitura. Os dados ficam num SQLite seu; faça backup de `data/`.

## Código
Node 24 rodando TypeScript direto, sem build e sem dependências de runtime (`fetch`, `node:sqlite`, `node:http`).
A interface inteira é `web/painel.html`, em HTML, CSS e JS puros.

| Arquivo | O que tem |
|---|---|
| `src/painel.ts` | servidor e rotas `/api/*` |
| `src/chat.ts`, `src/ferramentas.ts` | conversa e ferramentas do assessor (capacidade nova = entrada em `ferramentas.ts`) |
| `src/envelopes.ts`, `src/planejamento.ts` | envelopes, plano, quanto posso gastar |
| `src/caixa.ts` | agenda do mês, faturas, previstos, avisos |
| `src/pluggy.ts`, `src/robo.ts` | Open Finance e o robô do meu.pluggy.ai |
| `src/caju.ts`, `src/nubank.ts`, `src/print.ts` | Atalhos do iPhone e leitura de prints |
| `src/vinculos.ts`, `src/metas.ts`, `src/anotacoes.ts`, `src/agenda.ts` | reembolso e previstos, metas, anotações, Google Agenda |
| `src/notificacoes.ts`, `src/whatsapp.ts`, `src/transcricao.ts` | Web Push sem biblioteca, rotina de 30 min, WhatsApp, áudio |

É um projeto pessoal, feito para um usuário e para o jeito brasileiro de lidar com dinheiro (Pix, Caju, fatura, 13º).
Fique à vontade para copiar e adaptar.

## Licença
MIT. Veja `LICENSE`.
