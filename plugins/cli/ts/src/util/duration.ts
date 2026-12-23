import { decimalDigits } from "./numbers.ts";
import { trimSpace } from "./space.ts";

const DOUBLE_DIGITS = 15;
const UNIT_MS: readonly (readonly [string, number])[] = [["ms", 1], ["s", 1000], ["m", 60_000]];

export function plainDecimal(text: string): string | undefined {
  const point = text.indexOf(".");
  const whole = decimalDigits(point < 0 ? text : text.slice(0, point));
  if (whole === undefined || whole === "") return undefined;
  if (point < 0) return whole;
  const fraction = decimalDigits(text.slice(point + 1));
  return fraction === undefined || fraction === "" ? undefined : `${whole}.${fraction}`;
}

export function unitMillis(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const text = trimSpace(value);
  const unit = UNIT_MS.find(([suffix]) => text.endsWith(suffix));
  if (unit === undefined) return undefined;
  const digits = plainDecimal(text.slice(0, -unit[0].length));
  return digits === undefined ? undefined : Number((Number(digits) * unit[1]).toPrecision(DOUBLE_DIGITS));
}
