import { afterEach, describe, expect, spyOn, test } from "bun:test";
import "./libc-loaded.ts";
import { splitGlobals } from "../src/browse/args.ts";
import { dispatch } from "../src/browse/commands/all.ts";
import { splitGlobals as splitBatchGlobals } from "../src/browse/commands/batch.ts";
import { checkCdpArgs, cdpParams } from "../src/browse/commands/cdp.ts";
import * as core from "../src/browse/commands/core.ts";
import { Ctx } from "../src/browse/commands/ctx.ts";
import * as commandsIndex from "../src/browse/commands/index.ts";
import { parse } from "../src/browse/commands/parse.ts";
import { DAEMON_GRAMMAR, pluginVerdict } from "../src/browse/plugin-grammar.ts";
import { Cancelled, sleep } from "../src/browse/cdp/cancel.ts";
import { wireParams } from "../src/browse/cdp/params.ts";
import { BrowseError, CdpError, Usage } from "../src/browse/daemon-errors.ts";
import { Result } from "../src/browse/daemon/render.ts";
import { cmdScript } from "../src/browse/script/script.ts";
import { State } from "../src/browse/state/state.ts";
import { valueLeftOut, waitTakesNext } from "../src/browse/wait-flags.ts";
import { cleanup, rig } from "./m3/capture-helpers.ts";
import { FakeBrowser, frameTree, LOADER, MAIN } from "./m3/core-helpers.ts";

afterEach(cleanup);

async function failureOf(run: () => Promise<unknown>): Promise<BrowseError> {
  const caught = await run().then(
    () => null,
    (error: unknown) => error,
  );
  expect(caught).toBeInstanceOf(BrowseError);
  return caught as BrowseError;
}

