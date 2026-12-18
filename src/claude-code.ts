// Chama o Claude Code em modo headless (claude -p), que usa a assinatura logada
// (ou CLAUDE_CODE_OAUTH_TOKEN na VPS) em vez de chave de API.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Pergunta ao Claude e recebe JSON validado pelo schema. O CLI roda sem nenhuma ferramenta
 * (sem shell, arquivos, MCP, skills ou comandos): só lê o texto e responde. Com `web`, pode só pesquisar na internet.
 */
export function perguntarJson<T>(opts: {
  sistema: string;
  entrada: string;
  schema: object;
  modelo: string;
  timeoutMs?: number;
  /** imagem junto com o texto (print): vai no corpo da mensagem, não vira arquivo */
  imagem?: { tipo: string; base64: string };
  /** só para a pesquisa na internet: libera WebSearch e WebFetch (nada de shell, arquivos ou MCP) */
  web?: boolean;
}): Promise<T> {
  // o prompt do sistema vai por arquivo: a linha de comando tem limite (32 mil caracteres no Windows, 128 KB por argumento no Linux)
  const pasta = mkdtempSync(join(tmpdir(), "assessor-"));
  const arquivo = join(pasta, "sistema.txt");
  writeFileSync(arquivo, opts.sistema, { encoding: "utf8", mode: 0o600 });
  const limpar = () => rmSync(pasta, { recursive: true, force: true });
  const args = [
    "-p",
    "--model", opts.modelo,
    "--system-prompt-file", arquivo,
    "--json-schema", JSON.stringify(opts.schema),
    ...(opts.imagem ? [] : ["--output-format", "json"]),
    // isolado: sem ferramentas, plugins, CLAUDE.md, MCP nem histórico
    ...(opts.web ? ["--tools", "WebSearch,WebFetch", "--allowedTools", "WebSearch,WebFetch"] : ["--tools", ""]),
    "--safe-mode",
    "--strict-mcp-config",
    "--no-session-persistence",
    "--disable-slash-commands",
  ];
  // com imagem, a mensagem vai em JSON pela entrada padrão e a resposta volta em linhas JSON
  if (opts.imagem) args.push("--input-format", "stream-json", "--output-format", "stream-json", "--verbose");
  // Com uma chave de API no ambiente, o claude -p a usaria no lugar da assinatura.
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.ANTHROPIC_BASE_URL;

  return new Promise((resolve, reject) => {
    const p = spawn(process.env.CLAUDE_BIN || "claude", args, { cwd: tmpdir(), env, timeout: opts.timeoutMs ?? 180_000 });
    let saida = "";
    let erro = "";
    p.stdout.setEncoding("utf8").on("data", (d) => (saida += d));
    p.stderr.setEncoding("utf8").on("data", (d) => (erro += d));
    p.on("error", (e) => (limpar(), reject(e)));
    p.on("close", (codigo) => {
      limpar();
      try {
        const r = (opts.imagem
          ? saida.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)).filter((m) => m.type === "result").pop()
          : JSON.parse(saida)) as { is_error?: boolean; structured_output?: T };
        if (codigo === 0 && !r.is_error && r.structured_output) return resolve(r.structured_output);
      } catch {
        // saída não é JSON: cai no erro abaixo
      }
      reject(new Error(`claude -p falhou (${codigo}): ${(erro || saida).slice(0, 300)}`));
    });
    p.stdin.end(
      opts.imagem
        ? JSON.stringify({
            type: "user",
            message: {
              role: "user",
              content: [
                { type: "image", source: { type: "base64", media_type: opts.imagem.tipo, data: opts.imagem.base64 } },
                { type: "text", text: opts.entrada },
              ],
            },
          }) + "\n"
        : opts.entrada,
    );
  });
}
