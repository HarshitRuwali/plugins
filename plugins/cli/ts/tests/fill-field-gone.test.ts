import { describe, expect, test } from "bun:test";
import { clearField, FIELD_GONE, fillBatchField } from "../src/browse/act/fields.ts";
import { BrowseError, ConnectionLost } from "../src/browse/daemon-errors.ts";
import { Input } from "../src/browse/input/input.ts";
import { begin } from "../src/browse/metrics.ts";
import { ERROR_CODES } from "../src/browse/remedies.ts";
import { Element, type Page } from "../src/browse/state/page.ts";
import { State } from "../src/browse/state/state.ts";

type World = {
  value: string;
  focused: boolean;
  connected: boolean;
  bodyText: string;
  selected: boolean;
  selectionReadable: boolean;
  probeFails: BrowseError | null;
  dropFocusOnSelect: boolean;
  held: string[];
  dispatched: string[];
};

type Reaction = (world: World) => void;

const FACTS = { tag: "input", type: "text", editable: true, disabled: false };

const crashesWhenEmpty: Reaction = (world) => {
  if (world.value !== "") return;
  world.connected = false;
  world.focused = false;
  world.bodyText = "";
};

const redrawsOnFirstInput: Reaction = (world) => {
  if (world.held.length !== 1) return;
  world.connected = false;
  world.focused = false;
};

const movesFocusOnFirstInput: Reaction = (world) => {
  if (world.held.length === 1) world.focused = false;
};

type Shape = { tag?: string; text?: string; shown?: boolean; box?: boolean; children?: Shape[]; shadow?: Shape[] };

function fakeNode(shape: Shape, parent: Record<string, unknown> | null): Record<string, unknown> {
  if (shape.text !== undefined) return { nodeType: 3, data: shape.text, parentElement: parent?.["nodeType"] === 1 ? parent : null, parentNode: parent, rendered: shape.box !== false };
  const node: Record<string, unknown> = {
    nodeType: 1,
    tagName: (shape.tag ?? "div").toUpperCase(),
    checkVisibility: () => shape.shown !== false,
    getBoundingClientRect: () => (shape.box === false ? { width: 0, height: 0 } : { width: 10, height: 10 }),
  };
  node["childNodes"] = (shape.children ?? []).map((child) => fakeNode(child, node));
  if (shape.shadow !== undefined) {
    const root: Record<string, unknown> = { nodeType: 11, host: node };
    root["childNodes"] = shape.shadow.map((child) => fakeNode(child, root));
    node["shadowRoot"] = root;
  }
  return node;
}

function probeGone(connected: boolean, body: Shape[] | null): unknown {
  const doc = {
    body: body === null ? null : fakeNode({ tag: "body", children: body }, null),
    createRange: () => {
      let picked: Record<string, unknown> | null = null;
      return { selectNodeContents: (node: Record<string, unknown>) => (picked = node), getClientRects: () => (picked?.["rendered"] ? [{}] : []) };
    },
  };
  return (new Function(`return (${FIELD_GONE});`)() as (target: unknown) => unknown)({ isConnected: connected, ownerDocument: doc });
}

function fieldGoneIn(world: World): unknown {
  return probeGone(world.connected, world.bodyText ? [{ tag: "p", children: [{ text: world.bodyText }] }] : [{ tag: "div" }]);
}

