// Transcrição de áudio (notas de voz do WhatsApp, ogg/opus) via Groq Whisper (API compatível com OpenAI).
import { config, has } from "./config.ts";

export async function transcrever(base64: string, mimetype = "audio/ogg"): Promise<string> {
  if (!has.groq()) throw new Error("GROQ_API_KEY não configurada — não consigo transcrever áudios.");
  const bytes = Buffer.from(base64, "base64");
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: mimetype.split(";")[0] }), "audio.ogg");
  form.append("model", config.groq.model);
  form.append("language", "pt");
  form.append("response_format", "json");

  const res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${config.groq.apiKey}` },
    body: form,
  });
  if (!res.ok) throw new Error(`Transcrição falhou (${res.status}): ${(await res.text()).slice(0, 300)}`);
  const json = (await res.json()) as { text?: string };
  return (json.text ?? "").trim();
}
