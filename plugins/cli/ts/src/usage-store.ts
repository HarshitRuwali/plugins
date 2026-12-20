import { mkdirSync } from "node:fs";
import { dumps, Float, type JsonObject, parse, TELEMETRY_JSON_DEPTH, type Value } from "./json.ts";
import { join } from "./paths.ts";
import { close, closeDir, type Dir, openPrivate, readPrivate, takeLockRetrying, takeLockWaiting, writePrivate } from "./privatefs.ts";
import { cliHome } from "./usage.ts";
import { envSet } from "./paths.ts";
import { isDevBuild } from "./version.ts";
import { iterateOrEmpty } from "./util/values.ts";
import { utf8 } from "./util/codepoints.ts";

export const FOLDER = "Usage";
const STATE = "usage.json";
const LOCK = "usage.lock";
const MAX_STATE_BYTES = 64 * 1024;
const MAX_RECENT = 5;

export function recordingHome(): string | undefined {
  if (isDevBuild() && envSet("ARDIA_CLI_HOME") === undefined) return undefined;
  return cliHome();
}

export function openUsageFolder(home: string): Dir {
  mkdirSync(home, { recursive: true });
  return openPrivate(home, [FOLDER], true);
}

export function usagePath(home: string, name: string): string {
  return join(home, FOLDER, name);
}

function readState(dir: Dir): JsonObject {
  let raw: Buffer | undefined;
  try {
    raw = readPrivate(STATE, dir, MAX_STATE_BYTES);
  } catch {
    return new Map();
  }
  const parsed = raw === undefined ? undefined : parse(raw, TELEMETRY_JSON_DEPTH);
  return parsed instanceof Map ? parsed : new Map();
}

export function locked<T>(home: string, change: (state: JsonObject) => T, waitMs?: number): T | undefined {
  const dir = openUsageFolder(home);
  try {
    const lock = waitMs === undefined ? takeLockRetrying(LOCK, dir) : takeLockWaiting(LOCK, dir, waitMs);
    if (lock === undefined) return undefined;
    try {
      const state = readState(dir);
      const result = change(state);
      writePrivate(STATE, dir, utf8(dumps(state, "spaced")));
      return result;
    } finally {
      close(lock);
    }
  } finally {
    closeDir(dir);
  }
}

function numberOf(value: Value | undefined): number {
  if (typeof value === "bigint") return Number(value);
  if (value instanceof Float) return value.value;
  return 0;
}

export function recentCommands(home: string): string[] {
  let recent: Value | undefined;
  try {
    recent = locked(home, (state) => state.get("recent"));
  } catch {
    return [];
  }
  let entries: Value[];
  try {
    entries = iterateOrEmpty(recent ?? null);
  } catch {
    return [];
  }
  const texts = entries.filter((entry): entry is string => typeof entry === "string");
  return texts.slice(Math.max(0, texts.length - MAX_RECENT));
}

function sentReports(state: JsonObject): Value[] {
  const value = state.get("feedback");
  return Array.isArray(value) ? value : [];
}

const SENDING = "sending";
const OWNER = "owner";
const CONFIRM_WAIT_MS = 5_000;

function stillSending(entry: JsonObject, at: number, sendingS: number): boolean {
  const pid = entry.get(SENDING);
  if (pid === undefined) return true;
  const sender = Number(numberOf(pid));
  if (!Number.isInteger(sender) || sender <= 0 || at - numberOf(entry.get("at")) >= sendingS) return false;
  try {
    process.kill(sender, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function ownedBy(entry: Value, digest: string, owner: string): entry is JsonObject {
  return entry instanceof Map && entry.get("digest") === digest && entry.get(OWNER) === owner;
}

export function takeFeedbackSlot(home: string, digest: string, limit: number, windowS: number, at: number, sendingS: number, owner: string): string {
  const result = locked(home, (state) => {
    const sent = sentReports(state).filter(
      (entry) => entry instanceof Map && at - numberOf(entry.get("at")) < windowS && stillSending(entry, at, sendingS),
    ) as JsonObject[];
    state.set("feedback", sent);
    const same = sent.find((entry) => entry.get("digest") === digest);
    if (same !== undefined) return same.has(SENDING) ? "sending" : "duplicate";
    if (sent.length >= limit) return "limited";
    sent.push(new Map<string, Value>([["at", new Float(at)], ["digest", digest], [SENDING, BigInt(process.pid)], [OWNER, owner]]));
    return "ok";
  });
  return result ?? "busy";
}

export function confirmFeedbackSlot(home: string, digest: string, owner: string, at: number, waitMs: number = CONFIRM_WAIT_MS): boolean {
  try {
    return (
      locked(
        home,
        (state) => {
          const reports = sentReports(state);
          const mine = reports.find((entry) => ownedBy(entry, digest, owner));
          if (mine !== undefined) {
            mine.delete(SENDING);
            mine.delete(OWNER);
          } else {
            reports.push(new Map<string, Value>([["at", new Float(at)], ["digest", digest]]));
            state.set("feedback", reports);
          }
          return true;
        },
        waitMs,
      ) ?? false
    );
  } catch {
    return false;
  }
}

export function releaseFeedbackSlot(home: string, digest: string, owner: string): void {
  try {
    locked(home, (state) => {
      state.set("feedback", sentReports(state).filter((entry) => !ownedBy(entry, digest, owner)));
    });
  } catch {}
}
