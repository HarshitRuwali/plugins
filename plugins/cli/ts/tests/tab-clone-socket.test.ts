import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import "./libc-loaded.ts";
import { dispatch } from "../src/browse/commands/all.ts";
import { Ctx } from "../src/browse/commands/ctx.ts";
import { BrowseError } from "../src/browse/daemon-errors.ts";
import { State } from "../src/browse/state/state.ts";
import { FakeBrowser } from "./m3/core-helpers.ts";

const SOURCE = "T-SOURCE";
const COPY = "T-COPY";
const dirs: string[] = [];
const servers: net.Server[] = [];

afterAll(() => {
  for (const server of servers) server.close();
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

type Call = { method: string; params: Record<string, unknown> | undefined };

async function controlServer(handler: (method: string, params: Record<string, unknown> | undefined) => unknown): Promise<{ dir: string; calls: Call[] }> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-clone-ctrl-")));
  dirs.push(dir);
  const calls: Call[] = [];
  const server = net.createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const message = JSON.parse(buffer.slice(0, at)) as { id: number; method: string; params?: Record<string, unknown> };
        buffer = buffer.slice(at + 1);
        calls.push({ method: message.method, params: message.params });
        const result = message.method === "hello" ? { app: "Ardia", version: "0.2.53", protocol: 4 } : handler(message.method, message.params);
        socket.write(`${JSON.stringify({ id: message.id, result })}\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(path.join(dir, "ArdiaControl.sock"), resolve));
  servers.push(server);
  return { dir, calls };
}

function stateWith(browser: FakeBrowser, dataDir: string): State {
  const endpoint = { ws: "ws://fake", source: "ARDIA_PORT=9222", explicit: true, active: null, instance: "inst" };
  const state = new State(
    { session: "s-clone", key: "k1", owner: "k1", browseFd: null, dataDir, dataRoot: null, noAutoDialog: true, pinTab: false },
    async () => endpoint,
  );
  state.browser = browser as unknown as State["browser"];
  state.endpoint = endpoint;
  state.instance = "inst";
  state.current = SOURCE;
  state.hadTab = true;
  state.targetInfos.set(SOURCE, { targetId: SOURCE, type: "page", url: "https://mail.test/", title: "Mail" });
  return state;
}

function browserWith(targets: string[]): FakeBrowser {
  return new FakeBrowser((method) => {
    if (method === "Target.getTargets") return { targetInfos: targets.map((targetId) => ({ targetId, type: "page", url: "https://mail.test/", title: "Mail" })) };
    if (method === "Target.closeTarget") return { success: true };
    return undefined;
  });
}

const CLONED = { tabId: "tab-2", windowId: "w-1", url: "https://mail.test/", title: "Mail", background: true, sourceTabId: "tab-1", preserved: true, session: "cli-k1", untilDisconnect: false };

async function run(state: State, argv: string[]) {
  return dispatch(new Ctx(state, { no_changes: true }, "/", {}, null, "tab"), "tab", argv);
}

test("a paired copy becomes the session's own tab, so tab close and cleanup treat it as opened here", async () => {
  const { dir, calls } = await controlServer((method) => {
    if (method === "tabs.clone") return CLONED;
    if (method === "windows") return [{ id: "w-1", tabs: [{ id: "tab-1", targetId: SOURCE }, { id: "tab-2", targetId: COPY }] }];
    return {};
  });
  const state = stateWith(browserWith([SOURCE, COPY]), dir);
  const result = await run(state, ["clone"]);
  expect(calls.find((call) => call.method === "tabs.clone")?.params).toEqual({ background: true, preserveState: true, session: "cli-k1" });
  expect(state.current).toBe(COPY);
  expect(state.opened.has(COPY)).toBe(true);
  expect(state.created.has(COPY)).toBe(true);
  expect(state.opened.has(SOURCE)).toBe(false);
  expect((result.data as Record<string, unknown>)["targetId"]).toBe(COPY);
  const closed = await run(state, ["close"]);
  expect((closed.data as Record<string, unknown>)["targetId"]).toBe(COPY);
  const borrowed = await run(state, ["close", SOURCE]).then(
    () => null,
    (thrown: unknown) => thrown,
  );
  expect((borrowed as BrowseError).code).toBe("borrowed_tab");
});

test("a copy this session can't reach is closed and reported as a failure, leaving the session where it was", async () => {
  const { dir, calls } = await controlServer((method) => {
    if (method === "tabs.clone") return CLONED;
    if (method === "windows") return [{ id: "w-1", tabs: [{ id: "tab-1", targetId: SOURCE }] }];
    if (method === "tabs.closeClone") return { tab: "tab-2", closed: true };
    return {};
  });
  const state = stateWith(browserWith([SOURCE]), dir);
  const error = await run(state, ["clone"]).then(
    () => null,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(BrowseError);
  expect((error as BrowseError).code).toBe("tab_clone_unpaired");
  expect((error as BrowseError).text).toContain("so the copy was closed");
  expect(calls.find((call) => call.method === "tabs.closeClone")?.params).toEqual({ tab: "tab-2", session: "cli-k1" });
  expect(state.current).toBe(SOURCE);
  expect(state.opened.size).toBe(0);
}, 15_000);
