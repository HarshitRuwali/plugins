import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { parseConfig } from "../src/browse/daemon/config.ts";
import { DAEMON_PRODUCERS_PER_LANE, Daemon } from "../src/browse/daemon/server.ts";
import { closeFd } from "../src/browse/paths.ts";
import { dumps } from "../src/json.ts";
import { config, lockHolder, PROGRAM, quietWatchdog, raw, scratch, until } from "./m3/daemon-helpers.ts";

setDefaultTimeout(60_000);
const PROGRAMS = [PROGRAM, path.join(path.dirname(PROGRAM), "ardia-core")].filter((file) => fs.existsSync(file));
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

class Browser {
  readonly asked: string[] = [];
  quitsOn = "";
  silentOn = "";
  port = 0;
  private runs = 0;
  private server: ReturnType<typeof Bun.serve> | null = null;

  launch(): void {
    this.runs += 1;
    const run = this.runs;
    const target = { targetId: `PAGE${run}`, type: "page", url: `https://example.com/run-${run}`, title: `Run ${run}`, attached: false };
    this.server = Bun.serve({
      port: this.port,
      hostname: "127.0.0.1",
      fetch: (request, server) => {
        if (server.upgrade(request, { data: undefined })) return undefined;
        return Response.json({ Browser: "Fake/1", webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/devtools/browser/run-${run}` });
      },
      websocket: {
        message: (socket, text) => {
          const { id, method, sessionId } = JSON.parse(String(text)) as { id: number; method: string; sessionId?: string };
          this.asked.push(`${run} ${method}`);
          if (method === this.quitsOn) {
            this.quit();
            return;
          }
          if (method === this.silentOn) return;
          const result = method === "Target.getTargets" ? { targetInfos: [target] } : method === "Target.attachToTarget" ? { sessionId: "S" } : {};
          socket.send(JSON.stringify({ id, result, ...(sessionId === undefined ? {} : { sessionId }) }));
        },
      },
    });
    this.port = this.server.port as number;
  }

  quit(): void {
    void this.server?.stop(true);
    this.server = null;
  }

  count(method: string): number {
    return this.asked.filter((line) => line.endsWith(` ${method}`)).length;
  }
}

function setUp(program: string): { browser: Browser; browse: string; env: Record<string, string>; ardia: (...argv: string[]) => Promise<{ exit: number; said: string }> } {
  const found = scratch();
  cleanups.push(() => found.done());
  const browser = new Browser();
  browser.launch();
  cleanups.push(() => browser.quit());
  const env = { PATH: "/usr/bin:/bin", HOME: found.root, TMPDIR: found.root, LANG: "en_US.UTF-8", ARDIA_DATA_DIR: found.data, ARDIA_CLI_HOME: path.join(found.root, "cli"), ARDIA_TELEMETRY: "off" };
  const ardia = async (...argv: string[]) => {
    const child = Bun.spawn([program, "browse", "--port", String(browser.port), "--session", "relaunch", ...argv], { cwd: found.root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { exit, said: out + err };
  };
  cleanups.push(async () => {
    await ardia("close");
  });
  return { browser, browse: found.browse, env, ardia };
}

const OPEN = { argv: ["open", "https://example.com"], options: { json: true }, cwd: "/", env: {}, stdin: null };

function daemonInTest(): { daemon: Daemon; root: string } {
  const found = scratch();
  cleanups.push(() => found.done());
  const daemon = quietWatchdog(new Daemon(parseConfig(dumps(config(found.data, "ending"), "spaced"))));
  cleanups.push(() => {
    closeFd(daemon.lockFd as number);
    closeFd(daemon.dirFd);
  });
  return { daemon, root: found.root };
}

async function askedWithEverySlotTaken(lost: boolean): Promise<{ daemon: Daemon; answer: Promise<Record<string, unknown> | null> }> {
  const { daemon, root } = daemonInTest();
  daemon.producing.other = DAEMON_PRODUCERS_PER_LANE;
  daemon.state.lost = lost;
  const file = path.join(root, "d.sock");
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    void daemon.handle(socket);
  });
  await new Promise<void>((resolve) => server.listen(file, resolve));
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const answer = raw(file, `${JSON.stringify({ ...OPEN, thin_req_id: "asked" })}\n`, { timeoutMs: 3000 }).then(({ text }) => (text === "" ? null : (JSON.parse(text) as Record<string, unknown>)));
  return { daemon, answer };
}

test("a command that waited while Ardia quit is told so, even if the daemon already ends", async () => {
  const { daemon } = daemonInTest();
  expect(await daemon.lock.acquire()).toBe(true);
  const waiting = daemon.execute(OPEN);
  await Bun.sleep(50);
  daemon.state.lost = true;
  daemon.stopping = true;
  daemon.lock.release();
  const [exit, out] = await waiting;
  expect([exit, JSON.parse(out).code]).toEqual([2, "connection_lost"]);
});

test("a command that comes after Ardia quit is sent on at once, even if every slot is taken", async () => {
  const { daemon, answer } = await askedWithEverySlotTaken(true);
  expect(await answer).toMatchObject({ exit: 2, code: "connection_lost", not_started: true });
  expect(daemon.producing.other).toBe(DAEMON_PRODUCERS_PER_LANE);
});

test("a command that waited for a slot while Ardia quit is told so and isn't sent on", async () => {
  const { daemon, answer } = await askedWithEverySlotTaken(false);
  const { outstandingThinIds } = daemon as unknown as { outstandingThinIds: Set<string> };
  expect(await until(() => outstandingThinIds.has("asked"), 2000, 5)).toBe(true);
  daemon.state.lost = true;
  daemon.stopping = true;
  (daemon as unknown as { leaveDaemonProducer(lane: "other"): void }).leaveDaemonProducer("other");
  const told = await answer;
  expect(told).toMatchObject({ exit: 2, code: "connection_lost" });
  expect(told?.["not_started"]).toBeUndefined();
});

for (const program of PROGRAMS) {
  const name = path.basename(program);

  for (let round = 1; round <= 3; round += 1) {
    test(`${name}: a command right after a relaunch runs in the new Ardia (${round})`, async () => {
      const { browser, ardia } = setUp(program);
      const before = await ardia("tab", "list");
      expect(before).toMatchObject({ exit: 0, said: expect.stringContaining("run-1") });
      browser.quit();
      browser.launch();
      await Bun.sleep(100 * round);
      const after = await ardia("tab", "list");
      expect(after).toMatchObject({ exit: 0, said: expect.stringContaining("run-2") });
    });
  }

  test(`${name}: a command that Ardia's quit cut off isn't run again`, async () => {
    const { browser, ardia } = setUp(program);
    expect((await ardia("tab", "list")).exit).toBe(0);
    browser.quitsOn = "Target.createTarget";
    const cut = await ardia("open", "https://example.com/new");
    browser.quitsOn = "";
    browser.launch();
    expect(cut.exit).toBe(2);
    expect(cut.said).toContain("Ardia closed the connection");
    expect(cut.said).toContain("is unknown, so it wasn't retried");
    await Bun.sleep(300);
    expect(browser.count("Target.createTarget")).toBe(1);
  });

  test(`${name}: commands that were waiting when Ardia quit aren't run in the new one, however many wait`, async () => {
    const { browser, browse, ardia } = setUp(program);
    expect((await ardia("tab", "list")).exit).toBe(0);
    const daemon = path.join(browse, fs.readdirSync(browse).find((file) => file.endsWith(".sock")) as string);
    const tell = async (request: Record<string, unknown>) => JSON.parse((await raw(daemon, `${JSON.stringify(request)}\n`)).text) as Record<string, unknown>;
    const open = (url: string) => tell({ argv: ["open", url], options: {}, cwd: "/", env: {}, stdin: null });
    browser.silentOn = "Target.createTarget";
    const running = open("https://example.com/first");
    const deadline = performance.now() + 10_000;
    while (browser.count("Target.createTarget") === 0 && performance.now() < deadline) await Bun.sleep(20);
    const waiting = Array.from({ length: 12 }, (_, at) => open(`https://example.com/${at}`));
    expect(await tell({ thin_check_recorded: "arrived" })).toEqual({ recorded: false });
    browser.silentOn = "";
    browser.quit();
    browser.launch();
    for (const answer of await Promise.all([running, ...waiting])) {
      expect(answer).toMatchObject({ exit: 2, code: "connection_lost" });
      expect(answer["not_started"]).toBeUndefined();
    }
    expect(browser.count("Target.createTarget")).toBe(1);
  });

  test(`${name}: a command waits for a daemon that is still ending`, async () => {
    const { browser, browse, env, ardia } = setUp(program);
    expect((await ardia("tab", "list")).exit).toBe(0);
    const socket = fs.readdirSync(browse).find((file) => file.endsWith(".sock")) as string;
    expect((await ardia("close")).exit).toBe(0);
    const ending = await lockHolder(path.join(browse, socket.replace(/sock$/u, "lock")));
    let child: Bun.Subprocess<"pipe", "pipe", "pipe"> | null = null;
    try {
      const ready = path.join(browse, "..", "ready");
      child = Bun.spawn(["/bin/sh", "-c", 'exec "$0" "$@" 3>"$READY"', program, "browse", "--port", String(browser.port), "--session", "relaunch", "batch"], {
        env: { ...env, READY: ready, ARDIA_TEST_STDIN_READY_FD: "3" },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      const said = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(await until(() => fs.existsSync(ready) && fs.readFileSync(ready, "utf8") === "r", 20_000)).toBe(true);
      child.stdin.write("tab list\n");
      await child.stdin.end();
      await Bun.sleep(1000);
      expect(child.exitCode).toBeNull();
      ending.release();
      expect((await said).join("")).toContain("run-1");
      expect(await child.exited).toBe(0);
    } finally {
      ending.release();
      await ending.exited;
      child?.kill();
      await child?.exited;
    }
  });
}
