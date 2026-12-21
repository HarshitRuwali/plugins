import { type BrowserSeen, browserSeen, browserSeenSoon, type DataTarget } from "./browser-process.ts";
import { firstAccepting } from "./socket-folder.ts";

export const STARTUP_GRACE = 15;
const UPTIME_RESOLUTION = 1;
const POLL_MS = 250;

export type SeenProbe = () => BrowserSeen;

export const UNSEEN: SeenProbe = () => ({ running: false });

export type StartupWatch = {
  seen: (target?: DataTarget, signal?: AbortSignal) => BrowserSeen | Promise<BrowserSeen>;
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
};

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const wake = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", wake);
      resolve();
    };
    const timer = setTimeout(wake, ms);
    if (signal?.aborted) wake();
    else signal?.addEventListener("abort", wake, { once: true });
  });
}

export const SYSTEM_WATCH: StartupWatch = {
  seen: (target, signal) => browserSeenSoon(target, startupGrace(), signal),
  now: () => performance.now(),
  sleep,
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

function ageing(seen: BrowserSeen, watch: StartupWatch, at: number): SeenProbe {
  return () => (seen.running && seen.uptime !== null ? { running: true, uptime: seen.uptime + (watch.now() - at) / 1000 } : seen);
}

export async function whileStarting<T>(attempt: (seen: SeenProbe) => Promise<T>, mayOpen: (error: unknown) => boolean, watch: StartupWatch = SYSTEM_WATCH, target?: DataTarget, signal?: AbortSignal): Promise<T> {
  try {
    return await attempt(UNSEEN);
  } catch (error) {
    if (!mayOpen(error)) throw error;
  }
  const asked = watch.now();
  const seen = await watch.seen(target, signal);
  const seenNow = ageing(seen, watch, asked);
  const grace = startupGrace();
  const deadline = starting(seen, grace) ? asked + (grace + UPTIME_RESOLUTION - seen.uptime) * 1000 : watch.now();
  for (;;) {
    try {
      return await attempt(seenNow);
    } catch (error) {
      const left = deadline - watch.now();
      if (!mayOpen(error) || left <= 0) throw error;
      await watch.sleep(Math.min(POLL_MS, left), signal);
    }
  }
}

export type SocketState = "missing" | "refused" | "unusable" | "final";

export async function firstOpening<T>(
  order: readonly [string, ...string[]],
  open: (file: string, seen: SeenProbe) => Promise<T>,
  stateOf: (error: unknown) => SocketState,
  watch: StartupWatch,
  target: DataTarget,
  signal?: AbortSignal,
): Promise<T> {
  let states: SocketState[] = [];
  return whileStarting(
    (seen) => {
      states = [];
      return firstAccepting(
        order,
        (file) => open(file, seen),
        (error) => {
          states.push(stateOf(error));
          return states.at(-1) !== "final";
        },
        (error) => stateOf(error) === "missing",
      );
    },
    () => !states.includes("final") && (states.includes("missing") || states.includes("refused")),
    watch,
    target,
    signal,
  );
}
