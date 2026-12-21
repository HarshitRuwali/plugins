import { describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import "../src/browse/commands/all.ts";
import { describeRedirect } from "../src/browse/commands/core.ts";
import {
  CHECK_LAYOUT_MAX_ELEMENTS,
  CHECK_LAYOUT_MAX_RESULTS,
  CHECK_LAYOUT_SCRIPT,
  formatLayoutReport,
  type LayoutReport,
} from "../src/browse/commands/layout.ts";
import { takeRunner, whenReady } from "../src/browse/script/host.ts";
import { ALIASES, COMMAND_FLAGS, KNOWN_COMMANDS } from "../src/browse/tables.ts";

async function runMock(source: string, handler: (request: Record<string, unknown>) => Record<string, unknown>) {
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

describe("redirect delta callouts", () => {
  test("ignores identical URLs and trivial origin trailing slash", () => {
    expect(describeRedirect("https://example.com", "https://example.com/")).toBeNull();
    expect(describeRedirect("https://example.com/docs?a=1#top", "https://example.com/docs?a=1#top")).toBeNull();
    expect(describeRedirect(null, "https://example.com/")).toBeNull();
    expect(describeRedirect("https://example.com/app", "about:blank")).toBeNull();
  });

  test("reports path, query, hash, and host redirects", () => {
    const login = describeRedirect("https://app.example.com/settings", "https://app.example.com/login?next=%2Fsettings");
    expect(login).toEqual({
      requestedUrl: "https://app.example.com/settings",
      redirected: true,
      notice: "→ Redirected from https://app.example.com/settings to https://app.example.com/login?next=%2Fsettings",
    });

    const host = describeRedirect("http://example.com/home", "https://www.example.com/home");
    expect(host?.redirected).toBe(true);
    expect(host?.notice).toContain("https://www.example.com/home");

    const hash = describeRedirect("https://example.com/app#one", "https://example.com/app#two");
    expect(hash?.redirected).toBe(true);
  });
});

describe("check-layout command and formatting", () => {
  test("registers check-layout command and alias", () => {
    expect(KNOWN_COMMANDS).toContain("check-layout");
    expect(Object.hasOwn(COMMAND_FLAGS, "check-layout")).toBe(true);
    expect(ALIASES["checklayout"]).toBe("check-layout");
    expect(CHECK_LAYOUT_MAX_ELEMENTS).toBe(5000);
    expect(CHECK_LAYOUT_MAX_RESULTS).toBe(10);
  });

  test("formats clean and overflowing layout reports", () => {
    const clean: LayoutReport = {
      viewportWidth: 1280,
      scrollWidth: 1280,
      horizontalOverflowPx: 0,
      overflowContainers: [],
      emptySvgs: [],
      elementsScanned: 120,
      truncated: false,
    };
    expect(formatLayoutReport(clean)).toContain("No layout overflow or empty SVGs found.");

    const broken: LayoutReport = {
      viewportWidth: 1280,
      scrollWidth: 1420,
      horizontalOverflowPx: 140,
      overflowContainers: [
        { tag: "div", id: "hero", className: "wide", selector: "div#hero", overflowPx: 140, width: 1420, right: 1420 },
      ],
      emptySvgs: [{ id: "blank-icon", className: null, selector: "svg#blank-icon", width: 24, height: 24 }],
      elementsScanned: 5000,
      truncated: true,
    };
    const text = formatLayoutReport(broken);
    expect(text).toContain("horizontalOverflow 140px");
    expect(text).toContain("truncated");
    expect(text).toContain("div#hero (+140px");
    expect(text).toContain("svg#blank-icon (24x24)");
  });

  test("layout probe script parses cleanly and bounds results", () => {
    const fn = new Function(`return (${CHECK_LAYOUT_SCRIPT});`)() as (maxEl: number, maxRes: number) => LayoutReport;
    const makeEl = (tag: string, rect: { width: number; height: number; right: number }, extra: Record<string, unknown> = {}) => ({
      tagName: tag.toUpperCase(),
      id: extra["id"] ?? "",
      className: extra["className"] ?? "",
      clientWidth: extra["clientWidth"] ?? rect.width,
      scrollWidth: extra["scrollWidth"] ?? rect.width,
      getBoundingClientRect: () => rect,
      querySelectorAll: () => (extra["graphics"] as unknown[]) ?? [],
      getAttribute: () => "",
    });
    const elements = [
      ...Array.from({ length: 12 }, (_, i) =>
        makeEl("div", { width: 1500, height: 40, right: 1500 }, { id: `wide-${i}`, clientWidth: 1200, scrollWidth: 1500 }),
      ),
      makeEl("svg", { width: 24, height: 24, right: 100 }, { id: "empty-1", graphics: [] }),
      makeEl(
        "svg",
        { width: 24, height: 24, right: 100 },
        { id: "drawn-1", graphics: [{ getBoundingClientRect: () => ({ width: 20, height: 20 }) }] },
      ),
    ];
    const prevWin = (globalThis as Record<string, unknown>)["window"];
    const prevDoc = (globalThis as Record<string, unknown>)["document"];
    try {
      (globalThis as Record<string, unknown>)["window"] = {
        innerWidth: 1280,
        getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1", overflowX: "visible" }),
      };
      (globalThis as Record<string, unknown>)["document"] = {
        documentElement: { clientWidth: 1280, scrollWidth: 1500 },
        body: { scrollWidth: 1500 },
        querySelectorAll: () => elements,
      };
      const report = fn(5000, 10);
      expect(report.horizontalOverflowPx).toBe(220);
      expect(report.overflowContainers.length).toBe(10);
      expect(report.emptySvgs.map((s) => s.id)).toEqual(["empty-1"]);
      expect(report.truncated).toBe(true);
    } finally {
      (globalThis as Record<string, unknown>)["window"] = prevWin;
      (globalThis as Record<string, unknown>)["document"] = prevDoc;
    }
  });
});

describe("REPL openOrAttachTab, focusTab, checkLayout, and redirect metadata", () => {
  test("openOrAttachTab reuses exact URL including query and fragment without reloading, and opens on mismatch", async () => {
    let opened = 0;
    const { requests, result } = await runMock(
      `
        const reused = await openOrAttachTab('https://localhost:3000/settings?tab=billing#plan');
        const fresh = await openOrAttachTab('https://localhost:3000/settings?tab=billing#other');
        return {
          reusedId: reused.targetId,
          reusedFlag: reused.reused,
          freshId: fresh.targetId,
          freshFlag: fresh.reused,
          freshRedirected: fresh.redirected,
          freshRequested: fresh.requestedUrl,
        };
      `,
      (request) => {
        const argv = (request["argv"] as string[]) ?? [];
        if (argv[0] === "tab" && argv[1] === "list") {
          return {
            ok: true,
            text: "",
            data: {
              tabs: [
                {
                  tabId: "t1",
                  targetId: "T1",
                  url: "https://localhost:3000/settings?tab=billing#plan",
                  title: "Billing",
                  owned: false,
                },
              ],
            },
          };
        }
        if (argv[0] === "tab" && argv[1] === "new") {
          opened += 1;
          return {
            ok: true,
            text: "https://localhost:3000/login",
            data: {
              tabId: `t${opened + 1}`,
              targetId: `T${opened + 1}`,
              url: "https://localhost:3000/login",
              requestedUrl: argv[2],
              redirected: true,
              owned: true,
            },
          };
        }
        return { ok: true, text: "ok", data: {} };
      },
    );
    expect(result["kind"]).toBe("done");
    expect(result["value"]).toEqual({
      reusedId: "T1",
      reusedFlag: true,
      freshId: "T2",
      freshFlag: false,
      freshRedirected: true,
      freshRequested: "https://localhost:3000/settings?tab=billing#other",
    });
    expect(opened).toBe(1);
    expect(requests.filter((r) => Array.isArray(r["argv"]) && r["argv"][0] === "tab" && r["argv"][1] === "new")).toHaveLength(1);
  });

  test("focusTab and checkLayout dispatch tab focus and check-layout commands", async () => {
    const { requests, result } = await runMock(
      `
        const p = await openTab('https://example.com');
        const focused = await focusTab(p);
        const layout = await checkLayout(p);
        return { focused, layout };
      `,
      (request) => {
        const argv = (request["argv"] as string[]) ?? [];
        if (argv[0] === "tab" && argv[1] === "new") {
          return { ok: true, text: "", data: { tabId: "t1", targetId: "T1", appTabId: "tab-1", url: "https://example.com", owned: true } };
        }
        if (argv[0] === "tab" && argv[1] === "focus") {
          return { ok: true, text: "✓ Focused", data: { ok: true, focused: true, tabId: "t1", targetId: "T1", window: "win-1" } };
        }
        if (argv[0] === "check-layout") {
          return {
            ok: true,
            text: "Layout",
            data: { viewportWidth: 1280, scrollWidth: 1280, horizontalOverflowPx: 0, overflowContainers: [], emptySvgs: [], elementsScanned: 42, truncated: false },
          };
        }
        return { ok: true, text: "ok", data: {} };
      },
    );
    expect(result["kind"]).toBe("done");
    expect(result["value"]).toEqual({
      focused: { ok: true, focused: true, tabId: "t1", targetId: "T1", window: "win-1" },
      layout: { viewportWidth: 1280, scrollWidth: 1280, horizontalOverflowPx: 0, overflowContainers: [], emptySvgs: [], elementsScanned: 42, truncated: false },
    });
    expect(requests.some((r) => Array.isArray(r["argv"]) && r["argv"][0] === "tab" && r["argv"][1] === "focus" && r["argv"][2] === "T1")).toBe(true);
    expect(requests.some((r) => Array.isArray(r["argv"]) && r["argv"][0] === "check-layout" && r["target"] === "T1")).toBe(true);
  });

  test("default page.focusTab() omits empty target arg and openOrAttachTab declines reuse when requested profile is unconfirmed", async () => {
    const { requests, result } = await runMock(
      `
        const defaultFocused = await page.focusTab();
        const freshWork = await openOrAttachTab('https://localhost:3000/app', { profile: 'Work' });
        return { defaultFocused, reused: freshWork.reused };
      `,
      (request) => {
        const argv = (request["argv"] as string[]) ?? [];
        if (argv[0] === "tab" && argv[1] === "focus") {
          return { ok: true, text: "✓ Focused", data: { ok: true, focused: true, argv } };
        }
        if (argv[0] === "tab" && argv[1] === "list") {
          return { ok: true, text: "", data: { tabs: [{ tabId: "t1", targetId: "T1", url: "https://localhost:3000/app", title: "App" }] } };
        }
        if (argv[0] === "tab" && argv[1] === "new") {
          return { ok: true, text: "", data: { tabId: "t2", targetId: "T2", url: "https://localhost:3000/app", profile: "Work", owned: true } };
        }
        return { ok: true, text: "ok", data: {} };
      },
    );
    expect(result["kind"]).toBe("done");
    expect(result["value"]).toEqual({
      defaultFocused: { ok: true, focused: true, argv: ["tab", "focus"] },
      reused: false,
    });
    expect(requests.some((r) => Array.isArray(r["argv"]) && r["argv"][0] === "tab" && r["argv"][1] === "new" && r["argv"].includes("--profile"))).toBe(true);
  });
});
