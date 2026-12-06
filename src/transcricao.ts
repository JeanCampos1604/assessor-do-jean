// Áudio do WhatsApp em texto, no próprio servidor: ffmpeg converte o ogg/opus e o whisper.cpp
// (modelo multilíngue, em português) transcreve. Nada sai da máquina e não há custo por uso.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const BIN = process.env.WHISPER_BIN || "/usr/local/bin/whisper-cli";
// small quantizado (q5_1): metade do tamanho e bem mais rápido no ARM, com a mesma transcrição nos testes
const MODELO = process.env.WHISPER_MODELO || "/opt/whisper/ggml-small-q5_1.bin";
export const MAX_SEGUNDOS = 180;

export const transcricaoLigada = () => existsSync(BIN) && existsSync(MODELO);

/** Uma transcrição por vez: o servidor tem 2 núcleos e o painel continua precisando deles. */
let fila: Promise<unknown> = Promise.resolve();

export function transcrever(audio: Buffer): Promise<string> {
  const vez = fila.then(() => fazer(audio));
  fila = vez.catch(() => {});
  return vez;
}

async function fazer(audio: Buffer) {
  if (!transcricaoLigada()) throw new Error("O leitor de áudio não está instalado neste servidor");
  const dir = await mkdtemp(join(tmpdir(), "audio-"));
  try {
    const ent = join(dir, "entrada"), wav = join(dir, "audio.wav");
    await writeFile(ent, audio);
    // 16 kHz mono, o formato do whisper; corta no limite para não travar o servidor
    await exec("ffmpeg", ["-v", "error", "-i", ent, "-t", String(MAX_SEGUNDOS), "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wav], { timeout: 60_000 });
    // o whisper trabalha em janelas de 30 s (contexto 1500 = 50 por segundo). Áudio curto: janela do tamanho
    // dele, com folga; num áudio de 6 s isso corta o tempo de ~16 s para ~8 s. Acima de 30 s, janela inteira.
    const segundos = (await stat(wav)).size / 32_000;
    const contexto = segundos >= 28 ? 1500 : Math.max(256, Math.ceil(segundos * 50) + 128);
    const { stdout } = await exec(BIN, ["-m", MODELO, "-f", wav, "-l", "pt", "-t", "2", "-nt", "-np", "-ac", String(contexto)], {
      timeout: 240_000,
      maxBuffer: 1_000_000,
    });
    return stdout.replace(/\[[^\]]*\]/g, " ").replace(/\s+/g, " ").trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
