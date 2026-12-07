// Clica em "Atualizar" no meu.pluggy.ai usando um perfil separado do Edge, só quando o botão do painel é acionado.
// A sessão do site fica guardada no perfil do robô: ao abrir, ele toca em "Entrar" e cai direto na conta.
// Quando o site pede o login de verdade, quem faz é a própria pessoa; o robô não lê nem guarda senha.
// A conexão com o navegador é por pipe: nenhuma porta de depuração fica aberta na máquina.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { connect, createServer, type Server } from "node:net";
import type { Readable, Writable } from "node:stream";
import { setTimeout as esperar } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const SITE = "https://meu.pluggy.ai/";
// no servidor (Linux) roda um Chromium sem tela; no Windows, o Edge com janela
const LINUX = process.platform === "linux";
const PERFIL = process.env.ROBO_PERFIL || fileURLToPath(new URL(LINUX ? "../data/robo-perfil" : "../data/edge-robo", import.meta.url));
// porta para entrar no meu.pluggy.ai pelo PC (túnel SSH + edge://inspect), só no servidor
const PORTA_LOGIN = process.env.ROBO_PORTA_LOGIN;
const DIAGNOSTICO = fileURLToPath(new URL("../data/robo-diagnostico.json", import.meta.url));
// o Santander pede QR code a cada atualização; fica por último para a janela parar nele
// o Santander pede QR code a cada atualização: fica com a atualização automática diária do MeuPluggy
const BANCOS = ["nubank", "inter"];
const NOME: Record<string, string> = { nubank: "Nubank", inter: "Inter", santander: "Santander" };
const nomes = (l: string[]) => l.map((b) => NOME[b] ?? b).join(", ");
const INTERVALO_MINIMO = 30 * 60_000;
let ocupado = false;

// andamento que o celular consulta enquanto o robô trabalha no computador
export type Situacao = "fila" | "rodando" | "pedido" | "qrcode" | "recente" | "falhou" | "trazendo" | "atualizado" | "demorou";
let estado = {
  rodando: false,
  fase: "",
  inicio: "",
  fim: "",
  bancos: [] as { banco: string; situacao: Situacao }[],
  aviso: "",
  erro: "",
};
const marcar = (banco: string, situacao: Situacao) => {
  const b = estado.bancos.find((x) => x.banco === banco);
  if (b) b.situacao = situacao;
};
export const estadoRobo = () => estado;
export const marcarBanco = marcar;
export const faseRobo = (fase: string) => void (estado.fase = fase);

// Começa no computador e responde na hora; depois(clicados) traz os dados novos quando o robô termina.
export function iniciarRobo(depois?: (bancos: string[]) => Promise<string>) {
  if (estado.rodando) return estado;
  estado = {
    rodando: true, fase: "Abrindo o navegador no computador", inicio: new Date().toISOString(), fim: "",
    bancos: BANCOS.map((banco) => ({ banco, situacao: "fila" as Situacao })), aviso: "", erro: "",
  };
  (async () => {
    try {
      const r = await atualizarNoBanco();
      estado.aviso = r.aviso;
      // os pedidos agora e os de menos de 30 min atrás ainda precisam chegar aqui
      const bancos = [...r.clicados, ...(r.recentes ?? [])];
      if (bancos.length && depois) {
        estado.fase = "Esperando os bancos responderem";
        estado.aviso = [r.aviso, await depois(bancos)].filter(Boolean).join(" ");
      }
    } catch (e) {
      estado.erro = (e as Error).message;
    } finally {
      estado.rodando = false;
      estado.fase = "";
      estado.fim = new Date().toISOString();
    }
  })();
  return estado;
}
const ultimoClique = new Map<string, number>();
export const pedidoEm = (banco: string) => ultimoClique.get(banco) ?? 0;