function fakePage(start: Partial<World>, react: Reaction = () => {}): { page: Page; world: World } {
  const world: World = {
    value: "",
    focused: true,
    connected: true,
    bodyText: "Other content",
    selected: false,
    selectionReadable: true,
    probeFails: null,
    dropFocusOnSelect: false,
    held: [],
    dispatched: [],
    ...start,
  };
  const counts = { activeFrame: false, keydown: 0, keyup: 0, beforeinput: 0, input: 0, mousedown: 0, mouseup: 0, pointerdown: 0, pointerup: 0, click: 0, mousemove: 0, wheel: 0, dragstart: 0, dragend: 0, drop: 0 };
  const hold = (value: string) => {
    world.value = value;
    world.selected = false;
    world.held.push(value);
    react(world);
  };
  const state = new State({ session: "gone", key: "", browseFd: null, noAutoDialog: false, pinTab: false }, () => Promise.reject(new Error("unused")));
  const page = {
    state,
    targetId: "T1",
    mainFrame: "F1",
    frames: new Map([["F1", { id: "F1", loader: "L1", url: "https://example.test", parent: null }]]),
    loader: () => "L1",
    refreshFrames: async () => {},
    requireVisible: async () => {},
    keepAwake: async () => {},
    focusElement: async () => {},
    send: async (method: string, params?: Record<string, unknown>) => {
      const key = String(params?.["key"] ?? "");
      const type = String(params?.["type"] ?? "");
      if (method === "Input.insertText") {
        const text = String(params?.["text"] ?? "");
        world.dispatched.push(`insert:${text}`);
        counts.beforeinput += 1;
        counts.input += 1;
        hold(world.selected ? text : world.value + text);
      } else if (method === "Input.dispatchKeyEvent") {
        world.dispatched.push(`key:${type}:${key}`);
        if (type === "keyDown" || type === "rawKeyDown") counts.keydown += 1;
        if (type === "keyUp") counts.keyup += 1;
        if (key === "a" && type === "keyUp") {
          world.selected = world.value !== "";
          if (world.dropFocusOnSelect) world.focused = false;
        }
        else if (key === "Backspace" && type !== "keyUp") hold(world.selected ? "" : world.value.slice(0, -1));
        else if (key.length === 1 && key !== "a" && type === "keyDown") hold(world.selected ? key : world.value + key);
      }
      return {};
    },
    call: async (expr: string) => {
      if (expr === FIELD_GONE) {
        if (world.probeFails !== null) throw world.probeFails;
        return fieldGoneIn(world);
      }
      if (expr.includes("whole = el.value.length")) {
        return { holdsFocus: world.focused, whole: world.selectionReadable && world.selected && world.value !== "", counts: { ...counts } };
      }
      if (expr.includes("overlay: true")) {
        return { connected: true, overlay: false, holdsFocus: world.focused, secret: false, hasValue: world.value !== "", counts: { ...counts }, textReady: false };
      }
      if (expr.includes("if (!held.text && initialText)")) {
        return { held: { text: world.value !== "", chrome: false }, holdsFocus: world.focused, counts: { ...counts }, textReady: false };
      }
      if (expr.includes("if (holdsFocus && lastText)")) return { holdsFocus: world.focused, counts: { ...counts }, textReady: false };
      if (expr.includes("ardiaBrowseInsertWatch")) return false;
      if (expr.includes("maxLength")) {
        return { tag: "input", type: "text", value: world.value, length: world.value.length, secret: false, maxLength: -1, autocomplete: "", hint: "", combo: null };
      }
      if (expr.includes("ardiaBrowseInputWatch")) return { ...counts };
      if (expr.includes("holdsFocus = deepest")) return world.focused;
      if (expr === "(el) => el.isConnected") return world.connected;
      if (expr === "(el) => ardiaBrowse.info(el)") return { ...FACTS, value: world.value };
      return null;
    },
  } as unknown as Page;
  (page as unknown as { input: Input }).input = new Input(page);
  return { page, world };
}

async function filled(page: Page, text: string): Promise<{ error: BrowseError | null; flags: Map<string, unknown> }> {
  return begin({ argv: ["fill"] }, async (metrics) => {
    let error: BrowseError | null = null;
    try {
      await fillBatchField(page, new Element("F1", "O1", 7, "#date"), text, false, FACTS);
    } catch (caught) {
      if (!(caught instanceof BrowseError)) throw caught;
      error = caught;
    }
    return { error, flags: new Map(metrics.values) };
  });
}

