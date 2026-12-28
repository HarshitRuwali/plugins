import { afterEach, expect, mock, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import "./libc-loaded.ts";
import * as libc from "../src/libc.ts";
import { cloneRefusal } from "../src/browse/commands/tabs.ts";
import { Unreachable as BrowseUnreachable } from "../src/browse/daemon-errors.ts";
import { type AppTabState, controlGrant, OtherInstance, openProfileTab, resetControlPool, SocketFull } from "../src/browse/state/apptabs.ts";
import { Connection, Stop } from "../src/connection.ts";
import { ControlFailure, NOT_REACHABLE, withSession } from "../src/control.ts";
import { FULL_RETRY_MS, FULL_WAIT_MS, SOCKET_FULL } from "../src/full-socket.ts";
import { connectStream, StreamConnection, Unreachable } from "../src/stream.ts";
import { scratch } from "./m3/daemon-helpers.ts";

setDefaultTimeout(30_000);
const FULL = '{"id":null,"error":{"code":"refused","message":"Too many programs are connected to Ardia or waiting to be let in. Try again in a minute."}}\n';
const MOST_TRIES = FULL_WAIT_MS / FULL_RETRY_MS + 1;
const quick = { noticeAfter: 30, limit: 5, say: () => {} };
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  resetControlPool();
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

type Ardia = { dir: string; file: string; asked: string[]; tries: () => number };

async function ardia(turnsAway: (attempt: number) => boolean): Promise<Ardia> {
  const found = scratch();
  const file = path.join(found.data, "ArdiaControl.sock");
  const asked: string[] = [];
  const sockets = new Set<net.Socket>();
  let tries = 0;
  const server = net.createServer((socket) => {
    tries += 1;
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    if (turnsAway(tries)) {
      socket.end(FULL);
      return;
    }
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const { id, method } = JSON.parse(buffer.slice(0, at)) as { id: number; method: string };
        buffer = buffer.slice(at + 1);
        asked.push(method);
        socket.write(`${JSON.stringify({ id, result: method === "hello" ? { app: "Ardia", version: "0.2.53", protocol: 4 } : [] })}\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(file, resolve));
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    found.done();
  });
  return { dir: found.data, file, asked, tries: () => tries };
}

function appState(dir: string): AppTabState {
  return {
    endpoint: { ws: "ws://fake", source: "--port 9222", explicit: true, active: null, instance: "inst" },
    caller: null,
    dataDir: dir,
    targetInfos: new Map(),
    appTabs: new Map(),
    appGenerations: new Map(),
  };
}

test("a direct command says Ardia is full, never that it isn't running", async () => {
  const app = await ardia(() => true);
  const error = await withSession(app.dir, async () => "ran", quick).catch((thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(ControlFailure);
  expect((error as ControlFailure).failure).toMatchObject({ kind: "unreachable", message: SOCKET_FULL, sent: false });
  expect(SOCKET_FULL).not.toContain(NOT_REACHABLE);
  expect(app.tries()).toBeGreaterThan(1);
  expect(app.tries()).toBeLessThanOrEqual(MOST_TRIES);
});

test("a direct command waits for a free connection and runs once", async () => {
  const app = await ardia((attempt) => attempt <= 3);
  let runs = 0;
  const answer = await withSession(
    app.dir,
    async (session) => {
      runs += 1;
      return session.call("windows", undefined);
    },
    quick,
  );
  expect([answer, runs, app.tries()]).toEqual([[], 1, 4]);
  expect(app.asked).toEqual(["hello", "windows"]);
});

test("a command that already ran is never run again, whatever it fails with", async () => {
  const app = await ardia(() => false);
  let runs = 0;
  const full = new ControlFailure({ kind: "unreachable", message: SOCKET_FULL, sent: false, full: true });
  const failing = withSession(
    app.dir,
    () => {
      runs += 1;
      return Promise.reject(full);
    },
    quick,
  );
  expect(await failing.catch((thrown: unknown) => thrown)).toBe(full);
  expect(runs).toBe(1);
});

test("the event stream waits too, and names the same reason", async () => {
  const busy = await ardia((attempt) => attempt <= 3);
  (await connectStream(busy.file, null, undefined, quick)).close();
  expect(busy.tries()).toBe(4);
  const full = await ardia(() => true);
  const error = await connectStream(full.file, null, undefined, quick).catch((thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(Unreachable);
  expect([(error as Unreachable).message, (error as Unreachable).sent]).toEqual([SOCKET_FULL, false]);
});

for (const code of ["ECONNRESET", "EPIPE", "ENOTCONN"]) {
  test(`${code} before Ardia's greeting means it is full, and after it a broken connection`, async () => {
    const app = await ardia(() => false);
    for (const greeted of [false, true]) {
      const broken = Object.assign(new Error(`write ${code}`), { code, errno: 1 });
      const open = async () => {
        const socket = net.connect(app.file);
        await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
        return socket;
      };
      const direct = await open();
      const connection = new Connection(direct, (direct as unknown as { _handle: { fd: number } })._handle.fd, () => false, () => {});
      const streamed = await open();
      const stream = new StreamConnection(streamed);
      if (greeted) {
        connection.greeted();
        stream.greeted();
      }
      const answers = Promise.all([connection.request("slow", undefined, 5).catch((thrown: unknown) => thrown), stream.call("slow").catch((thrown: unknown) => thrown)]);
      direct.emit("error", broken);
      streamed.emit("error", broken);
      const [one, two] = (await answers) as [Stop, Unreachable];
      if (greeted) {
        expect(one.kind).toBe("lost");
        expect(two.message).toStartWith(NOT_REACHABLE);
      } else {
        expect([one.kind, one.reason]).toEqual(["turned_away", SOCKET_FULL]);
        expect(two.message).toBe(SOCKET_FULL);
      }
    }
  });
}

test("opening a tab in a profile and cloning one say Ardia is full", async () => {
  const app = await ardia(() => true);
  const error = await openProfileTab(appState(app.dir), "Agents").catch((thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(BrowseUnreachable);
  expect([(error as BrowseUnreachable).text, (error as BrowseUnreachable).code]).toEqual([SOCKET_FULL, "unreachable"]);
  expect(cloneRefusal(new SocketFull())).toMatchObject({ text: SOCKET_FULL, code: "unreachable" });
});

test("a connection Ardia closed before it could be checked is a full socket, not another Ardia", async () => {
  const app = await ardia((attempt) => attempt > 3);
  const real = { ...libc };
  let looked = 0;
  const gone = () => {
    looked += 1;
    if (looked > 2) return process.pid;
    throw Object.assign(new Error("getsockopt ENOTCONN"), { code: "ENOTCONN" });
  };
  mock.module("../src/libc.ts", () => ({ ...real, peerPid: gone }));
  try {
    expect(await controlGrant(app.file, null, "windows", null, 5, null, process.pid)).toEqual([]);
    expect(looked).toBe(3);
    await expect(controlGrant(app.file, null, "windows", null, 5, null, 1)).rejects.toBeInstanceOf(OtherInstance);
  } finally {
    mock.module("../src/libc.ts", () => real);
  }
});