function edge(): string {
  const caminho = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles]
    .map((p) => `${p}\\Microsoft\\Edge\\Application\\msedge.exe`)
    .find((p) => existsSync(p));
  if (!caminho) throw new Error("Microsoft Edge não encontrado");
  return caminho;
}

function navegador(): string {
  if (process.env.ROBO_NAVEGADOR) return process.env.ROBO_NAVEGADOR;
  if (!LINUX) return edge();
  const caminho = ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"].find((p) => existsSync(p));
  if (!caminho) throw new Error("Chromium não encontrado no servidor");
  return caminho;
}

function semTela(bin: string) {
  // o modo sem tela se anuncia como "HeadlessChrome"; alguns sites recusam
  const versao = /\d+(\.\d+)+/.exec(execFileSync(bin, ["--version"], { encoding: "utf8" }))?.[0] ?? "131.0.0.0";
  return [
    "--headless=new", "--no-sandbox", "--disable-dev-shm-usage", "--window-size=1366,900", "--lang=pt-BR", "--accept-lang=pt-BR,pt",
    `--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${versao} Safari/537.36`,
    ...(PORTA_LOGIN ? [`--remote-debugging-port=${Number(PORTA_LOGIN) + 1}`, "--remote-allow-origins=*"] : []),
  ];
}

// O Chromium só escuta a depuração em 127.0.0.1 de dentro do contêiner: esta ponte deixa
// a porta alcançável pelo mapeamento do Docker (que no servidor só abre para 127.0.0.1 da máquina).
let ponte: Server | undefined;
function abrirPonte() {
  if (!PORTA_LOGIN || ponte) return;
  ponte = createServer((de) => {
    const para = connect(Number(PORTA_LOGIN) + 1, "127.0.0.1");
    de.pipe(para).pipe(de);
    de.on("error", () => para.destroy());
    para.on("error", () => de.destroy());
  }).listen(Number(PORTA_LOGIN), "0.0.0.0");
}

const base = (perfil: string) => [`--user-data-dir=${perfil}`, "--no-first-run", "--no-default-browser-check"];

function abrirNavegador(perfil: string, site: string) {
  const bin = navegador();
  if (LINUX) {
    abrirPonte();
    // trava deixada por um contêiner anterior: o Chromium recusaria o perfil "em uso por outro computador"
    for (const f of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) rmSync(join(perfil, f), { force: true });
  }
  const proc = spawn(bin, [...base(perfil), ...(LINUX ? semTela(bin) : []), "--remote-debugging-pipe", site], {
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
  });
  const entrada = proc.stdio[3] as Writable;
  const saida = proc.stdio[4] as Readable;
  const pendentes = new Map<number, { ok: (v: any) => void; falha: (e: Error) => void }>();
  let id = 0;
  let resto = "";
  let fechado = false;
  const encerrar = () => {
    fechado = true;
    for (const p of pendentes.values()) p.falha(new Error("A janela do robô fechou. Se houver outra janela dele aberta, feche e tente de novo."));
    pendentes.clear();
  };
  proc.on("exit", encerrar);
  proc.on("error", encerrar);
  entrada.on("error", encerrar);
  saida.setEncoding("utf8");
  saida.on("data", (pedaco: string) => {
    const partes = (resto + pedaco).split("\0");
    resto = partes.pop()!;
    for (const parte of partes) {
      const m = JSON.parse(parte);
      const p = pendentes.get(m.id);
      if (!p) continue;
      pendentes.delete(m.id);
      if (m.error) p.falha(new Error(m.error.message));
      else p.ok(m.result);
    }
  });
  const enviar = (method: string, params: object = {}, sessionId?: string) =>
    new Promise<any>((ok, falha) => {
      if (fechado) return falha(new Error("O navegador fechou"));
      const n = ++id;
      const prazo = globalThis.setTimeout(() => falha(new Error(`Navegador não respondeu (${method})`)), 20_000);
      pendentes.set(n, { ok: (v) => (clearTimeout(prazo), ok(v)), falha: (e) => (clearTimeout(prazo), falha(e)) });
      entrada.write(JSON.stringify({ id: n, method, params, sessionId }) + "\0");
    });
  return { enviar, aberto: () => !fechado };
}

