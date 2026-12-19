import { expect, test } from "bun:test";
import "./libc-loaded.ts";
import { selectable } from "../src/browse/act/fields.ts";
import { BrowseError } from "../src/browse/daemon-errors.ts";
import { begin } from "../src/browse/metrics.ts";
import { Element, type Page } from "../src/browse/state/page.ts";

type Node = { kind: string | null; inside?: string[]; name?: string };

function fakePage(nodes: Record<string, Node>): { page: Page; calls: string[] } {
  const calls: string[] = [];
  const page = {
    async call(fn: string, args: unknown[]): Promise<unknown> {
      const ids = args.map((arg) => (arg as Element).objectId);
      if (fn === "(el) => ardiaBrowse.comboKind(el)") {
        calls.push(`comboKind ${ids[0]}`);
        return nodes[ids[0] as string]?.kind ?? null;
      }
      if (fn.includes("hiddenWithin")) {
        calls.push(`inside ${ids[0]}`);
        return { objectId: `list:${ids[0]}` };
      }
      if (fn.includes("CSS.escape")) {
        calls.push(`names ${ids.join(",")}`);
        return ids.map((id) => nodes[id as string]?.name ?? id);
      }
      throw new Error(`unexpected page call ${fn.slice(0, 40)}`);
    },
    async elementsFrom(remote: unknown, frame: string, label: string, limit: number): Promise<Element[]> {
      const owner = String((remote as { objectId: string }).objectId).slice("list:".length);
      return (nodes[owner]?.inside ?? []).slice(0, limit).map((id, at) => new Element(frame, id, at + 100, label));
    },
  } as unknown as Page;
  return { page, calls };
}

const given = (id: string, label: string) => new Element("F", id, 1, label);

test("a combobox is used as given, with one page call and no flag", async () => {
  const { page, calls } = fakePage({ input: { kind: "typeahead" } });
  await begin({ argv: ["select"] }, async (metrics) => {
    const [element, kind] = await selectable(page, given("input", "#input"));
    expect(element.objectId).toBe("input");
    expect(kind).toBe("typeahead");
    expect(metrics.values.has("select_inner_combobox")).toBe(false);
  });
  expect(calls).toEqual(["comboKind input"]);
});

test("a container holding one combobox resolves to it and raises select_inner_combobox", async () => {
  const { page, calls } = fakePage({ state: { kind: null, inside: ["inner"] }, inner: { kind: "typeahead" } });
  await begin({ argv: ["select"] }, async (metrics) => {
    const [element, kind] = await selectable(page, given("state", "#state"));
    expect(element.objectId).toBe("inner");
    expect(element.label).toBe("the combobox in #state");
    expect(kind).toBe("typeahead");
    expect(metrics.values.get("select_inner_combobox")).toBe(true);
  });
  expect(calls).toEqual(["comboKind state", "inside state", "comboKind inner"]);
});

test("a container holding no combobox keeps the not_selectable refusal", async () => {
  const { page } = fakePage({ plain: { kind: null, inside: [] } });
  const refused = await selectable(page, given("plain", "#plain")).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(BrowseError);
  expect((refused as BrowseError).code).toBe("not_selectable");
  expect((refused as BrowseError).message).toBe("#plain isn't a <select> or a combobox, so there's nothing to pick from; use fill or click");
});

test("a container holding two comboboxes is ambiguous and names both", async () => {
  const { page } = fakePage({
    route: { kind: null, inside: ["a", "b"] },
    a: { kind: "typeahead", name: '"From" (#from)' },
    b: { kind: "typeahead", name: '"To" (#to)' },
  });
  const refused = await selectable(page, given("route", "#route")).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(BrowseError);
  expect((refused as BrowseError).code).toBe("ambiguous");
  expect((refused as BrowseError).message).toBe(`#route holds 2 comboboxes, so select won't guess which: "From" (#from), "To" (#to). Point select at one of them`);
});

test("past the listing limit the count says more than it and lists only the first ones", async () => {
  const many = Array.from({ length: 12 }, (_, at) => `c${at}`);
  const { page, calls } = fakePage({ grid: { kind: null, inside: many }, ...Object.fromEntries(many.map((id) => [id, { kind: "button" }])) });
  const refused = await selectable(page, given("grid", "#grid")).catch((error: unknown) => error);
  expect((refused as BrowseError).code).toBe("ambiguous");
  expect((refused as BrowseError).message).toStartWith("#grid holds more than 8 comboboxes");
  expect(calls.at(-1)).toBe(`names ${many.slice(0, 8).join(",")}`);
});
