import { Cancelled, shield, untilCancelled } from "../cdp/cancel.ts";
import { TimedOut, within } from "../changes/observe.ts";
import { runLabel } from "../changes/text.ts";
import { BrowseError, Gated, NOT_YET_REASONS, OutcomeUnknown } from "../daemon-errors.ts";
import { inputOf } from "../input/input.ts";
import { roundCoordinate } from "../input/human.ts";
import { ACTIONS_INPUT_WATCH, ACTIONS_LIST_AFTER, ACTIONS_LIST_BEFORE } from "../js/index.ts";
import { flag } from "../metrics.ts";
import { quoted, squashed } from "../snapshot/render.ts";
import { redact } from "../../redact.ts";
import type { Element, Page } from "../state/page.ts";
import { isRecord } from "../../util/plain-values.ts";
import { asRecord, type Counts, expectInput, inputCounts } from "./common.ts";
import { type Box, CLEANUP_TIMEOUT, elementBox, targetPoint } from "./pointer.ts";



export const INTERCEPT_TIMEOUT = 1.5;
export const DRAG_FAR_SHARE = 0.75;

export const SYNTHETIC_DROP = `(source, target, side) => {
  const data = new DataTransfer();
  const box = target.getBoundingClientRect();
  const from = source.getBoundingClientRect();
  const sx = from.left + from.width / 2;
  const sy = from.top + from.height / 2;
  const cx = box.left + box.width / 2;
  const cy = box.top + box.height / 2;
  const vertical = Math.abs(cy - sy) >= Math.abs(cx - sx);
  const forward = vertical ? cy > sy : cx > sx;
  const after = side === null || side === undefined ? forward : side === "after";
  const share = after ? ${DRAG_FAR_SHARE} : 1 - ${DRAG_FAR_SHARE};
  const x = vertical ? cx : box.left + box.width * share;
  const y = vertical ? box.top + box.height * share : cy;
  const point = document.elementFromPoint(x, y);
  const hit = point && target.contains(point) ? point : target;
  const fire = (el, type, px, py) => {
    const event = new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: data, clientX: px, clientY: py });
    el.dispatchEvent(event);
    return event;
  };
  const started = fire(source, "dragstart", sx, sy);
  if (started.defaultPrevented) return { started: false, accepted: false, dropped: false };
  fire(source, "drag", sx, sy);
  fire(hit, "dragenter", x, y);
  const over = fire(hit, "dragover", x, y);
  if (!over.defaultPrevented) {
    fire(hit, "dragleave", x, y);
    fire(source, "dragend", x, y);
    return { started: true, accepted: false, dropped: false };
  }
  const drop = fire(hit, "drop", x, y);
  fire(source, "dragend", x, y);
  return { started: true, accepted: true, dropped: drop.defaultPrevented };
}`;
export const DRAG_GATED = "the source is an HTML5 draggable, and without drag interception a synthetic drag would start a real macOS drag session";
export const CLEANUPS = new Set<Promise<void>>();
export const CLEANUPS_WAIT = 2 * CLEANUP_TIMEOUT + INTERCEPT_TIMEOUT;

export async function drainCleanups(seconds = CLEANUPS_WAIT): Promise<boolean> {
  if (CLEANUPS.size === 0) return true;
  try {
    await within(Promise.allSettled([...CLEANUPS]), seconds);
    return true;
  } catch (error) {
    if (error instanceof TimedOut) return false;
    throw error;
  }
}


export class DragInterception {
  private intercepted: Promise<Record<string, unknown>> | null = null;
  private interceptedData: Record<string, unknown> | null = null;
  data: Record<string, unknown> | null = null;
  ended = false;
  position: [number, number] = [0, 0];
  before: Counts = {};
  beforeSource: Counts = {};
  cleanup: Promise<void> | null = null;
  cleaned = true;
  private waiter: ((data: Record<string, unknown>) => void) | null = null;

  constructor(
    readonly page: Page,
    readonly sourceFrame: string,
    readonly targetFrame: string,
  ) {}

  private get done(): boolean {
    return this.interceptedData !== null;
  }

  async start(): Promise<void> {
    this.before = await inputCounts(this.page, this.targetFrame);
    this.beforeSource = this.sourceFrame === this.targetFrame ? this.before : await inputCounts(this.page, this.sourceFrame);
    this.intercepted = new Promise((resolve) => {
      this.waiter = (data) => {
        this.interceptedData = data;
        resolve(data);
      };
    });
    this.page.dragIntercepted = this.waiter;
    this.cleaned = false;
    try {
      await this.page.send("Input.setInterceptDrags", { enabled: true });
    } catch (error) {
      if (error instanceof Gated) {
        this.page.dragIntercepted = null;
        this.cleaned = true;
        throw error.during("drag", DRAG_GATED);
      }
      await this.finish();
      throw error;
    }
    inputOf(this.page).pointer.interception = this;
  }

