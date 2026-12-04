// Gera o GOOGLE_REFRESH_TOKEN uma única vez. Rode NA SUA MÁQUINA (precisa de navegador):
//   GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... npm run setup:google
// Crie o cliente OAuth no Google Cloud Console como tipo "App para computador" (Desktop app)
// e habilite a "Google Calendar API" no projeto.
import { createServer } from "node:http";

const clientId = process.env.GOOGLE_CLIENT_ID;
const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
if (!clientId || !clientSecret) {
  console.error("Defina GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET no ambiente.");
  process.exit(1);
}

const PORTA = 53682;
const redirect = `http://127.0.0.1:${PORTA}`;
const auth = new URL("https://accounts.google.com/o/oauth2/v2/auth");
auth.search = new URLSearchParams({
  client_id: clientId,
  redirect_uri: redirect,
  response_type: "code",
  scope: "https://www.googleapis.com/auth/calendar.events",
  access_type: "offline",
  prompt: "consent",
}).toString();

console.log("\nAbra no navegador e autorize:\n\n" + auth.toString() + "\n");

const server = createServer(async (req, res) => {
  const code = new URL(req.url ?? "/", redirect).searchParams.get("code");
  if (!code) return void res.end("Sem código.");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirect,
      grant_type: "authorization_code",
    }),
  });
  const json = (await r.json()) as { refresh_token?: string; error?: string };
  res.end(json.refresh_token ? "Pronto! Pode fechar esta aba." : `Erro: ${JSON.stringify(json)}`);
  console.log(json.refresh_token ? `\nGOOGLE_REFRESH_TOKEN=${json.refresh_token}\n` : json);
  server.close();
});
server.listen(PORTA, "127.0.0.1");
