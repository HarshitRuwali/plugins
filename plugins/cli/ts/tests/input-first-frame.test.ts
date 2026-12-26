import { describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import vm from "node:vm";
import { expectInput } from "../src/browse/act/common.ts";
import { click, PREPARE_ACTION } from "../src/browse/act/pointer.ts";
import { Cancelled, withSignal } from "../src/browse/cdp/cancel.ts";
import { BrowseError } from "../src/browse/daemon-errors.ts";
import { PAGE_DRAWS, PAGE_FIRST_FRAME } from "../src/browse/js/index.ts";
import { firstFrame, limits } from "../src/browse/state/frames-drawn.ts";
import { Element, Page } from "../src/browse/state/page.ts";
import { FakeRenderer } from "./m3/act-fakes.ts";

type Doc = { paints: number; age: number; responseStart?: number; hidden?: boolean };

function pageScript(source: string, doc: Doc, globals: Record<string, unknown> = {}) {
  const observers = new Set<() => void>();
  const started = performance.now();
  const context = vm.createContext({
    setTimeout,
    clearTimeout,
    document: { visibilityState: doc.hidden ? "hidden" : "visible" },
    performance: {
      now: () => doc.age + performance.now() - started,
      getEntriesByType: (type: string) => (type === "paint" ? Array.from({ length: doc.paints }, () => ({})) : [{ responseStart: doc.responseStart ?? 0 }]),
    },
    PerformanceObserver: class {
      constructor(readonly seen: () => void) {}
      observe() {
        observers.add(this.seen);
      }
      disconnect() {
        observers.delete(this.seen);
      }
    },
    ...globals,
  });
  const run = vm.runInContext(`(${source})`, context) as (limit: number) => Promise<unknown>;
  const paint = () => {
    doc.paints += 1;
    for (const seen of [...observers]) seen();
  };
  return { run, paint, observers };
}

class HeldPage extends FakeRenderer {
  asked = 0;
  answer: unknown = true;
  probed: () => void = () => {};
  drawing = "drawing";
  delivers = true;
  draw: () => void = () => {};
  private readonly drawn = new Promise<void>((resolve) => {
    this.draw = resolve;
  });

  override async call(fn: string, args: unknown[] = []): Promise<unknown> {
    if (fn === PAGE_FIRST_FRAME) {
      this.asked += 1;
      await this.drawn;
      return this.answer;
    }
    if (fn === PREPARE_ACTION) this.sent.push(["aimed", null]);
    if (fn === PAGE_DRAWS) {
      this.probed();
      return this.drawing;
    }
    return super.call(fn, args);
  }

  override async send(method: string, given: Record<string, unknown> | null = null): Promise<Record<string, unknown>> {
    const before = { ...this.counts };
    const answer = await super.send(method, given);
    if (!this.delivers) Object.assign(this.counts, before);
    return answer;
  }

  press() {
    return expectInput(this.page, "F", () => this.input.gesture("press", () => this.input.pressCombo("Enter", false, false, false, false)), { keydown: 1 }, "The key press");
  }
}

describe("input waits for a new page's first frame", () => {
  test("a key isn't sent until the page has drawn, and each document is asked once", async () => {
    const page = new HeldPage();
    const pressed = page.press();
    await Bun.sleep(30);
    expect(page.asked).toBe(1);
    expect(page.calls()).toEqual([]);
    page.draw();
    await pressed;
    expect(page.calls().map(([, kind]) => kind)).toEqual(["keyDown", "keyUp"]);
    await page.press();
    expect(page.asked).toBe(1);
    (page.frames.get("F") as { loader: string }).loader = "L2";
    await page.press();
    expect(page.asked).toBe(2);
  });

  test("lost input on a page that draws no frames keeps its code and names the reason", async () => {
    const page = new HeldPage();
    page.draw();
    page.delivers = false;
    const drawing = (await page.press().catch((error: unknown) => error)) as BrowseError;
    expect(drawing.code).toBe("input_not_delivered");
    expect(drawing.data).toEqual({ missing: ["keydown"] });
    expect(drawing.message).toContain("an overlay");
    page.drawing = "stopped";
    const stopped = (await page.press().catch((error: unknown) => error)) as BrowseError;
    expect(stopped.code).toBe("input_not_delivered");
    expect(stopped.data).toEqual({ missing: ["keydown"], reason: "no_frames" });
    expect(stopped.message).toContain("isn't drawing frames");
    expect(stopped.message).not.toContain("overlay");
  });
});

describe("where the wait sits", () => {
  test("a click aims only after the page has drawn, so a page that moves meanwhile isn't clicked in the wrong place", async () => {
    const page = new HeldPage();
    const clicked = click(page.page, new Element("F", "S", 1, "@e1"), false);
    await Bun.sleep(30);
    expect(page.sent).toEqual([]);
    page.draw();
    await clicked;
    const kinds = page.sent.map(([method]) => method);
    expect(kinds.indexOf("aimed")).toBeGreaterThanOrEqual(0);
    expect(kinds.indexOf("aimed")).toBeLessThan(kinds.indexOf("Input.dispatchMouseEvent"));
    expect(page.asked).toBe(1);
  });

  test("a field is focused only after the page has drawn", async () => {
    const page = new HeldPage();
    const sent: string[] = [];
    Object.assign(page, { send: async (method: string) => (sent.push(method), {}) });
    const focused = Page.prototype.focusElement.call(page.page, new Element("F", "S", 1, "@e1"));
    await Bun.sleep(30);
    expect(sent).toEqual([]);
    page.draw();
    await focused;
    expect(sent).toEqual(["DOM.focus"]);
  });

  test("a page that stays blank is waited for once, not before every input", async () => {
    const page = new HeldPage();
    page.answer = false;
    page.draw();
    for (let round = 0; round < 3; round += 1) await page.press();
    expect(page.asked).toBe(1);
    expect(page.calls()).toHaveLength(6);
  });

  test("a page too busy to answer is waited for once and no longer than the limit", async () => {
    const page = new HeldPage();
    const before = limits.firstFrameMs;
    limits.firstFrameMs = 60;
    try {
      const started = performance.now();
      await page.press();
      await page.press();
      expect(performance.now() - started).toBeLessThan(1000);
      expect(page.asked).toBe(1);
      expect(page.calls()).toHaveLength(4);
    } finally {
      limits.firstFrameMs = before;
    }
  });

  test("a stopped command ends the wait and sends nothing", async () => {
    const page = new HeldPage();
    const stop = new AbortController();
    const pressed = withSignal(stop.signal, () => page.press()).catch((error: unknown) => error);
    await Bun.sleep(20);
    stop.abort(new Cancelled());
    expect(await pressed).toBeInstanceOf(Cancelled);
    expect(page.calls()).toEqual([]);
  });

  test("a hidden page is asked again once it shows, and never counts as ready", async () => {
    const page = new HeldPage();
    page.draw();
    page.answer = "hidden";
    let shows = false;
    Object.assign(page, { takesInput: async () => shows });
    await firstFrame(page.page);
    expect(page.asked).toBe(1);
    shows = true;
    await firstFrame(page.page);
    expect(page.asked).toBe(3);
    await firstFrame(page.page, false);
    expect(page.asked).toBe(4);
    page.answer = true;
    await firstFrame(page.page);
    await firstFrame(page.page);
    expect(page.asked).toBe(5);
  });
});

describe("before input is called lost", () => {
  test("input that arrives during the last check counts", async () => {
    const page = new HeldPage();
    page.draw();
    page.delivers = false;
    page.drawing = "stopped";
    page.probed = () => {
      page.counts["keydown"] = 1;
    };
    await page.press();
  });

  test("a page that navigates during the last check isn't blamed on the old one", async () => {
    const page = new HeldPage();
    page.draw();
    page.delivers = false;
    page.drawing = "stopped";
    page.probed = () => {
      (page.frames.get("F") as { loader: string }).loader = "L2";
    };
    await page.press();
  });
});

describe("the page's side of the wait", () => {
  test("a page that has drawn answers at once", async () => {
    const { run, observers } = pageScript(PAGE_FIRST_FRAME, { paints: 1, age: 10 });
    expect(await run(60_000)).toBe(true);
    expect(observers.size).toBe(0);
  });

  test("a hidden page answers at once instead of using up the limit", async () => {
    const { run, observers } = pageScript(PAGE_FIRST_FRAME, { paints: 0, age: 10, hidden: true });
    expect(await run(60_000)).toBe("hidden");
    expect(observers.size).toBe(0);
  });

  test("a new page answers when its first frame is shown", async () => {
    const { run, paint, observers } = pageScript(PAGE_FIRST_FRAME, { paints: 0, age: 10 });
    let answer: unknown = "waiting";
    const asked = run(60_000).then((value) => (answer = value));
    await Bun.sleep(20);
    expect(answer).toBe("waiting");
    paint();
    await asked;
    expect(answer).toBe(true);
    expect(observers.size).toBe(0);
  });

  test("the wait ends with the browser's own limit, counted from the answer to the navigation", async () => {
    expect(await pageScript(PAGE_FIRST_FRAME, { paints: 0, age: 5000 }).run(4500)).toBe(false);
    const slow = pageScript(PAGE_FIRST_FRAME, { paints: 0, age: 5000, responseStart: 4950 });
    const started = performance.now();
    expect(await slow.run(100)).toBe(false);
    expect(performance.now() - started).toBeGreaterThanOrEqual(40);
    expect(slow.observers.size).toBe(0);
  });

  test("the frame probe tells a drawing page from one that stands still", async () => {
    const doc = { paints: 1, age: 10 };
    expect(await pageScript(PAGE_DRAWS, doc, { requestAnimationFrame: (frame: () => void) => setTimeout(frame, 1) }).run(60_000)).toBe("drawing");
    expect(await pageScript(PAGE_DRAWS, doc, { requestAnimationFrame: () => 0 }).run(10)).toBe("stopped");
  });
});