  async dispatch(kind: string, x: number, y: number, timeout = 30): Promise<void> {
    await this.page.send(
      "Input.dispatchDragEvent",
      { type: kind, x: roundCoordinate(x), y: roundCoordinate(y), data: this.data, modifiers: 0 },
      { inputEvent: true, timeout },
    );
  }

  async pageStartedDrag(): Promise<boolean> {
    let now: Record<string, unknown>;
    try {
      now = asRecord(await this.page.call(ACTIONS_INPUT_WATCH, [], { frame: this.sourceFrame, timeout: CLEANUP_TIMEOUT }));
    } catch (error) {
      if (error instanceof BrowseError) return false;
      throw error;
    }
    return Number(now["dragstart"] ?? 0) > Number(this.beforeSource["dragstart"] ?? 0);
  }

  async handedOver(): Promise<Record<string, unknown>> {
    try {
      return await within(this.intercepted as Promise<Record<string, unknown>>, INTERCEPT_TIMEOUT);
    } catch (error) {
      if (error instanceof TimedOut) throw new OutcomeUnknown("drag", "the page started an HTML5 drag, but Ardia didn't hand it over in time");
      throw error;
    }
  }

  async moved(x: number, y: number): Promise<void> {
    this.position = [x, y];
    if (this.data === null && this.done) {
      this.data = this.interceptedData;
      await this.dispatch("dragEnter", x, y);
    }
  }

  async over(x: number, y: number): Promise<void> {
    this.position = [x, y];
    await this.dispatch("dragOver", x, y);
  }

  async release(x: number, y: number): Promise<void> {
    this.position = [x, y];
    if (this.ended) return;
    if (this.data === null) {
      if (!this.done && !(await this.pageStartedDrag())) return;
      this.data = await this.handedOver();
      await this.dispatch("dragEnter", x, y);
    }
    await this.dispatch("dragOver", x, y);
    await this.dispatch("drop", x, y);
    this.ended = true;
  }

  private async clean(): Promise<void> {
    const page = this.page;
    const input = inputOf(page);
    if (input.mouse !== null) input.mouse.interception = null;
    try {
      try {
        if (this.data === null && !this.ended) {
          if (this.done) this.data = this.interceptedData;
          else if (await this.pageStartedDrag()) {
            try {
              this.data = await within(this.intercepted as Promise<Record<string, unknown>>, INTERCEPT_TIMEOUT);
            } catch (error) {
              if (!(error instanceof TimedOut)) throw error;
            }
          }
        }
        if (this.data !== null && !this.ended) {
          await this.dispatch("dragCancel", this.position[0], this.position[1], CLEANUP_TIMEOUT);
          this.ended = true;
        }
      } finally {
        await input.releaseHeld();
      }
    } finally {
      if (page.dragIntercepted === this.waiter) page.dragIntercepted = null;
      await page.send("Input.setInterceptDrags", { enabled: false }, { timeout: CLEANUP_TIMEOUT });
      this.cleaned = true;
    }
  }

  async finish(): Promise<void> {
    if (this.cleanup === null) {
      const cleanup = shield(() => this.clean());
      this.cleanup = cleanup;
      CLEANUPS.add(cleanup);
      cleanup.then(
        () => CLEANUPS.delete(cleanup),
        () => CLEANUPS.delete(cleanup),
      );
    }
    const cleanup = this.cleanup;
    try {
      await untilCancelled(cleanup);
    } catch (error) {
      if (error instanceof Cancelled) {
        await cleanup.catch(() => {});
        throw error;
      }
    }
  }

  async dropped(): Promise<boolean | null> {
    let now: Counts;
    try {
      now = await inputCounts(this.page, this.targetFrame);
    } catch (error) {
      if (error instanceof BrowseError) return null;
      throw error;
    }
    return Number(now["drop"] ?? 0) > Number(this.before["drop"] ?? 0);
  }
}

export async function draggable(page: Page, element: Element): Promise<boolean> {
  return Boolean(
    await page.call(
      "(el) => { for (let n = el; n && n.nodeType === 1; n = n.parentElement) if (n.draggable || n.getAttribute('draggable') === 'true') return true; return false; }",
      [element],
      { frame: element.frame, read: true },
    ),
  );
}

export function interruptedDrag(error: BrowseError): BrowseError {
  if (["input_not_delivered", "input_unconfirmable", "tab_hidden", "policy_refused"].includes(error.code ?? "")) return error;
  return new OutcomeUnknown("drag", `the drag was interrupted (${error.message}); any held button was released at the last position`);
}

