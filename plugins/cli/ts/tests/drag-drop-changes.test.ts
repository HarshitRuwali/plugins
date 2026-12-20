import { afterEach, describe, expect, test } from "bun:test";
import { changedWords, type DropEnd, type DropList, type DropSeen, dropEndLine, dropLines, dropListLine } from "../src/browse/act/drag.ts";
import { addSecret, clearSecrets } from "../src/redact.ts";
import { diff, type View } from "../src/browse/changes/report.ts";
import { asData, renderReport } from "../src/browse/changes/text.ts";
import { ACTIONS_LIST_AFTER, ACTIONS_LIST_BEFORE } from "../src/browse/js/index.ts";

class FakeNode {
  parentElement: FakeNode | null = null;
  children: FakeNode[] = [];
  connected = true;

  constructor(
    readonly tagName: string,
    public own = "",
    public attrs: Record<string, string> = {},
  ) {}

  static of(tagName: string, own = "", attrs: Record<string, string> = {}, ...children: FakeNode[]): FakeNode {
    const node = new FakeNode(tagName, own, attrs);
    for (const child of children) node.append(child);
    return node;
  }

  get isConnected(): boolean {
    let node: FakeNode | null = this;
    while (node !== null) {
      if (!node.connected) return false;
      node = node.parentElement;
    }
    return true;
  }

  get textContent(): string {
    return this.own + this.children.map((child) => child.textContent).join("");
  }

  get innerText(): string {
    return [this.own, ...this.children.map((child) => child.innerText)].filter((part) => part !== "").join("\n");
  }

  get attributes(): { name: string; value: string }[] {
    return Object.entries(this.attrs).map(([name, value]) => ({ name, value }));
  }

  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }

  closest(selector: string): FakeNode | null {
    for (let node: FakeNode | null = this; node !== null; node = node.parentElement) {
      if (selector === "[draggable=true]" && node.attrs["draggable"] === "true") return node;
      if (selector.startsWith("[aria-roledescription") && (node.attrs["aria-roledescription"] ?? "").toLowerCase().includes("sortable")) return node;
    }
    return null;
  }

  contains(other: FakeNode): boolean {
    return other === this || this.children.some((child) => child.contains(other));
  }

  append(child: FakeNode): void {
    child.remove();
    child.parentElement = this;
    this.children.push(child);
  }

  insertAt(child: FakeNode, index: number): void {
    child.remove();
    child.parentElement = this;
    this.children.splice(index, 0, child);
  }

  remove(): void {
    if (this.parentElement === null) return;
    this.parentElement.children = this.parentElement.children.filter((child) => child !== this);
    this.parentElement = null;
  }
}

const before = new Function(`return ${ACTIONS_LIST_BEFORE}`)() as (source: FakeNode, target: FakeNode) => unknown;
const after = new Function(`return ${ACTIONS_LIST_AFTER}`)() as () => Record<string, unknown> | null;

function list(...texts: string[]): FakeNode {
  return FakeNode.of("UL", "", {}, ...texts.map((text) => FakeNode.of("LI", text, { draggable: "true" })));
}

afterEach(() => {
  delete (globalThis as Record<string, unknown>)["ardiaDragList"];
});

