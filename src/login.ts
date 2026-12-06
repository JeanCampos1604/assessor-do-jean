// Login do painel com a conta Google. Só o e-mail definido em PAINEL_EMAIL entra.
// Sem as três variáveis no .env o login fica desligado e o painel funciona só neste computador.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";

const ID = process.env.GOOGLE_LOGIN_CLIENT_ID ?? "";
const SEGREDO = process.env.GOOGLE_LOGIN_SECRET ?? "";
const EMAIL = (process.env.PAINEL_EMAIL ?? "").trim().toLowerCase();
const PUBLICA = process.env.PAINEL_URL ? new URL(process.env.PAINEL_URL) : undefined;
const DIAS = 30;

export const loginLigado = !!(ID && SEGREDO && EMAIL);
export const hostPublico = PUBLICA?.host;
/** e-mail que pode entrar (mostrado no perfil do painel) */
export const emailLogin = EMAIL;

const assinar = (s: string) => createHmac("sha256", `sessao:${SEGREDO}:${EMAIL}`).update(s).digest("base64url");
const iguais = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const lerCookie = (req: IncomingMessage, nome: string) =>
  new RegExp(`(?:^|;\\s*)${nome}=([^;]*)`).exec(req.headers.cookie ?? "")?.[1] ?? "";
const https = (req: IncomingMessage) => PUBLICA?.protocol === "https:" && req.headers.host === PUBLICA.host;
const cookie = (req: IncomingMessage, nome: string, valor: string, segundos: number) =>
  `${nome}=${valor}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${segundos}${https(req) ? "; Secure" : ""}`;
const retorno = (req: IncomingMessage) => `${https(req) ? "https" : "http"}://${req.headers.host}/auth/google/callback`;

export function criarSessao(validade = Date.now() + DIAS * 86_400_000) {
  return `${validade}.${assinar(String(validade))}`;
}

export function logado(req: IncomingMessage) {
  const [validade = "", assinatura = ""] = lerCookie(req, "sessao").split(".");
  return Number(validade) > Date.now() && iguais(assinatura, assinar(validade));
}

/** Confere o que o Google afirmou sobre quem entrou. */
export function autorizado(c: any, agora = Date.now()) {
  return (
    c?.aud === ID &&
    ["accounts.google.com", "https://accounts.google.com"].includes(c?.iss) &&
    Number(c?.exp) * 1000 > agora &&
    c?.email_verified === true &&
    String(c?.email).toLowerCase() === EMAIL
  );
}

// tela de entrada em web/entrada.html, lida na primeira vez que é pedida
let modelo = "";
const ICONE_AVISO =
  '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5v.01"/></svg>';

// aviso só recebe as constantes deste arquivo, nunca texto de fora
function pagina(res: ServerResponse, status: number, aviso = "") {
  modelo ||= readFileSync(new URL("../web/entrada.html", import.meta.url), "utf8");
  const bloco = aviso ? `<p class="aviso" role="alert">${ICONE_AVISO}<span>${aviso}</span></p>` : "";
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(modelo.replace("<!--AVISO-->", bloco));
}

const ir = (res: ServerResponse, para: string, cookies: string[]) => {
  res.writeHead(302, { location: para, "set-cookie": cookies, "cache-control": "no-store" });
  res.end();
};

/** Atende as rotas de entrada e barra quem não está logado. Devolve true quando já respondeu. */
export async function exigirLogin(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  if (!loginLigado) return false;
  const url = new URL(req.url ?? "/", "http://x");

  if (url.pathname === "/auth/google") {
    const estado = randomBytes(24).toString("base64url");
    const destino = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    destino.search = new URLSearchParams({
      client_id: ID,
      redirect_uri: retorno(req),
      response_type: "code",
      scope: "openid email",
      state: estado,
      login_hint: EMAIL,
    }).toString();
    ir(res, destino.href, [cookie(req, "estado", estado, 600)]);
    return true;
  }

  if (url.pathname === "/auth/google/callback") {
    const estado = lerCookie(req, "estado");
    const code = url.searchParams.get("code");
    if (!estado || !code || !iguais(estado, url.searchParams.get("state") ?? "")) {
      pagina(res, 400, "A entrada expirou. Tente de novo.");
      return true;
    }
    const r = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      body: new URLSearchParams({ code, client_id: ID, client_secret: SEGREDO, redirect_uri: retorno(req), grant_type: "authorization_code" }),
      signal: AbortSignal.timeout(15_000),
    });
    // o token vem direto do Google por HTTPS, então basta ler o conteúdo dele
    const miolo = r.ok ? String(((await r.json()) as any).id_token ?? "").split(".")[1] : "";
    const dados = miolo ? JSON.parse(Buffer.from(miolo, "base64url").toString("utf8")) : undefined;
    if (!autorizado(dados)) pagina(res, 403, "Esta conta não tem acesso.");
    else ir(res, "/", [cookie(req, "sessao", criarSessao(), DIAS * 86_400), cookie(req, "estado", "", 0)]);
    return true;
  }

  if (url.pathname === "/sair") {
    ir(res, "/", [cookie(req, "sessao", "", 0)]);
    return true;
  }
  if (logado(req)) return false;
  if (req.method === "GET" && url.pathname === "/") pagina(res, 200);
  else {
    res.writeHead(401, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ erro: "Entre com sua conta Google" }));
  }
  return true;
}