export function dropPoint(box: Box, source: readonly [number, number], side: string | null): [number, number] {
  const [left, top, right, bottom] = box;
  const cx = (left + right) / 2;
  const cy = (top + bottom) / 2;
  const vertical = Math.abs(cy - source[1]) >= Math.abs(cx - source[0]);
  const forward = vertical ? cy > source[1] : cx > source[0];
  const after = side === null ? forward : side === "after";
  const share = after ? DRAG_FAR_SHARE : 1 - DRAG_FAR_SHARE;
  if (vertical) return [cx, top + (bottom - top) * share];
  return [left + (right - left) * share, cy];
}

export type ListPlace = { from: number; count: number };
export type DropWatch = { frame: string; place: ListPlace | null };
export type DropEnd = { which: "target" | "source"; text: { from: string | null; to: string | null } | null; before: Record<string, string | null>; after: Record<string, string | null> };
export type DropList = { at: number; was: number; now: number; fromCount: number; toCount: number; from: (string | null)[]; to: (string | null)[]; single?: { text: string | null; from: number; to: number } };
export type DropSeen = { position: Record<string, unknown> | null; list: DropList | null; ends: DropEnd[] };

export const MAX_DROP_PARTS = 6;

export async function listBefore(page: Page, source: Element, target: Element): Promise<DropWatch | null> {
  if (source.frame !== target.frame) return null;
  const found = await page.call(ACTIONS_LIST_BEFORE, [source, target], { frame: source.frame });
  return { frame: source.frame, place: isRecord(found) ? (found as ListPlace) : null };
}

export async function listAfter(page: Page, before: DropWatch): Promise<DropSeen | null> {
  let found: unknown;
  try {
    found = await page.call(ACTIONS_LIST_AFTER, [], { frame: before.frame, read: true });
  } catch (error) {
    if (error instanceof BrowseError) return null;
    throw error;
  }
  if (!isRecord(found)) return null;
  let position: Record<string, unknown> | null = null;
  const after = found["position"];
  if (before.place !== null && isRecord(after)) {
    flag("drag_list_position", true);
    position = { from: before.place.from, to: after["to"], count: after["count"] };
  }
  return { position, list: isRecord(found["list"]) ? (found["list"] as DropList) : null, ends: Array.isArray(found["ends"]) ? (found["ends"] as DropEnd[]) : [] };
}

export const TOO_LONG = "(too long to show)";

function shownText(text: string | null): string {
  return text === null ? TOO_LONG : quoted(runLabel(text));
}

function shownTexts(texts: readonly (string | null)[], count: number): string {
  if (count === 0) return "nothing";
  const more = count > texts.length ? `, … ${count - texts.length} more` : "";
  return texts.map(shownText).join(", ") + more;
}

export function dropListLine(list: DropList): string {
  if (list.single) return `~ list: ${shownText(list.single.text)} moved from item ${list.single.from} to item ${list.single.to} of ${list.now}`;
  const last = list.at + Math.max(list.fromCount, list.toCount) - 1;
  const where = last > list.at ? `items ${list.at}–${last}` : `item ${list.at}`;
  const of = list.now === list.was ? `of ${list.now}` : `of ${list.now} (was ${list.was})`;
  return `~ list ${where} ${of}: ${shownTexts(list.from, list.fromCount)} → ${shownTexts(list.to, list.toCount)}`;
}

function classes(value: string | null | undefined): string[] {
  return squashed(redact(value ?? "")).split(" ").filter((name) => name !== "");
}

export function changedWords(before: string, after: string): { from: string; to: string } | null {
  const was = before === "" ? [] : before.split(" ");
  const now = after === "" ? [] : after.split(" ");
  let start = 0;
  while (start < was.length && start < now.length && was[start] === now[start]) start += 1;
  if (start === was.length && start === now.length) return null;
  let end = 0;
  while (end < was.length - start && end < now.length - start && was[was.length - 1 - end] === now[now.length - 1 - end]) end += 1;
  return { from: was.slice(start, was.length - end).join(" "), to: now.slice(start, now.length - end).join(" ") };
}