describe("the page's view of a drop", () => {
  test("text swapped between two draggable columns reads as the list's new order", () => {
    const a = FakeNode.of("DIV", "", { draggable: "true", class: "column" }, FakeNode.of("HEADER", "A"));
    const b = FakeNode.of("DIV", "", { draggable: "true", class: "column" }, FakeNode.of("HEADER", "B"));
    FakeNode.of("DIV", "", {}, a, b);
    expect(before(a, b)).toEqual({ from: 1, count: 2 });
    (a.children[0] as FakeNode).own = "B";
    (b.children[0] as FakeNode).own = "A";
    const seen = after();
    expect(seen?.["position"]).toEqual({ to: 2, count: 2 });
    expect(seen?.["list"]).toEqual({ at: 1, was: 2, now: 2, fromCount: 2, toCount: 2, from: ["A", "B"], to: ["B", "A"] });
    expect(seen?.["ends"]).toEqual([]);
  });

  test("one item moved down or up a long list is named alone", () => {
    const items = list(...Array.from({ length: 20 }, (_, at) => `Item ${at + 1}`));
    const [first, twelfth] = [items.children[0] as FakeNode, items.children[11] as FakeNode];
    before(first, twelfth);
    items.insertAt(first, 11);
    expect((after()?.["list"] as DropList).single).toEqual({ text: "Item 1", from: 1, to: 12 });
    const last = items.children[19] as FakeNode;
    before(last, items.children[2] as FakeNode);
    items.insertAt(last, 2);
    expect((after()?.["list"] as DropList).single).toEqual({ text: "Item 20", from: 20, to: 3 });
  });

  test("a list whose items changed rather than moved reports the ends instead", () => {
    const box = FakeNode.of("DIV", "Drag me");
    const zone = FakeNode.of("DIV", "Drop here", { class: "zone" });
    FakeNode.of("BODY", "", {}, box, zone);
    expect(before(box, zone)).toEqual({ from: 1, count: 2 });
    zone.own = "Dropped!";
    zone.attrs["class"] = "zone ui-state-highlight";
    const seen = after();
    expect(seen?.["list"]).toBeNull();
    expect(seen?.["ends"]).toEqual([{ which: "target", text: { from: "Drop here", to: "Dropped!" }, before: { class: "zone" }, after: { class: "zone ui-state-highlight" } }]);
  });

  test("a card dropped on another column is text the column gained, read by its rendered words", () => {
    const card = FakeNode.of("DIV", "Write tests", { draggable: "true" });
    const todo = FakeNode.of("DIV", "", {}, FakeNode.of("H3", "To do"), card);
    const done = FakeNode.of("DIV", "", {}, FakeNode.of("H3", "Done"), FakeNode.of("DIV", "Ship it"));
    FakeNode.of("BODY", "", {}, todo, done);
    before(card, done);
    done.append(card);
    const ends = after()?.["ends"] as DropEnd[];
    expect(ends.find((end) => end.which === "target")?.text).toEqual({ from: "Done\nShip it", to: "Done\nShip it\nWrite tests" });
    expect(dropEndLine(ends.find((end) => end.which === "target") as DropEnd, "#done")).toBe('~ drop target #done: gained "Write tests"');
  });

  test("a drop that changes nothing, or only flickers a class during the drag, reports nothing", () => {
    const items = list("One", "Two", "Three");
    before(items.children[0] as FakeNode, items.children[2] as FakeNode);
    (items.children[2] as FakeNode).attrs["class"] = "over";
    delete (items.children[2] as FakeNode).attrs["class"];
    expect(after()).toEqual({ position: { to: 1, count: 3 }, list: null, ends: [] });
  });

  test("duplicate item texts still show the reorder, without a position", () => {
    const items = list("Task", "Task", "Other");
    const [source, target] = [items.children[0] as FakeNode, items.children[2] as FakeNode];
    expect(before(source, target)).toBeNull();
    items.insertAt(source, 2);
    const seen = after();
    expect(seen?.["position"]).toBeNull();
    expect(seen?.["list"]).toEqual({ at: 2, was: 3, now: 3, fromCount: 2, toCount: 2, from: ["Task", "Other"], to: ["Other", "Task"] });
  });

  test("an end the page removed is left out", () => {
    const item = FakeNode.of("DIV", "Item");
    const zone = FakeNode.of("SECTION", "Zone");
    FakeNode.of("BODY", "", {}, FakeNode.of("DIV", "", {}, item), zone);
    before(item, zone);
    zone.own = "Dropped!";
    zone.connected = false;
    zone.remove();
    item.own = "Placed";
    expect((after()?.["ends"] as DropEnd[]).map((end) => end.which)).toEqual(["source"]);
  });

  test("a text or value too long to send whole is sent as nothing", () => {
    const item = FakeNode.of("DIV", "Item");
    const zone = FakeNode.of("SECTION", "Zone", { "data-v": "a" });
    FakeNode.of("BODY", "", {}, FakeNode.of("DIV", "", {}, item), zone);
    before(item, zone);
    zone.own = "x".repeat(4001);
    zone.attrs["data-v"] = "y".repeat(4001);
    const target = (after()?.["ends"] as DropEnd[]).find((end) => end.which === "target");
    expect(target?.text).toEqual({ from: "Zone", to: null });
    expect(target?.after).toEqual({ "data-v": null });
  });

  test("secrets with repeated spaces stay masked from the page script to the report", () => {
    const view: View = { target: "T", loader: "L", url: "https://x/", title: "X", entries: [], containers: new Set() };
    const reported = (seen: Record<string, unknown> | null) => {
      const report = diff(view, view, []);
      report.content = dropLines(seen as unknown as DropSeen, { source: "#a", target: "#b" });
      return [renderReport(report), JSON.stringify(asData(report))];
    };
    addSecret("shared  private-value");
    try {
      const items = list("shared  private-value", "Two", "Three");
      before(items.children[0] as FakeNode, items.children[2] as FakeNode);
      items.insertAt(items.children[0] as FakeNode, 2);
      const [listText, listJson] = reported(after());
      expect(listText).toContain("moved from item 1 to item 3");
      for (const out of [listText, listJson]) expect(out).not.toContain("private");
      const pair = list("shared  private-value", "Other");
      before(pair.children[0] as FakeNode, pair.children[1] as FakeNode);
      pair.insertAt(pair.children[0] as FakeNode, 1);
      const [swapText, swapJson] = reported(after());
      expect(swapText).toContain("list items 1–2 of 2");
      for (const out of [swapText, swapJson]) expect(out).not.toContain("private");
      const item = FakeNode.of("DIV", "Item");
      const zone = FakeNode.of("PRE", "shared  placeholder");
      FakeNode.of("BODY", "", {}, FakeNode.of("DIV", "", {}, item), zone);
      before(item, zone);
      zone.own = "shared  private-value";
      const [endText, endJson] = reported(after());
      expect(endText).toContain("drop target #b");
      for (const out of [endText, endJson]) expect(out).not.toContain("private");
    } finally {
      clearSecrets();
    }
  });

  test("nothing stored means nothing to compare", () => {
    expect(after()).toBeNull();
  });
});