let janela: ReturnType<typeof abrirNavegador> | undefined;

// Roda dentro da página: acha cada botão "Atualizar" e o cartão do banco a que pertence.
function procurar(bancos: string[], clicar: boolean) {
  const texto = (e: Element) => ((e as HTMLElement).innerText || e.getAttribute("aria-label") || e.getAttribute("title") || "").trim();
  const botoes = [...document.querySelectorAll("button, a, [role=button]")];
  const alvos = botoes.filter((b) => /^(atualizar|sincronizar|reconectar|conectar novamente|update|refresh|sync|reconnect)/i.test(texto(b)));
  const achados: string[] = [];
  let reconectar = false;
  for (const botao of alvos) {
    // sobe até o primeiro bloco que cita um banco, sem passar para o cartão vizinho
    for (let e = botao.parentElement; e && alvos.filter((a) => e!.contains(a)).length === 1; e = e.parentElement) {
      const nomes = e.innerText + " " + [...e.querySelectorAll("img")].map((i) => i.alt).join(" ");
      const citados = ["nubank", "nu pagamentos", "inter", "santander"].filter((n) => new RegExp(`\\b${n}\\b`, "i").test(nomes));
      if (!citados.length) continue;
      const banco = citados[0] === "nu pagamentos" ? "nubank" : citados[0]!;
      if (new Set(citados.map((c) => (c === "nu pagamentos" ? "nubank" : c))).size === 1 && bancos.includes(banco) && !(botao as HTMLButtonElement).disabled) {
        reconectar ||= /conectar/i.test(texto(botao));
        if (clicar) (botao as HTMLElement).click();
        achados.push(banco);
      }
      break;
    }
  }
  return {
    achados,
    reconectar,
    total: alvos.length,
    pedeLogin: !!document.querySelector("input[type=password], input[type=email]") || /login|signin|sign-in|auth/i.test(location.pathname) ||
      botoes.some((b) => /^(entrar|criar conta gratuita|sign in|create free account)$/i.test(texto(b))),
    url: location.origin + location.pathname,
    botoes: botoes.map(texto).filter(Boolean).map((t) => t.slice(0, 60)).slice(0, 60),
  };
}

async function mostrar(nav: NonNullable<typeof janela>, targetId: string, windowState: "normal" | "minimized") {
  if (LINUX) return; // sem tela no servidor
  const { windowId } = await nav.enviar("Browser.getWindowForTarget", { targetId });
  await nav.enviar("Browser.setWindowBounds", { windowId, bounds: { windowState } });
}

const PEDIR_LOGIN = {
  clicados: [] as string[],
  recentes: [] as string[],
  precisaLogin: true,
  aviso: LINUX
    ? "O meu.pluggy.ai pediu login de novo e o Google não entrou sozinho. No PC, rode o tela-vps.ps1, entre com o Google e toque de novo."
    : "O site pediu login no computador. Entre na sua conta na janela do robô e tente de novo.",
};

// Navega pelos menus do próprio site: trocar o endereço recarregaria a página e derrubaria o login.
function tocar(destino: string) {
  const alvo = [...document.querySelectorAll<HTMLElement>("button, a, [role=button]")].find((e) => {
    const t = (e.innerText ?? "").trim();
    // o texto do site às vezes vem sem o "s" final ("Ver detalhe ", "Conexõe "): aceita os dois
    return destino === "conexoes" ? /^(conex[õo]es?|connections?)$/i.test(t) : new RegExp(`^${destino}\\b[\\s\\S]*(ver detalhe|view detail)`, "i").test(t);
  });
  alvo?.click();
  return !!alvo;
}

