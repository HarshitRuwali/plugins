import { Usage } from "../daemon-errors.ts";
import { trimSpace } from "../../util/space.ts";
import { formatG } from "../../util/numbers.ts";
import { DigitPattern } from "../../util/regex.ts";
import { type BareUnit, isOldMillis, MAX_GIVEN, plainNumber, unclampedSecondsOf } from "../limits.ts";
import { noteBareTime } from "../metrics.ts";

export const DEFAULT_TIMEOUT = 90.0;
export const MAX_TIMEOUT = 600.0;
const TIMEOUT = new DigitPattern("([0-9]+(?:\\.[0-9]+)?)(ms|s|m)?");
const UNITS: Readonly<Record<string, number>> = { ms: 0.001, s: 1, m: 60 };
const BARE_WORDS: Readonly<Record<BareUnit, string>> = { ms: "milliseconds", s: "seconds" };

export function parseTimeout(value: string | null | undefined, flag = "--timeout", bare: BareUnit = "s"): number {
  if (value === null || value === undefined) return DEFAULT_TIMEOUT;
  const match = TIMEOUT.fullmatch(trimSpace(String(value)));
  if (match === undefined) throw new Usage(`${flag} takes 30s, 2m, 500ms or a number of ${BARE_WORDS[bare]}, not ${value}`);
  const number = Number(match.digits[0]);
  const given = match.groups[1];
  const seconds = number * (UNITS[given ?? (bare === "s" && isOldMillis(number) ? "ms" : bare)] as number);
  if (seconds <= 0 || seconds > MAX_TIMEOUT) throw new Usage(`${flag} takes a time above 0 and up to ${formatG(MAX_TIMEOUT / 60)}m, not ${value}`);
  if (given === undefined && bare === "s") noteBareTime(number);
  return seconds;
}

export function flagSeconds(flag: string, value: string, { bare = "s", zero = false }: { bare?: BareUnit; zero?: boolean } = {}): number {
  const seconds = unclampedSecondsOf(value, bare);
  if (seconds === undefined || !(seconds > 0 || (zero && seconds === 0))) throw new Usage(`${flag} takes 30s, 2m, 500ms or a number of ${BARE_WORDS[bare]}, not ${value}`);
  const number = plainNumber(trimSpace(value));
  if (number !== undefined && number > 0 && bare === "s") noteBareTime(number);
  return Number.isFinite(seconds) ? Math.min(seconds, MAX_GIVEN) : MAX_GIVEN;
}
