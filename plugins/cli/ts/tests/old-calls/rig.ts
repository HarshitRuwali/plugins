import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { type Call, groups } from "./calls.ts";

export type Mode = "plain" | "json" | "host";
export type Answer = { exit: number | null; out: string; err: string };
export type Stored = { exit: number | null; out: string };
export type Expected = { tag: string; commit: string; browser: string; calls: Record<string, { plain: Stored; json: Stored }> };

const CI_BROWSERS = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"];
const CALL_LIMIT_MS = 30_000;
const SLOW_MS = 3_000;
const GROUPS_AT_ONCE = Math.max(2, Math.min(6, Math.floor(os.availableParallelism() / 2)));
const WITHOUT_BROWSER = new Set(["app", "help"]);

const PAGES: Readonly<Record<string, string>> = {
  "/plain": `<title>Plain page</title><h1>Plain heading</h1><p>One paragraph of text that is long enough to be read as the main text of this small page, with a <a href="/board">link to the board</a>.</p>`,
  "/quiet": `<title>Quiet page</title><h1>Quiet</h1>`,
  "/board": `<title>Task board</title><main><h1>Task board</h1><p>Some words about the board.</p><ul>${Array.from({ length: 12 }, (_, at) => `<li><a href="/task/${at}">Task ${at}</a> <button>Open ${at}</button></li>`).join("")}</ul></main>`,
  "/form": `<title>Sign up</title><form><label>Name <input name="name" required></label><label>Mail <input name="mail" type="email"></label><input type="hidden" name="token" value="t"><button>Send</button></form><ul><li>One</li><li>Two</li></ul><div style="height:4000px"></div><div id="late"></div><script>addEventListener("scroll",()=>{if(scrollY>800&&!late.firstChild)late.innerHTML='<label>Late <input name="late"></label>'})</script>`,
  "/items": `<title>Items</title><h1>Items</h1><ul id="list"></ul><script>fetch("/api/items").then((r)=>r.json()).then((d)=>{list.innerHTML=d.items.map((i)=>"<li>"+i.name+"</li>").join("")})</script>`,
};

export function browserPath(): string | undefined {
  const given = process.env["ARDIA_M3_CHROME"];
  if (given) return given;
  return process.env["CI"] ? CI_BROWSERS.find((file) => fs.existsSync(file)) : undefined;
}

const WINDOWS = [{ id: "win-1", focused: true, tabs: [{ id: "tab-1", title: "Plain page", url: "https://a.test/", active: true }, { id: "tab-2", title: "Board", url: "https://b.test/", active: false }] }];
const METHODS: Readonly<Record<string, unknown>> = {
  hello: { app: "Ardia", version: "0.2.52", protocol: 4 },
  windows: WINDOWS,
  tabs: WINDOWS[0]?.tabs,
  commands: [{ id: "newTab", scope: "window" }, { id: "reload", scope: "page" }],
};

function olderArdia(file: string): Promise<net.Server> {
  const server = net.createServer((socket) => {
    let buffer = "";
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
        const request = JSON.parse(buffer.slice(0, end)) as { id: number; method: string };
        buffer = buffer.slice(end + 1);
        const known = Object.hasOwn(METHODS, request.method);
        socket.write(`${JSON.stringify(known ? { id: request.id, result: METHODS[request.method] } : { id: request.id, error: { code: "unknown_method", message: `There's no method ${request.method}.` } })}\n`);
      }
    });
  });
  return new Promise((resolve) => server.listen(file, () => resolve(server)));
}

type Chrome = { child: ChildProcess; port: number };