export function dropEndLine(end: DropEnd, label: string): string | null {
  const parts: string[] = [];
  const shown = shownText;
  const { from: wasText, to: nowText } = end.text ?? { from: "", to: "" };
  const changed = wasText === null || nowText === null ? null : changedWords(squashed(redact(wasText)), squashed(redact(nowText)));
  if (wasText === null || nowText === null) parts.push(`text changed ${TOO_LONG}`);
  else if (changed !== null) {
    const { from, to } = changed;
    parts.push(from === "" ? `gained ${shown(to)}` : to === "" ? `lost ${shown(from)}` : `${shown(from)} → ${shown(to)}`);
  }
  const was = classes(end.before["class"]);
  const now = classes(end.after["class"]);
  const toggled = [...now.filter((name) => !was.includes(name)).map((name) => `+${runLabel(name)}`), ...was.filter((name) => !now.includes(name)).map((name) => `-${runLabel(name)}`)];
  if (toggled.length > 0) parts.push(`class ${toggled.join(" ")}`);
  const names = [...new Set([...Object.keys(end.before), ...Object.keys(end.after)])].filter((name) => name !== "class").sort();
  for (const name of names) {
    const before = end.before[name];
    const after = end.after[name];
    if (before === after) continue;
    if (before === undefined) parts.push(`+${name}=${shown(after as string | null)}`);
    else if (after === undefined) parts.push(`-${name}`);
    else parts.push(`${name} ${shown(before)} → ${shown(after)}`);
  }
  if (parts.length === 0) return null;
  const kept = parts.length > MAX_DROP_PARTS ? [...parts.slice(0, MAX_DROP_PARTS - 1), `… ${parts.length - MAX_DROP_PARTS + 1} more`] : parts;
  return `~ ${end.which === "target" ? "drop target" : "dragged"} ${label}: ${kept.join("; ")}`;
}

export function dropLines(seen: DropSeen, labels: Readonly<Record<DropEnd["which"], string>>, covered: ReadonlySet<DropEnd["which"]> = new Set()): string[] {
  const lines = seen.list !== null ? [dropListLine(seen.list)] : [];
  for (const end of seen.ends) {
    if (covered.has(end.which)) continue;
    const line = dropEndLine(end, labels[end.which]);
    if (line !== null) lines.push(line);
  }
  return lines;
}

export function interceptionMissing(error: Gated): boolean {
  return !error.reason || NOT_YET_REASONS.has(error.reason);
}

export async function syntheticDrop(page: Page, source: Element, target: Element, side: string | null): Promise<Record<string, unknown>> {
  if (source.frame !== target.frame) throw new BrowseError("A drag sent as page events needs both ends in the same frame", null, "cross_frame_drag");
  const done = asRecord(await page.call(SYNTHETIC_DROP, [source, target, side], { frame: source.frame }));
  flag("drag_synthetic", true);
  return { synthetic: true, started: Boolean(done["started"]), dropped: Boolean(done["dropped"]), accepted: Boolean(done["accepted"]) };
}

export async function drag(page: Page, source: Element, target: Element, humanize: boolean, side: string | null = null, synthetic = false): Promise<Record<string, unknown>> {
  const html5 = await draggable(page, source);
  if (synthetic) return { html5, ...(await syntheticDrop(page, source, target, side)) };
  const interception = html5 ? new DragInterception(page, source.frame, target.frame) : null;
  if (interception !== null) {
    try {
      await interception.start();
    } catch (error) {
      if (!(error instanceof Gated) || source.frame !== target.frame || !interceptionMissing(error)) throw error;
      flag("drag_interception_unavailable", true);
      return { html5: true, interception: false, ...(await syntheticDrop(page, source, target, side)) };
    }
  }
  const input = inputOf(page);
  const mouse = input.pointer;
  try {
    const [x1, y1] = await targetPoint(page, source, humanize);
    let [x2, y2] = await targetPoint(page, target, humanize, false);
    const box = await elementBox(page, target);
    if (box !== null) [x2, y2] = dropPoint(box, [x1, y1], side);
    const run = async () => {
      try {
        await mouse.drag(x1, y1, x2, y2, humanize);
      } finally {
        if (interception !== null) await interception.finish();
      }
    };
    const needs =
      interception === null
        ? { "mousedown|pointerdown": 1, "mouseup|pointerup": 1 }
        : { "mousedown|pointerdown": 1, "dragend|mouseup|pointerup": 1 };
    try {
      await expectInput(page, source.frame, () => input.gesture("drag", run), needs, "The drag");
    } catch (error) {
      if (error instanceof Cancelled || error instanceof OutcomeUnknown || !(error instanceof BrowseError)) throw error;
      throw interruptedDrag(error);
    }
  } finally {
    if (interception !== null) await interception.finish();
  }
  if (interception === null) return { html5: false };
  const started = interception.data !== null;
  const outcome: Record<string, unknown> = { html5: true, started, dropped: started ? await interception.dropped() : false };
  if (!interception.cleaned) outcome["interceptionLeftOn"] = true;
  return outcome;
}
