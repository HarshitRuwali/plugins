import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import "./libc-loaded.ts";
import { dispatch } from "../src/browse/commands/all.ts";
import { borrowedDepth } from "../src/browse/commands/borrowed.ts";
import { Ctx } from "../src/browse/commands/ctx.ts";
import type { State } from "../src/browse/state/state.ts";
import { cdpError, FakeBrowser, stateWith, timeout } from "./m3/core-helpers.ts";
import { PROGRAM } from "./m3/daemon-helpers.ts";
import { browserPath, type Place, Rig } from "./old-calls/rig.ts";

setDefaultTimeout(60_000);

const PAGE = "http://127.0.0.1/page.html";
const NEXT = "http://127.0.0.1/next.html";
const SETTLE_LIMIT_MS = 1_500;
const SLACK_MS = 1_500;

type Traffic = (send: (method: string, params: Record<string, unknown>) => void, note: (what: string) => void) => void;

const request = (id: string, type: string, name: string) => ({ requestId: id, type, frameId: "FRAME-MAIN", request: { url: `http://127.0.0.1/${name}`, method: "GET" } });

const lateFetch: Traffic = (send, note) => {
  send("Network.requestWillBeSent", request("late", "Fetch", "data"));
  setTimeout(() => {
    note("answered");
    send("Network.loadingFinished", { requestId: "late" });
  }, 250);
};

const NAVIGATIONS: Record<string, string[]> = {
  open: [NEXT],
  "tab new": ["new", NEXT],
  "window new": ["new", NEXT],
  back: [],
  forward: [],
  reload: [],
  a11y: [NEXT],
  "diff url": ["url", NEXT, PAGE],
  "diff url --wait-until load": ["url", NEXT, PAGE, "--wait-until", "load"],
};
const AT_LOAD = "diff url --wait-until load";

function arrives(traffic: Traffic, lostSession = false): { state: State; browser: FakeBrowser; notes: string[]; watching: () => number } {
  const notes: string[] = [];
  let loads = 0;
  let lose = lostSession;
  let state: State;
  const arrive = (session: string | null, url: string) => {
    const page = [...state.pages.values()].find((one) => one.session === session);
    if (page === undefined) throw new Error(`no page on ${session}`);
    loads += 1;
    const loader = `LOADER-${loads + 1}`;
    const frame = page.mainFrame as string;
    const send = (method: string, params: Record<string, unknown>) => state.onEvent(method, params, session);
    setImmediate(() => {
      send("Page.frameNavigated", { frame: { id: frame, loaderId: loader, url } });
      traffic(send, (what) => notes.push(what));
      for (const name of ["DOMContentLoaded", "load"]) send("Page.lifecycleEvent", { frameId: frame, loaderId: loader, name });
    });
    return loader;
  };
  const browser = new FakeBrowser((method, params, session) => {
    if (method === "Target.createTarget") return { targetId: "MADE" };
    if (method === "Page.getNavigationHistory") return { currentIndex: 1, entries: [{ url: PAGE }, { url: PAGE }, { url: PAGE }] };
    if (method === "Page.navigate" && lose) {
      lose = false;
      return cdpError(method, "Session with given id not found.");
    }
    if (method === "Page.navigate") return { loaderId: arrive(session, String(params["url"])) };
    if (method === "Page.reload") arrive(session, PAGE);
    if (method === "Runtime.callFunctionOn" && String(params["functionDeclaration"]).includes("history.go")) arrive(session, NEXT);
    if (method === "Accessibility.getFullAXTree") return { nodes: [{ nodeId: "1", role: { value: "RootWebArea" }, childIds: ["2"], backendDOMNodeId: 1 }, { nodeId: "2", parentId: "1", role: { value: "button" }, name: { value: "Go" }, childIds: [], backendDOMNodeId: 2 }] };
    if (method === "DOM.describeNode") return { node: { nodeName: "BUTTON" } };
    if (method === "Runtime.callFunctionOn" && String(params["functionDeclaration"]).includes("ardiaBrowse.scope")) return { result: { type: "string", value: "" } };
    if (method === "Page.getFrameTree") {
      const page = [...(state?.pages.values() ?? [])].find((one) => one.session === session);
      const url = page?.url || PAGE;
      return { frameTree: { frame: { id: "FRAME-MAIN", loaderId: `LOADER-${loads + 1}`, url, name: "" }, childFrames: [] } };
    }
    return undefined;
  });
  state = stateWith(browser);
  state.current = "TARGET";
  state.opened.add("TARGET");
  state.topCommand = "script";
  return { state, browser, notes, watching: () => state.listeners.length };
}

