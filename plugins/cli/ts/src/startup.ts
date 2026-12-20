import { type BrowserSeen, browserSeen, type DataTarget } from "./browser-process.ts";

export const STARTUP_GRACE = 15;
const UPTIME_RESOLUTION = 1;
const POLL_MS = 250;

export type SeenProbe = () => BrowserSeen;

export type StartupWatch = { seen: (target?: DataTarget) => BrowserSeen; now: () => number; sleep: (ms: number) => Promise<void> };

export const SYSTEM_WATCH: StartupWatch = {
  seen: (target) => browserSeen(target, startupGrace()),
  now: () => performance.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export function startupGrace(): number {
  const given = Number(process.env["ARDIA_TEST_STARTUP_GRACE_S"]);
  return process.env["ARDIA_TEST_STARTUP_GRACE_S"] !== undefined && Number.isFinite(given) && given >= 0 ? given : STARTUP_GRACE;
}

export function starting(seen: BrowserSeen, grace: number = startupGrace()): seen is { running: true; uptime: number } {
  return seen.running && seen.uptime !== null && seen.uptime < grace;
}

export function scopedSeen(target: DataTarget): SeenProbe {
  return () => browserSeen(target, startupGrace());
}

export function probedOnce(watch: StartupWatch, target?: DataTarget): SeenProbe {
  let first: { seen: BrowserSeen; at: number } | undefined;
  return () => {
    first ??= { seen: watch.seen(target), at: watch.now() };
    const { seen, at } = first;
    if (!seen.running || seen.uptime === null) return seen;
    return { running: true, uptime: seen.uptime + (watch.now() - at) / 1000 };
  };
}

export async function whileStarting<T>(attempt: (seen: SeenProbe) => Promise<T>, missing: (error: unknown) => boolean, watch: StartupWatch = SYSTEM_WATCH, target?: DataTarget): Promise<T> {
  const seenNow = probedOnce(watch, target);
  let deadline: number | undefined;
  for (;;) {
    try {
      return await attempt(seenNow);
    } catch (error) {
      if (!missing(error)) throw error;
      if (deadline === undefined) {
        const grace = startupGrace();
        const seen = seenNow();
        if (!starting(seen, grace)) throw error;
        deadline = watch.now() + (grace + UPTIME_RESOLUTION - seen.uptime) * 1000;
      }
      const left = deadline - watch.now();
      if (left <= 0) throw error;
      await watch.sleep(Math.min(POLL_MS, left));
    }
  }
}
