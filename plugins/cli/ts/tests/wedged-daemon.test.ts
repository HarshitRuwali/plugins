import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { parseConfig } from "../src/browse/daemon/config.ts";
import { Daemon } from "../src/browse/daemon/server.ts";
import { controlFilePath, DEVTOOLS_ENDPOINT_METHOD, EndpointError, fromControl } from "../src/browse/endpoint.ts";
import { closeFd } from "../src/browse/paths.ts";
import { controlGrant, heldControlGrant, resetControlPool, SocketFull } from "../src/browse/state/apptabs.ts";
import { dumps } from "../src/json.ts";
import { config, quietWatchdog, scratch, until } from "./m3/daemon-helpers.ts";

setDefaultTimeout(120_000);
const SLOTS = 8;
const FULL = '{"id":null,"error":{"code":"refused","message":"Too many programs are connected to Ardia or waiting to be let in. Try again in a minute."}}\n';
const LIST = { argv: ["tab", "list"], options: { json: true }, cwd: "/", env: {}, stdin: null };
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  resetControlPool();
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

class Ardia {
  readonly open = new Set<net.Socket>();
  readonly sockets = new Set<net.Socket>();
  readonly granted = new Set<net.Socket>();
  readonly asked: string[] = [];
  readonly others: net.Socket[] = [];
  refused = 0;
  attempts = 0;
  refuses: (attempt: number) => boolean = () => false;
  breaks: "" | "hello" | "grant" = "";

  constructor(readonly socketFile: string) {}

  async start(root: string): Promise<void> {
    const target = { targetId: "PAGE", type: "page", url: "https://example.com/", title: "Example", attached: false };
    const devtools = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request, server) => (server.upgrade(request, { data: undefined }) ? undefined : new Response("", { status: 404 })),
      websocket: {
        message: (socket, text) => {
          const { id, method } = JSON.parse(String(text)) as { id: number; method: string };
          socket.send(JSON.stringify({ id, result: method === "Target.getTargets" ? { targetInfos: [target] } : {} }));
        },
      },
    });
    cleanups.push(() => void devtools.stop(true));
    const server = net.createServer((socket) => this.admit(socket, devtools.port as number));
    await new Promise<void>((resolve) => server.listen(this.socketFile, resolve));
    cleanups.push(async () => {
      for (const socket of [...this.others, ...this.sockets]) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const file = controlFilePath(root);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ port: devtools.port, browser: "/devtools/browser/abc-123", pid: process.pid, generation: 1 }), { mode: 0o600 });
  }

  private admit(socket: net.Socket, port: number): void {
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));
    socket.on("error", () => {});
    this.attempts += 1;
    if (this.open.size >= SLOTS || this.refuses(this.attempts)) {
      this.refused += 1;
      socket.end(FULL);
      return;
    }
    this.open.add(socket);
    socket.on("close", () => {
      this.open.delete(socket);
      this.granted.delete(socket);
    });
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const { id, method } = JSON.parse(buffer.slice(0, at)) as { id: number; method: string };
        buffer = buffer.slice(at + 1);
        this.asked.push(method);
        if (this.breaks === (method === "hello" ? "hello" : method === DEVTOOLS_ENDPOINT_METHOD ? "grant" : null)) {
          this.breaks = "";
          socket.destroy();
          return;
        }
        if (method === DEVTOOLS_ENDPOINT_METHOD) this.granted.add(socket);
        const result = method === "hello" ? { app: "Ardia", version: "0.2.53", protocol: 4 } : method === DEVTOOLS_ENDPOINT_METHOD ? { port, token: "a".repeat(43), generation: 1 } : [];
        socket.write(`${JSON.stringify({ id, result })}\n`);
      }
    });
  }

  async fill(count = SLOTS - this.open.size): Promise<void> {
    for (let at = 0; at < count; at += 1) this.others.push(net.connect(this.socketFile).on("error", () => {}));
    expect(await until(() => this.open.size === SLOTS, 2000, 5)).toBe(true);
  }
}

async function connectedOnce(): Promise<{ ardia: Ardia; daemon: Daemon; list: () => Promise<[number, string]> }> {
  const found = scratch();
  cleanups.push(() => found.done());
  const ardia = new Ardia(path.join(found.data, "ArdiaControl.sock"));
  await ardia.start(found.data);
  const daemon = quietWatchdog(new Daemon(parseConfig(dumps(config(found.data, "wedged", { port: null, data_dir: found.data }), "spaced"))));
  cleanups.push(async () => {
    await daemon.state.disconnect();
    closeFd(daemon.lockFd as number);
    closeFd(daemon.dirFd);
  });
  const list = async (): Promise<[number, string]> => {
    const [exit, out, err] = await daemon.execute({ ...LIST });
    return [exit, out + err];
  };
  expect(await list()).toEqual([0, expect.stringContaining("example.com")]);
  return { ardia, daemon, list };
}

type Happening = "other programs take every slot left" | "one other program leaves" | "Ardia drops the grant" | "hello breaks" | "the grant breaks";
const HAPPENINGS: readonly Happening[] = ["other programs take every slot left", "one other program leaves", "Ardia drops the grant", "hello breaks", "the grant breaks"];

async function happen(ardia: Ardia, what: Happening): Promise<void> {
  if (what === "other programs take every slot left") await ardia.fill();
  else if (what === "one other program leaves") {
    const before = ardia.open.size;
    const other = ardia.others.pop();
    other?.destroy();
    if (other !== undefined) await until(() => ardia.open.size < before, 2000, 1);
  } else if (what === "Ardia drops the grant") {
    for (const socket of ardia.granted) socket.destroy();
    await until(() => ardia.granted.size === 0, 2000, 1);
  } else ardia.breaks = what === "hello breaks" ? "hello" : "grant";
}

