import { canonical, own } from "./engine/command.ts";
import { trimSpace } from "../util/space.ts";
import { plainDecimal, unitMillis } from "../util/duration.ts";

export const QUEUE_WAIT = 30.0;
export const BEHIND_SCRIPT_WAIT = 300.0;
export const COMMAND_LIMIT = 120.0;
export const LIMIT_MARGIN = 30.0;
export const SCRIPT_DEFAULT = 90.0;
export const DEFAULT_TIMEOUT_MS = 25000;
export const LONG_COMMANDS: Readonly<Record<string, number>> = { batch: 600.0, read: 600.0, record: 600.0 };
export const MAX_GIVEN = 24 * 3600.0;
export const MAX_DEADLINE = 9.2e9;
export const MAX_COMMAND_LIMIT = MAX_DEADLINE - 2 * MAX_GIVEN;
const UNITS: Readonly<Record<string, number>> = { ms: 0.001, s: 1, m: 60 };
export const MAX_BARE_SECONDS = 600.0;
export const BARE_SECONDS: ReadonlySet<string> = new Set(["script", "eval", "cdp", "tool", "flow"]);

export type BareUnit = "ms" | "s";

export type Seconds = (text: string | null | undefined, bare?: BareUnit) => number | undefined;

export type LimitRules = { readonly seconds: Seconds; readonly ceiling: number };

export function plainNumber(text: string): number | undefined {
  const digits = plainDecimal(text);
  return digits === undefined ? undefined : Number(digits);
}

export function isPlainNumber(text: string): boolean {
  return plainDecimal(text) !== undefined;
}

export function unclampedSecondsOf(text: string | null | undefined, bare: BareUnit = "ms"): number | undefined {
  if (!text) return undefined;
  const body = trimSpace(text);
  const given = ["ms", "s", "m"].find((suffix) => body.endsWith(suffix));
  const digits = plainDecimal(given === undefined ? body : body.slice(0, -given.length));
  if (digits === undefined) return undefined;
  const unit = given ?? (bare === "s" && isOldMillis(Number(digits)) ? "ms" : bare);
  return Number(digits) * (UNITS[unit] as number);
}

export function isOldMillis(bareNumber: number): boolean {
  return bareNumber > MAX_BARE_SECONDS;
}

export function secondsOf(text: string | null | undefined, bare: BareUnit = "ms"): number | undefined {
  const seconds = unclampedSecondsOf(text, bare);
  if (seconds === undefined) return undefined;
  return Number.isFinite(seconds) ? Math.min(seconds, MAX_GIVEN) : MAX_GIVEN;
}

export const DAEMON_RULES: LimitRules = { seconds: secondsOf, ceiling: MAX_COMMAND_LIMIT };

export const CLIENT_RULES: LimitRules = { seconds: unclampedSecondsOf, ceiling: Number.POSITIVE_INFINITY };

function atLeast(floor: number, value: number): number {
  return value > floor ? value : floor;
}

export function bareUnit(name: string): BareUnit {
  return BARE_SECONDS.has(canonical(name)) ? "s" : "ms";
}

export function givenTimeout(argv: readonly string[], seconds: Seconds = secondsOf, bare: BareUnit = "ms"): number | undefined {
  let given: number | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (token === "--") break;
    if (token === "--timeout" && index + 1 < argv.length) given = seconds(argv[index + 1], bare);
    else if (token.startsWith("--timeout=")) given = seconds(token.slice("--timeout=".length), bare);
  }
  return given;
}

export function commandLimit(name: string, argv: readonly string[], timeout: number, rules: LimitRules = DAEMON_RULES): number {
  return Math.min(unboundedCommandLimit(canonical(name), argv, timeout, rules.seconds), rules.ceiling);
}

function unboundedCommandLimit(name: string, argv: readonly string[], timeout: number, seconds: Seconds): number {
  const given = givenTimeout(argv, seconds, bareUnit(name));
  if (name === "wait") {
    const found = argv.find(isPlainNumber) ?? (argv.length === 1 && unitMillis(argv[0]) !== undefined ? argv[0] : undefined);
    const plain = found === undefined ? undefined : seconds(found);
    return atLeast(COMMAND_LIMIT, (given || plain || timeout) + LIMIT_MARGIN);
  }
  if (name === "script") return (given || SCRIPT_DEFAULT) + LIMIT_MARGIN;
  if (name === "read-urls") return COMMAND_LIMIT;
  return atLeast(own(LONG_COMMANDS, name) ?? COMMAND_LIMIT, (given || 0) + LIMIT_MARGIN);
}

export function queueWait(given: string, argv: readonly string[], base = QUEUE_WAIT, patient = false, rules: LimitRules = DAEMON_RULES): number {
  const name = canonical(given);
  if (patient) return atLeast(base, commandLimit(name, argv, DEFAULT_TIMEOUT_MS / 1000, rules) - LIMIT_MARGIN);
  if (name !== "script") return base;
  return atLeast(base, givenTimeout(argv, rules.seconds, bareUnit(name)) || SCRIPT_DEFAULT);
}