async function run(state: State, name: string, options: Record<string, unknown> = {}): Promise<number> {
  await state.page("TARGET");
  const command = name.split(" ")[0] as string;
  const started = performance.now();
  await dispatch(new Ctx(state, options, "/", {}, null, command), command, NAVIGATIONS[name] as string[]);
  return performance.now() - started;
}

describe("a navigation in a script returns once the page it reached has settled", () => {
  for (const name of Object.keys(NAVIGATIONS).filter((one) => one !== AT_LOAD)) {
    test(`${name} waits for a request the page started before it loaded`, async () => {
      const { state, notes, watching } = arrives(lateFetch);
      const before = watching();
      await run(state, name);
      expect(notes).toEqual(name === "diff url" ? ["answered", "answered"] : ["answered"]);
      expect(watching()).toBe(before);
    });
  }

  test("--no-changes and an explicit --wait-until load keep returning at load", async () => {
    for (const [name, options, urls] of [["open", { no_changes: true }, [NEXT]], [AT_LOAD, {}, [NEXT, PAGE]]] as const) {
      const { state, browser, notes } = arrives(lateFetch);
      await run(state, name, options);
      expect(browser.sent.filter((one) => one.method === "Page.navigate").map((one) => one.params["url"])).toEqual([...urls]);
      expect(notes).toEqual([]);
      expect(browser.methods()).not.toContain("Network.enable");
    }
  });

  test("a navigation sent again on a new session is watched there from its start", async () => {
    const { state, browser, notes } = arrives(lateFetch, true);
    await run(state, "open");
    expect(notes).toEqual(["answered"]);
    const sent = browser.sent.filter((one) => ["Network.enable", "Page.navigate"].includes(one.method));
    expect(sent.map((one) => one.method)).toEqual(["Network.enable", "Page.navigate", "Network.enable", "Page.navigate"]);
    expect(sent[2]?.session).toBe(sent[3]?.session as string);
    expect(sent[3]?.session).not.toBe(sent[1]?.session as string);
  });

  test.each(["TARGET", "OWN"])("a step someone else makes in a borrowed tab during the wait isn't taken for the session's own (session on %s)", async (current) => {
    const { state, browser } = arrives(lateFetch);
    const entries = [{ id: 1, url: PAGE }];
    const answer = browser.script;
    Object.assign(browser, {
      script: (method: string, params: Record<string, unknown>, at: string | null) => {
        if (method === "Page.getNavigationHistory") return { currentIndex: entries.length - 1, entries: [...entries] };
        if (method === "Page.navigate") {
          entries.push({ id: 2, url: NEXT });
          setTimeout(() => entries.push({ id: 3, url: `${NEXT}#theirs` }), 100);
        }
        return answer(method, params, at);
      },
    });
    state.opened.clear();
    state.attached = "TARGET";
    await state.page("TARGET");
    state.current = current;
    await dispatch(new Ctx(state, {}, "/", {}, null, "open"), "open", ["--here", NEXT]);
    expect(entries).toHaveLength(3);
    expect(borrowedDepth(state, "TARGET")).toBe(1);
    await expect(dispatch(new Ctx(state, {}, "/", {}, null, "back"), "back", [])).rejects.toThrow("so it won't go back in it");
  });

  test("a history that can't be read after the load leaves the session no step back in a borrowed tab", async () => {
    const { state, browser } = arrives(lateFetch);
    const answer = browser.script;
    let reads = 0;
    Object.assign(browser, {
      script: (method: string, params: Record<string, unknown>, at: string | null) => {
        if (method !== "Page.getNavigationHistory") return answer(method, params, at);
        reads += 1;
        if (reads === 2) return cdpError(method, "Internal error");
        return { currentIndex: reads === 1 ? 0 : 1, entries: [{ id: 1, url: PAGE }, { id: 2, url: NEXT }].slice(0, reads === 1 ? 1 : 2) };
      },
    });
    state.opened.clear();
    state.attached = "TARGET";
    await state.page("TARGET");
    await dispatch(new Ctx(state, {}, "/", {}, null, "open"), "open", ["--here", NEXT]);
    expect(reads).toBe(2);
    expect(borrowedDepth(state, "TARGET")).toBe(0);
  });

  test("a page too busy to be watched is left within a second, and isn't marked as unanswered", async () => {
    const { state, browser, notes } = arrives(lateFetch);
    const page = await state.page("TARGET");
    const send = browser.send.bind(browser);
    const waits: unknown[] = [];
    browser.send = async (method, params, options = {}) => {
      if (method !== "Network.enable") return send(method, params, options);
      waits.push(options.timeout);
      throw timeout(method, options.timeout ?? 30);
    };
    await run(state, "open");
    expect(waits.length).toBeGreaterThan(0);
    for (const wait of waits) expect(wait).toBeLessThanOrEqual(1);
    expect(page.unansweredAt).toBe(0);
    expect(browser.methods()).toContain("Page.navigate");
    expect(browser.methods()).not.toContain("Network.disable");
    expect(notes).toEqual([]);
  });

  test("back checks the history entry after the watch is set up, right before it moves", async () => {
    const { state, browser } = arrives(lateFetch);
    await run(state, "back");
    const methods = browser.methods();
    const checked = methods.indexOf("Page.getNavigationHistory");
    expect(methods.lastIndexOf("Network.enable")).toBeLessThan(checked);
    expect(methods[checked + 1]).toMatch(/^(Runtime|Page)\./u);
  });
});

