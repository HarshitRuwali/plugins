import { Cancelled, currentSignal, withSignal } from "../cdp/cancel.ts";
import { ConnectionLost as LinkLost } from "../cdp/link.ts";
import { BrowseError, ConnectionLost } from "../daemon-errors.ts";
import { PAGE_DRAWS, PAGE_FIRST_FRAME } from "../js/index.ts";
import type { Page } from "./page.ts";

export const NO_FRAMES = "no_frames";
export const NOT_DRAWING =
  "the page isn't drawing frames right now, and until a new page has drawn its first one the browser holds back clicks and keys. " +
  "On a Mac that can happen while the screen is locked or the display is asleep: unlock it or wake the display, then try again";
const INPUT_HELD_MS = 4500;
const DRAW_PROBE_MS = 400;
export const limits = { firstFrameMs: 5000, drawsMs: 1500 };

const ready = new WeakMap<Page, string>();

async function within<T, L>(limitMs: number, late: L, run: () => Promise<T>): Promise<T | L> {
  const outer = currentSignal();
  const limit = AbortSignal.timeout(limitMs);
  const signal = outer === null ? limit : AbortSignal.any([outer, limit]);
  let stop: () => void = () => {};
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(new Cancelled());
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([withSignal(signal, run), stopped]);
  } catch (error) {
    if (error instanceof Cancelled && limit.aborted && !outer?.aborted) return late;
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

export async function firstFrame(page: Page, untilShown = true): Promise<void> {
  const loader = page.loader(page.mainFrame);
  if (loader === null || ready.get(page) === loader) return;
  const ask = () => within(limits.firstFrameMs, false, () => page.call(PAGE_FIRST_FRAME, [INPUT_HELD_MS], { frame: page.mainFrame, read: true }));
  try {
    let answer = await ask();
    if (answer === "hidden" && untilShown && (await page.takesInput())) answer = await ask();
    if (answer === "hidden") return;
  } catch (error) {
    if (error instanceof BrowseError && !(error instanceof ConnectionLost)) return;
    throw error;
  }
  if (page.loader(page.mainFrame) === loader) ready.set(page, loader);
}

export async function notDrawing(page: Page): Promise<boolean> {
  const loader = page.loader(page.mainFrame);
  try {
    const answer = await within(limits.drawsMs, null, () => page.call(PAGE_DRAWS, [DRAW_PROBE_MS], { frame: page.mainFrame, read: true }));
    return answer === "stopped" && page.loader(page.mainFrame) === loader;
  } catch (error) {
    if (error instanceof BrowseError || error instanceof LinkLost) return false;
    throw error;
  }
}
