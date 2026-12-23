import { afterAll, describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { splitGlobals } from "../src/browse/args.ts";
import { commandHelp } from "../src/browse/help.ts";
import { OVERVIEW } from "../src/browse/help-text.ts";
import { dispatch } from "../src/browse/commands/all.ts";
import { Ctx } from "../src/browse/commands/ctx.ts";
import { Cancelled, withSignal } from "../src/browse/cdp/cancel.ts";
import { appTabTarget, type AppTabState, closeAppTab, openProfileTab } from "../src/browse/state/apptabs.ts";
import { State } from "../src/browse/state/state.ts";
import { FakeBrowser } from "./m3/core-helpers.ts";

const servers: net.Server[] = [];
const dirs: string[] = [];

afterAll(() => {
  for (const server of servers) server.close();
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

async function startControlServer(handler: (method: string, params: Record<string, unknown> | undefined) => unknown): Promise<{ dir: string; socketPath: string }> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-ctrl-")));
  dirs.push(dir);
  const socketPath = path.join(dir, "ArdiaControl.sock");
  const server = net.createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (let at = buf.indexOf("\n"); at >= 0; at = buf.indexOf("\n")) {
        const line = buf.slice(0, at);
        buf = buf.slice(at + 1);
        const msg = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
        if (msg.method === "hello") {
          socket.write(`${JSON.stringify({ id: msg.id, result: { app: "Ardia", version: "0.2.50", protocol: 4 } })}\n`);
        } else {
          const result = handler(msg.method, msg.params);
          if (result && typeof result === "object" && "error" in result && !("ok" in result)) {
            socket.write(`${JSON.stringify({ id: msg.id, error: (result as { error: unknown }).error })}\n`);
          } else {
            socket.write(`${JSON.stringify({ id: msg.id, result })}\n`);
          }
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  servers.push(server);
  return { dir, socketPath };
}

function fakeAppState(dir: string, targets: Map<string, Record<string, unknown>>, onRefresh?: () => void): AppTabState {
  return {
    endpoint: { ws: "ws://fake", source: "ARDIA_PORT=9222", explicit: true, active: null, instance: "inst" },
    caller: { name: "test", app: null },
    dataDir: dir,
    targetInfos: targets,
    appTabs: new Map(),
    appGenerations: new Map(),
    async refreshTargets() {
      onRefresh?.();
    },
  };
}

describe("browse open --profile and tab new --profile", () => {
  test("splitGlobals allows --profile on open and tab and rejects it on unrelated commands", () => {
    expect(splitGlobals(["open", "https://example.com", "--profile", "work"]).rest).toEqual(["open", "https://example.com", "--profile", "work"]);
    expect(splitGlobals(["open", "--profile=work", "https://example.com"]).rest).toEqual(["open", "--profile=work", "https://example.com"]);
    expect(splitGlobals(["tab", "new", "https://example.com", "--profile", "work"]).rest).toEqual(["tab", "new", "https://example.com", "--profile", "work"]);
    expect(() => splitGlobals(["click", "@e1", "--profile", "work"])).toThrow("launch options have no effect");
  });

  test("open --profile and tab new --profile create a tab in that profile via the control socket and attach", async () => {
    const calls: { method: string; params: Record<string, unknown> | undefined }[] = [];
    let poll = 0;
    const { dir } = await startControlServer((method, params) => {
      calls.push({ method, params });
      if (method === "profiles.list") return [{ id: "p-personal", name: "Personal" }, { id: "p-work", name: "Work" }];
      if (method === "apply") {
        const ops = (params?.["ops"] as Record<string, unknown>[]) ?? [];
        const op = ops[0];
        if (op?.["op"] === "open") return { ok: true, results: [{ op: "open", tabs: ["tab-work-1"] }] };
        if (op?.["op"] === "tab.wake") return { ok: true, results: [{ op: "tab.wake", outcomes: { "tab-work-1": "loading" } }] };
        return { ok: true, results: [] };
      }
      if (method === "windows") {
        poll += 1;
        return [
          {
            id: "w-1",
            tabs: [
              { id: "tab-other", targetId: "T-OTHER", url: "https://personal.example/", title: "Personal", active: true },
              { id: "tab-work-1", targetId: poll >= 2 ? "T-WORK-1" : null, url: "about:blank", title: "", active: false, pageGeneration: 1 },
            ],
          },
        ];
      }
      if (method === "workspace") {
        return {
          windows: [
            {
              id: "w-1",
              spaces: [{ profile: "work", topApps: [], pinned: [], tabs: [{ type: "tab", id: "tab-work-1", asleep: false }] }],
            },
          ],
        };
      }
      return {};
    });

    const browser = new FakeBrowser((method, params) => {
      if (method === "Target.getTargets") {
        return {
          targetInfos: [
            { targetId: "T-OTHER", type: "page", url: "https://personal.example/", title: "Personal" },
            { targetId: "T-WORK-1", type: "page", url: "about:blank", title: "" },
          ],
        };
      }
      if (method === "Page.navigate") return { frameId: "FRAME-MAIN", loaderId: "LOADER-1" };
      if (method === "Runtime.callFunctionOn" && String(params["functionDeclaration"] ?? "").includes("readyState")) {
        return { result: { type: "string", value: "complete" } };
      }
      return undefined;
    });

    const state = new State(
      { session: "s1", key: "k1", owner: "k1", browseFd: null, dataDir: dir, dataRoot: null, noAutoDialog: false, pinTab: false },
      async () => ({ ws: "ws://fake", source: "ARDIA_PORT=9222", explicit: true, active: null, instance: "inst" }),
    );
    state.browser = browser as unknown as State["browser"];
    state.endpoint = { ws: "ws://fake", source: "ARDIA_PORT=9222", explicit: true, active: null, instance: "inst" };
    state.instance = "inst";
    state.current = "T-OTHER";
    state.targetInfos.set("T-OTHER", { targetId: "T-OTHER", type: "page", url: "https://personal.example/", title: "Personal" });

    const opened = await dispatch(new Ctx(state, { no_changes: true }, "/", {}, null, "open"), "open", ["https://work.example/", "--profile", "work"]);
    expect((opened.data as Record<string, unknown>)["profile"]).toBe("work");
    expect(state.current).toBe("T-WORK-1");
    expect(state.opened.has("T-WORK-1")).toBe(true);
    expect(opensOf(calls)).toEqual(["p-work"]);
    expect(calls.some((c) => c.method === "apply" && ((c.params?.["ops"] as Record<string, unknown>[])[0]?.["op"] === "tab.wake"))).toBe(true);

    poll = 2;
    const tabNew = await dispatch(new Ctx(state, {}, "/", {}, null, "tab"), "tab", ["new", "--profile", "work"]);
    expect((tabNew.data as Record<string, unknown>)["profile"]).toBe("work");
    await expect(dispatch(new Ctx(state, {}, "/", {}, null, "tab"), "tab", ["list", "--profile", "work"])).rejects.toThrow("tab --profile only applies to `tab new`");
  });
});

describe("appTabTarget distinguishes freshly opened, chrome-error, and asleep tabs", () => {
  test("waits briefly for a freshly opened tab whose targetId arrives after a short delay", async () => {
    let calls = 0;
    const { dir } = await startControlServer((method) => {
      if (method === "windows") {
        calls += 1;
        return [{ id: "w-1", tabs: [{ id: "tab-fresh", targetId: calls >= 2 ? "T-FRESH" : null, url: "https://a.test/", title: "A", active: false }] }];
      }
      if (method === "workspace") {
        return { windows: [{ id: "w-1", spaces: [{ topApps: [], pinned: [], tabs: [{ type: "tab", id: "tab-fresh", asleep: false }] }] }] };
      }
      return {};
    });
    const targets = new Map<string, Record<string, unknown>>();
    const state = fakeAppState(dir, targets, () => {
      if (calls >= 1) targets.set("T-FRESH", { targetId: "T-FRESH", type: "page", url: "https://a.test/", title: "A" });
    });
    const found = await appTabTarget(state, "tab-fresh", { waitSeconds: 1.0, pollSeconds: 0.05 });
    expect(found.target).toBe("T-FRESH");
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  test("reports navigation_failed instead of tab_asleep for a chrome-error tab", async () => {
    const { dir } = await startControlServer((method) => {
      if (method === "windows") {
        return [{ id: "w-1", tabs: [{ id: "tab-err", targetId: null, url: "chrome-error://chromewebdata/", title: "Site can't be reached", active: false }] }];
      }
      return {};
    });
    const found = await appTabTarget(fakeAppState(dir, new Map()), "tab-err", { waitSeconds: 0.5, pollSeconds: 0.05 });
    expect(found.code).toBe("navigation_failed");
    expect(found.asleep).toBeUndefined();
    expect(found.error).toContain("failed to load");
  });

  test("reports timeout instead of tab_asleep when a non-asleep tab never attaches a target", async () => {
    const { dir } = await startControlServer((method) => {
      if (method === "windows") {
        return [{ id: "w-1", tabs: [{ id: "tab-loading", targetId: null, url: "https://slow.example/", title: "", active: false }] }];
      }
      if (method === "workspace") {
        return { windows: [{ id: "w-1", spaces: [{ topApps: [], pinned: [], tabs: [{ type: "tab", id: "tab-loading", asleep: false }] }] }] };
      }
      return {};
    });
    const found = await appTabTarget(fakeAppState(dir, new Map()), "tab-loading", { waitSeconds: 0.15, pollSeconds: 0.05 });
    expect(found.code).toBe("timeout");
    expect(found.asleep).toBeUndefined();
    expect(found.error).toContain("still loading");
  });

  test("reports timeout, not tab_asleep, when Ardia can't say whether a targetless tab is asleep", async () => {
    const { dir } = await startControlServer((method) => {
      if (method === "windows") return [{ id: "w-1", tabs: [{ id: "tab-unknown", targetId: null, url: "https://later.example/", title: "", active: false }] }];
      if (method === "workspace") return { error: { code: -32601, message: "unknown method workspace" } };
      return {};
    });
    const found = await appTabTarget(fakeAppState(dir, new Map()), "tab-unknown", { waitSeconds: 0.15, pollSeconds: 0.05 });
    expect(found.code).toBe("timeout");
    expect(found.asleep).toBeUndefined();
    expect(found.error).toContain("ardia tabs wake tab-unknown");
  });

  test("reports tab_asleep immediately without waiting when workspace says asleep: true", async () => {
    let windowsCalls = 0;
    const { dir } = await startControlServer((method) => {
      if (method === "windows") {
        windowsCalls += 1;
        return [{ id: "w-1", tabs: [{ id: "tab-sleep", targetId: null, url: "https://old.example/", title: "Old", active: false }] }];
      }
      if (method === "workspace") {
        return { windows: [{ id: "w-1", spaces: [{ topApps: [], pinned: [], tabs: [{ type: "tab", id: "tab-sleep", asleep: true }] }] }] };
      }
      return {};
    });
    const found = await appTabTarget(fakeAppState(dir, new Map()), "tab-sleep", { waitSeconds: 2.0, pollSeconds: 0.05 });
    expect(found.code).toBe("tab_asleep");
    expect(found.asleep).toBe(true);
    expect(windowsCalls).toBe(1);
  });
});

describe("cancelling a profile tab never orphans it", () => {
  const closesOf = (calls: { method: string; params: Record<string, unknown> | undefined }[]) =>
    calls.filter((call) => call.method === "apply" && (call.params?.["ops"] as Record<string, unknown>[])[0]?.["op"] === "tab.close").map((call) => (call.params?.["ops"] as Record<string, unknown>[])[0]?.["tabs"]);

  test("the cleanup close still reaches Ardia when the command was already cancelled", async () => {
    const calls: { method: string; params: Record<string, unknown> | undefined }[] = [];
    const { dir } = await startControlServer((method, params) => {
      calls.push({ method, params });
      return { ok: true, results: [] };
    });
    const aborted = new AbortController();
    aborted.abort();
    await withSignal(aborted.signal, () => closeAppTab(fakeAppState(dir, new Map()), "tab-orphan"));
    expect(closesOf(calls)).toEqual([["tab-orphan"]]);
  });

  test("a tab Ardia opens after the command was cancelled mid-request is closed when its reply arrives", async () => {
    const calls: { method: string; params: Record<string, unknown> | undefined }[] = [];
    let answerOpen: (() => void) | null = null;
    const opened = new Promise<void>((resolve) => {
      answerOpen = resolve;
    });
    const slow = await startSlowOpen(opened, calls);
    const controller = new AbortController();
    const pending = withSignal(controller.signal, () => openProfileTab(fakeAppState(slow, new Map()), "work"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(Cancelled);
    (answerOpen as unknown as () => void)();
    for (let tries = 0; tries < 50 && closesOf(calls).length === 0; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(closesOf(calls)).toEqual([["tab-late"]]);
  });
});

async function startSlowOpen(opened: Promise<void>, calls: { method: string; params: Record<string, unknown> | undefined }[]): Promise<string> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-ctrl-")));
  dirs.push(dir);
  const socketPath = path.join(dir, "ArdiaControl.sock");
  const server = net.createServer((socket) => {
    let buf = "";
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (let at = buf.indexOf("\n"); at >= 0; at = buf.indexOf("\n")) {
        const line = buf.slice(0, at);
        buf = buf.slice(at + 1);
        const msg = JSON.parse(line) as { id: number; method: string; params?: Record<string, unknown> };
        if (msg.method === "hello") {
          socket.write(`${JSON.stringify({ id: msg.id, result: { app: "Ardia", version: "0.2.50", protocol: 4 } })}\n`);
          continue;
        }
        calls.push({ method: msg.method, params: msg.params });
        const op = (msg.params?.["ops"] as Record<string, unknown>[] | undefined)?.[0]?.["op"];
        if (op === "open") {
          void opened.then(() => {
            if (!socket.destroyed) socket.write(`${JSON.stringify({ id: msg.id, result: { ok: true, results: [{ op: "open", tabs: ["tab-late"] }] } })}\n`);
          });
        } else {
          socket.write(`${JSON.stringify({ id: msg.id, result: { ok: true, results: [] } })}\n`);
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  servers.push(server);
  return dir;
}

type ProfileRow = { id: string; name: string };

async function startProfileApp(
  profiles: ProfileRow[] | "unknown_method",
  calls: { method: string; params: Record<string, unknown> | undefined }[],
): Promise<string> {
  const { dir } = await startControlServer((method, params) => {
    calls.push({ method, params });
    if (method === "profiles.list") {
      return profiles === "unknown_method" ? { error: { code: "unknown_method", message: "Unknown method profiles.list." } } : profiles;
    }
    if (method !== "apply") return {};
    const op = (params?.["ops"] as Record<string, unknown>[])[0] ?? {};
    if (op["op"] !== "open") return { ok: true, applied: 1, results: [] };
    const asked = String(op["profile"]);
    if (profiles === "unknown_method" || !profiles.some((row) => row.id === asked)) {
      return {
        ok: false,
        applied: 0,
        results: [],
        error: { index: 0, code: "no_window", message: `Operation 0 (open): There's no profile ${asked}.` },
      };
    }
    return { ok: true, applied: 1, results: [{ op: "open", tabs: [`tab-in-${asked}`] }] };
  });
  return dir;
}

const opensOf = (calls: { method: string; params: Record<string, unknown> | undefined }[]) =>
  calls
    .filter((call) => call.method === "apply" && (call.params?.["ops"] as Record<string, unknown>[])[0]?.["op"] === "open")
    .map((call) => (call.params?.["ops"] as Record<string, unknown>[])[0]?.["profile"]);

describe("--profile takes a profile's name or its id", () => {
  const work = { id: "p-work", name: "Work" };
  const personal = { id: "p-personal", name: "Personal" };

  test("a profile's name opens the tab in that profile, whatever its case", async () => {
    const calls: { method: string; params: Record<string, unknown> | undefined }[] = [];
    const dir = await startProfileApp([personal, work], calls);
    const state = fakeAppState(dir, new Map());
    expect(await openProfileTab(state, "Work")).toBe("tab-in-p-work");
    expect(await openProfileTab(state, "work")).toBe("tab-in-p-work");
    expect(await openProfileTab(state, "WORK")).toBe("tab-in-p-work");
    expect(opensOf(calls)).toEqual(["p-work", "p-work", "p-work"]);
  });

  test("a profile's id still works, even when it is another profile's name", async () => {
    const calls: { method: string; params: Record<string, unknown> | undefined }[] = [];
    const dir = await startProfileApp([{ id: "p-work", name: "p-personal" }, { id: "p-personal", name: "Personal" }], calls);
    expect(await openProfileTab(fakeAppState(dir, new Map()), "p-personal")).toBe("tab-in-p-personal");
    expect(opensOf(calls)).toEqual(["p-personal"]);
  });

  test("a name no profile has fails as not_found, names the profiles Ardia has and opens nothing", async () => {
    const calls: { method: string; params: Record<string, unknown> | undefined }[] = [];
    const dir = await startProfileApp([personal, work], calls);
    const failure = await openProfileTab(fakeAppState(dir, new Map()), "Nope").catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "not_found" });
    expect((failure as Error).message).toContain('No Ardia profile named "Nope"');
    expect((failure as Error).message).toContain("Personal (p-personal), Work (p-work)");
    expect(opensOf(calls)).toEqual([]);
  });

  test("names that differ only in case pick the exact one, and a name two profiles share is ambiguous", async () => {
    const calls: { method: string; params: Record<string, unknown> | undefined }[] = [];
    const dir = await startProfileApp(
      [
        { id: "p-1", name: "Work" },
        { id: "p-2", name: "work" },
        { id: "p-3", name: "Home" },
        { id: "p-4", name: "Home" },
        { id: "p-5", name: "Shop" },
        { id: "p-6", name: "SHOP" },
      ],
      calls,
    );
    const state = fakeAppState(dir, new Map());
    expect(await openProfileTab(state, "work")).toBe("tab-in-p-2");
    expect(await openProfileTab(state, "Work")).toBe("tab-in-p-1");
    for (const typed of ["Home", "shop"]) {
      const failure = await openProfileTab(state, typed).catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: "ambiguous" });
    }
    expect(opensOf(calls)).toEqual(["p-2", "p-1"]);
    const home = await openProfileTab(state, "Home").catch((error: unknown) => error);
    expect((home as Error).message).toContain("p-3");
    expect((home as Error).message).toContain("p-4");
  });

  test("an Ardia without profiles.list gets the text as typed, and its own answer is reported when it refuses", async () => {
    const calls: { method: string; params: Record<string, unknown> | undefined }[] = [];
    const dir = await startProfileApp("unknown_method", calls);
    const failure = await openProfileTab(fakeAppState(dir, new Map()), "Work").catch((error: unknown) => error);
    expect(opensOf(calls)).toEqual(["Work"]);
    expect(failure).toMatchObject({ code: "not_found" });
    expect((failure as Error).message).toBe("Operation 0 (open): There's no profile Work.");
  });

  test("an open Ardia couldn't answer fails as failed, never as a missing profile", async () => {
    const { dir } = await startControlServer((method) => (method === "profiles.list" ? [{ id: "p-work", name: "Work" }] : { error: { code: "internal", message: "Ardia is busy." } }));
    const failure = await openProfileTab(fakeAppState(dir, new Map()), "Work").catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "failed", text: "Ardia is busy." });
  });

  test("an id still opens its profile when Ardia refuses or fails to list profiles, as before the list was asked for", async () => {
    for (const code of ["refused", "internal", "unknown_method"]) {
      const { dir } = await startControlServer((method) => (method === "profiles.list" ? { error: { code, message: "No list." } } : { ok: true, applied: 1, results: [{ op: "open", tabs: ["tab-in-p-work"] }] }));
      expect(await openProfileTab(fakeAppState(dir, new Map()), "p-work")).toBe("tab-in-p-work");
    }
  });

  test("an open Ardia refuses says why instead of claiming Ardia returned no tab id", async () => {
    const { dir } = await startControlServer((method) => {
      if (method === "profiles.list") return [{ id: "p-work", name: "Work" }];
      return { ok: false, applied: 0, results: [], error: { index: 0, code: "failed", message: "The ardia command is turned off." } };
    });
    const failure = await openProfileTab(fakeAppState(dir, new Map()), "Work").catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "failed", text: "The ardia command is turned off." });
  });

  test("an ok reply with no tab keeps the generic message", async () => {
    const { dir } = await startControlServer((method) => (method === "profiles.list" ? [{ id: "p-work", name: "Work" }] : { ok: true, applied: 1, results: [{ op: "open", tabs: [] }] }));
    const failure = await openProfileTab(fakeAppState(dir, new Map()), "Work").catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "failed", text: "Ardia didn't return a tab id when opening in profile Work" });
  });

  test("open --profile and tab new --profile with a name no profile has fail as not_found and open nothing", async () => {
    const calls: { method: string; params: Record<string, unknown> | undefined }[] = [];
    const dir = await startProfileApp([personal, work], calls);
    const state = new State(
      { session: "s1", key: "k1", owner: "k1", browseFd: null, dataDir: dir, dataRoot: null, noAutoDialog: false, pinTab: false },
      async () => ({ ws: "ws://fake", source: "ARDIA_PORT=9222", explicit: true, active: null, instance: "inst" }),
    );
    state.endpoint = { ws: "ws://fake", source: "ARDIA_PORT=9222", explicit: true, active: null, instance: "inst" };
    state.instance = "inst";
    state.browser = new FakeBrowser(() => undefined) as unknown as State["browser"];
    const failure = await dispatch(new Ctx(state, { no_changes: true }, "/", {}, null, "open"), "open", ["https://work.example/", "--profile", "Nope"]).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: "not_found" });
    expect(opensOf(calls)).toEqual([]);
    const tabFailure = await dispatch(new Ctx(state, {}, "/", {}, null, "tab"), "tab", ["new", "--profile", "Nope"]).catch((error: unknown) => error);
    expect(tabFailure).toMatchObject({ code: "not_found" });
    expect(opensOf(calls)).toEqual([]);
  });
});