describe("traffic that never ends doesn't hold a navigation", () => {
  test("streams, images and beacons are passed by", async () => {
    const { state } = arrives((send) => {
      send("Network.requestWillBeSent", request("sse", "EventSource", "stream"));
      send("Network.requestWillBeSent", request("ws", "WebSocket", "socket"));
      send("Network.requestWillBeSent", request("img", "Image", "a.png"));
      send("Network.requestWillBeSent", request("ping", "Ping", "beacon"));
    });
    expect(await run(state, "open")).toBeLessThan(SETTLE_LIMIT_MS);
  });

  test("a long-poll that is never answered stops holding it at the limit", async () => {
    const { state } = arrives((send) => send("Network.requestWillBeSent", request("poll", "Fetch", "poll")));
    const took = await run(state, "open");
    expect(took).toBeGreaterThan(SETTLE_LIMIT_MS * 0.8);
    expect(took).toBeLessThan(SETTLE_LIMIT_MS + SLACK_MS);
  });

  test("a page that polls all the time stops holding it at the limit", async () => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const { state } = arrives((send) => {
      let polls = 0;
      timer = setInterval(() => {
        const id = `poll-${(polls += 1)}`;
        send("Network.requestWillBeSent", request(id, "Fetch", "poll"));
        send("Network.loadingFinished", { requestId: id });
      }, 20);
    });
    try {
      expect(await run(state, "open")).toBeLessThan(SETTLE_LIMIT_MS + SLACK_MS);
    } finally {
      clearInterval(timer);
    }
  });
});

