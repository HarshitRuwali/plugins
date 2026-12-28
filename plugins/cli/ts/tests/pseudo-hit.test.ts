import { describe, expect, test } from "bun:test";
import { outsideItsFrame } from "../src/browse/act/pointer.ts";
import { Element, Page } from "../src/browse/state/page.ts";
import { State } from "../src/browse/state/state.ts";

class DomNode {
  parent: DomNode | null;
  constructor(readonly backend: number, parent: DomNode | null = null) {
    this.parent = parent;
  }
  contains(other: unknown): boolean {
    if (other !== null && !(other instanceof DomNode)) throw new TypeError("Failed to execute 'contains' on 'Node': parameter 1 is not of type 'Node'.");
    for (let node = other; node; node = node.parent) if (node === this) return true;
    return false;
  }
}

class CSSPseudoElement {
  constructor(readonly backend: number, readonly element: DomNode) {}
}

const button = new DomNode(3);
const icon = new DomNode(4, button);
const veil = new DomNode(5);
const DRAWN = [button, icon, veil, new CSSPseudoElement(13, button), new CSSPseudoElement(14, icon), new CSSPseudoElement(15, veil)];

function framePage(hit: number) {
  const state = new State({ session: "pseudo", key: "", browseFd: null, noAutoDialog: false, pinTab: false }, () => Promise.reject(new Error("unused")));
  const page = new Page(state, "T1");
  const asked: string[] = [];
  page.sessionId = "S1";
  page.mainFrame = "P";
  for (const [id, parent] of [["P", null], ["F", "P"]] as const) page.frames.set(id, { id, parent, url: "https://example.test/", loader: "L", name: "" } as never);
  page.worlds.set("F", ["L", 1, "W"]);
  const drawn = (id: unknown) => DRAWN.find((node) => node.backend === Number(String(id).replace("O", "")));
  const remote = (value: object | undefined) => ({ type: "object", className: value?.constructor.name, objectId: `O${(value as DomNode).backend}` });
  page.send = (async (method: string, params: Record<string, unknown> = {}) => {
    asked.push(method);
    if (method === "DOM.getNodeForLocation") return { frameId: "F", backendNodeId: hit };
    if (method === "DOM.resolveNode") return { object: remote(drawn(params["backendNodeId"])) };
    if (method === "DOM.describeNode") return { node: { backendNodeId: drawn(params["objectId"])?.backend } };
    if (method !== "Runtime.callFunctionOn") throw new Error(`unexpected ${method}`);
    const args = (params["arguments"] as { objectId?: string; value?: unknown }[]).map((arg) => (arg.objectId ? drawn(arg.objectId) : arg.value));
    try {
      const value = new Function(`return (${String(params["functionDeclaration"])})`)()(...args);
      return { result: params["returnByValue"] ? { value } : remote(value) };
    } catch (error) {
      return { result: {}, exceptionDetails: { exception: { description: String(error) } } };
    }
  }) as never;
  return { page, asked };
}

const target = () => new Element("F", "O3", 3, "@f1e1");

describe("a click point drawn by ::before or ::after inside a frame", () => {
  for (const [name, hit] of [["the button's own", 13], ["the one of an icon in the button", 14]] as const) {
    test(`${name} belongs to the button`, async () => {
      expect(await outsideItsFrame(framePage(hit).page, target(), 20, 20)).toBeNull();
    });
  }

  test("the one of another element covers the button", async () => {
    expect(await outsideItsFrame(framePage(15).page, target(), 20, 20)).toMatchObject({ at: { frame: "F", backend: 15 } });
  });

  test("resolves to the element that draws it", async () => {
    const owner = await framePage(15).page.resolveBackend(15, "F", "the element in the way");
    expect(owner).toMatchObject({ frame: "F", backendId: 5, objectId: "O5" });
  });

  test("an ordinary element costs no extra request", async () => {
    const { page, asked } = framePage(4);
    expect(await page.resolveBackend(4, "F", "icon")).toMatchObject({ backendId: 4 });
    expect(asked).toEqual(["DOM.resolveNode"]);
  });
});