async function launch(file: string, folder: string): Promise<Chrome> {
  const profile = path.join(folder, "chrome");
  const child = spawn(file, ["--headless", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-component-update", "--disable-gpu", "--no-proxy-server", "--use-mock-keychain", "--password-store=basic", "--window-size=1280,900", "--remote-debugging-port=0", `--user-data-dir=${profile}`, ...(process.platform === "linux" ? ["--no-sandbox"] : []), "about:blank"], {
    stdio: "ignore",
    detached: true,
    env: { PATH: process.env["PATH"], HOME: folder, TMPDIR: folder },
  });
  const portFile = path.join(profile, "DevToolsActivePort");
  const deadline = performance.now() + 60_000;
  while (!fs.existsSync(portFile) || !fs.readFileSync(portFile, "utf8").includes("\n")) {
    if (performance.now() > deadline) {
      stop({ child, port: 0 });
      throw new Error(`${file} never opened its DevTools port`);
    }
    await Bun.sleep(50);
  }
  return { child, port: Number(fs.readFileSync(portFile, "utf8").split("\n")[0]) };
}

function stop(chrome: Chrome): void {
  try {
    if (chrome.child.pid !== undefined) process.kill(-chrome.child.pid, "SIGKILL");
  } catch {}
}

export type Place = { cwd: string; env: Record<string, string>; port: number; done: () => Promise<void> };

export class Rig {
  private constructor(
    readonly root: string,
    private readonly chromeFile: string,
    private readonly site: ReturnType<typeof Bun.serve>,
    private readonly relay: ReturnType<typeof Bun.serve>,
    readonly browser: string,
    private readonly counters: { relay: number },
  ) {}