function tocarEntrar() {
  const alvo = [...document.querySelectorAll<HTMLElement>("button, a, [role=button]")].find((e) => /^(entrar|sign in)$/i.test((e.innerText ?? "").trim()));
  alvo?.click();
  return !!alvo;
}

function temQrCode() {
  return /qr\s*-?\s*code|código qr/i.test(document.body.innerText);
}

// Página de login do meu.pluggy.ai: entra pelo Google, que fica logado no perfil do robô.
function tocarGoogle() {
  const alvo = [...document.querySelectorAll<HTMLElement>("button, a, [role=button]")].find(
    (e) => e.getAttribute("data-provider") === "google-oauth2" || /google/i.test((e.innerText || e.getAttribute("aria-label") || "").trim()),
  );
  alvo?.click();
  return !!alvo;
}

// Google: escolhe a conta já logada e confirma, se pedir. Senha nunca: se o Google pedir senha, quem entra é a pessoa.
function escolherConta() {
  if (document.querySelector("input[type=password]")) return false;
  const conta = document.querySelector<HTMLElement>("[data-identifier], [data-email]");
  const seguir = [...document.querySelectorAll<HTMLElement>("button, [role=button]")].find((e) => /^(continuar|continue|permitir|allow)$/i.test((e.innerText ?? "").trim()));
  const alvo = conta ?? seguir;
  alvo?.click();
  return !!alvo;
}