describe("wait --load takes an optional state", () => {
  const WAIT_FLAGS = { "--load": "optional", "--timeout": "value", "--text": "value" } as const;

  test("a bare --load, or --load before another flag, means load; a named state still counts", () => {
    expect(parse(["--load"], WAIT_FLAGS, { "-l": "--load" })[0]).toEqual({ load: true });
    expect(parse(["-l"], WAIT_FLAGS, { "-l": "--load" })[0]).toEqual({ load: true });
    expect(parse(["--load", "--timeout", "5000"], WAIT_FLAGS)[0]).toEqual({ load: true, timeout: "5000" });
    expect(parse(["--load", "networkidle"], WAIT_FLAGS)[0]).toEqual({ load: "networkidle" });
    expect(parse(["--load=domcontentloaded"], WAIT_FLAGS)[0]).toEqual({ load: "domcontentloaded" });
    expect(parse(["--load", "bogus"], WAIT_FLAGS)[0]).toEqual({ load: "bogus" });
    expect(() => parse(["--text"], WAIT_FLAGS)).toThrow("--text needs a value");
  });

  test("only --load and -l give up a flag-looking word; the other wait flags keep it as their value", () => {
    expect(valueLeftOut(undefined)).toBe(true);
    expect(valueLeftOut("--timeout")).toBe(true);
    expect(valueLeftOut("-")).toBe(false);
    expect(valueLeftOut("load")).toBe(false);
    expect(waitTakesNext("--load", "--json")).toBe(false);
    expect(waitTakesNext("-l", "-s")).toBe(false);
    expect(waitTakesNext("--load", "networkidle")).toBe(true);
    expect(waitTakesNext("--text", "--json")).toBe(true);
    expect(waitTakesNext("--load", undefined)).toBe(false);
    expect(waitTakesNext("--timeout", "5")).toBe(false);
  });

  test("the client splitter and batch keep a flag after a bare --load as that flag", () => {
    const client = splitGlobals(["wait", "--load", "--json"]);
    expect(client.rest).toEqual(["wait", "--load"]);
    expect(client.found.flags.get("json")).toBe(true);
    expect(splitGlobals(["wait", "--load"]).rest).toEqual(["wait", "--load"]);
    expect(splitGlobals(["wait", "--load", "networkidle", "--json"]).rest).toEqual(["wait", "--load", "networkidle"]);
    expect(splitGlobals(["wait", "--text", "--json"]).rest).toEqual(["wait", "--text", "--json"]);
    const [found, rest] = splitBatchGlobals(["wait", "--load", "--json"]);
    expect(rest).toEqual(["wait", "--load"]);
    expect(found.get("json")).toBe(true);
  });

  test("the AI plugin's guard reads a bare --load as the daemon does, so no flag hides behind it", () => {
    expect(pluginVerdict(["wait", "--load"])).toEqual({ allowed: true });
    expect(pluginVerdict(["wait", "-l", "--timeout", "100"])).toEqual({ allowed: true });
    expect(pluginVerdict(["wait", "--load", "networkidle"])).toEqual({ allowed: true });
    expect(pluginVerdict(["wait", "--load", "--download"])).toEqual({ allowed: false, why: "`wait --download`", nested: false });
    expect(pluginVerdict(["wait", "-l", "--fn", "1"])).toEqual({ allowed: false, why: "`wait --fn`", nested: false });
    expect(DAEMON_GRAMMAR["wait"]?.flags["--load"]).toBe("value");
  });

  test("the daemon waits for load when --load has no state, and still refuses an unknown one", async () => {
    const seen: [string, number][] = [];
    const spy = spyOn(core, "waitForLoad").mockImplementation(async (_page, _loader, timeout, until = "load") => {
      seen.push([until, timeout]);
    });
    try {
      const { ctx } = rig();
      for (const argv of [["--load"], ["-l"], ["--load", "--timeout", "5000"], ["--load", "networkidle"], ["--load", "domcontentloaded"]]) {
        const result = await dispatch(ctx, "wait", argv);
        expect(result.failed).toBeFalsy();
      }
      expect(seen).toEqual([
        ["load", 25],
        ["load", 25],
        ["load", 5],
        ["networkidle", 25],
        ["domcontentloaded", 25],
      ]);
      const wrong = await failureOf(() => dispatch(ctx, "wait", ["--load", "bogus"]));
      expect(wrong).toBeInstanceOf(Usage);
      expect(wrong.text).toBe("--load takes load, domcontentloaded or networkidle");
      for (const bad of [["--load", "-5"], ["--load", "--timeout", "5000", "extra"]]) {
        const rejected = await failureOf(() => dispatch(ctx, "wait", bad));
        expect(rejected).toBeInstanceOf(Usage);
        expect(rejected.text).toBe("--load takes load, domcontentloaded or networkidle");
      }
      expect(seen).toHaveLength(5);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("cdp takes its params as one JSON object after the method", () => {
  test("a JSON object after the method is the same call as --params", () => {
    const given = '{"url":"https://example.com"}';
    const inline = checkCdpArgs(["Page.navigate", given]);
    const flagged = checkCdpArgs(["Page.navigate", "--params", given]);
    expect(inline.sub).toBe("call");
    expect(inline.args).toEqual(["Page.navigate"]);
    expect(inline.options["params"]).toBe(given);
    expect(inline).toEqual(flagged);
    expect(wireParams(cdpParams(inline.options["params"] as string, [], null))).toEqual({ url: "https://example.com" });
    expect(checkCdpArgs(["Page.navigate", ` ${given}`, "--target", "t2"]).options["target"]).toBe("t2");
  });

  test("the JSON object and --param pairs merge as --params and --param do", () => {
    const parsed = checkCdpArgs(["Runtime.evaluate", '{"expression":"1+1"}', "--param", "returnByValue:=true"]);
    expect(wireParams(cdpParams(parsed.options["params"] as string, parsed.options["param"] as string[], null))).toEqual({ expression: "1+1", returnByValue: true });
  });

  test("params given twice is a usage error; any other extra word stays a word for the daemon's usage error", async () => {
    expect(() => checkCdpArgs(["Page.navigate", "{}", "--params", "{}"])).toThrow("give the params once: as a JSON object after the method or with --params, not both");
    expect(checkCdpArgs(["Page.navigate", "{}", "{}"]).args).toEqual(["Page.navigate", "{}", "{}"]);
    expect(checkCdpArgs(["Page.navigate", "url=https://example.com"]).args).toEqual(["Page.navigate", "url=https://example.com"]);
    expect(checkCdpArgs(["Page.navigate", "url=https://example.com"]).options["params"]).toBeUndefined();
    expect(() => cdpParams("{not json", [], null)).toThrow(Usage);
    const { ctx } = rig();
    const stray = await failureOf(() => dispatch(ctx, "cdp", ["Runtime.evaluate", "Page.reload"]));
    expect(stray.text).toBe(
      "Usage: ardia browse cdp <Domain.method> [--params <json>|-] [--param k=v | k:=json] [--target browser|<tab>] [--cdp-session <sessionId>] [--timeout 30s] (params go in --params or --param)",
    );
  });

  test("--params, --params - and --param pairs work as before", () => {
    expect(checkCdpArgs(["Page.navigate", "--params", "-"]).options["params"]).toBe("-");
    expect(checkCdpArgs(["Page.navigate", "--param", "url=https://example.com"]).options["param"]).toEqual(["url=https://example.com"]);
    expect(checkCdpArgs(["Page.getLayoutMetrics"]).options["params"]).toBeUndefined();
    expect(checkCdpArgs(["wait", "Page.loadEventFired"]).args).toEqual(["Page.loadEventFired"]);
  });
});

describe("script actions take Playwright's { timeout }", () => {
  function recordCalls(): { calls: { argv: string[]; timeout: unknown; step: unknown }[]; restore: () => void } {
    const calls: { argv: string[]; timeout: unknown; step: unknown }[] = [];
    const spy = spyOn(commandsIndex, "dispatch").mockImplementation(async (sub: Ctx, name: string, argv: string[]) => {
      calls.push({ argv: [name, ...argv], timeout: sub.options["timeout_ms"], step: sub.options["step_timeout_ms"] });
      return new Result({}, "✓ Done");
    });
    return { calls, restore: () => spy.mockRestore() };
  }

  async function run(code: string): Promise<unknown> {
    const { ctx } = rig();
    const result = await cmdScript(new Ctx(ctx.state, ctx.options, ctx.cwd, ctx.env, code, "script"), []);
    return (result.data as Record<string, unknown>)["value"];
  }

  test("page and locator actions pass timeout through as the step's deadline and element wait", async () => {
    const { calls, restore } = recordCalls();
    try {
      await run(
        [
          'await page.click("#a", { timeout: 15000 });',
          'await page.dblclick("#a", { timeout: 1500 });',
          'await page.fill("#b", "x", { timeout: 2500 });',
          'await page.type("#b", "y", { timeout: 2600 });',
          'await page.press("#b", "Enter", { timeout: 2700 });',
          'await page.hover("#a", { timeout: 2800 });',
          'await page.selectOption("#s", "M", { timeout: 2900 });',
          'await page.check("#c", { timeout: 3000 });',
          'await page.uncheck("#c", { timeout: 3100 });',
          'await page.locator("#a").click({ timeout: 3200 });',
          'await page.locator("#b").fill("z", { timeout: 3300 });',
          'await page.getByRole("button", { name: "Go" }).click({ timeout: 3400 });',
          'await page.click("#a");',
        ].join(" "),
      );
      const timed = calls.map((call) => [call.argv[0], call.timeout, call.step]);
      expect(timed).toEqual([
        ["click", 15000, 15000],
        ["dblclick", 1500, 1500],
        ["fill", 2500, 2500],
        ["type", 2600, 2600],
        ["press", 2700, 2700],
        ["hover", 2800, 2800],
        ["select", 2900, 2900],
        ["check", 3000, 3000],
        ["uncheck", 3100, 3100],
        ["click", 3200, 3200],
        ["fill", 3300, 3300],
        ["click", 3400, 3400],
        ["click", undefined, undefined],
      ]);
      expect(calls[0]?.argv).toEqual(["click", "#a"]);
      expect(calls[2]?.argv).toEqual(["fill", "#b", "x"]);
      expect(calls[6]?.argv).toEqual(["select", "#s", "M"]);
    } finally {
      restore();
    }
  });

  test("an unanswered script input has a short acknowledgement budget without shortening cleanup or unrelated reads", async () => {
    const { state, browser } = rig();
    const page = await state.page();
    const waits: (number | null | undefined)[] = [];
    browser.send = async (_method, _params, options) => {
      waits.push(options?.timeout);
      return {};
    };
    state.scriptsRunning += 1;
    await page.send("Input.insertText", { text: "x" }, { inputEvent: true });
    await page.send("Input.dispatchMouseEvent", {}, { inputEvent: true, timeout: 60 });
    await page.send("Input.dispatchKeyEvent", {}, { inputEvent: true, timeout: 2 });
    await page.send("Page.getFrameTree");
    state.scriptsRunning -= 1;
    await page.send("Input.insertText", { text: "x" }, { inputEvent: true });
    expect(waits).toEqual([5, 5, 2, 30, 30]);
  });

  test("keyboard, mouse and scroll actions carry their own deadlines to the command", async () => {
    const { calls, restore } = recordCalls();
    try {
      await run([
        'await page.keyboard.insertText("x", { timeout: 250 })',
        'await page.keyboard.press("Enter", { timeout: 300 })',
        'await page.keyboard.type("text", { timeout: 400 })',
        'await page.mouse.click(1, 2, { timeout: 500 })',
        'await page.mouse.wheel(0, 100, { timeout: 600 })',
        'await page.scroll("down", 100, { timeout: 700 })',
        'await page.keyboard.press("Enter")',
      ].join("; "));
      expect(calls.map(({ argv, timeout, step }) => [argv[0], timeout, step])).toEqual([
        ["keyboard", 250, 250],
        ["press", 300, 300],
        ["keyboard", 400, 400],
        ["mouse", 500, 500],
        ["mouse", 600, 600],
        ["scroll", 700, 700],
        ["press", undefined, undefined],
      ]);
    } finally {
      restore();
    }
  });

  test("a timeout that isn't a positive time up to 10 minutes is a TypeError, and nothing runs", async () => {
    const { calls, restore } = recordCalls();
    try {
      const tries = ["0", "-5", "NaN", "Infinity", '"15000"', "600001", "null && 0 || {}"];
      for (const given of tries) {
        const message = await run(`try { await page.click("#a", { timeout: ${given} }); return "ran"; } catch (e) { return e.constructor.name + ": " + e.message; }`);
        expect(String(message)).toStartWith("TypeError: page.click() takes timeout as milliseconds above 0 and up to 600000, not ");
      }
      const locator = await run('try { await page.locator("#b").fill("x", { timeout: -1 }); return "ran"; } catch (e) { return e.constructor.name + ": " + e.message; }');
      expect(String(locator)).toBe("TypeError: page.fill() takes timeout as milliseconds above 0 and up to 600000, not -1");
      const unknown = await run('try { await page.click("#a", { force: true }); return "ran"; } catch (e) { return e.message; }');
      expect(calls).toEqual([]);
      const invalid = await run(`
        const errors = [];
        for (const act of [
          () => page.keyboard.press("Enter", { timeout: 0 }),
          () => page.mouse.wheel(0, 100, { timeout: "soon" }),
          () => page.scroll("down", 100, { timeout: 0 }),
        ]) {
          try { await act(); } catch (e) { errors.push(e.name); }
        }
        return errors;
      `);
      expect(invalid).toEqual(["TypeError", "TypeError", "TypeError"]);
      expect(calls).toEqual([]);
      expect(String(unknown)).toBe("page.click() doesn't take force; it takes newTab, button, within, position, timeout, receipt");
      expect(calls).toEqual([]);
    } finally {
      restore();
    }
  });

  test("an action's element wait follows the step timeout, and is 3 s without one", async () => {
    const waits: number[] = [];
    const { ctx, state } = rig();
    const spy = spyOn(state, "locate").mockImplementation(async (_selector: string, _frame: unknown, wait = 0) => {
      waits.push(wait);
      throw new BrowseError("Element not found: #late", null, "not_found");
    });
    try {
      await failureOf(() => dispatch(new Ctx(state, { timeout_ms: 8000, step_timeout_ms: 8000 }, ctx.cwd, {}, null, "click"), "click", ["#late"]));
      await failureOf(() => dispatch(new Ctx(state, {}, ctx.cwd, {}, null, "click"), "click", ["#late"]));
      expect(waits).toEqual([8, 3]);
      expect(new Ctx(state, { step_timeout_ms: 1500 }, "/", {}, null, "click").appearWait(3)).toBe(1.5);
      expect(new Ctx(state, { step_timeout_ms: "x" }, "/", {}, null, "click").appearWait(3)).toBe(3);
    } finally {
      spy.mockRestore();
    }
  });

  test("a script action's { timeout } cancels slow execution in flight before it can complete", async () => {
    let completed = false;
    const spy = spyOn(commandsIndex, "dispatch").mockImplementation(async () => {
      await sleep(1.5);
      completed = true;
      return new Result({}, "✓ Clicked");
    });
    try {
      const started = performance.now();
      const caught = await run('try { await page.click("#slow", { timeout: 80 }); return "clicked"; } catch (e) { return e.message; }');
      const elapsed = performance.now() - started;
      expect(completed).toBe(false);
      expect(elapsed).toBeLessThan(800);
      expect(String(caught)).toContain("`click` didn't finish within 0.08 s and was stopped");
    } finally {
      spy.mockRestore();
    }
  });
});

type Tab = { targetId: string; type: string; url: string; title: string; window: number };

class Windows {
  readonly tabs = new Map<string, Tab>();
  readonly windows = new Set<number>();
  lastActive: number;
  nextWindow = 100;
  created = 0;
  attached = 0;
  readonly sessions = new Map<string, string>();
  readonly states: State[] = [];
  windowLookup: "answer" | "refuse" = "answer";
  unreachable = new Set<string>();

  constructor() {
    this.lastActive = this.openWindow();
  }

  openWindow(): number {
    const id = this.nextWindow;
    this.nextWindow += 1;
    this.windows.add(id);
    return id;
  }

  put(targetId: string, url: string, window: number): void {
    this.tabs.set(targetId, { targetId, type: "page", url, title: url, window });
  }

  closeWindow(window: number): void {
    this.windows.delete(window);
    if (this.lastActive === window) this.lastActive = this.openWindow();
    for (const [targetId, tab] of [...this.tabs]) {
      if (tab.window !== window) continue;
      this.tabs.delete(targetId);
      for (const state of this.states) state.onEvent("Target.targetDestroyed", { targetId }, null);
    }
  }

  closeTab(targetId: string): void {
    this.tabs.delete(targetId);
    for (const state of this.states) state.onEvent("Target.targetDestroyed", { targetId }, null);
  }

  browser(): FakeBrowser {
    return new FakeBrowser((method, params, session) => {
      if (method === "Target.getTargets") return { targetInfos: [...this.tabs.values()].map(({ window: _window, ...info }) => info) };
      if (method === "Target.createTarget") {
        this.created += 1;
        const targetId = `T-CLI-${this.created}`;
        this.put(targetId, "about:blank", this.lastActive);
        return { targetId };
      }
      if (method === "Browser.getWindowForTarget") {
        if (this.windowLookup === "refuse") return new CdpError(method, "not allowed");
        const tab = this.tabs.get(String(params["targetId"]));
        return tab ? { windowId: tab.window, bounds: {} } : new CdpError(method, "No target with given id");
      }
      if (method === "Browser.getWindowBounds") {
        return this.windows.has(Number(params["windowId"])) ? { bounds: {} } : new CdpError(method, "Browser window not found");
      }
      if (method === "Target.attachToTarget") {
        this.attached += 1;
        const sessionId = `SESSION-${this.attached}`;
        this.sessions.set(sessionId, String(params["targetId"]));
        return { sessionId };
      }
      if (method === "Page.navigate" && this.unreachable.has(String(params["url"]))) {
        return { frameId: MAIN, loaderId: LOADER, errorText: "net::ERR_NAME_NOT_RESOLVED" };
      }
      if (method === "Page.navigate") {
        const tab = this.tabs.get(this.sessions.get(String(session)) ?? "");
        if (tab) {
          tab.url = String(params["url"]);
          tab.title = tab.url;
        }
        return { frameId: MAIN, loaderId: LOADER };
      }
      if (method === "Page.getFrameTree") {
        const tab = this.tabs.get(this.sessions.get(String(session)) ?? "");
        return frameTree(MAIN, LOADER, tab?.url ?? "about:blank");
      }
      if (method === "Runtime.callFunctionOn" && String(params["functionDeclaration"] ?? "").includes("readyState")) {
        return { result: { type: "string", value: "complete" } };
      }
      return undefined;
    });
  }

  session(name: string): State {
    const endpoint = { ws: "ws://fake", source: "--port 9222", explicit: true, active: null, instance: "inst" };
    const state = new State(
      { session: name, key: `k-${name}`, owner: `k-${name}`, browseFd: null, dataDir: `/tmp/ardia-pareto-${name}`, dataRoot: null, noAutoDialog: false, pinTab: false },
      async () => endpoint,
    );
    state.browser = this.browser() as unknown as State["browser"];
    state.endpoint = endpoint;
    state.instance = "inst";
    for (const tab of this.tabs.values()) state.targetInfos.set(tab.targetId, { targetId: tab.targetId, type: "page", url: tab.url, title: tab.title });
    this.states.push(state);
    return state;
  }
}

function command(state: State, name: string, argv: string[]): Promise<Result> {
  return dispatch(new Ctx(state, { no_changes: true }, "/", {}, null, name), name, argv);
}

function createCount(state: State): number {
  return (state.browser as unknown as FakeBrowser).methods().filter((method) => method === "Target.createTarget").length;
}

describe("a session's tab that Ardia closes with its window", () => {
  function startup(): { world: Windows; hidden: number } {
    const world = new Windows();
    const hidden = world.lastActive;
    world.put("T-BLOCKER", "chrome-extension://blocker/blank.html", hidden);
    return { world, hidden };
  }

  test("is reopened at its URL by the next command, which then answers, with a notice saying why", async () => {
    const { world, hidden } = startup();
    const state = world.session("s1");
    await command(state, "open", ["https://www.google.com/"]);
    expect(state.current).toBe("T-CLI-1");
    expect(state.tabWindows.get("T-CLI-1")).toBe(hidden);
    world.closeWindow(hidden);
    expect(state.current).toBeNull();
    expect(state.lostTab?.url).toBe("https://www.google.com/");
    const answer = await command(state, "get", ["url"]);
    expect(answer.text).toBe("https://www.google.com/");
    expect(state.current).toBe("T-CLI-2");
    expect(world.tabs.get("T-CLI-2")?.url).toBe("https://www.google.com/");
    expect(world.tabs.get("T-CLI-2")?.window).not.toBe(hidden);
    expect(state.opened.has("T-CLI-2")).toBe(true);
    expect(state.notice).toBe(
      "→ Ardia closed the window that held this session's tab [t1] (a window it keeps for itself, like the one its ad blocker starts in), " +
        "so the session reopened https://www.google.com/ in a tab of its own: [t2]",
    );
    expect(createCount(state)).toBe(2);
    const again = await command(state, "get", ["url"]);
    expect(again.text).toBe("https://www.google.com/");
    expect(createCount(state)).toBe(2);
  });

  test("commands that find the tab lost at the same time reopen it once and all answer from the new tab", async () => {
    const { world, hidden } = startup();
    const state = world.session("s1");
    await command(state, "open", ["https://www.google.com/"]);
    world.closeWindow(hidden);
    const answers = await Promise.all([command(state, "get", ["url"]), command(state, "get", ["url"]), command(state, "get", ["url"])]);
    expect(answers.map((answer) => answer.text)).toEqual(["https://www.google.com/", "https://www.google.com/", "https://www.google.com/"]);
    expect(createCount(state)).toBe(2);
    expect(state.current).toBe("T-CLI-2");
  });

  test("a reopen that fails leaves the lost tab for the next command to try again", async () => {
    const { world, hidden } = startup();
    const state = world.session("s1");
    await command(state, "open", ["https://www.google.com/"]);
    world.closeWindow(hidden);
    const reopen = state.reopenLost;
    state.reopenLost = () => Promise.reject(new BrowseError("Ardia's policy refused to open a tab", null, "policy_refused"));
    const failure = await failureOf(() => command(state, "get", ["url"]));
    expect(failure.code).toBe("policy_refused");
    expect(state.lostTab?.url).toBe("https://www.google.com/");
    state.reopenLost = reopen;
    expect((await command(state, "get", ["url"])).text).toBe("https://www.google.com/");
    expect(state.current).toBe("T-CLI-2");
  });

  test("a reopen whose page fails to load again leaves the session on the new tab and says why", async () => {
    const { world, hidden } = startup();
    const state = world.session("s1");
    await command(state, "open", ["https://www.google.com/"]);
    world.closeWindow(hidden);
    world.unreachable.add("https://www.google.com/");
    await failureOf(() => command(state, "get", ["url"]));
    expect(state.current).toBe("T-CLI-2");
    expect(state.notice).toBe(
      "→ Ardia closed the window that held this session's tab [t1] (a window it keeps for itself, like the one its ad blocker starts in), " +
        "so the session opened a tab of its own, [t2], to load https://www.google.com/ again, and that load failed",
    );
    expect(createCount(state)).toBe(2);
  });

  test("a window the session's tab shares only with ordinary pages is never noted, even with an extension page open elsewhere", async () => {
    const { world } = startup();
    const userWindow = world.openWindow();
    world.lastActive = userWindow;
    world.put("T-USER", "https://mail.example/inbox", userWindow);
    const state = world.session("s1");
    await command(state, "open", ["https://www.google.com/"]);
    expect(world.tabs.get("T-CLI-1")?.window).toBe(userWindow);
    expect(state.tabWindows.size).toBe(0);
    world.closeWindow(userWindow);
    const failure = await failureOf(() => command(state, "get", ["url"]));
    expect(failure.code).toBe("tab_gone");
    expect(createCount(state)).toBe(1);
  });

  test("a blank lost tab comes back blank", async () => {
    const { world, hidden } = startup();
    const state = world.session("s1");
    await command(state, "open", []);
    world.closeWindow(hidden);
    await command(state, "get", ["url"]);
    expect(world.tabs.get("T-CLI-2")?.url).toBe("about:blank");
    expect(state.notice).toContain("so the session reopened a blank page in a tab of its own: [t2]");
  });

  test("open <url> after the loss opens one fresh tab for the new URL and never reloads the old one", async () => {
    const { world, hidden } = startup();
    const state = world.session("s1");
    await command(state, "open", ["https://www.google.com/"]);
    world.closeWindow(hidden);
    await command(state, "open", ["https://www.amazon.com/"]);
    expect(createCount(state)).toBe(2);
    expect(state.current).toBe("T-CLI-2");
    expect(world.tabs.get("T-CLI-2")?.url).toBe("https://www.amazon.com/");
    const navigations = (state.browser as unknown as FakeBrowser).sent.filter((entry) => entry.method === "Page.navigate").map((entry) => entry.params["url"]);
    expect(navigations).toEqual(["https://www.google.com/", "https://www.amazon.com/"]);
    expect((await command(state, "get", ["url"])).text).toBe("https://www.amazon.com/");
  });

  test("a tab closed on its own while its window stays open is still tab_gone, and nothing is reopened", async () => {
    const { world, hidden } = startup();
    const state = world.session("s1");
    await command(state, "open", ["https://www.google.com/"]);
    world.closeTab("T-CLI-1");
    const failure = await failureOf(() => command(state, "get", ["url"]));
    expect(failure.code).toBe("tab_gone");
    expect(createCount(state)).toBe(1);
    world.closeWindow(hidden);
    const later = await failureOf(() => command(state, "get", ["url"]));
    expect(later.code).toBe("tab_gone");
    expect(createCount(state)).toBe(1);
  });

  test("cancelling recovery while attaching cleans up the blank replacement tab and retries recovery next time", async () => {
    const { world, hidden } = startup();
    const state = world.session("s1");
    await command(state, "open", ["https://www.google.com/"]);
    world.closeWindow(hidden);
    const originalPage = state.page.bind(state);
    let abortedOnce = false;
    const spy = spyOn(state, "page").mockImplementation(async (targetId?: string | null) => {
      if (!abortedOnce && targetId === "T-CLI-2") {
        abortedOnce = true;
        throw new Cancelled();
      }
      return originalPage(targetId);
    });
    try {
      const caught = await command(state, "get", ["url"]).then(
        () => null,
        (error: unknown) => error,
      );
      expect(caught).toBeInstanceOf(Cancelled);
      expect(state.current).toBeNull();
      expect(state.mustClose.has("T-CLI-2")).toBe(true);
      expect(state.lostTab?.url).toBe("https://www.google.com/");
    } finally {
      spy.mockRestore();
    }
    const recovered = await command(state, "get", ["url"]);
    expect(recovered.text).toBe("https://www.google.com/");
    expect(state.current).toBe("T-CLI-3");
  });

  test("when Ardia won't say which window a tab is in, a loss stays tab_gone", async () => {
    const { world, hidden } = startup();
    world.windowLookup = "refuse";
    const state = world.session("s1");
    await command(state, "open", ["https://www.google.com/"]);
    expect(state.tabWindows.size).toBe(0);
    world.closeWindow(hidden);
    const failure = await failureOf(() => command(state, "get", ["url"]));
    expect(failure.code).toBe("tab_gone");
    expect(createCount(state)).toBe(1);
  });

  test("the user's tab picked with tab active is never reopened when its window closes", async () => {
    const world = new Windows();
    const userWindow = world.lastActive;
    world.put("T-USER", "https://mail.example/inbox", userWindow);
    const state = world.session("s1");
    state.current = "T-USER";
    state.attached = "T-USER";
    state.hadTab = true;
    await state.page();
    world.closeWindow(userWindow);
    expect(state.lostTab?.borrowed).toBe(true);
    const failure = await failureOf(() => command(state, "get", ["url"]));
    expect(failure.code).toBe("tab_gone");
    expect(createCount(state)).toBe(0);
  });

  test("another session's tab in a normal window is untouched, and each session keeps its own tab", async () => {
    const { world, hidden } = startup();
    const first = world.session("first");
    await command(first, "open", ["https://www.google.com/"]);
    world.lastActive = world.openWindow();
    const second = world.session("second");
    await command(second, "open", ["https://example.com/"]);
    const secondTab = second.current;
    expect(secondTab).toBe("T-CLI-2");
    world.closeWindow(hidden);
    expect(second.current).toBe(secondTab);
    expect(second.lostTab).toBeNull();
    expect((await command(second, "get", ["url"])).text).toBe("https://example.com/");
    expect(second.notice).toBeNull();
    expect((await command(first, "get", ["url"])).text).toBe("https://www.google.com/");
    expect(first.current).toBe("T-CLI-3");
    expect(first.current).not.toBe(second.current);
    expect(first.opened.has(secondTab as string)).toBe(false);
    expect(second.opened.has(first.current as string)).toBe(false);
  });

  test("with no extension page open the session asks nothing about windows, so a lost tab stays tab_gone", async () => {
    const world = new Windows();
    const plain = world.lastActive;
    const state = world.session("s1");
    await command(state, "open", ["https://www.google.com/"]);
    const methods = (state.browser as unknown as FakeBrowser).methods();
    expect(methods).not.toContain("Browser.getWindowForTarget");
    expect(state.tabWindows.size).toBe(0);
    world.closeWindow(plain);
    const failure = await failureOf(() => command(state, "get", ["url"]));
    expect(failure.code).toBe("tab_gone");
    expect((state.browser as unknown as FakeBrowser).methods()).not.toContain("Browser.getWindowBounds");
    expect(createCount(state)).toBe(1);
  });

  test("a cross-origin navigation that keeps the target keeps the session's tab", async () => {
    const { world } = startup();
    const state = world.session("s1");
    await command(state, "open", ["https://www.google.com/"]);
    state.onEvent("Target.targetInfoChanged", { targetInfo: { targetId: "T-CLI-1", type: "page", url: "https://accounts.google.com/", title: "Sign in" } }, null);
    expect(state.current).toBe("T-CLI-1");
    expect(state.lostTab).toBeNull();
    await command(state, "open", ["https://other.example/"]);
    expect(state.current).toBe("T-CLI-1");
    expect(createCount(state)).toBe(1);
  });
});
