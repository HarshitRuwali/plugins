import { describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { cleanMetrics as cleanBrowseMetrics } from "../src/browse/answer.ts";
import { cmdConsole } from "../src/browse/capture/console.ts";
import { cmdNetwork } from "../src/browse/capture/network.ts";
import { captureOf, rememberShotBytes, shotBytesOf } from "../src/browse/capture/store.ts";
import { cmdScreenshot } from "../src/browse/media/commands.ts";
import { encodePng } from "../src/browse/media/png.ts";
import { closedMenu, mouseClickBatch, mouseStroke } from "../src/browse/act/pointer.ts";
import { Ctx } from "../src/browse/commands/ctx.ts";
import { SOCKET_FILE } from "../src/browse/daemon/announce.ts";
import { ConnectionLost as LinkLost } from "../src/browse/cdp/link.ts";
import { BrowseError, ConnectionLost, OutcomeUnknown, PageBusy } from "../src/browse/daemon-errors.ts";
import { Input, installInput } from "../src/browse/input/input.ts";
import { PAGE_DRAWS } from "../src/browse/js/index.ts";
import { answerFields, begin } from "../src/browse/metrics.ts";
import { Page } from "../src/browse/state/page.ts";
import { State } from "../src/browse/state/state.ts";
import { canUseNativeClickBatch, nativeKey, nativeMouseClick, nativeMouseClickBatch, nativeScreenshot, nativeText, nativeWheel, tabCapabilities } from "../src/browse/state/tabtools.ts";

installInput();

type SocketCall = { method: string; params: Record<string, unknown> };
type SocketHandler = (method: string, params: Record<string, unknown>) => { result?: unknown; error?: { code: string; message: string } };

async function startControlSocket(handler: SocketHandler): Promise<{ dir: string; socketPath: string; calls: SocketCall[]; close: () => Promise<void> }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-tt-"));
  const socketPath = path.join(dir, SOCKET_FILE);
  const calls: SocketCall[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((conn) => {
    sockets.add(conn);
    conn.on("close", () => sockets.delete(conn));
    conn.on("error", () => {});
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const msg = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
        if (msg.method === "hello") {
          conn.write(`${JSON.stringify({ id: msg.id, result: { app: "Ardia", version: "0.2.50", protocol: 4, minClientProtocol: 4 } })}\n`);
          continue;
        }
        calls.push({ method: msg.method, params: msg.params ?? {} });
        const reply = handler(msg.method, msg.params ?? {});
        conn.write(`${JSON.stringify({ id: msg.id, ...reply })}\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    dir,
    socketPath,
    calls,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeFakePage(dir: string | null, opts: { hidden?: boolean } = {}) {
  const state = new State({ session: "tt", key: "", browseFd: null, noAutoDialog: false, pinTab: false, dataDir: dir }, () => Promise.reject(new Error("unused")));
  if (dir !== null) {
    state.endpoint = { ws: "ws://127.0.0.1:9222/devtools/browser/1", source: "--port 9222", explicit: true, active: null, instance: "127.0.0.1:9222/devtools/browser/1" };
    state.appTabs.set("T1", "tab-1");
    state.targetInfos.set("T1", { targetId: "T1", type: "page", url: "https://example.test/", title: "Example" });
  }
  const page = new Page(state, "T1");
  page.sessionId = "S1";
  page.url = "https://example.test/";
  page.mainFrame = "F1";
  const cdpCalls: { method: string; params: unknown }[] = [];
  page.send = (async (method: string, params?: unknown) => {
    cdpCalls.push({ method, params });
    return {};
  }) as Page["send"];
  page.call = (async () => 1) as Page["call"];
  page.hidden = async () => opts.hidden === true;
  state.page = async () => page;
  state.pages.set("T1", page);
  state.current = "T1";
  state.hadTab = true;
  return { state, page, cdpCalls };
}

describe("tabs.diagnostics CLI integration", () => {
  test("console and network requests page through more:true, preserve durationMs/cached, stay cleared after runtimeOn, and pass daemon telemetry allowlist", async () => {
    const sock = await startControlSocket((method, params) => {
      if (method === "methods") return { result: [{ name: "tabs.diagnostics" }, { name: "tabs.input" }] };
      if (method === "tabs.diagnostics") {
        const since = typeof params["since"] === "number" ? params["since"] : 0;
        const kind = params["kind"];
        if (kind === "console") {
          if (since <= 1) {
            return {
              result: {
                tab: "tab-1",
                nextSeq: 2,
                console: [{ seq: 1, time: 1000, level: "log", kind: "console", message: "booted", source: "app.js", line: 10, frame: "F1" }],
                network: [],
                dropped: 1,
                more: true,
              },
            };
          }
          if (since === 2) {
            return {
              result: {
                tab: "tab-1",
                nextSeq: 5,
                console: [{ seq: 2, time: 1001, level: "error", kind: "exception", message: "TypeError: boom", source: "app.js", line: 42, frame: "F1" }],
                network: [],
                dropped: 0,
                more: false,
              },
            };
          }
          return { result: { tab: "tab-1", nextSeq: 5, console: [], network: [], dropped: 0, more: false } };
        }
        const networkRows = [
          { seq: 3, time: 1002, method: "GET", url: "https://example.test/api/items", status: 200, type: "fetch", frame: "F1", durationMs: 14, failed: false, cached: true },
          { seq: 4, time: 1003, method: "POST", url: "https://example.test/api/save", status: 500, type: "fetch", frame: "F1", durationMs: 22, failed: true },
        ].filter((row) => row.seq >= since);
        return { result: { tab: "tab-1", nextSeq: 5, console: [], network: networkRows, dropped: 0, more: false } };
      }
      return { error: { code: "unknown_method", message: "unknown" } };
    });
    try {
      const { state, page, cdpCalls } = makeFakePage(sock.dir);
      const ctx = new Ctx(state, {}, process.cwd(), {}, null, "console");
      let usedFlag: unknown;
      const con = await begin({ argv: ["console"] }, async (m) => {
        const r = await cmdConsole(ctx, []);
        usedFlag = m.values.get("tab_diagnostics_used");
        return r;
      });
      expect(usedFlag).toBe(true);
      expect(con.text).toBe("(1 older tab diagnostic entries dropped)\n[log] booted\n[error] TypeError: boom");
      expect(page.runtimeOn).toBe(false);
      expect(cdpCalls).toHaveLength(0);

      expect((await cmdConsole(ctx, ["--clear"])).text).toBe("✓ Console cleared");
      page.runtimeOn = true;
      page.console.add({ type: "log", text: "replayed-by-runtime" });
      expect((await cmdConsole(ctx, [])).text).toBe("(no console messages)");

      const net = await cmdNetwork(ctx, ["requests", "--status", "200"]);
      expect(net.text).toBe("[diag-3] GET https://example.test/api/items (fetch) 200");
      expect((net.data as { requests: Record<string, unknown>[] }).requests[0]).toMatchObject({ durationMs: 14, cached: true });
      expect(page.networkOn).toBe(false);
      expect(cdpCalls).toHaveLength(0);

      await expect(cmdNetwork(ctx, ["request", "diag-4"])).rejects.toThrow("network requests --reload");

      expect((await cmdNetwork(ctx, ["requests", "--clear"])).text).toBe("✓ Request log cleared");
      expect((await cmdNetwork(ctx, ["requests"])).text).toBe("(no requests)");

      const cleaned = cleanBrowseMetrics(new Map<string, boolean>([["tab_diagnostics_used", true], ["tab_input_used", true]]));
      expect(cleaned.get("tab_diagnostics_used")).toBe(true);
      expect(cleaned.get("tab_input_used")).toBe(true);
    } finally {
      await sock.close();
    }
  });
});

describe("tabs.input CLI integration", () => {
  test("stateless clicks, wheel, unmodified keys, and text route natively while down/up, chords, allowNative=false, and OOPIFs stay on CDP", async () => {
    const sock = await startControlSocket((method, params) => {
      if (method === "methods") return { result: [{ name: "tabs.diagnostics" }, { name: "tabs.input" }] };
      if (method === "tabs.input") {
        if (params["action"] === "text") return { result: { tab: "tab-1", action: "text", acked: false, sent: true } };
        return { result: { tab: "tab-1", action: params["action"], acked: true } };
      }
      return { error: { code: "unknown_method", message: "unknown" } };
    });
    try {
      const { page, cdpCalls } = makeFakePage(sock.dir, { hidden: true });
      expect(await page.takesInput()).toBe(false);
      await expect(page.requireVisible()).rejects.toMatchObject({ code: "tab_hidden" });

      const input = page.input as Input;
      let inputFlag: unknown;
      await begin({ argv: ["click"] }, async (m) => {
        await input.pointer.click(120, 80, "left", 1, false);
        inputFlag = m.values.get("tab_input_used");
      });
      expect(inputFlag).toBe(true);
      expect(cdpCalls).toHaveLength(0);

      expect(await nativeMouseClick(page, 120, 80, "left", 2)).toBe(true);
      expect(await nativeWheel(page, 120, 80, 0, 240)).toBe(true);
      expect(await nativeText(page, "hello world")).toBe(true);
      expect(await nativeText(page, "bad\0text")).toBe(false);
      expect(await nativeKey(page, "ContextMenu")).toBe(false);

      await input.pressCombo("Enter", false);
      expect(cdpCalls).toHaveLength(0);

      await input.keyboard().typeText("a", false, false);
      expect(cdpCalls.some((c) => c.method === "Input.dispatchKeyEvent")).toBe(true);

      const beforeChord = cdpCalls.length;
      await input.pressCombo("Shift+a", false);
      expect(cdpCalls.length).toBeGreaterThan(beforeChord);

      const beforeHold = cdpCalls.length;
      await input.pointer.down("left");
      await input.pointer.move(150, 90, false);
      await input.releaseHeld();
      expect(cdpCalls.length).toBeGreaterThan(beforeHold);

      page.frameSessions.set("F_OOPIF", "S_OOPIF");
      expect(await nativeMouseClick(page, 120, 80, "left", 1)).toBe(false);
      expect(await nativeWheel(page, 120, 80, 0, 100)).toBe(false);
      page.frameSessions.clear();

      const actions = sock.calls.filter((c) => c.method === "tabs.input").map((c) => c.params["action"]);
      expect(actions).toEqual(["click", "dblclick", "wheel", "text", "key"]);
    } finally {
      await sock.close();
    }
  });

  test("an unacknowledged click on a page that draws no frames keeps its code and names the reason", async () => {
    const sock = await startControlSocket((method) => {
      if (method === "methods") return { result: [{ name: "tabs.input" }] };
      return { result: { tab: "tab-1", action: "click", acked: false } };
    });
    try {
      const { page, cdpCalls } = makeFakePage(sock.dir);
      for (const [answer, data] of [["drawing", null], ["stopped", { reason: "no_frames" }]] as const) {
        page.call = (async (fn: string) => (fn === PAGE_DRAWS ? answer : 1)) as Page["call"];
        const error = (await nativeMouseClick(page, 10, 10, "left").catch((caught: unknown) => caught)) as BrowseError;
        expect(error).toBeInstanceOf(OutcomeUnknown);
        expect(error.code).toBe("outcome_unknown");
        expect(error.message).toStartWith("Ardia sent the click, but the renderer didn't acknowledge it in time");
        expect(error.message.includes("isn't drawing frames")).toBe(answer === "stopped");
        expect(error.data).toEqual(data);
      }
      for (const lost of [new ConnectionLost(), new LinkLost()]) {
        page.call = (async (fn: string) => {
          if (fn === PAGE_DRAWS) throw lost;
          return 1;
        }) as Page["call"];
        const error = (await nativeMouseClick(page, 10, 10, "left").catch((caught: unknown) => caught)) as BrowseError;
        expect(error.code).toBe("outcome_unknown");
        expect(error.data).toBeNull();
      }
      expect(cdpCalls).toHaveLength(0);
    } finally {
      await sock.close();
    }
  });

  test("unacknowledged or ambiguous native failures throw OutcomeUnknown and never replay over CDP", async () => {
    let mode = "unacked";
    const sock = await startControlSocket((method) => {
      if (method === "methods") return { result: [{ name: "tabs.input" }] };
      if (method === "tabs.input") {
        if (mode === "ambiguous_busy") return { error: { code: "failed", message: "Renderer became busy before acknowledging input" } };
        if (mode === "ambiguous_engine") return { error: { code: "failed", message: "Post-dispatch failure: engine can't do that for ack" } };
        return { result: { tab: "tab-1", action: "click", acked: false } };
      }
      return { error: { code: "unknown_method", message: "unknown" } };
    });
    try {
      const { page, cdpCalls } = makeFakePage(sock.dir);
      const input = page.input as Input;
      await expect(input.pointer.click(50, 50, "left", 1, false)).rejects.toBeInstanceOf(OutcomeUnknown);
      await expect(closedMenu(page, "menu")).rejects.toBeInstanceOf(OutcomeUnknown);
      mode = "ambiguous_busy";
      await expect(input.pointer.click(50, 50, "left", 1, false)).rejects.toBeInstanceOf(OutcomeUnknown);
      mode = "ambiguous_engine";
      await expect(input.pointer.click(50, 50, "left", 1, false)).rejects.toBeInstanceOf(OutcomeUnknown);
      expect((await tabCapabilities(page.state)).input).toBe(true);
      expect(cdpCalls).toHaveLength(0);
    } finally {
      await sock.close();
    }
  });

  test("console --clear does not resurface pre-clear messages on transient diagnostics fallback or recovery", async () => {
    let failDiag = false;
    const preClearTime = Date.now() - 500;
    const sock = await startControlSocket((method) => {
      if (method === "methods") return { result: [{ name: "tabs.diagnostics" }] };
      if (method === "tabs.diagnostics") {
        if (failDiag) return { error: { code: "failed", message: "transient diagnostics timeout" } };
        return {
          result: {
            tab: "tab-1",
            nextSeq: 3,
            console: [{ seq: 2, time: preClearTime, level: "log", kind: "console", message: "old-diag-entry", source: "app.js", line: 1, frame: "F1" }],
            network: [],
            dropped: 0,
            more: false,
          },
        };
      }
      return { error: { code: "unknown_method", message: "unknown" } };
    });
    try {
      const { state, page } = makeFakePage(sock.dir);
      const ctx = new Ctx(state, {}, process.cwd(), {}, null, "console");
      const beforeClear = Date.now() - 500;
      page.console.add({ type: "log", text: "pre-clear-buffered", timestamp: beforeClear });
      expect((await cmdConsole(ctx, ["--clear"])).text).toBe("✓ Console cleared");
      expect(page.console.items).toHaveLength(0);

      failDiag = true;
      page.enableRuntime = async () => {
        page.runtimeOn = true;
        page.console.add({ type: "log", text: "replayed-old", timestamp: beforeClear });
        page.console.add({ type: "log", text: "fresh-after-clear", timestamp: Date.now() + 100 });
      };
      const fallback = await cmdConsole(ctx, []);
      expect(fallback.text).toBe("[log] fresh-after-clear");

      const oldDiagTime = Date.now() - 1000;
      expect((await cmdConsole(ctx, ["--clear"])).text).toBe("✓ Console cleared");
      failDiag = false;
      const recovered = await cmdConsole(ctx, []);
      expect(recovered.text).toBe("(no console messages)");
      expect(oldDiagTime).toBeLessThan(Date.now());
    } finally {
      await sock.close();
    }
  });

  test("mouse drag stays on CDP and network requests --type xhr falls back to CDP", async () => {
    const sock = await startControlSocket((method) => {
      if (method === "methods") return { result: [{ name: "tabs.diagnostics" }, { name: "tabs.input" }] };
      if (method === "tabs.diagnostics") {
        return {
          result: {
            tab: "tab-1",
            nextSeq: 2,
            console: [],
            network: [{ seq: 1, time: Date.now(), method: "GET", url: "https://example.test/api/xhr", status: 200, type: "fetch", frame: "F1", failed: false }],
            dropped: 0,
            more: false,
          },
        };
      }
      if (method === "tabs.input") return { result: { tab: "tab-1", action: "move", acked: true } };
      return { error: { code: "unknown_method", message: "unknown" } };
    });
    try {
      const { state, page, cdpCalls } = makeFakePage(sock.dir);
      const input = page.input as Input;
      await input.pointer.drag(10, 10, 80, 80, false);
      expect(sock.calls.filter((c) => c.method === "tabs.input")).toHaveLength(0);
      expect(cdpCalls.some((c) => c.method === "Input.dispatchMouseEvent")).toBe(true);

      const ctx = new Ctx(state, {}, process.cwd(), {}, null, "network");
      const xhrRes = await cmdNetwork(ctx, ["requests", "--type", "xhr"]);
      expect(page.networkOn).toBe(true);
      expect((xhrRes.data as Record<string, unknown>)["source"]).toBeUndefined();
    } finally {
      await sock.close();
    }
  });

  test("page_changed propagates document_changed including in closedMenu, exact pre-dispatch refusals fall back, and non-unit or unreadable scale stays on CDP", async () => {
    let mode = "page_changed";
    const sock = await startControlSocket((method) => {
      if (method === "methods") return { result: [{ name: "tabs.input" }] };
      if (method === "tabs.input") {
        if (mode === "page_changed") return { error: { code: "failed", message: "The tab's page or focused frame changed after prime, so nothing was sent." } };
        if (mode === "not_painting") return { error: { code: "failed", message: "The tab's page stopped drawing after prime, so nothing was sent; try again." } };
        return { result: { tab: "tab-1", action: "click", acked: true } };
      }
      return { error: { code: "unknown_method", message: "unknown" } };
    });
    try {
      const { page } = makeFakePage(sock.dir);
      for (const run of [() => nativeMouseClick(page, 20, 20, "left", 1), () => closedMenu(page, "menu")]) {
        try {
          await run();
          throw new Error("expected document_changed");
        } catch (error) {
          expect(error).toBeInstanceOf(BrowseError);
          expect((error as BrowseError).code).toBe("document_changed");
        }
      }
      mode = "not_painting";
      expect(await nativeMouseClick(page, 20, 20, "left", 1)).toBe(false);

      mode = "ok";
      page.call = (async () => 1.0005) as Page["call"];
      expect(await nativeMouseClick(page, 20, 20, "left", 1)).toBe(false);
      page.call = (async () => null) as Page["call"];
      expect(await nativeMouseClick(page, 20, 20, "left", 1)).toBe(false);
      page.call = (async () => 1) as Page["call"];
      page.sessionId = null;
      expect(await nativeMouseClick(page, 20, 20, "left", 1)).toBe(false);
      page.sessionId = "S1";
      expect(await nativeMouseClick(page, 20, 20, "left", 1)).toBe(true);
    } finally {
      await sock.close();
    }
  });

  test("capped console --clear retains progress and throws until finished", async () => {
    let pageCalls = 0;
    const sock = await startControlSocket((method, params) => {
      if (method === "methods") return { result: [{ name: "tabs.diagnostics" }] };
      if (method === "tabs.diagnostics") {
        pageCalls += 1;
        const since = typeof params["since"] === "number" ? params["since"] : 0;
        const nextSeq = since + 1;
        return { result: { tab: "tab-1", nextSeq, console: [], network: [], dropped: 0, more: pageCalls < 12 } };
      }
      return { error: { code: "unknown_method", message: "unknown" } };
    });
    try {
      const { state } = makeFakePage(sock.dir);
      const ctx = new Ctx(state, {}, process.cwd(), {}, null, "console");
      await expect(cmdConsole(ctx, ["--clear"])).rejects.toThrow("console --clear");
      const second = await cmdConsole(ctx, ["--clear"]);
      expect(second.text).toBe("✓ Console cleared");
      expect(pageCalls).toBe(12);
    } finally {
      await sock.close();
    }
  });

  test("transient socket absence is not permanently cached, and engine-missing disables cleanly", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-tt-late-"));
    try {
      const { state, page } = makeFakePage(dir);
      expect(await tabCapabilities(state)).toEqual({ diagnostics: false, input: false, screenshot: false });

      const socketPath = path.join(dir, SOCKET_FILE);
      let inputCalls = 0;
      const sockets = new Set<net.Socket>();
      const server = net.createServer((conn) => {
        sockets.add(conn);
        conn.on("close", () => sockets.delete(conn));
        conn.on("error", () => {});
        let buf = "";
        conn.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
            const msg = JSON.parse(buf.slice(0, nl)) as { id: number; method: string };
            buf = buf.slice(nl + 1);
            if (msg.method === "hello") {
              conn.write(`${JSON.stringify({ id: msg.id, result: { app: "Ardia", version: "0.2.50", protocol: 4, minClientProtocol: 4 } })}\n`);
            } else if (msg.method === "methods") {
              conn.write(`${JSON.stringify({ id: msg.id, result: [{ name: "tabs.input" }] })}\n`);
            } else if (msg.method === "tabs.input") {
              inputCalls += 1;
              conn.write(`${JSON.stringify({ id: msg.id, error: { code: "failed", message: "This Ardia's engine can't do that yet; update Ardia." } })}\n`);
            }
          }
        });
      });
      await new Promise<void>((resolve) => server.listen(socketPath, resolve));
      try {
        expect((await tabCapabilities(state)).input).toBe(true);
        expect(await nativeMouseClick(page, 10, 10, "left", 1)).toBe(false);
        expect((await tabCapabilities(state)).input).toBe(false);
        expect(await nativeMouseClick(page, 10, 10, "left", 1)).toBe(false);
        expect(inputCalls).toBe(1);
      } finally {
        for (const socket of sockets) socket.destroy();
        sockets.clear();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);
const TINY_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYzLjI0LjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAABgcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAABAAEDASIAAhEAAxEA/9oADAMBAAIRAxEAPwCLAE1/f//Z",
  "base64",
);
const TINY_WEBP = Buffer.from("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=", "base64");

describe("tabs.screenshot CLI integration", () => {
  const TINY_PNG = Buffer.from(encodePng({ width: 1, height: 1, pixels: new Uint8Array([255, 0, 0, 255]) }));

  test("plain viewport PNG uses tabs.screenshot, skips re-encoding on matching bitmapHash, and passes telemetry allowlist", async () => {
    const hashA = "a".repeat(64);
    let shotCount = 0;
    const sock = await startControlSocket((method, params) => {
      if (method === "methods") return { result: [{ name: "tabs.screenshot" }] };
      if (method === "tabs.screenshot") {
        shotCount += 1;
        if (params["ifHashMatches"] === hashA) {
          return { result: { tab: "tab-1", unchanged: true, bitmapHash: hashA, width: 1, height: 1 } };
        }
        return { result: { tab: "tab-1", data: TINY_PNG.toString("base64"), format: "png", bitmapHash: hashA, width: 1, height: 1 } };
      }
      return { error: { code: "unknown_method", message: "unknown" } };
    });
    const outDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-shot-")));
    try {
      const { state, cdpCalls } = makeFakePage(sock.dir);
      const out1 = path.join(outDir, "one.png");
      const out2 = path.join(outDir, "two.png");
      let recorded: Record<string, unknown> = {};
      const r1 = await begin({ argv: ["screenshot"] }, async (m) => {
        const res = await cmdScreenshot(new Ctx(state, {}, outDir, {}, null, "screenshot"), [out1]);
        recorded = Object.fromEntries(cleanBrowseMetrics(answerFields(m)["metrics"] as never) ?? []);
        return res;
      });
      expect(r1.text).toContain("one.png");
      expect(fs.readFileSync(out1).equals(TINY_PNG)).toBe(true);
      expect(cdpCalls.filter((call) => call.method === "Page.captureScreenshot")).toHaveLength(0);
      expect(recorded["tab_screenshot_used"]).toBe(true);

      const r2 = await cmdScreenshot(new Ctx(state, {}, outDir, {}, null, "screenshot"), [out2, "--if-changed"]);
      expect((r2.data as { unchanged?: boolean }).unchanged).toBe(true);
      expect(fs.existsSync(out2)).toBe(false);
      expect(shotCount).toBe(2);
      expect(sock.calls.filter((call) => call.method === "tabs.screenshot")[1]?.params["ifHashMatches"]).toBe(hashA);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
      await sock.close();
    }
  });

  test("jpeg uses native tabs.screenshot with quality and ifHashMatches while webp and quality 0 stay on CDP", async () => {
    const hashA = "c".repeat(64);
    const tinyJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x02, 0x00, 0x03, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9]);
    let corrupt = false;
    const sock = await startControlSocket((method, params) => {
      if (method === "methods") return { result: [{ name: "tabs.screenshot" }] };
      if (method === "tabs.screenshot") {
        if (corrupt) return { result: { tab: "tab-1", data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64"), format: "jpeg", bitmapHash: hashA, width: 3, height: 2 } };
        if (params["ifHashMatches"] === hashA) return { result: { tab: "tab-1", unchanged: true, format: "jpeg", bitmapHash: hashA, width: 3, height: 2 } };
        return { result: { tab: "tab-1", data: tinyJpeg.toString("base64"), format: "jpeg", bitmapHash: hashA, width: 3, height: 2 } };
      }
      return { error: { code: "unknown_method", message: "unknown" } };
    });
    const outDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-shot-fmt-")));
    try {
      const { state, page, cdpCalls } = makeFakePage(sock.dir);
      const fakeWebp = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x0c, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
      const cdpJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
      page.send = (async (method: string, params?: unknown) => {
        cdpCalls.push({ method, params });
        if (method === "Page.captureScreenshot") {
          const fmt = (params as Record<string, unknown>)?.["format"];
          return { data: (fmt === "webp" ? fakeWebp : cdpJpeg).toString("base64") };
        }
        return {};
      }) as Page["send"];

      const webpOut = path.join(outDir, "shot.webp");
      await cmdScreenshot(new Ctx(state, {}, outDir, {}, null, "screenshot"), [webpOut]);
      expect(shotBytesOf(state, webpOut)?.mimeType).toBe("image/webp");
      expect(sock.calls.filter((call) => call.method === "tabs.screenshot")).toHaveLength(0);

      const jpg1 = path.join(outDir, "shot1.jpg");
      await cmdScreenshot(new Ctx(state, { screenshot_quality: 50 }, outDir, {}, null, "screenshot"), [jpg1]);
      expect(shotBytesOf(state, jpg1)?.mimeType).toBe("image/jpeg");
      expect(fs.readFileSync(jpg1).equals(tinyJpeg)).toBe(true);
      const nativeCalls1 = sock.calls.filter((call) => call.method === "tabs.screenshot");
      expect(nativeCalls1).toHaveLength(1);
      expect(nativeCalls1[0]?.params).toEqual({ tab: "tab-1", format: "jpeg", quality: 50 });

      const jpg2 = path.join(outDir, "shot2.jpg");
      const unchangedRes = await cmdScreenshot(new Ctx(state, { screenshot_quality: 50 }, outDir, {}, null, "screenshot"), [jpg2, "--if-changed"]);
      expect((unchangedRes.data as { unchanged?: boolean }).unchanged).toBe(true);
      expect(fs.existsSync(jpg2)).toBe(false);
      expect(sock.calls.filter((call) => call.method === "tabs.screenshot")[1]?.params["ifHashMatches"]).toBe(hashA);

      const jpgDiffQuality = path.join(outDir, "shot3.jpg");
      await cmdScreenshot(new Ctx(state, { screenshot_quality: 90 }, outDir, {}, null, "screenshot"), [jpgDiffQuality, "--if-changed"]);
      expect(sock.calls.filter((call) => call.method === "tabs.screenshot")[2]?.params["ifHashMatches"]).toBeUndefined();
      expect(sock.calls.filter((call) => call.method === "tabs.screenshot")[2]?.params["quality"]).toBe(90);

      const beforeCdp = cdpCalls.filter((call) => call.method === "Page.captureScreenshot").length;
      const beforeNative = sock.calls.filter((call) => call.method === "tabs.screenshot").length;
      await cmdScreenshot(new Ctx(state, { screenshot_quality: "0" }, outDir, {}, null, "screenshot"), [path.join(outDir, "q0.jpg")]);
      expect(sock.calls.filter((call) => call.method === "tabs.screenshot")).toHaveLength(beforeNative);
      expect(cdpCalls.filter((call) => call.method === "Page.captureScreenshot")).toHaveLength(beforeCdp + 1);

      corrupt = true;
      const fallbackOut = path.join(outDir, "fallback.jpg");
      await cmdScreenshot(new Ctx(state, {}, outDir, {}, null, "screenshot"), [fallbackOut]);
      expect(fs.readFileSync(fallbackOut).equals(cdpJpeg)).toBe(true);
      expect(cdpCalls.filter((call) => call.method === "Page.captureScreenshot")).toHaveLength(beforeCdp + 2);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
      await sock.close();
    }
  });

  test("falls back to CDP on invalid replies, device emulation, and compares decoded pixels at threshold 0", async () => {
    const hashA = "a".repeat(64);
    const hashB = "b".repeat(64);
    const altSamePixels = Buffer.concat([
      TINY_PNG.subarray(0, 33),
      Buffer.from([0, 0, 0, 0, 0x74, 0x45, 0x58, 0x74, 0x3b, 0x26, 0xaa, 0x57]),
      TINY_PNG.subarray(33),
    ]);
    let mode: "ok" | "bad_unchanged" | "no_dims" | "wrong_format" | "bad_magic" | "refused" = "ok";
    const sock = await startControlSocket((method) => {
      if (method === "methods") return { result: [{ name: "tabs.screenshot" }] };
      if (method === "tabs.screenshot") {
        if (mode === "ok") return { result: { tab: "tab-1", data: TINY_PNG.toString("base64"), format: "png", bitmapHash: hashA, width: 1, height: 1 } };
        if (mode === "bad_unchanged") return { result: { tab: "tab-1", unchanged: true, bitmapHash: hashB, width: 1, height: 1 } };
        if (mode === "no_dims") return { result: { tab: "tab-1", unchanged: true, bitmapHash: hashA } };
        if (mode === "wrong_format") return { result: { tab: "tab-1", data: TINY_PNG.toString("base64"), format: "jpeg", bitmapHash: hashA, width: 1, height: 1 } };
        if (mode === "bad_magic") return { result: { tab: "tab-1", data: Buffer.from("not-a-png").toString("base64"), format: "png", bitmapHash: hashA, width: 1, height: 1 } };
        return { error: { code: "failed", message: "compositor busy" } };
      }
      return { error: { code: "unknown_method", message: "unknown" } };
    });
    const outDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-shot-fb-")));
    try {
      const { state, page, cdpCalls } = makeFakePage(sock.dir);
      let cdpPng = altSamePixels;
      page.send = (async (method: string, params?: unknown) => {
        cdpCalls.push({ method, params });
        if (method === "Page.captureScreenshot") return { data: cdpPng.toString("base64") };
        return {};
      }) as Page["send"];

      page.overrides.set("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
      await cmdScreenshot(new Ctx(state, {}, outDir, {}, null, "screenshot"), [path.join(outDir, "emu.png")]);
      expect(cdpCalls.filter((call) => call.method === "Page.captureScreenshot")).toHaveLength(1);
      expect(sock.calls.filter((call) => call.method === "tabs.screenshot")).toHaveLength(0);
      page.overrides.delete("Emulation.setDeviceMetricsOverride");

      mode = "ok";
      await cmdScreenshot(new Ctx(state, {}, outDir, {}, null, "screenshot"), [path.join(outDir, "base.png")]);
      mode = "refused";
      const sameAtZero = await cmdScreenshot(new Ctx(state, {}, outDir, {}, null, "screenshot"), [path.join(outDir, "zero.png"), "--if-changed", "--threshold", "0"]);
      expect((sameAtZero.data as { unchanged?: boolean }).unchanged).toBe(true);
      expect(fs.existsSync(path.join(outDir, "zero.png"))).toBe(false);

      cdpPng = Buffer.from(encodePng({ width: 2, height: 1, pixels: new Uint8Array([0, 255, 0, 255, 0, 0, 255, 255]) }));
      for (const badMode of ["bad_unchanged", "no_dims", "wrong_format", "bad_magic"] as const) {
        mode = "ok";
        await cmdScreenshot(new Ctx(state, {}, outDir, {}, null, "screenshot"), [path.join(outDir, `seed-${badMode}.png`)]);
        mode = badMode;
        const beforeCdp = cdpCalls.filter((call) => call.method === "Page.captureScreenshot").length;
        const outPath = path.join(outDir, `${badMode}.png`);
        await cmdScreenshot(new Ctx(state, {}, outDir, {}, null, "screenshot"), [outPath, "--if-changed"]);
        expect(cdpCalls.filter((call) => call.method === "Page.captureScreenshot").length).toBe(beforeCdp + 1);
        expect(fs.readFileSync(outPath).equals(cdpPng)).toBe(true);
      }
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
      await sock.close();
    }
  });

  test("skips native capture on static view after engine oversized refusal and cleans up on resize, navigation, and forgetTarget", async () => {
    const hashA = "a".repeat(64);
    let mode: "oversized" | "clip_too_large" | "ok" = "clip_too_large";
    const sock = await startControlSocket((method) => {
      if (method === "methods") return { result: [{ name: "tabs.screenshot" }] };
      if (method === "tabs.screenshot") {
        if (mode === "oversized") return { error: { code: "failed", message: "the screenshot is too big to send; ask for jpeg, a lower quality, a clip or a smaller scale" } };
        if (mode === "clip_too_large") return { error: { code: "bad_request", message: "the clip is too large" } };
        return { result: { tab: "tab-1", data: TINY_PNG.toString("base64"), format: "png", bitmapHash: hashA, width: 1, height: 1 } };
      }
      return { error: { code: "unknown_method", message: "unknown" } };
    });
    const outDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-shot-ov-")));
    try {
      const { state, page, cdpCalls } = makeFakePage(sock.dir);
      const cdpPng = Buffer.from(encodePng({ width: 1, height: 1, pixels: new Uint8Array([0, 255, 0, 255]) }));
      page.send = (async (method: string, params?: unknown) => {
        cdpCalls.push({ method, params });
        if (method === "Page.captureScreenshot") return { data: cdpPng.toString("base64") };
        return {};
      }) as Page["send"];

      await cmdScreenshot(new Ctx(state, {}, outDir, {}, null, "screenshot"), [path.join(outDir, "clip.png")]);
      expect(captureOf(state).oversizedNativeViews.size).toBe(0);

      mode = "oversized";
      const beforeOv = sock.calls.filter((call) => call.method === "tabs.screenshot").length;
      await cmdScreenshot(new Ctx(state, {}, outDir, {}, null, "screenshot"), [path.join(outDir, "ov1.png")]);
      expect(captureOf(state).oversizedNativeViews.size).toBe(1);
      await cmdScreenshot(new Ctx(state, {}, outDir, {}, null, "screenshot"), [path.join(outDir, "ov2.png")]);
      expect(sock.calls.filter((call) => call.method === "tabs.screenshot")).toHaveLength(beforeOv + 1);

      mode = "ok";
      page.resizes += 1;
      await cmdScreenshot(new Ctx(state, {}, outDir, {}, null, "screenshot"), [path.join(outDir, "resized.png")]);
      expect(sock.calls.filter((call) => call.method === "tabs.screenshot")).toHaveLength(beforeOv + 2);
      expect(captureOf(state).lastShots.size).toBe(1);
      expect(captureOf(state).lastShotHashes.size).toBe(1);

      state.forgetTarget(page.targetId);
      expect(captureOf(state).oversizedNativeViews.size).toBe(0);
      expect(captureOf(state).lastShots.size).toBe(0);
      expect(captureOf(state).lastShotHashes.size).toBe(0);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
      await sock.close();
    }
  });

  test("a surface Ardia couldn't copy ends the screenshot without asking Chromium to capture the same surface", async () => {
    const sock = await startControlSocket((method) => {
      if (method === "methods") return { result: [{ name: "tabs.screenshot" }] };
      if (method === "tabs.screenshot") return { error: { code: "failed", message: "the page's surface couldn't be copied (timeout)" } };
      return { error: { code: "unknown_method", message: "unknown" } };
    });
    const outDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-shot-noframe-")));
    try {
      const { state, page, cdpCalls } = makeFakePage(sock.dir);
      page.send = (async (method: string, params?: unknown) => {
        cdpCalls.push({ method, params });
        if (method === "Page.captureScreenshot") throw new PageBusy(method, 60, "the page's own scripts are keeping its tab busy");
        return {};
      }) as Page["send"];
      const out = path.join(outDir, "none.png");
      const failure = (await cmdScreenshot(new Ctx(state, {}, outDir, {}, null, "screenshot"), [out]).catch((error: unknown) => error)) as BrowseError;
      expect(failure).toBeInstanceOf(BrowseError);
      expect(failure.code).toBe("no_frame");
      expect(failure.text).toContain("the page's surface couldn't be copied (timeout)");
      expect(failure.text).toContain("ardia browse tab t1 --show");
      expect(cdpCalls.filter((call) => call.method === "Page.captureScreenshot")).toHaveLength(0);
      expect(fs.existsSync(out)).toBe(false);
      expect(sock.calls.filter((call) => call.method === "tabs.screenshot")).toHaveLength(1);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
      await sock.close();
    }
  });
});

describe("tabs.act clickBatch native fast path and fallback caching", () => {
  test("routes mouseClickBatch and mouseStroke through tabs.act when supported, updates mouse position, and caches refusal on older builds", async () => {
    const okSock = await startControlSocket((method, params) => {
      if (method === "methods") return { result: [{ name: "tabs.input" }, { name: "tabs.act" }] };
      if (method === "tabs.act" && params["action"] === "clickBatch") {
        return { result: { tab: "tab-1", ok: true, count: (params["points"] as unknown[]).length } };
      }
      return { error: { code: "unknown_method", message: "unknown" } };
    });
    try {
      const { page, cdpCalls } = makeFakePage(okSock.dir, { hidden: true });
      let inputFlag: unknown;
      await begin({ argv: ["mouse"] }, async (m) => {
        await mouseClickBatch(page, [[10, 20], [30, 40]], { button: "left", count: 1, delayMs: 5 });
        inputFlag = m.values.get("tab_input_used");
      });
      expect(inputFlag).toBe(true);
      expect(cdpCalls).toHaveLength(0);
      expect((page.input as Input).pointer.position).toEqual([30, 40]);

      await mouseStroke(page, [[5, 6], [7, 8], [9, 10]], { button: "left", delayMs: 0 });
      expect(cdpCalls).toHaveLength(0);
      expect((page.input as Input).pointer.position).toEqual([9, 10]);

      const actCalls = okSock.calls.filter((c) => c.method === "tabs.act");
      expect(actCalls).toHaveLength(2);
      expect(actCalls[0]?.params).toEqual({
        tab: "tab-1",
        action: "clickBatch",
        points: [[10, 20], [30, 40]],
        mode: "click",
        button: "left",
        clickCount: 1,
        delayMs: 5,
        settle: false,
        observePage: false,
      });
      expect(actCalls[1]?.params).toEqual({
        tab: "tab-1",
        action: "clickBatch",
        points: [[5, 6], [7, 8], [9, 10]],
        mode: "stroke",
        button: "left",
        clickCount: 1,
        delayMs: 0,
        settle: false,
        observePage: false,
      });

      page.call = (async () => 1.5) as Page["call"];
      expect(await nativeMouseClickBatch(page, [[1, 2]], { mode: "click", button: "left", clickCount: 1, delayMs: 0 })).toBe(false);
    } finally {
      await okSock.close();
    }

    const oldSock = await startControlSocket((method) => {
      if (method === "methods") return { result: [{ name: "tabs.input" }, { name: "tabs.act" }] };
      if (method === "tabs.act") return { error: { code: "bad_request", message: "unknown action: clickBatch" } };
      return { error: { code: "unknown_method", message: "unknown" } };
    });
    try {
      const { page, cdpCalls } = makeFakePage(oldSock.dir, { hidden: false });
      await mouseClickBatch(page, [[10, 20], [30, 40]], { button: "left", count: 1, delayMs: 0 });
      expect(oldSock.calls.filter((c) => c.method === "tabs.act")).toHaveLength(1);
      expect(cdpCalls.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params && (c.params as Record<string, unknown>)["type"] === "mousePressed")).toHaveLength(2);

      await mouseStroke(page, [[50, 60], [70, 80]], { button: "left", delayMs: 0 });
      expect(oldSock.calls.filter((c) => c.method === "tabs.act")).toHaveLength(1);
      expect((page.input as Input).pointer.position).toEqual([70, 80]);
    } finally {
      await oldSock.close();
    }
  });

  test("clickBatch capability checks require tabs.act, parameter bad_request does not poison state, and reply ok/inputDelivered/concurrent refusals behave safely", async () => {
    const inputOnlySock = await startControlSocket((method) => {
      if (method === "methods") return { result: [{ name: "tabs.input" }] };
      return { error: { code: "unknown_method", message: "unknown" } };
    });
    try {
      const { page } = makeFakePage(inputOnlySock.dir, { hidden: false });
      expect(await canUseNativeClickBatch(page)).toBe(false);
    } finally {
      await inputOnlySock.close();
    }

    let mode: "param_err" | "pre_dispatch_false" | "busy_running" | "post_dispatch_fail" | "ok" = "param_err";
    const actSock = await startControlSocket((method) => {
      if (method === "methods") return { result: [{ name: "tabs.input" }, { name: "tabs.act" }] };
      if (method === "tabs.act") {
        if (mode === "param_err") return { error: { code: "bad_request", message: "delayMs must be an integer" } };
        if (mode === "pre_dispatch_false") return { result: { tab: "tab-1", ok: false, inputDelivered: false, details: { reason: "tab not ready" } } };
        if (mode === "busy_running") return { error: { code: "failed", message: "another tabs.act is already running on this tab" } };
        if (mode === "post_dispatch_fail") return { result: { tab: "tab-1", ok: false, inputDelivered: true, details: { reason: "target closed", completed: 1 } } };
        return { result: { tab: "tab-1", ok: true, count: 2 } };
      }
      return { error: { code: "unknown_method", message: "unknown" } };
    });
    try {
      const { page, cdpCalls } = makeFakePage(actSock.dir, { hidden: false });
      expect(await nativeMouseClickBatch(page, [[10, 20]], { mode: "click", button: "left", clickCount: 1, delayMs: 0 })).toBe(false);

      mode = "ok";
      expect(await nativeMouseClickBatch(page, [[10, 20], [30, 40]], { mode: "click", button: "left", clickCount: 1, delayMs: 0 })).toBe(true);
      expect(actSock.calls.filter((c) => c.method === "tabs.act")).toHaveLength(2);

      mode = "pre_dispatch_false";
      expect(await nativeMouseClickBatch(page, [[10, 20]], { mode: "click", button: "left", clickCount: 1, delayMs: 0 })).toBe(false);

      mode = "busy_running";
      expect(await nativeMouseClickBatch(page, [[10, 20]], { mode: "click", button: "left", clickCount: 1, delayMs: 0 })).toBe(false);

      mode = "post_dispatch_fail";
      await expect(nativeMouseClickBatch(page, [[10, 20], [30, 40]], { mode: "click", button: "left", clickCount: 1, delayMs: 0 })).rejects.toThrow(/target closed.*1 of 2/);
      expect(cdpCalls).toHaveLength(0);
    } finally {
      await actSock.close();
    }
  });
});