async function idle(daemon: Daemon): Promise<void> {
  daemon.connectedIdle = -1;
  await daemon.idleTick();
  expect(daemon.state.connected).toBe(false);
}

test("a session that went idle connects again although other programs fill the other slots", async () => {
  const { ardia, daemon, list } = await connectedOnce();
  expect(await until(() => ardia.open.size === 1, 3000, 5)).toBe(true);
  await ardia.fill();
  await idle(daemon);
  for (let command = 1; command <= 3; command += 1) expect(await list()).toEqual([0, expect.stringContaining("example.com")]);
});

test("a session that finds every slot taken waits for one", async () => {
  const { ardia, daemon, list } = await connectedOnce();
  await idle(daemon);
  resetControlPool();
  expect(await until(() => ardia.open.size === 0, 2000, 5)).toBe(true);
  await ardia.fill();
  const waiting = list();
  expect(await until(() => ardia.refused > 1, 2000, 5)).toBe(true);
  for (const other of ardia.others.splice(0, 2)) other.destroy();
  expect(await waiting).toEqual([0, expect.stringContaining("example.com")]);
});

test("a session whose slots stay taken says so, and the next command works once one is free", async () => {
  const { ardia, daemon, list } = await connectedOnce();
  await idle(daemon);
  resetControlPool();
  expect(await until(() => ardia.open.size === 0, 2000, 5)).toBe(true);
  await ardia.fill();
  const [exit, said] = await list();
  expect([exit, JSON.parse(said)]).toEqual([2, expect.objectContaining({ code: "unreachable", error: expect.stringMatching(/^Too many programs are connected to Ardia/u) })]);
  for (const other of ardia.others.splice(0)) other.destroy();
  expect(await until(() => ardia.open.size === 0, 2000, 5)).toBe(true);
  expect(await list()).toEqual([0, expect.stringContaining("example.com")]);
});

test("a connection that breaks while the session waits for a slot doesn't start the two seconds again", async () => {
  const found = scratch();
  cleanups.push(() => found.done());
  const file = path.join(found.data, "ArdiaControl.sock");
  const ardia = new Ardia(file);
  await ardia.start(found.data);
  const before = 10;
  ardia.breaks = "hello";
  ardia.refuses = (attempt) => attempt !== before + 1;
  const error = await controlGrant(file, null, DEVTOOLS_ENDPOINT_METHOD, null, 30, null).catch((thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(SocketFull);
  expect(ardia.refused).toBeLessThanOrEqual(2000 / 100 + 1);
});

test("a full socket leads to the file's token, but not once a connection broke while Ardia handled it", async () => {
  const found = scratch();
  cleanups.push(() => found.done());
  const ardia = new Ardia(path.join(found.data, "ArdiaControl.sock"));
  await ardia.start(found.data);
  const file = controlFilePath(found.data);
  const token = "f".repeat(43);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), token }), { mode: 0o600 });
  ardia.refuses = () => true;
  expect((await fromControl(file, null)).ws).toContain(`token=${token}`);
  for (const breaks of ["hello", "grant"] as const) {
    ardia.breaks = breaks;
    const next = ardia.attempts + 1;
    ardia.refuses = (attempt) => attempt !== next;
    const error = await fromControl(file, null).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(EndpointError);
    expect((error as Error).message).toMatch(/^Too many programs are connected to Ardia/u);
  }
});

for (const breaks of ["hello", "grant"] as const) {
  test(`a connection that breaks on ${breaks} while the session reconnects is opened again`, async () => {
    const { ardia, daemon, list } = await connectedOnce();
    await idle(daemon);
    ardia.asked.length = 0;
    ardia.breaks = breaks;
    expect(await list()).toEqual([0, expect.stringContaining("example.com")]);
    expect(ardia.breaks as string).toBe("");
    expect(ardia.asked.filter((method) => method === DEVTOOLS_ENDPOINT_METHOD).length).toBe(breaks === "grant" ? 2 : 1);
  });
}

test("whatever three things happen between commands, a session with a slot of its own always gets a new grant and holds one", async () => {
  const found = scratch();
  cleanups.push(() => found.done());
  const file = path.join(found.data, "ArdiaControl.sock");
  const ardia = new Ardia(file);
  await ardia.start(found.data);
  const ask = () => controlGrant(file, null, DEVTOOLS_ENDPOINT_METHOD, null, 5, null);
  const stuck: string[] = [];
  for (const first of HAPPENINGS) {
    for (const second of HAPPENINGS) {
      for (const third of HAPPENINGS) {
        const steps = [first, second, third];
        await ask();
        for (const step of steps) {
          await happen(ardia, step);
          if (step === "Ardia drops the grant" && ardia.open.size === SLOTS) await happen(ardia, "one other program leaves");
          const answer = await ask().catch((error: Error) => error);
          const held = await until(() => ardia.granted.size === 1, 1000, 1);
          if (answer instanceof Error || !held || !heldControlGrant(file, null, DEVTOOLS_ENDPOINT_METHOD)) stuck.push(`${steps.join(", ")}: ${String(answer)}`);
        }
        ardia.breaks = "";
        for (const other of ardia.others.splice(0)) other.destroy();
        await until(() => ardia.open.size === 1, 2000, 1);
      }
    }
  }
  expect(stuck).toEqual([]);
});
