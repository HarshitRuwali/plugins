import { afterEach, describe, expect, test } from "bun:test";
import { cmdRead } from "../src/browse/commands/read-page.ts";
import { BrowseError, Usage } from "../src/browse/daemon-errors.ts";
import { type PageRecord, readers, TRY_FETCH_SECONDS } from "../src/browse/read/pages.ts";
import type { Page } from "../src/browse/state/page.ts";
import { State } from "../src/browse/state/state.ts";
import { clean as cleanMetrics } from "../src/browse/metrics.ts";

const origReadIn = readers.readIn;
const origFetchInTab = readers.fetchInTab;
const origMakePage = readers.makePage;

afterEach(() => {
  readers.readIn = origReadIn;
  readers.fetchInTab = origFetchInTab;
  readers.makePage = origMakePage;
});

function makeState(sessionUrl: string | null): {
  state: State;
  createdTargets: string[];
  activeAdopted: boolean[];
} {
  const createdTargets: string[] = [];
  const activeAdopted: boolean[] = [];
  const state = new State({} as never, {} as never);
  (state as unknown as { registry: Record<string, unknown> }).registry = {
    claimOrphans: () => [],
    reserveTemporary: () => "slot-1",
    noteTemporary: () => {},
    dropTemporary: () => {},
    reserveClose: () => false,
    nonces: () => new Map(),
    noteUsing: () => {},
  };
  const fakeBrowser = {
    closed: false,
    send: async (method: string) => {
      if (method === "Target.createTarget") {
        const id = `T_TMP_${createdTargets.length + 1}`;
        createdTargets.push(id);
        return { targetId: id };
      }
      if (method === "Target.getTargets") return { targetInfos: [] };
      return {};
    },
    sendToTarget: async () => ({}),
  };
  state.browser = fakeBrowser as never;
  state.connect = async () => fakeBrowser as never;
  state.takeActive = async () => {
    activeAdopted.push(true);
    if (!sessionUrl) throw new BrowseError("No active web tab", null, "not_web_page");
    state.targetInfos.set("T_ACTIVE", { targetId: "T_ACTIVE", url: sessionUrl, title: "Active", type: "page" });
    state.pages.set("T_ACTIVE", makeLivePage("T_ACTIVE", sessionUrl, fakeBrowser));
    return "T_ACTIVE";
  };
  if (sessionUrl !== null) {
    state.current = "T_LIVE";
    state.opened.add("T_LIVE");
    state.targetInfos.set("T_LIVE", { targetId: "T_LIVE", url: sessionUrl, title: "Live", type: "page" });
    state.pages.set("T_LIVE", makeLivePage("T_LIVE", sessionUrl, fakeBrowser));
  }
  readers.makePage = (_s, targetId) =>
    ({
      targetId,
      sessionId: `S_${targetId}`,
      navigationsSent: 0,
      attach: async () => {},
      keepAwake: async () => {},
      enableNetwork: async () => {},
      detach: () => {},
      state: { targetInfos: new Map() },
    }) as unknown as Page;
  return { state, createdTargets, activeAdopted };
}

function makeLivePage(targetId: string, url: string, browser: unknown): Page {
  return {
    targetId,
    sessionId: `S_${targetId}`,
    mainFrame: "F_MAIN",
    url,
    browser,
    attaches: 1,
    crashed: false,
    needsEnable: false,
    attach: async () => {},
    enablePage: async () => {},
    refreshFrames: async () => {},
    call: async () => null,
  } as unknown as Page;
}

const RICH_HTML = (title: string, body: string) =>
  `<html><head><title>${title}</title></head><body><main><h1>${title}</h1><p>${body.repeat(10)}</p></main></body></html>`;

