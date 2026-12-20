import { Usage } from "../daemon-errors.ts";
import { trimSpace } from "../../util/space.ts";
import { formatG } from "../../util/numbers.ts";
import { DigitPattern } from "../../util/regex.ts";
import { isPlainNumber, MAX_GIVEN, unclampedSecondsOf } from "../limits.ts";

export const DEFAULT_TIMEOUT = 90.0;
export const MAX_TIMEOUT = 600.0;
export const MAX_BARE_SECONDS = MAX_TIMEOUT;
const TIMEOUT = new DigitPattern("([0-9]+(?:\\.[0-9]+)?)(ms|s|m)?");
const UNITS: Readonly<Record<string, number>> = { ms: 0.001, s: 1, m: 60 };

export function unitHint(flag: string, value: string): string {
  return `${flag} ${value}: a number without a unit is seconds, up to ${formatG(MAX_BARE_SECONDS)}. Add a unit: ${trimSpace(value)}ms for milliseconds, or 30s, 2m`;
}

export function parseTimeout(value: string | null | undefined, flag = "--timeout"): number {
  if (value === null || value === undefined) return DEFAULT_TIMEOUT;
  const match = TIMEOUT.fullmatch(trimSpace(String(value)));
  if (match === undefined) throw new Usage(`${flag} takes 30s, 2m, 500ms or a number of seconds, not ${value}`);
  const bare = match.groups[1] === undefined;
  const seconds = Number(match.digits[0]) * (UNITS[match.groups[1] ?? "s"] as number);
  if (bare && seconds > MAX_BARE_SECONDS) throw new Usage(unitHint(flag, String(value)));
  if (seconds <= 0 || seconds > MAX_TIMEOUT) throw new Usage(`${flag} takes a time above 0 and up to ${formatG(MAX_TIMEOUT / 60)}m, not ${value}`);
  return seconds;
}

export function flagSeconds(flag: string, value: string): number {
  const seconds = unclampedSecondsOf(value, "s");
  if (seconds === undefined || !(seconds > 0)) throw new Usage(`${flag} takes 30s, 2m, 500ms or a number of seconds, not ${value}`);
  if (isPlainNumber(trimSpace(value)) && seconds > MAX_BARE_SECONDS) throw new Usage(unitHint(flag, value));
  return Number.isFinite(seconds) ? Math.min(seconds, MAX_GIVEN) : MAX_GIVEN;
}
