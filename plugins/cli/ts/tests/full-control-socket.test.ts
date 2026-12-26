import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import "./libc-loaded.ts";
import { offscreenRefusal } from "../src/browse/commands/settings.ts";
import { Unreachable } from "../src/browse/daemon-errors.ts";
import { Cancelled, withSignal } from "../src/browse/cdp/cancel.ts";
import { connectFailure, ControlRefused, controlCall, NotConnected, resetControlPool, SocketFull } from "../src/browse/state/apptabs.ts";

const FULL_LINE = '{"id":null,"error":{"code":"refused","message":"Too many programs are connected to Ardia or waiting to be let in. Try again in a minute."}}\n';
const servers: (() => Promise<void>)[] = [];

async function fullUntil(freeAfterMs: number): Promise<{ file: string; asked: string[]; refused: () => number; open: () => number }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-full-"));
  const file = path.join(dir, "ArdiaControl.sock");
  const freeAt = performance.now() + freeAfterMs;
  const asked: string[] = [];
  let refused = 0;
  const open = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    if (performance.now() < freeAt) {
      refused += 1;
      socket.end(FULL_LINE);
      return;
    }
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const message = JSON.parse(buffer.slice(0, at)) as { id: number; method: string; params?: { stuck?: boolean } };
        buffer = buffer.slice(at + 1);
        if (message.method !== "hello") asked.push(message.method);
        if (message.params?.stuck) continue;
        socket.write(`${JSON.stringify({ id: message.id, result: message.method === "hello" ? { app: "Ardia", version: "0.7.0", protocol: 4 } : { ok: true } })}\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(file, resolve));
  servers.push(async () => {
    for (const socket of open) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { file, asked, refused: () => refused, open: () => open.size };
}

afterEach(async () => {
  resetControlPool();
  for (const close of servers.splice(0)) await close();
});

describe("a control socket with no free connection", () => {
  test("a call waits for a connection to free up and is sent once", async () => {
    const app = await fullUntil(350);
    expect(await controlCall(app.file, null, "offscreen", { tab: "tab-1" }, 5)).toEqual({ ok: true });
    expect(app.refused()).toBeGreaterThan(1);
    expect(app.asked).toEqual(["offscreen"]);
  });

  test("a call gives up after two seconds and says why", async () => {
    const app = await fullUntil(60_000);
    const started = performance.now();
    const error = await controlCall(app.file, null, "offscreen", { tab: "tab-1" }, 10).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(SocketFull);
    expect((error as Error).message).toContain("Too many programs are connected");
    expect(performance.now() - started).toBeLessThan(3000);
    expect(app.asked).toEqual([]);
  });

  test("cleanup that opted out of cancellation still waits for a connection", async () => {
    const app = await fullUntil(350);
    const stopped = new AbortController();
    stopped.abort();
    expect(await withSignal(stopped.signal, () => controlCall(app.file, null, "close_tab", { tab: "tab-1" }, 5, null))).toEqual({ ok: true });
    expect(app.asked).toEqual(["close_tab"]);
  });

  test("cancelling a call ends its wait for a connection", async () => {
    const app = await fullUntil(60_000);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 250);
    const started = performance.now();
    const error = await controlCall(app.file, null, "offscreen", { tab: "tab-1" }, 10, stop.signal).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Cancelled);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("a short call never waits past its own timeout", async () => {
    const app = await fullUntil(60_000);
    const started = performance.now();
    await controlCall(app.file, null, "windows", null, 0.3).catch(() => {});
    expect(performance.now() - started).toBeLessThan(900);
  });

  test("Linux and macOS report the same refusal as a reset, broken or missing connection", () => {
    const reset = Object.assign(new Error("connect ECONNRESET /tmp/ArdiaControl.sock"), { code: "ECONNRESET" });
    expect(connectFailure(reset)).toBeInstanceOf(SocketFull);
    for (const code of ["EPIPE", "ENOTCONN"]) expect(connectFailure(Object.assign(new Error(`write ${code}`), { code }))).toBeInstanceOf(SocketFull);
    const gone = connectFailure(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
    expect(gone).toBeInstanceOf(NotConnected);
    expect(gone).not.toBeInstanceOf(SocketFull);
  });
});

describe("a connection that fails after it opened", () => {
  const failing = async (code: string, greet: boolean) => {
    const app = await fullUntil(0);
    const realConnect = net.connect;
    let opened = 0;
    net.connect = ((file: string) => {
      const socket = realConnect(file);
      opened += 1;
      if (opened === 1) {
        const fail = () => socket.emit("error", Object.assign(new Error(`write ${code}`), { code }));
        if (greet) socket.once("data", () => setTimeout(fail, 0));
        else socket.once("connect", fail);
      }
      return socket;
    }) as typeof net.connect;
    try {
      const answer = await controlCall(app.file, null, "offscreen", { tab: "tab-1", stuck: greet }, 3).catch((error: unknown) => error);
      return { answer, opened, asked: app.asked };
    } finally {
      net.connect = realConnect;
    }
  };

  test("before Ardia said hello, the call is tried again and sent once", async () => {
    for (const code of ["EPIPE", "ECONNRESET", "ENOTCONN"]) {
      const { answer, opened, asked } = await failing(code, false);
      expect(answer).toEqual({ ok: true });
      expect(opened).toBe(2);
      expect(asked).toEqual(["offscreen"]);
    }
  });

  test("after Ardia said hello, the call is never sent twice", async () => {
    for (const code of ["EPIPE", "ENOTCONN"]) {
      const { answer, opened } = await failing(code, true);
      expect(answer).toBeInstanceOf(ControlRefused);
      expect(answer).not.toBeInstanceOf(NotConnected);
      expect(opened).toBe(1);
    }
  });
});

describe("why set viewport couldn't take a tab off-screen", () => {
  test("a full socket is never blamed on the tab", () => {
    const refusal = offscreenRefusal(new SocketFull()) as Unreachable;
    expect(refusal).toBeInstanceOf(Unreachable);
    expect(refusal.code).toBe("unreachable");
    expect(refusal.message).toContain("Too many programs are connected");
    expect(refusal.message).not.toContain("never been shown");
  });

  test("Ardia's own answer about the tab still says which tab is needed", () => {
    const refusal = offscreenRefusal(new ControlRefused("refused", "That tab has been shown in a window, so it can't go off-screen.")) as Unreachable;
    expect(refusal.code).toBe("viewport_needs_hidden_tab");
    expect(refusal.message).toContain("has been shown in a window");
  });
});