export async function atualizarNoBanco(opcoes: { site?: string; perfil?: string; soVisitar?: boolean } = {}) {
  if (ocupado) throw new Error("O robô já está rodando");
  ocupado = true;
  try {
    if (!janela?.aberto()) {
      janela = abrirNavegador(opcoes.perfil ?? PERFIL, opcoes.site ?? SITE);
      await janela.enviar("Target.getTargets");
      await esperar(4000);
    }
    const nav = janela;
    const { targetInfos } = await nav.enviar("Target.getTargets");
    const origem = new URL(opcoes.site ?? SITE).origin;
    // pode ter ficado parada no login (outro domínio) da última vez
    const alvo =
      targetInfos.find((t: any) => t.type === "page" && t.url.startsWith(origem)) ??
      targetInfos.find((t: any) => t.type === "page" && /^https:/.test(t.url));
    if (!alvo) throw new Error("A janela do robô não está no meu.pluggy.ai");
    const { sessionId } = await nav.enviar("Target.attachToTarget", { targetId: alvo.targetId, flatten: true });

    // não recarrega a página: recarregar derrubaria o login
    const rodar = async (funcao: Function, ...args: unknown[]): Promise<any> => {
      const r = await nav.enviar(
        "Runtime.evaluate",
        { expression: `(${funcao})(...${JSON.stringify(args)})`, returnByValue: true },
        sessionId,
      );
      if (r.exceptionDetails) throw new Error("A página não pôde ser lida");
      return r.result.value;
    };
    const insistir = async <T>(passo: () => Promise<T>, pronto: (v: T) => boolean) => {
      let v = await passo();
      for (let i = 0; i < 8 && !pronto(v); i++) {
        await esperar(1000);
        v = await passo();
      }
      return v;
    };

    // a página pode estar carregando ou trocando de tela: tenta de novo até ler
    const ler = () => rodar(procurar, BANCOS, false).catch(() => undefined) as Promise<ReturnType<typeof procurar> | undefined>;
    let inicio = await insistir(ler, (v) => !!v?.botoes.length);
    // na página inicial do site: "Entrar" usa a sessão guardada no perfil
    if (inicio?.pedeLogin && (await rodar(tocarEntrar).catch(() => false))) {
      await esperar(2000);
      inicio = await insistir(ler, (v) => !!v && !v.pedeLogin);
    }
    // sessão do site vencida: volta pelo Google já logado, sem senha
    for (let i = 0; i < 2 && (!inicio || inicio.pedeLogin); i++) {
      if (await rodar(tocarGoogle).catch(() => false)) await esperar(4000);
      if (await rodar(escolherConta).catch(() => false)) await esperar(4000);
      inicio = await insistir(ler, (v) => !!v && !v.pedeLogin && v.url.startsWith(origem));
    }
    if (!inicio || inicio.pedeLogin) {
      if (!opcoes.soVisitar) for (const b of BANCOS) marcar(b, "falhou");
      await mostrar(nav, alvo.targetId, "normal");
      return PEDIR_LOGIN;
    }
    // visita só para a sessão não vencer por falta de uso
    if (opcoes.soVisitar) return { clicados: [] as string[], recentes: [] as string[], precisaLogin: false, aviso: "Sessão em dia." };

    const clicados: string[] = [];
    const faltou: string[] = [];
    const recentes: string[] = [];
    const qrcode: string[] = [];
    const diagnostico: unknown[] = [];
    let ultimaTela = inicio;
    for (const banco of BANCOS) {
      if (Date.now() - (ultimoClique.get(banco) ?? 0) < INTERVALO_MINIMO) {
        recentes.push(banco);
        marcar(banco, "recente");
        continue;
      }
      marcar(banco, "rodando");
      estado.fase = `Atualizando ${NOME[banco]}`;
      // logo depois do login a página ainda carrega e o clique em Conexões pode não pegar: repete os dois
      const abrirBanco = async () => {
        await rodar(tocar, "conexoes").catch(() => false);
        await esperar(1000);
        return rodar(tocar, banco).catch(() => false) as Promise<boolean>;
      };
      if (!(await insistir<boolean>(abrirBanco, Boolean))) {
        const tela = await rodar(procurar, [banco], false).catch(() => null);
        // conexão vencida: o cartão do banco vira só "Reconectar", que pede QR code
        if (tela?.reconectar) {
          qrcode.push(banco);
          marcar(banco, "qrcode");
          continue;
        }
        faltou.push(banco);
        marcar(banco, "falhou");
        diagnostico.push({ banco, tela });
        continue;
      }
      await esperar(1000);
      ultimaTela = await insistir<ReturnType<typeof procurar>>(() => rodar(procurar, [banco], false), (v) => v.achados.length > 0);
      if (!ultimaTela.achados.length) {
        faltou.push(banco);
        marcar(banco, "falhou");
        diagnostico.push({ banco, tela: await rodar(procurar, [banco], false).catch(() => null) });
        continue;
      }
      const { reconectar } = ultimaTela;
      // a hora vale de antes do clique: o banco pode responder em poucos segundos
      const pedido = Date.now();
      await rodar(procurar, [banco], true);
      await esperar(5000); // dá tempo de o pedido sair antes de trocar de tela

      // banco que pede QR code ou confirmação: pula e segue com os outros
      if (reconectar || (await rodar(temQrCode).catch(() => false))) {
        qrcode.push(banco);
        marcar(banco, "qrcode");
        continue;
      }
      ultimoClique.set(banco, pedido);
      clicados.push(banco);
      marcar(banco, "pedido");
    }
    await rodar(tocar, "conexoes").catch(() => false);

    if (faltou.length) {
      await writeFile(DIAGNOSTICO, JSON.stringify(diagnostico, null, 2));
      await mostrar(nav, alvo.targetId, "normal");
    } else await mostrar(nav, alvo.targetId, "minimized");
    const partes = [
      clicados.length ? `Atualização pedida: ${nomes(clicados)}.` : "",
      qrcode.length ? `Pulei ${nomes(qrcode)}: pediu QR code.` : "",
      faltou.length ? `Não consegui atualizar: ${nomes(faltou)}.` : "",
      recentes.length ? `Já pedido há menos de 30 min: ${nomes(recentes)}.` : "",
    ];
    return { clicados, recentes, precisaLogin: false, aviso: partes.filter(Boolean).join(" ") };
  } finally {
    ocupado = false;
  }
}