describe("--profile needs a name and is documented", () => {
  test("open and tab new refuse an empty --profile before reaching the browser", async () => {
    const browser = new FakeBrowser();
    const state = new State(
      { session: "s1", key: "k1", owner: "k1", browseFd: null, dataDir: null, dataRoot: null, noAutoDialog: false, pinTab: false },
      async () => ({ ws: "ws://fake", source: "ARDIA_PORT=9222", explicit: true, active: null, instance: "inst" }),
    );
    state.browser = browser as unknown as State["browser"];
    for (const [name, argv] of [["open", ["https://a.test/", "--profile", ""]], ["open", ["--profile=", "--here", "https://a.test/"]], ["tab", ["new", "--profile", ""]]] as const) {
      await expect(dispatch(new Ctx(state, { no_changes: true }, "/", {}, null, name), name, [...argv])).rejects.toThrow("--profile needs the name of an Ardia profile");
    }
    expect(browser.sent).toEqual([]);
  });

  test("open and tab help name --profile, and it isn't listed as an unsupported launch option", () => {
    expect(commandHelp("open")).toContain("[--profile name]");
    expect(commandHelp("tab")).toContain("new [--label name] [--profile name] [--background] [--lean] [--instant-motion] [url]");
    expect(OVERVIEW).not.toMatch(/launch options \([^)]*--profile/u);
  });
});
