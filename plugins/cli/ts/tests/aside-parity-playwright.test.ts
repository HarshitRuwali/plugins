import { describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import { takeRunner, whenReady } from "../src/browse/script/host.ts";
import { entry } from "../src/browse/changes/report.ts";
import { labelFrames } from "../src/browse/snapshot/collect.ts";
import { attrs, render, renderListed } from "../src/browse/snapshot/render.ts";
import { CHILD_FRAME, FRAME_HANDLE, FRAME_SRC, Node } from "../src/browse/snapshot/tree.ts";
import { State } from "../src/browse/state/state.ts";

type Answer = Record<string, unknown>;

async function runMock(source: string, handler: (request: Record<string, unknown>) => Answer) {
  const { runner } = takeRunner();
  const requests: Record<string, unknown>[] = [];
  try {
    expect(await whenReady(runner)).toBeGreaterThanOrEqual(0);
    runner.send({ type: "start", source, state: "{}", readBatch: 100, stateLimit: 1024 * 1024, repl: true, spill: 0 });
    for (;;) {
      const event = await runner.next();
      if (event.type === "request") {
        const request = JSON.parse(event.request) as Record<string, unknown>;
        requests.push(request);
        runner.send({ type: "reply", id: request["id"] as number, answer: JSON.stringify(handler(request)) });
      } else if (event.type === "done") {
        return { requests, result: JSON.parse(event.result) as Record<string, unknown> };
      } else if (event.type === "exit") {
        throw new Error(`runner exited early: ${String(event.code ?? event.signal)}`);
      }
    }
  } finally {
    runner.kill();
  }
}

const ok = (data: unknown = {}, text = ""): Answer => ({ ok: true, text, data });
const argvOf = (request: Record<string, unknown>) => (Array.isArray(request["argv"]) ? (request["argv"] as string[]) : []);
const calls = (requests: Record<string, unknown>[]) => requests.filter((request) => request["op"] === "call").map(argvOf);

describe("page.waitForEvent in the prelude", () => {
  test("popup resolves to a target-bound page handle", async () => {
    const { requests, result } = await runMock('const p = await page.waitForEvent("popup"); return [p.targetId, p.tabId, String(p.url()), p.owned]', (request) =>
      request["op"] === "waitEvent" ? ok({ event: "popup", targetId: "P9", tabId: "t9", url: "https://pop.test/", title: "Pop" }) : ok(),
    );
    expect(result["value"]).toEqual(["P9", "t9", "https://pop.test/", false]);
    const wait = requests.find((request) => request["op"] === "waitEvent") as Record<string, unknown>;
    expect(wait["event"]).toBe("popup");
    expect(wait["target"]).toBeUndefined();
    expect(Number(wait["timeout"])).toBeGreaterThan(29_000);
    expect(Number(wait["timeout"])).toBeLessThanOrEqual(30_000);
    expect(wait["since"]).toBeUndefined();
  });

  test("a popup the session's own input opened is owned, so closeTabs closes it", async () => {
    const answer = (openedBySession: boolean) => (request: Record<string, unknown>) =>
      request["op"] === "waitEvent" ? ok({ event: "popup", targetId: "P9", tabId: "t9", url: "https://pop.test/", title: "Pop", openedBySession }) : ok();
    const source = 'const p = await page.waitForEvent("popup"); await closeTabs({ keep: [] }); return p.owned';
    const owned = await runMock(source, answer(true));
    expect(owned.result["value"]).toBe(true);
    expect(calls(owned.requests)).toEqual([["tab", "close", "P9"]]);
    const borrowed = await runMock(source, answer(false));
    expect(borrowed.result["value"]).toBe(false);
    expect(calls(borrowed.requests)).toEqual([]);
  });

  test("a tab handle waits on its own target with the given timeout", async () => {
    const source = 'const t = await openTab("https://a.test/"); const d = await t.waitForEvent("download", 5000); return [d.filename, d.suggestedFilename(), String(d.url), d.url(), d.state]';
    const { requests, result } = await runMock(source, (request) => {
      if (request["op"] === "waitEvent") return ok({ event: "download", filename: "r.csv", state: "inProgress", url: "https://a.test/r.csv", guid: "G" });
      return ok({ targetId: "TA", tabId: "t2", url: "https://a.test/", openedBySession: true });
    });
    expect(result["value"]).toEqual(["r.csv", "r.csv", "https://a.test/r.csv", "https://a.test/r.csv", "inProgress"]);
    const wait = requests.find((request) => request["op"] === "waitEvent") as Record<string, unknown>;
    expect(wait["target"]).toBe("TA");
    expect(Number(wait["timeout"])).toBeGreaterThan(4000);
  });

  test("a dialog can be accepted with text and dismissed on its page", async () => {
    const source = 'const d = await page.waitForEvent("dialog"); await d.accept("Ada"); const e = await page.waitForEvent("dialog"); await e.dismiss(); return [d.type(), String(d.message), d.defaultValue(), d.autoAccepted, JSON.stringify(d)]';
    const { requests, result } = await runMock(source, (request) =>
      request["op"] === "waitEvent" ? ok({ event: "dialog", type: "prompt", message: "Name?", defaultValue: "guest", autoAccepted: false }) : ok(),
    );
    expect(result["value"]).toEqual(["prompt", "Name?", "guest", false, '{"type":"prompt","message":"Name?","defaultValue":"guest","autoAccepted":false}']);
    expect(calls(requests)).toEqual([["dialog", "accept", "Ada"], ["dialog", "dismiss"]]);
  });

  test("a dialog answers on the tab it opened on, even after the script moved to another tab", async () => {
    const source = 'const d = await page.waitForEvent("dialog"); await useTab("t2"); await d.accept("yes"); await d.dismiss(); return "ok"';
    const { requests, result } = await runMock(source, (request) => {
      if (request["op"] === "waitEvent") return ok({ event: "dialog", type: "prompt", message: "Sure?", defaultValue: "", autoAccepted: false, targetId: "T1" });
      return ok({ targetId: "T2", tabId: "t2", url: "https://two.test/" });
    });
    expect(result["value"]).toBe("ok");
    const answers = requests.filter((request) => argvOf(request)[0] === "dialog");
    expect(answers.map(argvOf)).toEqual([["dialog", "accept", "yes"], ["dialog", "dismiss"]]);
    expect(answers.map((request) => request["target"])).toEqual(["T1", "T1"]);
  });

  test("an alert Ardia already accepted needs no answer", async () => {
    const { requests, result } = await runMock('const d = await page.waitForEvent("dialog"); await d.accept(); return d.autoAccepted', (request) =>
      request["op"] === "waitEvent" ? ok({ event: "dialog", type: "alert", message: "Hi", defaultValue: "", autoAccepted: true }) : ok(),
    );
    expect(result["value"]).toBe(true);
    expect(calls(requests)).toEqual([]);
  });

  test("a predicate keeps waiting until an event matches", async () => {
    let round = 0;
    const source = 'const p = await page.waitForEvent("popup", { predicate: (tab) => String(tab.url()).includes("/two") }); return p.targetId';
    const { requests, result } = await runMock(source, (request) => {
      if (request["op"] !== "waitEvent") return ok();
      round += 1;
      return ok({ event: "popup", targetId: `P${round}`, tabId: `t${round}`, url: round === 1 ? "https://x.test/one" : "https://x.test/two", since: 7 });
    });
    expect(result["value"]).toBe("P2");
    const waits = requests.filter((request) => request["op"] === "waitEvent");
    expect(waits.length).toBe(2);
    expect(waits[1]?.["since"]).toBe(7);
  });

  test("retries after a rejected event share one default deadline instead of starting a fresh 30 seconds", async () => {
    let round = 0;
    const source = 'try { await page.waitForEvent("popup", () => new Promise((resolve) => setTimeout(() => resolve(false), 40))); return "no"; } catch (e) { return e.code; }';
    const { requests, result } = await runMock(source, (request) => {
      if (request["op"] !== "waitEvent") return ok();
      round += 1;
      if (round < 3) return ok({ event: "popup", targetId: `P${round}`, tabId: `t${round}`, url: "https://x.test/", since: 4 });
      return { ok: false, error: "No popup event came within 30s", code: "timeout" };
    });
    expect(result["value"]).toBe("timeout");
    const timeouts = requests.filter((request) => request["op"] === "waitEvent").map((request) => Number(request["timeout"]));
    expect(timeouts.length).toBe(3);
    expect(timeouts.every((left) => left > 0 && left <= 30_000)).toBe(true);
    expect(timeouts[1]).toBeLessThan(timeouts[0] as number);
    expect(timeouts[2]).toBeLessThan(timeouts[1] as number);
  });

  test("an expired deadline ends the wait, even while a slow predicate runs and more events are queued", async () => {
    const source =
      'const began = Date.now(); try { await page.waitForEvent("popup", { timeout: 200, predicate: () => new Promise((resolve) => setTimeout(() => resolve(false), 600)) }); return "no"; } catch (e) { return [e.code, Date.now() - began < 550]; }';
    const { requests, result } = await runMock(source, (request) =>
      request["op"] === "waitEvent" ? ok({ event: "popup", targetId: "P1", tabId: "t1", url: "https://x.test/", since: 2 }) : ok(),
    );
    expect(result["value"]).toEqual(["timeout", true]);
    expect(requests.filter((request) => request["op"] === "waitEvent").length).toBe(1);
  });

  test("an event name it can't wait for is a TypeError and sends nothing", async () => {
    const { requests, result } = await runMock('try { await page.waitForEvent("request"); return "no"; } catch (e) { return [e.name, e.message]; }', () => ok());
    expect(result["value"]).toEqual(["TypeError", 'page.waitForEvent() takes "popup", "download", "dialog", like page.waitForEvent("popup")']);
    expect(requests).toEqual([]);
  });
});

describe("page.context() in the prelude", () => {
  test("pages() lists known handles at once and every tab when awaited", async () => {
    const source = "const c = page.context(); const now = c.pages().length; const all = await c.pages(); return [c === page.context(), now, all.map((p) => p.targetId), all.every((p) => typeof p.goto === 'function')]";
    const { result } = await runMock(source, (request) =>
      argvOf(request).join(" ") === "tab list" ? ok({ tabs: [{ tabId: "t1", targetId: "A", url: "https://a.test/", openedBySession: true }, { tabId: "t2", targetId: "B", url: "https://b.test/" }] }) : ok(),
    );
    expect(result["value"]).toEqual([true, 1, ["A", "B"], true]);
  });

  test("newPage, cookies and clearCookies map to tab new, the browser's own cookie store filtered by address, and cookies clear", async () => {
    const source =
      'const c = page.context(); const p = await c.newPage("https://n.test/"); const all = await c.cookies(); const some = await c.cookies(["https://a.test/app/x", "http://b.test/"]); await c.clearCookies(); return [p.targetId, all.length, some.map((row) => row.name), c.browser()]';
    const store = [
      { name: "a", domain: "a.test", path: "/", secure: true },
      { name: "sub", domain: ".a.test", path: "/app", secure: false },
      { name: "other-path", domain: "a.test", path: "/admin", secure: false },
      { name: "b-secure", domain: "b.test", path: "/", secure: true },
      { name: "b", domain: ".b.test", path: "/", secure: false },
      { name: "c", domain: "c.test", path: "/", secure: false },
    ];
    const { requests, result } = await runMock(source, (request) => {
      const argv = argvOf(request);
      if (argv[0] === "tab" && argv[1] === "new") return ok({ targetId: "N1", tabId: "t5", url: "https://n.test/", openedBySession: true });
      if (argv[0] === "cdp" && argv[1] === "Storage.getCookies") return ok({ result: { cookies: store } });
      return ok();
    });
    expect(result["value"]).toEqual(["N1", 6, ["a", "sub", "b"], null]);
    const issued = calls(requests);
    expect(issued[0]).toEqual(["tab", "new", "https://n.test/"]);
    expect(issued.filter((argv) => argv[0] === "cdp")).toEqual([
      ["cdp", "Storage.getCookies", "--target", "browser"],
      ["cdp", "Storage.getCookies", "--target", "browser"],
    ]);
    expect(issued.some((argv) => argv[0] === "cookies" && argv[1] === "get")).toBe(false);
    expect(issued.at(-1)).toEqual(["cookies", "clear"]);
  });
});

describe("Playwright page and locator methods models reach for", () => {
  test("viewportSize reads the window size and setViewportSize sets it", async () => {
    const { requests, result } = await runMock("await page.setViewportSize({ width: 800, height: 600 }); return await page.viewportSize()", (request) =>
      request["op"] === "evaluate" ? ok({ result: { width: 800, height: 600 } }) : ok({}, "✓ Viewport set"),
    );
    expect(result["value"]).toEqual({ width: 800, height: 600 });
    expect(calls(requests)).toEqual([["set", "viewport", "800", "600"]]);
    expect(String((requests.find((request) => request["op"] === "evaluate") as Record<string, unknown>)["fn"] ?? "")).toContain("innerWidth");
  });

  test("every standard method is a function on page and on locators", async () => {
    const source = `
      const pageNames = ["context", "waitForEvent", "getByAltText", "getByTitle", "setViewportSize", "viewportSize", "locator", "getByRole", "getByText", "getByLabel", "getByPlaceholder", "getByTestId"];
      const locatorNames = ["all", "first", "last", "nth", "allInnerTexts", "allTextContents", "isVisible", "isEnabled", "isChecked", "count", "filter", "getByAltText", "getByTitle"];
      const loc = page.locator("li");
      return [pageNames.filter((name) => typeof page[name] !== "function"), locatorNames.filter((name) => typeof loc[name] !== "function"), loc.first().selector, loc.last().selector, loc.nth(2).selector, page.getByAltText("Logo", { exact: true }).selector, page.getByTitle("Help").selector];
    `;
    const { result } = await runMock(source, () => ok());
    expect(result["value"]).toEqual([[], [], "li >> nth=0", "li >> nth=-1", "li >> nth=2", '[alt="Logo"]', '[title*="Help" i]']);
  });

  test("locator.all, allInnerTexts and state checks read the page", async () => {
    const source = 'const loc = page.locator(".row"); const all = await loc.all(); return [all.map((l) => l.selector), await loc.allInnerTexts(), await loc.allTextContents(), await loc.first().isVisible(), await loc.isEnabled(), await loc.isChecked()]';
    const { result } = await runMock(source, (request) => {
      const argv = argvOf(request);
      if (argv[0] === "get" && argv[1] === "count") return ok({ count: 2 });
      if (argv[0] === "get" && argv[1] === "texts") return ok({ texts: ["a", "b"] });
      if (argv[0] === "is" && argv[1] === "visible") return ok({ visible: true });
      if (argv[0] === "is" && argv[1] === "enabled") return ok({ enabled: true });
      if (argv[0] === "is" && argv[1] === "checked") return ok({ checked: false });
      return ok();
    });
    expect(result["value"]).toEqual([[".row >> nth=0", ".row >> nth=1"], ["a", "b"], ["a", "b"], true, true, false]);
  });
});

describe("snapshot focused state and frame handles", () => {
  const focusedButton = () => new Node("button", "Save", "", new Map([["focused", true]]), 5, [], "e3");

  test("the focused control says focused in the snapshot listing", () => {
    expect(render([focusedButton(), new Node("button", "Cancel", "", new Map(), 6, [], "e4")], { interactive: true })).toBe('- button "Save" [focused, ref=e3]\n- button "Cancel" [ref=e4]');
    expect(render([focusedButton()], {})).toBe('- button "Save" [focused, ref=e3]');
  });

  test("focus stays out of change reports and of the keys diffs match lines on", () => {
    expect(attrs(focusedButton(), false)).toEqual(["ref=e3"]);
    const [listed] = renderListed([focusedButton()], null, false);
    expect(listed?.text).toBe('- button "Save" [focused, ref=e3]');
    expect(listed?.key).toBe('button "Save"');
  });

  test("a node without a ref never shows focused", () => {
    expect(render([new Node("StaticText", "Hello", "", new Map([["focused", true]]))], {})).toBe('- StaticText "Hello"');
  });

  test("an iframe line names its frame handle, and its src when it has no name", () => {
    const inner = new Node("button", "Pay", "", new Map(), 9, [], "f1e7");
    const frame = new Node("Iframe", "", "", new Map<string | null, unknown>([[FRAME_HANDLE, "f1"], [FRAME_SRC, "https://pay.test/embed?a=1, b]"]]), 8, [inner], "e5");
    expect(render([frame], { interactive: true })).toBe('- Iframe [ref=e5, frame=f1, src=https://pay.test/embed?a=1%20b]\n  - button "Pay" [ref=f1e7]');
    const named = new Node("Iframe", "Checkout", "", new Map<string | null, unknown>([[FRAME_HANDLE, "f2"], [FRAME_SRC, "https://pay.test/"]]), 8, [], "e6");
    expect(render([named], { interactive: true })).toBe('- Iframe "Checkout" [ref=e6, frame=f2]');
  });

  test("an iframe's src never shows a session or token value from its query or fragment", () => {
    const frame = new Node("Iframe", "", "", new Map<string | null, unknown>([[FRAME_HANDLE, "f3"], [FRAME_SRC, "https://embed.test/w?session=private-session&lang=en#access_token=abc"]]), 8, [], "e7");
    const shown = render([frame], { interactive: true });
    expect(shown).toBe("- Iframe [ref=e7, frame=f3, src=https://embed.test/w?session=…&lang=en#…]");
    expect(shown).not.toContain("private-session");
    expect(shown).not.toContain("abc");
  });

  test("an iframe's src never shows a token hidden behind percent-encoded separators", () => {
    const sources: [string, string][] = [
      ["https://embed.test/w#access_token%3DSECRET1", "https://embed.test/w#…"],
      ["https://embed.test/w#state%253DSECRET2", "https://embed.test/w#…"],
      ["https://embed.test/w?access_token%3DSECRET3&lang=en", "https://embed.test/w?…&lang=en"],
      ["https://embed.test/w?next=%2Fcb%3Fcode%3DSECRET4&lang=en", "https://embed.test/w?next=…&lang=en"],
      ["https://embed.test/w?q=1%26session%3DSECRET5", "https://embed.test/w?q=…"],
    ];
    for (const [src, shown] of sources) {
      const frame = new Node("Iframe", "", "", new Map<string | null, unknown>([[FRAME_HANDLE, "f4"], [FRAME_SRC, src]]), 8, [], "e8");
      const line = render([frame], { interactive: true });
      expect(line).toBe(`- Iframe [ref=e8, frame=f4, src=${shown}]`);
      expect(line).not.toContain("SECRET");
    }
  });

  test("an iframe's src never shows a session id kept in a path parameter", () => {
    const frame = new Node("Iframe", "", "", new Map<string | null, unknown>([[FRAME_HANDLE, "f6"], [FRAME_SRC, "https://ex.test/e;jsessionid=SECRET6;v=2?x=1"]]), 8, [], "e10");
    const shown = render([frame], { interactive: true });
    expect(shown).toBe("- Iframe [ref=e10, frame=f6, src=https://ex.test/e;jsessionid=…;v=2?x=1]");
  });

  test("a change report row keeps the frame handle but not the iframe's src, so a src that rotates isn't reported as a change", () => {
    const before = new Node("Iframe", "", "", new Map<string | null, unknown>([[FRAME_HANDLE, "f7"], [FRAME_SRC, "https://ads.test/slot?t=1"]]), 8, [], "e11");
    const after = new Node("Iframe", "", "", new Map<string | null, unknown>([[FRAME_HANDLE, "f7"], [FRAME_SRC, "https://ads.test/slot?t=2"]]), 8, [], "e11");
    expect(entry(0, before).attrs).toEqual(["frame=f7"]);
    expect(entry(0, before).line).toBe(entry(0, after).line);
  });

  test("an iframe's src keeps the brackets of an IPv6 host", () => {
    const frame = new Node("Iframe", "", "", new Map<string | null, unknown>([[FRAME_HANDLE, "f5"], [FRAME_SRC, "https://[::1]:8080/a b]c"]]), 8, [], "e9");
    expect(render([frame], { interactive: true })).toBe("- Iframe [ref=e9, frame=f5, src=https://[::1]:8080/a%20b%20c]");
  });

  test("labelFrames gives only frames that already have refs a handle, without numbering new ones", () => {
    const state = new State({ session: "frames", key: "", browseFd: null, noAutoDialog: false, pinTab: false }, () => Promise.reject(new Error("unused")));
    const page = {
      targetId: "T1",
      mainFrame: "MAIN",
      frames: new Map([
        ["CHILD", { id: "CHILD", url: "https://ads.test/slot" }],
        ["EMPTY", { id: "EMPTY", url: "https://empty.test/" }],
      ]),
    };
    expect(state.framePrefix(page as never, "CHILD")).toBe("f1");
    const withRefs = new Node("Iframe", "", "", new Map<string | null, unknown>([[CHILD_FRAME, "CHILD"]]), 3, [], "e1");
    const withoutRefs = new Node("Iframe", "", "", new Map<string | null, unknown>([[CHILD_FRAME, "EMPTY"]]), 4, [], "e2");
    labelFrames(state, page as never, [withRefs, withoutRefs]);
    expect(withRefs.props.get(FRAME_HANDLE)).toBe("f1");
    expect(withRefs.props.get(FRAME_SRC)).toBe("https://ads.test/slot");
    expect(withoutRefs.props.get(FRAME_HANDLE)).toBeUndefined();
    expect(state.framePrefix(page as never, "EMPTY")).toBe("f2");
    expect(state.knownFramePrefix(page as never, "MAIN")).toBeNull();
  });
});