describe("drop lines in the change report", () => {
  const VIEW: View = { target: "T", loader: "L", url: "https://x/", title: "X", entries: [], containers: new Set() };
  const SWAP: DropList = { at: 1, was: 2, now: 2, fromCount: 2, toCount: 2, from: ["A", "B"], to: ["B", "A"] };

  test("a reordered list shows the span that changed", () => {
    expect(dropListLine(SWAP)).toBe('~ list items 1–2 of 2: "A", "B" → "B", "A"');
    expect(dropListLine({ at: 3, was: 4, now: 4, fromCount: 1, toCount: 1, from: ["x"], to: ["y"] })).toBe('~ list item 3 of 4: "x" → "y"');
    expect(dropListLine({ at: 1, was: 30, now: 30, fromCount: 10, toCount: 10, from: ["a", "b"], to: ["b", "c"] })).toBe('~ list items 1–10 of 30: "a", "b", … 8 more → "b", "c", … 8 more');
    expect(dropListLine({ ...SWAP, single: { text: "Item 1", from: 1, to: 12 }, now: 300 })).toBe('~ list: "Item 1" moved from item 1 to item 12 of 300');
  });

  test("a drop target's text, classes and attributes", () => {
    const end = (over: Partial<DropEnd>): DropEnd => ({ which: "target", text: null, before: {}, after: {}, ...over });
    expect(dropEndLine(end({ text: { from: "Drop here", to: "Dropped!" } }), "#zone")).toBe('~ drop target #zone: "Drop here" → "Dropped!"');
    expect(dropEndLine(end({ text: { from: "", to: "Write tests" } }), "#done")).toBe('~ drop target #done: gained "Write tests"');
    expect(dropEndLine(end({ which: "source", text: { from: "Card", to: "" } }), "#c1")).toBe('~ dragged #c1: lost "Card"');
    expect(dropEndLine(end({ before: { class: "zone hover", "data-state": "empty", "aria-busy": "true" }, after: { class: "zone filled", "data-state": "full", "aria-dropeffect": "none" } }), "#zone"))
      .toBe('~ drop target #zone: class +filled -hover; -aria-busy; +aria-dropeffect="none"; data-state "empty" → "full"');
    expect(dropEndLine(end({ before: { class: "a" }, after: { class: "a" } }), "#zone")).toBeNull();
  });

  test("only the words that changed are shown, after redaction", () => {
    expect(changedWords("Done Ship it", "Done Ship it Write tests")).toEqual({ from: "", to: "Write tests" });
    expect(changedWords("To do Write tests Fix bug", "To do Fix bug")).toEqual({ from: "Write tests", to: "" });
    expect(changedWords("same", "same")).toBeNull();
    addSecret("shared private-value");
    try {
      const line = dropEndLine({ which: "target", text: { from: "shared placeholder", to: "shared private-value" }, before: {}, after: { "data-key": "shared private-value" } }, "#t") as string;
      expect(line).not.toContain("private");
      expect(line).toContain("***");
    } finally {
      clearSecrets();
    }
  });

  test("a value too long to send whole is never shown in part", () => {
    const line = dropEndLine({ which: "target", text: { from: "Zone", to: null }, before: { "data-v": "a" }, after: { "data-v": null } }, "#t") as string;
    expect(line).toBe('~ drop target #t: text changed (too long to show); data-v "a" → (too long to show)');
    expect(dropListLine({ at: 1, was: 2, now: 2, fromCount: 2, toCount: 2, from: [null, "B"], to: ["B", null] })).toBe('~ list items 1–2 of 2: (too long to show), "B" → "B", (too long to show)');
  });

  test("a secret with repeated spaces is masked before whitespace is collapsed", () => {
    addSecret("shared  private-value");
    try {
      const report = diff(VIEW, VIEW, []);
      report.content = [dropEndLine({ which: "target", text: { from: "shared  placeholder", to: "shared  private-value" }, before: {}, after: {} }, "#t") as string];
      expect(renderReport(report)).not.toContain("private");
      expect(JSON.stringify(asData(report))).not.toContain("private");
    } finally {
      clearSecrets();
    }
  });

  test("a secret in a class value is masked before the value is split into names", () => {
    addSecret("shared private-value");
    try {
      const report = diff(VIEW, VIEW, []);
      report.content = [dropEndLine({ which: "target", text: null, before: { class: "zone" }, after: { class: "zone shared private-value" } }, "#t") as string];
      expect(renderReport(report)).not.toContain("private");
      expect(JSON.stringify(asData(report))).not.toContain("private");
    } finally {
      clearSecrets();
    }
  });

  test("long class names are clipped like other values", () => {
    const line = dropEndLine({ which: "target", text: null, before: { class: "a" }, after: { class: `a ${"x".repeat(90)}` } }, "#t") as string;
    expect(line).toBe(`~ drop target #t: class +${"x".repeat(39)}…`);
  });

  test("many changed attributes stop at a count", () => {
    const after = Object.fromEntries(Array.from({ length: 9 }, (_, at) => [`data-k${at}`, "v"]));
    const line = dropEndLine({ which: "target", text: null, before: {}, after }, "#t") as string;
    expect(line.split("; ")).toHaveLength(6);
    expect(line.endsWith("; … 4 more")).toBe(true);
  });

  test("an end the snapshot diff already shows is left out", () => {
    const seen = { position: null, list: SWAP, ends: [{ which: "target" as const, text: { from: "Empty", to: "Full" }, before: {}, after: {} }] };
    expect(dropLines(seen, { source: "#a", target: "#b" })).toEqual(['~ list items 1–2 of 2: "A", "B" → "B", "A"', '~ drop target #b: "Empty" → "Full"']);
    expect(dropLines(seen, { source: "#a", target: "#b" }, new Set(["target"]))).toEqual(['~ list items 1–2 of 2: "A", "B" → "B", "A"']);
  });

  test("the lines replace changes: none and reach --json", () => {
    const report = diff(VIEW, VIEW, []);
    expect(renderReport(report)).toBe("changes: none");
    report.content = [dropListLine(SWAP)];
    expect(renderReport(report)).toBe('changes:\n~ list items 1–2 of 2: "A", "B" → "B", "A"');
    expect(asData(report)["content"]).toEqual(['~ list items 1–2 of 2: "A", "B" → "B", "A"']);
  });
});
