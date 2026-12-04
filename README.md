# Meu Assessor (versão própria com Claude)

Assistente pessoal no WhatsApp para **finanças** (registro por texto, áudio ou foto de comprovante + Open Finance), **Google Agenda** e **lembretes**, com resumo diário e relatório semanal.

```
WhatsApp ──► Evolution API ──webhook──► assessor (Node 22) ──► Claude API (tool use)
                                              │
                    SQLite ◄──────────────────┼──► Google Calendar API
                                              └──► Pluggy (MeuPluggy / Open Finance)
```

## Exemplos de uso
- "gastei 45 no mercado" · "uber 22 ontem" · 🎤 áudio · 📷 foto da nota
- "quanto gastei com delivery esse mês?" · "orçamento de lazer: 400"
- "marca dentista sexta 15h e me lembra 1h antes"
- "o que tenho amanhã?" · "saldo das contas"
- `/reset` limpa o histórico da conversa

## Categorização e planejamento
- **Categorização automática:** gastos que você manda são classificados pelo próprio Claude na hora. Transações do banco passam por (1) regras aprendidas e (2) classificação em lote pelo Claude Haiku. Corrigiu uma vez ("isso é mercado, não compras") → vira regra e reclassifica as anteriores.
- **Despesas fixas:** detectadas automaticamente (mesma descrição, todo mês, valor ±15%) e confirmadas com você.
- **Plano mensal:** renda − fixas − meta de poupança = disponível para o variável, distribuído por categoria a partir da sua média dos últimos 3 meses (corta proporcionalmente se não couber).
- **No dia a dia:** "quanto posso gastar?", "posso gastar 300 num tênis?" → limite restante e valor por dia até o fim do mês. Alertas automáticos ao passar de 80% e 100% de uma categoria.
- Para começar: mande *"monta meu planejamento"* e o assessor conduz as etapas.

## Subindo na VPS (Ubuntu, 2–4 GB RAM)
```bash
# 1. Docker
curl -fsSL https://get.docker.com | sh

# 2. Projeto
git clone <seu-repo> assessor && cd assessor
cp .env.example .env && nano .env      # preencha pelo menos os obrigatórios
docker compose up -d --build

# 3. WhatsApp: cria a instância, aponta o webhook e gera o QR
docker compose exec assessor npm run setup:whatsapp
# Opção A: scp vps:assessor/data/qrcode.png . e escaneie
# Opção B: ssh -L 8080:localhost:8080 vps  →  http://localhost:8080/manager

# 4. Logs
docker compose logs -f assessor
```

**Chip separado x seu número:** com um chip pré-pago dedicado (`SELF_CHAT=false`) você conversa com o bot como um contato. Usando o seu próprio WhatsApp (`SELF_CHAT=true`), fale com ele no chat "Você" (mensagem para si mesmo). A Evolution usa Baileys (WhatsApp Web não oficial): existe risco de banimento do número, menor num uso pessoal e de baixo volume.

## Google Agenda
1. No Google Cloud Console: crie um projeto, ative a **Google Calendar API**, configure a tela de consentimento (tipo Externo, adicione seu e-mail) e **publique o app ("Em produção")** — em modo "Teste" o refresh token expira em 7 dias.
2. Crie uma credencial OAuth do tipo **App para computador**.
3. Na sua máquina: `GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... npm run setup:google`, autorize e copie o `GOOGLE_REFRESH_TOKEN` para o `.env` da VPS.

## Open Finance (MeuPluggy, gratuito para uso pessoal)
1. Crie conta em meu.pluggy.ai e conecte seus bancos (cada banco autoriza separado).
2. No Dashboard da Pluggy (mesmo login): Applications → sua aplicação → Demo → Connect Account → **MeuPluggy**.
3. Copie os ids em *Connected Items* para `PLUGGY_ITEM_IDS` e o Client ID/Secret para o `.env`.
4. Teste: `docker compose exec assessor npm run sync:bancos 90`

Limites: até 5 conexões, dados atualizados a cada 24 h, autorização vale 1 ano (depois reconecte; o itemId pode mudar).

## Áudio
Crie uma chave em console.groq.com e coloque em `GROQ_API_KEY` (Whisper large-v3-turbo).

## Desenvolvendo com Claude Code
O `CLAUDE.md` descreve a arquitetura e as convenções. Para rodar local:
```bash
npm i -D typescript @types/node
node --env-file=.env --experimental-strip-types --watch src/index.ts
npm run typecheck
```

## Segurança
- Só os números em `ALLOWED_NUMBERS` são atendidos; grupos são ignorados.
- O webhook exige `?token=` e o assessor não expõe porta pública; a Evolution fica em `127.0.0.1:8080`.
- Acesso bancário é somente leitura. Faça backup de `data/assessor.db`.
