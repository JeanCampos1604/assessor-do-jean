// Clica em "Atualizar" no meu.pluggy.ai usando um perfil separado do Edge, só quando o botão do painel é acionado.
// O site não mantém a sessão depois de fechado, então a janela fica aberta (minimizada) entre um pedido e outro.
// O login é feito pela própria pessoa; o robô não lê nem guarda senha.
// A conexão com o navegador é por pipe: nenhuma porta de depuração fica aberta na máquina.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import type { Readable, Writable } from "node:stream";
import { setTimeout as esperar } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const SITE = "https://meu.pluggy.ai/";
const PERFIL = fileURLToPath(new URL("../data/edge-robo", import.meta.url));
const DIAGNOSTICO = fileURLToPath(new URL("../data/robo-diagnostico.json", import.meta.url));
// o Santander pede QR code a cada atualização; fica por último para a janela parar nele
const BANCOS = ["nubank", "inter", "santander"];
const INTERVALO_MINIMO = 30 * 60_000;
let ocupado = false;
const ultimoClique = new Map<string, number>();

function edge(): string {
  const caminho = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles]
    .map((p) => `${p}\\Microsoft\\Edge\\Application\\msedge.exe`)
    .find((p) => existsSync(p));
  if (!caminho) throw new Error("Microsoft Edge não encontrado");
  return caminho;
}

const base = (perfil: string) => [`--user-data-dir=${perfil}`, "--no-first-run", "--no-default-browser-check"];

function abrirNavegador(perfil: string, site: string) {
  const proc = spawn(edge(), [...base(perfil), "--remote-debugging-pipe", site], {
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
  const alvos = botoes.filter((b) => /^(atualizar|sincronizar|reconectar|conectar novamente)/i.test(texto(b)));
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
      botoes.some((b) => /^(entrar|criar conta gratuita)$/i.test(texto(b))),
    url: location.origin + location.pathname,
    botoes: botoes.map(texto).filter(Boolean).map((t) => t.slice(0, 60)).slice(0, 60),
  };
}

async function mostrar(nav: NonNullable<typeof janela>, targetId: string, windowState: "normal" | "minimized") {
  const { windowId } = await nav.enviar("Browser.getWindowForTarget", { targetId });
  await nav.enviar("Browser.setWindowBounds", { windowId, bounds: { windowState } });
}

const PEDIR_LOGIN = {
  clicados: [] as string[],
  precisaLogin: true,
  aviso: "Entre na sua conta na janela do robô, deixe-a aberta e clique em Atualizar no banco de novo.",
};

// Navega pelos menus do próprio site: trocar o endereço recarregaria a página e derrubaria o login.
function tocar(destino: string) {
  const alvo = [...document.querySelectorAll<HTMLElement>("button, a, [role=button]")].find((e) => {
    const t = (e.innerText ?? "").trim();
    return destino === "conexoes" ? t === "Conexões" : new RegExp(`^${destino}\\b[\\s\\S]*ver detalhes`, "i").test(t);
  });
  alvo?.click();
  return !!alvo;
}

function temQrCode() {
  return /qr\s*-?\s*code|código qr/i.test(document.body.innerText);
}

export async function atualizarNoBanco(opcoes: { site?: string; perfil?: string } = {}) {
  if (ocupado) throw new Error("O robô já está rodando");
  ocupado = true;
  try {
    if (!janela?.aberto()) {
      janela = abrirNavegador(opcoes.perfil ?? PERFIL, opcoes.site ?? SITE);
      await janela.enviar("Target.getTargets");
      return PEDIR_LOGIN;
    }
    const nav = janela;
    const { targetInfos } = await nav.enviar("Target.getTargets");
    const origem = new URL(opcoes.site ?? SITE).origin;
    const alvo = targetInfos.find((t: any) => t.type === "page" && t.url.startsWith(origem));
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

    const inicio: ReturnType<typeof procurar> = await rodar(procurar, BANCOS, false);
    if (inicio.pedeLogin) {
      await mostrar(nav, alvo.targetId, "normal");
      return PEDIR_LOGIN;
    }

    const clicados: string[] = [];
    const faltou: string[] = [];
    const recentes: string[] = [];
    let ultimaTela = inicio;
    for (const banco of BANCOS) {
      if (Date.now() - (ultimoClique.get(banco) ?? 0) < INTERVALO_MINIMO) {
        recentes.push(banco);
        continue;
      }
      await rodar(tocar, "conexoes");
      await esperar(1000);
      if (!(await insistir<boolean>(() => rodar(tocar, banco), Boolean))) {
        faltou.push(banco);
        continue;
      }
      await esperar(1000);
      ultimaTela = await insistir<ReturnType<typeof procurar>>(() => rodar(procurar, [banco], false), (v) => v.achados.length > 0);
      if (!ultimaTela.achados.length) {
        faltou.push(banco);
        continue;
      }
      const { reconectar } = ultimaTela;
      await rodar(procurar, [banco], true);
      await esperar(5000); // dá tempo de o pedido sair antes de trocar de tela

      // quando o banco exige a pessoa, para aqui e deixa a janela na tela do QR code
      if (reconectar || banco === "santander" || (await rodar(temQrCode))) {
        await mostrar(nav, alvo.targetId, "normal");
        const restam = BANCOS.slice(BANCOS.indexOf(banco) + 1);
        const partes = [
          clicados.length ? `Atualização pedida: ${clicados.join(", ")}.` : "",
          `${banco}: conclua na janela do robô (QR code ou confirmação no app do banco).`,
          restam.length ? `Depois clique de novo para ${restam.join(", ")}.` : "",
        ];
        return { clicados, precisaLogin: false, precisaVoce: banco, aviso: partes.filter(Boolean).join(" ") };
      }
      ultimoClique.set(banco, Date.now());
      clicados.push(banco);
    }
    await rodar(tocar, "conexoes");

    if (faltou.length) {
      await writeFile(DIAGNOSTICO, JSON.stringify(ultimaTela, null, 2));
      await mostrar(nav, alvo.targetId, "normal");
    } else await mostrar(nav, alvo.targetId, "minimized");
    const partes = [
      clicados.length ? `Atualização pedida: ${clicados.join(", ")}.` : "",
      faltou.length ? `Não consegui atualizar: ${faltou.join(", ")}.` : "",
      recentes.length ? `Já pedido há menos de 30 min: ${recentes.join(", ")}.` : "",
    ];
    return { clicados, precisaLogin: false, aviso: partes.filter(Boolean).join(" ") };
  } finally {
    ocupado = false;
  }
}
