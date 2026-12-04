// Chama o Claude Code em modo headless (claude -p), que usa a assinatura logada
// (ou CLAUDE_CODE_OAUTH_TOKEN na VPS) em vez de chave de API.
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";

export function perguntarJson<T>(opts: { sistema: string; entrada: string; schema: object; modelo: string }): Promise<T> {
  const args = [
    "-p",
    "--model", opts.modelo,
    "--system-prompt", opts.sistema,
    "--json-schema", JSON.stringify(opts.schema),
    "--output-format", "json",
    // isolado: sem ferramentas, plugins, CLAUDE.md, MCP nem histórico
    "--tools", "",
    "--safe-mode",
    "--strict-mcp-config",
    "--no-session-persistence",
  ];
  // Com uma chave de API no ambiente, o claude -p a usaria no lugar da assinatura.
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.ANTHROPIC_BASE_URL;

  return new Promise((resolve, reject) => {
    const p = spawn(process.env.CLAUDE_BIN || "claude", args, { cwd: tmpdir(), env, timeout: 180_000 });
    let saida = "";
    let erro = "";
    p.stdout.setEncoding("utf8").on("data", (d) => (saida += d));
    p.stderr.setEncoding("utf8").on("data", (d) => (erro += d));
    p.on("error", reject);
    p.on("close", (codigo) => {
      try {
        const r = JSON.parse(saida) as { is_error?: boolean; structured_output?: T };
        if (codigo === 0 && !r.is_error && r.structured_output) return resolve(r.structured_output);
      } catch {
        // saída não é JSON: cai no erro abaixo
      }
      reject(new Error(`claude -p falhou (${codigo}): ${(erro || saida).slice(0, 300)}`));
    });
    p.stdin.end(opts.entrada);
  });
}
