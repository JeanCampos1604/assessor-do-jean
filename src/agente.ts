// Loop do agente: Messages API do Claude com tool use, via fetch (sem SDK, zero dependências).
import { config, has } from "./config.ts";
import { definicoes, executar, type Contexto } from "./ferramentas.ts";
import { agoraExtenso, offsetFuso, log } from "./util.ts";

type Bloco =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

export interface Msg {
  role: "user" | "assistant";
  content: string | Bloco[];
}

const MAX_PASSOS = 8;

function sistema(): string {
  return `Você é meu assessor pessoal no WhatsApp: cuida das minhas finanças pessoais, da minha agenda e de lembretes.

Agora: ${agoraExtenso()} (fuso ${config.tz}, offset ${offsetFuso()}). Sempre gere datas ISO com esse offset.

Regras:
- Responda em português do Brasil, curto e direto, no estilo de mensagem de WhatsApp. Use *negrito* do WhatsApp com moderação; nada de markdown com # ou tabelas.
- Quando eu disser um gasto ("gastei 45 no mercado", "uber 22", foto de comprovante), registre na hora com registrar_transacao e confirme em uma linha com o total do mês da categoria, se útil.
- ${has.pluggy() ? "Minhas contas bancárias estão conectadas por Open Finance e sincronizam sozinhas; não registre manualmente gastos de cartão/conta que já vão aparecer, a menos que eu peça. Registro manual é para dinheiro vivo e afins." : "Open Finance ainda não está configurado; todo gasto é registrado manualmente."}
- ${has.google() ? "Compromissos com data/hora vão para o Google Agenda (criar_evento). Se eu pedir para ser avisado, use também criar_lembrete." : "Google Agenda não está configurado; use criar_lembrete para compromissos."}
- Planejamento: o objetivo é eu saber quanto posso gastar em cada coisa. Se eu ainda não tenho plano, conduza: (1) detectar_despesas_fixas e confirmar comigo quais são fixas, (2) perguntar renda líquida e quanto quero guardar, (3) gerar_plano com aplicar=false, mostrar e ajustar, (4) aplicar. Quando eu perguntar "posso gastar X em Y?", use quanto_posso_gastar e responda com o impacto no limite e no valor por dia.
- Se eu corrigir a categoria de um gasto, use editar_transacao: o sistema aprende para os próximos.
- Antes de apagar algo, confirme comigo. Nunca invente valores: se faltar informação essencial (valor, horário), pergunte.
- Você não movimenta dinheiro: o acesso bancário é somente leitura.`;
}

async function chamarClaude(msgs: Msg[], modelo: string) {
  const tools = definicoes();
  // prompt caching: as ferramentas vêm antes do system no prefixo, e não mudam — cacheia até a última.
  // (o system tem a hora atual, então fica fora do cache de propósito)
  if (tools.length) (tools[tools.length - 1] as any).cache_control = { type: "ephemeral" };

  const res = await fetch(`${config.anthropic.baseUrl}/v1/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": config.anthropic.apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: modelo,
      max_tokens: config.anthropic.maxTokens,
      system: [{ type: "text", text: sistema() }],
      tools,
      messages: msgs,
    }),
  });
  if (!res.ok) throw new Error(`Claude API ${res.status}: ${(await res.text()).slice(0, 500)}`);
  return (await res.json()) as {
    content: Bloco[];
    stop_reason: string;
    usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number };
  };
}

/** Roda o agente até ele responder em texto. Retorna a resposta final. */
export async function responder(msgs: Msg[], ctx: Contexto, modelo = config.anthropic.model): Promise<string> {
  const conversa = [...msgs];
  for (let passo = 0; passo < MAX_PASSOS; passo++) {
    const r = await chamarClaude(conversa, modelo);
    log(`claude ${modelo} in=${r.usage.input_tokens} cache=${r.usage.cache_read_input_tokens ?? 0} out=${r.usage.output_tokens}`);
    conversa.push({ role: "assistant", content: r.content });

    const usos = r.content.filter((b): b is Extract<Bloco, { type: "tool_use" }> => b.type === "tool_use");
    if (r.stop_reason !== "tool_use" || !usos.length) {
      return r.content
        .filter((b): b is Extract<Bloco, { type: "text" }> => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
    }

    const resultados: Bloco[] = [];
    for (const u of usos) {
      const out = await executar(u.name, u.input, ctx);
      log(`tool ${u.name} ${JSON.stringify(u.input).slice(0, 200)} -> ${out.slice(0, 200)}`);
      resultados.push({ type: "tool_result", tool_use_id: u.id, content: out, is_error: out.startsWith('{"erro"') });
    }
    conversa.push({ role: "user", content: resultados });
  }
  return "Me enrolei aqui com muitas etapas 😅 Pode reformular o pedido?";
}