  static async open(chromeFile: string): Promise<Rig> {
    const root = fs.mkdtempSync("/tmp/ardia-old-");
    const counters = { relay: 0 };
    const site = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const at = new URL(request.url).pathname;
        if (at === "/moved") return new Response(null, { status: 302, headers: { location: "/plain" } });
        if (at === "/api/items") return Response.json({ items: [{ id: 1, name: "First" }, { id: 2, name: "Second" }] });
        const page = PAGES[at];
        return new Response(`<!doctype html><html lang="en"><meta charset="utf-8">${page ?? "<title>Missing</title>"}</html>`, { status: page === undefined ? 404 : 200, headers: { "content-type": "text/html; charset=utf-8" } });
      },
    });
    const relay = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        counters.relay += 1;
        return new Response("no", { status: 404 });
      },
    });
    let chrome: Chrome | undefined;
    try {
      chrome = await launch(chromeFile, root);
      const version = (await (await fetch(`http://127.0.0.1:${chrome.port}/json/version`)).json()) as { Browser: string };
      return new Rig(root, chromeFile, site, relay, version.Browser, counters);
    } catch (error) {
      site.stop(true);
      relay.stop(true);
      throw error;
    } finally {
      if (chrome !== undefined) stop(chrome);
      fs.rmSync(path.join(root, "chrome"), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }

  get siteUrl(): string {
    return `http://127.0.0.1:${this.site.port}`;
  }

  get relayRequests(): number {
    return this.counters.relay;
  }

  hostsFile(): string {
    const host = { id: "host-old1", name: "studio", relay: `ws://127.0.0.1:${this.relay.port}`, key: Buffer.alloc(32, 7).toString("base64url"), clientId: "cli-old1" };
    return JSON.stringify({ defaultHost: host.id, hosts: [host] });
  }

  async place(name: string, mode: Mode): Promise<Place> {
    const cwd = path.join(this.root, `${name}-${mode}-${Math.random().toString(36).slice(2, 6)}`);
    const home = path.join(cwd, "home");
    const data = path.join(cwd, "data");
    fs.mkdirSync(path.join(home, ".config", "ardia"), { recursive: true });
    fs.mkdirSync(data, { mode: 0o700 });
    fs.mkdirSync(path.join(cwd, "tmp"));
    if (mode === "host") fs.writeFileSync(path.join(home, ".config", "ardia", "remote-hosts.json"), this.hostsFile(), { mode: 0o600 });
    const app = name === "app" ? await olderArdia(path.join(data, "ArdiaControl.sock")) : undefined;
    const env = {
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      HOME: home,
      TMPDIR: path.join(cwd, "tmp"),
      LANG: "en_US.UTF-8",
      ARDIA_DATA_DIR: data,
      ARDIA_CLI_HOME: path.join(cwd, "cli"),
      ARDIA_TELEMETRY: "off",
      ...(mode === "host" ? { ARDIA_HOST: "studio" } : {}),
    };
    const own = WITHOUT_BROWSER.has(name) ? undefined : await launch(this.chromeFile, cwd);
    const done = async () => {
      if (own !== undefined) stop(own);
      if (app !== undefined) await new Promise((resolve) => app.close(resolve));
    };
    return { cwd, env, port: own?.port ?? 0, done };
  }

  run(program: string, argv: string[], place: Place, stdin?: string): Promise<Answer> {
    return new Promise((resolve, reject) => {
      const child = spawn(program, argv, { cwd: place.cwd, env: place.env, stdio: ["pipe", "pipe", "pipe"] });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      const started = performance.now();
      const timer = setTimeout(() => child.kill("SIGKILL"), CALL_LIMIT_MS);
      child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
      child.on("error", reject);
      child.stdin.on("error", () => {});
      child.stdin.end(stdin ?? "");
      child.on("close", (exit) => {
        clearTimeout(timer);
        const took = performance.now() - started;
        if (took > SLOW_MS) process.stderr.write(`slow (${Math.round(took)} ms): ardia ${argv.join(" ").slice(0, 200)}\n`);
        resolve({ exit, out: this.normal(Buffer.concat(out).toString("utf8"), place), err: this.normal(Buffer.concat(err).toString("utf8"), place) });
      });
    });
  }

  normal(text: string, { cwd, port }: Place): string {
    return text
      .replaceAll(`/private${cwd}`, "<folder>")
      .replaceAll(cwd, "<folder>")
      .replaceAll(`127.0.0.1:${this.site.port}`, "127.0.0.1:<port>")
      .replaceAll(`127.0.0.1%3A${this.site.port}`, "127.0.0.1%3A<port>")
      .replaceAll(`127.0.0.1:${port}`, "127.0.0.1:<browser>")
      .replace(/\b[0-9A-F]{32}\b/gu, "<id>")
      .replace(/nonce=(\\?"?)[0-9a-f]+/gu, "nonce=$1<nonce>")
      .replace(/"(monotonicTime|timestamp|wallTime|ts)":[0-9.]+/gu, '"$1":<time>')
      .replace(/\b20\d\d-\d\d-\d\d(?:T[0-9:.]+Z| [0-9:]+ UTC)/gu, "<time>")
      .replace(/\b\d+(?:\.\d+)? ms\b/gu, "<time> ms");
  }

  argvOf(call: Call, session: string, mode: Mode, port: number): string[] {
    const json = mode === "json" ? ["--json"] : [];
    return call.top === true ? [...call.argv, ...json] : ["browse", "--port", String(port), "--session", session, ...json, ...call.argv];
  }

  async all(program: string, modes: readonly Mode[]): Promise<Record<string, Partial<Record<Mode, Answer>>>> {
    const found: Record<string, Partial<Record<Mode, Answer>>> = {};
    const work = groups(this.siteUrl).flatMap((group) => modes.map((mode) => ({ group, mode })));
    const worker = async () => {
      for (let next = work.shift(); next !== undefined; next = work.shift()) {
        const { group, mode } = next;
        const place = await this.place(group.name, mode);
        const session = `old-${group.name}`;
        try {
          for (const call of group.calls) (found[call.id] ??= {})[mode] = await this.run(program, this.argvOf(call, session, mode, place.port), place, call.stdin);
        } finally {
          if (group.name !== "app") await this.run(program, ["browse", "--port", String(place.port), "--session", session, "close"], place).catch(() => undefined);
          await place.done();
        }
      }
    };
    await Promise.all(Array.from({ length: GROUPS_AT_ONCE }, worker));
    return found;
  }

  close(): void {
    this.site.stop(true);
    this.relay.stop(true);
    fs.rmSync(this.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