const SETTLES_ITSELF: Record<string, string> = {
  "commands/core.ts": 'await navigate(ctx, target, "about:blank");',
  "auth/vault.ts": "if (!origins.has(originOfFrame(page, page.mainFrame) ?? \"\")) await navigate(ctx, page, meta[\"url\"]);",
  "commands/read.ts": "await navigate(ctx, page, normalizeUrl(args[0] as string));",
  "capture/network.ts": "await navigate(ctx, page, page.url);",
  "capture/record.ts": "await navigate(ctx, page, normalizeUrl(args[2] as string));",
};

test("every command that opens an address says how its page settles", () => {
  const root = path.join(import.meta.dirname, "..", "src", "browse");
  const bare: [string, string][] = [];
  for (const file of fs.readdirSync(root, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".ts"))) {
    for (const line of fs.readFileSync(path.join(root, file), "utf8").split("\n")) {
      if (/\bnavigate\(ctx, /u.test(line) && !/=> navigate\(ctx, /u.test(line)) bare.push([file, line.trim()]);
    }
  }
  expect(Object.fromEntries(bare)).toEqual(SETTLES_ITSELF);
  expect(bare).toHaveLength(Object.keys(SETTLES_ITSELF).length);
});

const chrome = browserPath();
const ADD = `document.body.insertAdjacentHTML('beforeend', '<h2 class=late>late</h2>')`;

describe.skipIf(chrome === undefined)("against a real browser", () => {
  let rig: Rig;
  let place: Place;
  let site: ReturnType<typeof Bun.serve>;

  beforeAll(async () => {
    rig = await Rig.open(chrome as string);
    place = await rig.place("arrival", "plain");
    site = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 60,
      async fetch(asked) {
        const at = new URL(asked.url);
        const delay = Number(at.searchParams.get("d"));
        if (at.pathname === "/data") {
          await Bun.sleep(delay);
          return new Response("ok");
        }
        if (at.pathname === "/stream") return new Response(new ReadableStream({ start: (out) => out.enqueue(": open\n\n") }), { headers: { "content-type": "text/event-stream" } });
        const go = `const go = () => fetch('/data?d=${delay}').then(() => ${ADD});`;
        const start = at.searchParams.get("on") === "click" ? "b.onclick = go" : at.pathname === "/live" ? "new EventSource('/stream'); go()" : "go()";
        return new Response(`<!doctype html><button id=b>b</button><script>${go} ${start}</script>`, { headers: { "content-type": "text/html" } });
      },
    });
  });

  afterAll(async () => {
    await rig?.run(PROGRAM, ["browse", "--port", String(place.port), "--session", "arrival", "close"], place).catch(() => undefined);
    await place?.done();
    site?.stop(true);
    rig?.close();
  });

  test("late content is there after withTab, withTabs, goto, reload, back, forward and click, also beside a stream", async () => {
    const source = `
      const count = p => p.evaluate(() => document.querySelectorAll('.late').length);
      const at = 'http://127.0.0.1:${site.port}';
      const url = at + '/?d=250';
      return {
        withTab: await withTab(url, count),
        withTabs: await withTabs([url, url + '&n=2'], ps => Promise.all(ps.map(count))),
        goto: await withTab('about:blank', async p => { await p.goto(url); return count(p); }),
        reload: await withTab(url, async p => { await p.reload(); return count(p); }),
        history: await withTab(url, async p => {
          await p.goto(url + '&n=3');
          await p.back();
          const back = await count(p);
          await p.forward();
          return [back, await count(p)];
        }),
        click: await withTab(url + '&on=click', async p => { await p.click('#b'); return count(p); }),
        stream: await withTab(at + '/live?d=250', count),
      };`;
    const answer = await rig.run(PROGRAM, ["browse", "--port", String(place.port), "--session", "arrival", "script", "--close", "--json"], place, source);
    expect({ exit: answer.exit, err: answer.err }).toEqual({ exit: 0, err: "" });
    expect(JSON.parse(answer.out).data.value).toEqual({ withTab: 1, withTabs: [1, 1], goto: 1, reload: 1, history: [1, 1], click: 1, stream: 1 });
  });
});