describe("fill when the field or the page goes away", () => {
  test("a field holding a value is typed over its selection, so a page that crashes on an empty value never sees one", async () => {
    const { page, world } = fakePage({ value: "19 Dec 2026" }, crashesWhenEmpty);
    const { error, flags } = await filled(page, "15 Mar 1990");
    expect(error).toBeNull();
    expect(world.value).toBe("15 Mar 1990");
    expect(world.held).not.toContain("");
    expect(world.connected).toBe(true);
    expect(world.dispatched.some((entry) => entry.endsWith(":Backspace"))).toBe(false);
    expect(flags.get("fill_typed_over_selection")).toBe(true);
  });

  test("when select all leaves the selection unreadable, the old value is cleared with Backspace first", async () => {
    const { page, world } = fakePage({ value: "old@example.com", selectionReadable: false });
    const { error, flags } = await filled(page, "new@example.com");
    expect(error).toBeNull();
    expect(world.value).toBe("new@example.com");
    expect(world.held[0]).toBe("");
    expect(world.dispatched.some((entry) => entry.endsWith(":Backspace"))).toBe(true);
    expect(flags.get("fill_typed_over_selection")).toBeUndefined();
  });

  test("filling empty text still clears the field with Backspace", async () => {
    const { page, world } = fakePage({ value: "old" });
    const { error } = await filled(page, "");
    expect(error).toBeNull();
    expect(world.value).toBe("");
    expect(world.dispatched.some((entry) => entry.endsWith(":Backspace"))).toBe(true);
  });

  test("a field that leaves the page with the page's content is page_emptied, whose remedy reloads", async () => {
    const { page, world } = fakePage({ value: "old@example.com", selectionReadable: false }, crashesWhenEmpty);
    const { error, flags } = await filled(page, "new@example.com");
    expect(error?.code).toBe("page_emptied");
    expect(error?.data).toEqual({ sent: 0 });
    expect(error?.message).toContain("#date left the page before any text was sent, and the page's content went with it");
    expect(error?.message).toContain("`ardia browse errors` shows what it threw), so nothing was typed. Reload the page, then try again");
    expect(world.dispatched.some((entry) => entry.startsWith("insert:"))).toBe(false);
    expect(flags.get("fill_page_emptied")).toBe(true);
    expect(flags.get("fill_focus_moved")).toBeUndefined();
    expect(ERROR_CODES["page_emptied"]?.remedy).toBe("ardia browse reload");
  });

  test("a field the page redraws while the rest stays is target_replaced, and says the last key wasn't sent", async () => {
    const { page, world } = fakePage({}, redrawsOnFirstInput);
    const { error, flags } = await filled(page, "Deepu");
    expect(error?.code).toBe("target_replaced");
    expect(error?.data).toEqual({ sent: 4 });
    expect(error?.message).toContain("#date was removed from the page before the last keystroke (the page redrew it or took it away)");
    expect(error?.message).toContain("the last keystroke wasn't sent, and the text before it went to a field that is gone. Find it again (snapshot -i) and try again");
    expect(world.dispatched.filter((entry) => entry.startsWith("key:"))).toEqual([]);
    expect(flags.get("fill_field_removed")).toBe(true);
    expect(flags.get("fill_focus_moved")).toBeUndefined();
  });

  test("focus moving to another field while the field stays on the page is still focus_moved", async () => {
    const { page } = fakePage({}, movesFocusOnFirstInput);
    const { error, flags } = await filled(page, "123456");
    expect(error?.code).toBe("focus_moved");
    expect(error?.data).toEqual({ sent: 5 });
    expect(flags.get("fill_focus_moved")).toBe(true);
    expect(flags.get("fill_page_emptied")).toBeUndefined();
    expect(flags.get("fill_field_removed")).toBeUndefined();
  });

  test("a field probe the page can't answer falls back to focus_moved, and a lost connection still ends the fill", async () => {
    const unanswered = fakePage({ probeFails: new BrowseError("The page changed document", null, "document_changed") }, movesFocusOnFirstInput);
    expect((await filled(unanswered.page, "123456")).error?.code).toBe("focus_moved");

    const lost = fakePage({ probeFails: new ConnectionLost() }, movesFocusOnFirstInput);
    expect((await filled(lost.page, "123456")).error?.code).toBe("connection_lost");
  });

  test("the page probe calls a page empty only when nothing on it is shown, shadow roots included", () => {
    expect(probeGone(true, [])).toBeNull();
    expect(probeGone(false, [{ tag: "div", children: [] }])).toEqual({ emptied: true });
    expect(probeGone(false, null)).toEqual({ emptied: true });
    expect(probeGone(false, [{ tag: "p", children: [{ text: "  \n " }] }])).toEqual({ emptied: true });
    expect(probeGone(false, [{ tag: "p", children: [{ text: "Other content" }] }])).toEqual({ emptied: false });
    expect(probeGone(false, [{ tag: "my-app", shadow: [{ tag: "p", children: [{ text: "Shadow text" }] }] }])).toEqual({ emptied: false });
    expect(probeGone(false, [{ tag: "my-app", shadow: [{ text: "Text right in the shadow root" }] }])).toEqual({ emptied: false });
    expect(probeGone(false, [{ tag: "img" }])).toEqual({ emptied: false });
    expect(probeGone(false, [{ tag: "iframe", box: false }, { tag: "button", shown: false }])).toEqual({ emptied: true });
    expect(probeGone(false, [{ tag: "div", shown: false, children: [{ text: "Hidden banner" }] }])).toEqual({ emptied: true });
    expect(probeGone(false, [{ tag: "script", children: [{ text: "window.app = 1" }] }])).toEqual({ emptied: true });
    expect(probeGone(false, [{ tag: "p", children: [{ text: "Text with no box", box: false }] }])).toEqual({ emptied: true });
  });

  test("a standard fill (--humanize) also types over the selection instead of emptying the field first", async () => {
    const { page, world } = fakePage({ value: "19 Dec 2026" }, crashesWhenEmpty);
    const done = await begin({ argv: ["fill"] }, async (metrics) => {
      await clearField(page, new Element("F1", "O1", 7, "#date"), true, true);
      return metrics.values.get("fill_typed_over_selection");
    });
    expect(done).toBe(true);
    expect(world.selected).toBe(true);
    expect(world.held).toEqual([]);
    expect(world.dispatched.some((entry) => entry.endsWith(":Backspace"))).toBe(false);

    const moved = fakePage({ value: "19 Dec 2026", dropFocusOnSelect: true });
    const refused = await begin({ argv: ["fill"] }, () => clearField(moved.page, new Element("F1", "O1", 7, "#date"), true, true).catch((error: unknown) => error));
    expect((refused as BrowseError).code).toBe("focus_moved");

    const unreadable = fakePage({ value: "old@example.com", selectionReadable: false });
    await begin({ argv: ["fill"] }, () => clearField(unreadable.page, new Element("F1", "O1", 7, "#mail"), true, true));
    expect(unreadable.world.value).toBe("");
    expect(unreadable.world.dispatched.some((entry) => entry.endsWith(":Backspace"))).toBe(true);
  });
});