describe("unified read with smart in-tab fetch and transparent tab fallback", () => {
  test("fast fetch path succeeds without opening background tabs when fetch returns real content", async () => {
    const { state, createdTargets } = makeState("https://docs.example/index");
    const fetchCalls: string[][] = [];
    const tabCalls: string[] = [];

    readers.fetchInTab = async (_page, urls) => {
      fetchCalls.push([...urls]);
      return {
        overall: 15,
        raw: urls.map((url, idx) => ({
          url,
          finalUrl: url,
          status: 200,
          ok: true,
          contentType: idx === 1 ? "application/json" : "text/html; charset=utf-8",
          binary: false,
          wasHtml: idx !== 1,
          body: idx === 1 ? '{"status":"ok","items":42}' : RICH_HTML("Guide", "Server rendered documentation paragraph content. "),
        })),
      };
    };
    readers.readIn = async (_page, url): Promise<PageRecord> => {
      tabCalls.push(url);
      return { url, finalUrl: url, source: "browser", title: "Tab", text: "Should not run" };
    };

    const ctx = { state, options: {}, stdin: null } as never;
    const res = await cmdRead(ctx, ["https://docs.example/a", "https://docs.example/api.json"]);
    const pages = (res.data as Record<string, unknown>)["pages"] as PageRecord[];

    expect(res.failed).toBe(false);
    expect(res.pageContent).toBe(true);
    expect(fetchCalls).toEqual([["https://docs.example/a", "https://docs.example/api.json"]]);
    expect(tabCalls).toEqual([]);
    expect(createdTargets).toEqual([]);
    expect(pages).toHaveLength(2);
    expect(pages[0]?.["source"]).toBe("fetch");
    expect(pages[0]?.["title"]).toBe("Guide");
    expect(String(pages[0]?.["text"])).toContain("Server rendered documentation");
    expect(pages[1]?.["source"]).toBe("fetch");
    expect(String(pages[1]?.["text"])).toContain('"items":42');
  });

  test("sends other origins straight to background tabs and falls back for fetch errors and JS-rendered shells while keeping fast fetch hits in order", async () => {
    const { state, createdTargets } = makeState("https://app.example/home");
    const tabCalls: string[] = [];

    const fetched: string[][] = [];
    const fetchTimeouts: number[] = [];
    readers.fetchInTab = async (_page, urls, _selector, timeout) => {
      fetched.push([...urls]);
      fetchTimeouts.push(timeout);
      return {
        overall: 15,
        raw: urls.map((url) => {
          if (url.includes("/fast")) {
            return {
              url,
              finalUrl: url,
              status: 200,
              ok: true,
              contentType: "text/html",
              wasHtml: true,
              binary: false,
              body: RICH_HTML("Fast Doc", "Fast in-tab fetch content paragraph. "),
            };
          }
          if (url.includes("/broken")) {
            return { url, error: "TypeError: Failed to fetch" };
          }
          if (url.includes("/spa")) {
            return {
              url,
              finalUrl: url,
              status: 200,
              ok: true,
              contentType: "text/html",
              wasHtml: true,
              binary: false,
              body: '<html><head><title>App</title></head><body><div id="root"></div><noscript>Please enable JavaScript to continue.</noscript></body></html>',
            };
          }
          if (url.includes("/prerendered")) {
            return {
              url,
              finalUrl: url,
              status: 200,
              ok: true,
              contentType: "text/html",
              wasHtml: true,
              binary: false,
              body: '<html><head><title>Skill</title><script type="module" crossorigin src="/assets/index-C3Gzr4kO.js"></script></head><body><div id="root"><main class="seo-shell"><h1>Design Skill</h1><p>A design skill for AI coding agents: rules for layout, spacing, type and colour, reference screens to copy from, and a checker.</p></main></div></body></html>',
            };
          }
          return { url, finalUrl: url, status: 200, ok: true, contentType: "application/pdf", binary: true, body: "" };
        }),
      };
    };
    readers.readIn = async (_page, url): Promise<PageRecord> => {
      tabCalls.push(url);
      return { url, finalUrl: url, source: "browser", title: `Rendered ${url}`, text: `Hydrated content for ${url}` };
    };

    const ctx = { state, options: {}, stdin: null } as never;
    const urls = ["https://app.example/fast", "https://cross.other/cors", "https://app.example/spa", "https://app.example/report.pdf", "https://app.example/broken", "https://app.example/prerendered"];
    const res = await cmdRead(ctx, urls);
    const pages = (res.data as Record<string, unknown>)["pages"] as PageRecord[];

    expect(fetched).toEqual([["https://app.example/fast", "https://app.example/spa", "https://app.example/report.pdf", "https://app.example/broken", "https://app.example/prerendered"]]);
    expect(fetchTimeouts).toEqual([TRY_FETCH_SECONDS]);
    expect(res.failed).toBe(false);
    expect(tabCalls).toEqual(["https://cross.other/cors", "https://app.example/spa", "https://app.example/report.pdf", "https://app.example/broken", "https://app.example/prerendered"]);
    expect(createdTargets.length).toBeGreaterThan(0);
    expect(pages.map((p) => p["url"])).toEqual(urls);
    expect(pages[0]?.["source"]).toBe("fetch");
    expect(pages[1]?.["source"]).toBe("browser");
    expect(String(pages[1]?.["text"])).toContain("Hydrated content for https://cross.other/cors");
    expect(pages[2]?.["source"]).toBe("browser");
    expect(String(pages[2]?.["text"])).toContain("Hydrated content for https://app.example/spa");
    expect(pages[3]?.["source"]).toBe("browser");
    expect(pages[4]?.["source"]).toBe("browser");
    expect(pages[5]?.["source"]).toBe("browser");
    expect(String(pages[5]?.["text"])).toContain("Hydrated content for https://app.example/prerendered");
  });

  test("--tabs and --js force background tabs without attempting in-tab fetch", async () => {
    const { state } = makeState("https://docs.example/home");
    let fetchAttempted = 0;
    const tabCalls: string[] = [];

    readers.fetchInTab = async () => {
      fetchAttempted += 1;
      return { overall: 15, raw: [] };
    };
    readers.readIn = async (_page, url): Promise<PageRecord> => {
      tabCalls.push(url);
      return { url, finalUrl: url, source: "browser", title: "TabDoc", text: "Loaded in tab" };
    };

    const ctx = { state, options: {}, stdin: null } as never;
    const withTabs = await cmdRead(ctx, ["--tabs", "https://docs.example/a"]);
    expect(fetchAttempted).toBe(0);
    expect(tabCalls).toEqual(["https://docs.example/a"]);
    expect(((withTabs.data as Record<string, unknown>)["pages"] as PageRecord[])[0]?.["source"]).toBe("browser");

    const withJs = await cmdRead(ctx, ["--js", "https://docs.example/b"]);
    expect(fetchAttempted).toBe(0);
    expect(tabCalls).toEqual(["https://docs.example/a", "https://docs.example/b"]);
    expect(((withJs.data as Record<string, unknown>)["pages"] as PageRecord[])[0]?.["source"]).toBe("browser");
  });

  test("--fetch skips tab fallback and reports fetch errors inline", async () => {
    const { state, createdTargets } = makeState("https://docs.example/home");
    const tabCalls: string[] = [];

    readers.fetchInTab = async (_page, urls) => ({
      overall: 15,
      raw: urls.map((url) => (url.includes("/ok")
        ? { url, finalUrl: url, status: 200, ok: true, contentType: "text/html", wasHtml: true, binary: false, body: RICH_HTML("OK", "Enough text for fetch only. ") }
        : { url, error: "TypeError: Failed to fetch" })),
    });
    readers.readIn = async (_page, url): Promise<PageRecord> => {
      tabCalls.push(url);
      return { url, finalUrl: url, source: "browser", title: "ShouldNotOpen", text: "" };
    };

    const ctx = { state, options: {}, stdin: null } as never;
    const res = await cmdRead(ctx, ["--fetch", "https://docs.example/ok", "https://blocked.other/cors"]);
    const pages = (res.data as Record<string, unknown>)["pages"] as PageRecord[];

    expect(tabCalls).toEqual([]);
    expect(createdTargets).toEqual([]);
    expect(res.failed).toBe(true);
    expect(pages[0]?.["source"]).toBe("fetch");
    expect(pages[0]?.["error"]).toBeUndefined();
    expect(pages[1]?.["source"]).toBe("fetch");
    expect(String(pages[1]?.["error"])).toContain("can't read it");
  });

  test("preserves --selector short matches, --max-chars truncation, and does not adopt user active tab when session has no tab", async () => {
    const { state, createdTargets } = makeState("https://shop.example/home");
    readers.fetchInTab = async (_page, urls, selector) => ({
      overall: 15,
      raw: urls.map((url) => ({
        url,
        finalUrl: url,
        status: 200,
        ok: true,
        contentType: "text/html",
        wasHtml: true,
        binary: false,
        selectorMatched: selector === ".price" ? 1 : 0,
        parsedTitle: "Widget",
        body: '<span class="price">$49.99</span>',
      })),
    });
    const ctx = { state, options: {}, stdin: null } as never;
    const scoped = await cmdRead(ctx, ["-s", ".price", "--max-chars", "4", "https://shop.example/item/1"]);
    const scopedPages = (scoped.data as Record<string, unknown>)["pages"] as PageRecord[];
    expect(createdTargets).toEqual([]);
    expect(scopedPages[0]?.["source"]).toBe("fetch");
    expect(String(scopedPages[0]?.["text"])).toStartWith("$49.");
    expect(String(scopedPages[0]?.["text"])).toContain("+2 characters");

    const noTab = makeState(null);
    let fetchCalled = 0;
    const tabCalls: string[] = [];
    readers.fetchInTab = async () => {
      fetchCalled += 1;
      return { overall: 15, raw: [] };
    };
    readers.readIn = async (_page, url): Promise<PageRecord> => {
      tabCalls.push(url);
      return { url, finalUrl: url, source: "browser", title: "Direct", text: "Direct tab body" };
    };
    const noTabCtx = { state: noTab.state, options: {}, stdin: null } as never;
    const direct = await cmdRead(noTabCtx, ["https://shop.example/item/2"]);
    expect(fetchCalled).toBe(0);
    expect(noTab.activeAdopted).toEqual([]);
    expect(tabCalls).toEqual(["https://shop.example/item/2"]);
    expect(((direct.data as Record<string, unknown>)["pages"] as PageRecord[])[0]?.["source"]).toBe("browser");
  });

  test("a body the in-tab fetch cut at its size limit falls back to a tab, and --fetch notes the cut", async () => {
    const { state } = makeState("https://docs.example/home");
    const tabCalls: string[] = [];
    readers.fetchInTab = async (_page, urls) => ({
      overall: 15,
      raw: urls.map((url) => ({
        url,
        finalUrl: url,
        status: 200,
        ok: true,
        contentType: "text/html",
        wasHtml: true,
        binary: false,
        truncated: true,
        body: RICH_HTML("Big", "Very long page content that ran past the byte budget. "),
      })),
    });
    readers.readIn = async (_page, url): Promise<PageRecord> => {
      tabCalls.push(url);
      return { url, finalUrl: url, source: "browser", title: "Whole", text: "Whole page from the tab" };
    };
    const ctx = { state, options: {}, stdin: null } as never;
    const unified = await cmdRead(ctx, ["https://docs.example/big"]);
    const unifiedPages = (unified.data as Record<string, unknown>)["pages"] as PageRecord[];
    expect(tabCalls).toEqual(["https://docs.example/big"]);
    expect(unifiedPages[0]?.["source"]).toBe("browser");

    const fetchOnly = await cmdRead(ctx, ["--fetch", "https://docs.example/big"]);
    const fetchPages = (fetchOnly.data as Record<string, unknown>)["pages"] as PageRecord[];
    expect(tabCalls).toEqual(["https://docs.example/big"]);
    expect(fetchPages[0]?.["source"]).toBe("fetch");
    expect(String(fetchPages[0]?.["note"])).toContain("size limit");
  });

  test("falls back on non-HTML fetch responses when a selector was requested and errors in --fetch mode", async () => {
    const { state } = makeState("https://docs.example/");
    const tabCalls: string[] = [];
    readers.fetchInTab = async (_page, urls) => ({
      overall: 15,
      raw: urls.map((url) => ({
        url,
        finalUrl: url,
        status: 200,
        ok: true,
        contentType: "application/json",
        wasHtml: false,
        binary: false,
        body: '{"status":"ok"}',
      })),
    });
    readers.readIn = async (_page, url): Promise<PageRecord> => {
      tabCalls.push(url);
      return { url, finalUrl: url, source: "browser", error: "nothing on the page matches .missing" };
    };
    const ctx = { state, options: {}, stdin: null } as never;
    const unified = await cmdRead(ctx, ["-s", ".missing", "https://docs.example/api.json"]);
    const unifiedPages = (unified.data as Record<string, unknown>)["pages"] as PageRecord[];
    expect(tabCalls).toEqual(["https://docs.example/api.json"]);
    expect(unifiedPages[0]?.["source"]).toBe("browser");
    expect(String(unifiedPages[0]?.["error"])).toContain("matches .missing");

    const fetchOnly = await cmdRead(ctx, ["--fetch", "-s", ".missing", "https://docs.example/api.json"]);
    const fetchPages = (fetchOnly.data as Record<string, unknown>)["pages"] as PageRecord[];
    expect(tabCalls).toEqual(["https://docs.example/api.json"]);
    expect(fetchPages[0]?.["source"]).toBe("fetch");
    expect(String(fetchPages[0]?.["error"])).toContain("matches .missing");
  });

  test("metrics allowlist keeps read_fetch_pages and read_fetch_fallbacks", () => {
    const cleaned = cleanMetrics(
      new Map<string, unknown>([
        ["read_fetch_pages", 3],
        ["read_fetch_fallbacks", 2],
      ]),
    );
    expect(cleaned.get("read_fetch_pages")).toBe(3);
    expect(cleaned.get("read_fetch_fallbacks")).toBe(2);
  });

  test("rejects conflicting read mode flags and invalid --max-chars", async () => {
    const { state } = makeState("https://docs.example/");
    const ctx = { state, options: {}, stdin: null } as never;
    await expect(cmdRead(ctx, ["--tabs", "--fetch", "https://docs.example/a"])).rejects.toBeInstanceOf(Usage);
    await expect(cmdRead(ctx, ["--fetch", "--http", "https://docs.example/a"])).rejects.toBeInstanceOf(Usage);
    await expect(cmdRead(ctx, ["--tabs", "--http", "https://docs.example/a"])).rejects.toBeInstanceOf(Usage);
    await expect(cmdRead(ctx, ["--fetch", "--links", "/p/"])).rejects.toBeInstanceOf(Usage);
    await expect(cmdRead(ctx, ["--fetch", "--lean", "https://docs.example/a"])).rejects.toBeInstanceOf(Usage);
    await expect(cmdRead(ctx, ["--auto", "--tabs", "https://docs.example/a"])).rejects.toBeInstanceOf(Usage);
    await expect(cmdRead(ctx, ["--tabs"])).rejects.toBeInstanceOf(Usage);
    await expect(cmdRead(ctx, ["--fetch"])).rejects.toBeInstanceOf(Usage);
    await expect(cmdRead(ctx, ["--max-chars", "0", "https://docs.example/a"])).rejects.toBeInstanceOf(Usage);
    await expect(cmdRead(ctx, ["--max-chars", "10", "--data"])).rejects.toBeInstanceOf(Usage);
    await expect(cmdRead(ctx, ["--max-chars", "10", "--scroll"])).rejects.toBeInstanceOf(Usage);
    await expect(cmdRead(ctx, ["--max-chars", "10", "--fast"])).rejects.toBeInstanceOf(Usage);
    await expect(cmdRead(ctx, ["--max-chars", "10", "--http"])).rejects.toBeInstanceOf(Usage);
  });
});
