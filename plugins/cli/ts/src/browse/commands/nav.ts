import { arriving } from "../changes/observe.ts";
import { BrowseError, ConnectionLost } from "../daemon-errors.ts";
import { Result } from "../daemon/render.ts";
import { type Page } from "../state/page.ts";
import { waitPageEvents } from "../state/wait.ts";
import { type Ctx } from "./ctx.ts";
import { register } from "./index.ts";
import { need, parse } from "./parse.ts";
import { borrowedAhead, borrowedDepth, borrowedStepAllowed, borrowedTab, historyFrom, noteBorrowedStep, refuseOnBorrowed } from "./borrowed.ts";

const NAV_EVENTS = new Set(["Page.lifecycleEvent", "Page.frameNavigated", "Page.navigatedWithinDocument", "Page.loadEventFired"]);

function isMainNavEvent(page: Page, method: string, params: Record<string, unknown>): boolean {
  if (method === "Page.loadEventFired") return true;
  if (method === "Page.frameNavigated") {
    const frame = params["frame"];
    return frame !== null && typeof frame === "object" && !(frame as Record<string, unknown>)["parentId"];
  }
  const frameId = typeof params["frameId"] === "string" ? params["frameId"] : null;
  if (page.mainFrame !== null && frameId !== null && frameId !== page.mainFrame) return false;
  if (method === "Page.lifecycleEvent") return params["name"] === "load";
  return true;
}

function entryUrl(entry: unknown): unknown {
  return entry !== null && typeof entry === "object" ? (entry as Record<string, unknown>)["url"] : undefined;
}

function clearMissingFrame(state: Ctx["state"], page: Page): void {
  const chosen = state.frames.get(page.targetId);
  if (chosen !== undefined && !page.frames.has(chosen)) state.frames.delete(page.targetId);
}

async function clearMissingFrameAfterError(
  state: Ctx["state"],
  page: Page,
  before: number,
  beforeLoader: string | null,
  error: unknown,
): Promise<void> {
  if (error instanceof ConnectionLost || !state.frames.has(page.targetId)) return;
  try {
    await page.refreshFrames(true);
  } catch {
  }
  if (page.navigations !== before || page.loader(page.mainFrame) !== beforeLoader) clearMissingFrame(state, page);
}

export async function cmdHistory(ctx: Ctx, _argv: string[]): Promise<Result> {
  const page = await ctx.state.page();
  const step = ctx.command === "back" ? -1 : 1;
  const borrowed = borrowedTab(ctx.state) === page.targetId ? page.targetId : null;
  const ours = borrowed !== null && (step < 0 ? borrowedDepth(ctx.state, borrowed) > 0 : borrowedAhead(ctx.state, borrowed) > 0);
  if (!ours) refuseOnBorrowed(ctx, page, `go ${ctx.command} in`);
  await arriving(ctx, page, () => stepHistory(ctx, page, step, borrowed));
  return new Result({ url: page.url }, page.url);
}

async function stepHistory(ctx: Ctx, page: Page, step: number, borrowed: string | null): Promise<void> {
  const history = await page.send("Page.getNavigationHistory");
  const index = typeof history["currentIndex"] === "number" ? history["currentIndex"] : 0;
  const entries = Array.isArray(history["entries"]) ? history["entries"] : [];
  let trailBefore: ReturnType<typeof historyFrom> | null = null;
  if (borrowed !== null) {
    trailBefore = historyFrom(history);
    if (!borrowedStepAllowed(ctx.state, borrowed, step, trailBefore) || !(0 <= index + step && index + step < entries.length)) refuseOnBorrowed(ctx, page, `go ${ctx.command} in`);
  }
  if (!(0 <= index + step && index + step < entries.length) || (index + step === 0 && entryUrl(entries[0]) === "about:blank" && ctx.state.opened.has(page.targetId))) return;
  const before = page.navigations;
  const beforeLoader = page.loader(page.mainFrame);
  const beforeUrl = page.url;
  try {
    await page.call(`() => { history.go(${step}); return true; }`, [], { frame: page.mainFrame });
    const moved = async (): Promise<boolean> => {
      if (page.navigations !== before) {
        try {
          return Boolean(await page.call("() => document.readyState === 'complete'", [], { frame: page.mainFrame, read: true }));
        } catch (error) {
          if (error instanceof ConnectionLost || !(error instanceof BrowseError)) throw error;
          return false;
        }
      }
      return page.url !== beforeUrl;
    };
    await waitPageEvents(page, NAV_EVENTS, moved, ctx.timeout, 0.05, "the history navigation", (m, p) => isMainNavEvent(page, m, p));
  } catch (error) {
    if (borrowed !== null && trailBefore !== null && (page.navigations !== before || page.url !== beforeUrl)) {
      noteBorrowedStep(ctx.state, borrowed, step, trailBefore);
    }
    await clearMissingFrameAfterError(ctx.state, page, before, beforeLoader, error);
    throw error;
  }
  if (borrowed !== null && trailBefore !== null) noteBorrowedStep(ctx.state, borrowed, step, trailBefore);
  await page.refreshFrames();
  if (page.navigations !== before || page.loader(page.mainFrame) !== beforeLoader) clearMissingFrame(ctx.state, page);
}

function settled(page: Page, before: number): boolean {
  if (page.navigations === before) return false;
  const main = page.mainFrame;
  const current = main === null ? undefined : page.lifecycle.get(main);
  return Boolean(current && current.loader === page.loader(main) && current.names.has("load"));
}

export async function cmdReload(ctx: Ctx, _argv: string[]): Promise<Result> {
  const page = await ctx.state.page();
  refuseOnBorrowed(ctx, page, "reload");
  if (page.crashed) {
    const before = page.navigations;
    const beforeLoader = page.loader(page.mainFrame);
    try {
      await page.revive(ctx.timeout);
    } catch (error) {
      await clearMissingFrameAfterError(ctx.state, page, before, beforeLoader, error);
      throw error;
    }
    await page.refreshFrames();
    clearMissingFrame(ctx.state, page);
    return new Result({ url: page.url, crashed: true }, `${page.url}\n→ The page had crashed; it was reloaded`);
  }
  const before = page.navigations;
  const beforeLoader = page.loader(page.mainFrame);
  try {
    await arriving(ctx, page, async () => {
      await page.send("Page.reload", {});
      await waitPageEvents(page, NAV_EVENTS, () => settled(page, before), ctx.timeout, 0.05, "the reload", (m, p) => isMainNavEvent(page, m, p));
    });
  } catch (error) {
    await clearMissingFrameAfterError(ctx.state, page, before, beforeLoader, error);
    throw error;
  }
  await page.refreshFrames();
  if (page.navigations !== before || page.loader(page.mainFrame) !== beforeLoader) clearMissingFrame(ctx.state, page);
  return new Result({ url: page.url }, page.url);
}

export async function cmdPushstate(ctx: Ctx, argv: string[]): Promise<Result> {
  const [, args] = parse(argv);
  need(args, 1, "pushstate <url>");
  const page = await ctx.state.page();
  refuseOnBorrowed(ctx, page, "change the address of");
  const url = await page.call("(u) => ardiaBrowse.pushState(u)", [args[0]], { frame: page.mainFrame });
  page.url = url as string;
  return new Result({ url }, url as string);
}

register(["back", "forward"], cmdHistory);
register("reload", cmdReload);
register("pushstate", cmdPushstate);
