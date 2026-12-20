import { BrowseError, ConnectionLost, StaleRef, SUPERSEDED } from "../daemon-errors.ts";
import { opaqueSlot } from "../opaque.ts";
import type { Ref } from "../state/refs.ts";
import type { State } from "../state/state.ts";
import { canonical, own } from "./command.ts";

export const MAX_HEALS = 4;
const NOT_FOLLOWED = "it wasn't the only one with its role and name, or the new one is in another frame, dialog or container, so check it before using it";
export const ACTION_NOT_FOLLOWED = "an action isn't replayed on a redrawn element for you, since a lookalike may be a different control; check it's the one you meant and run the action again with the new ref";
const actionsNotFollowed = new WeakSet<StaleRef>();

export const FOLLOWS_REDRAWN_REFS: ReadonlySet<string> = new Set(["get", "is", "text", "styles", "read", "query", "snapshot"]);

export function followsRedrawnRefs(command: readonly string[]): boolean {
  const name = command.length > 0 ? canonical(command[0] as string) : "";
  return FOLLOWS_REDRAWN_REFS.has(name);
}

export function refuseRedrawnAction(command: readonly string[], error: unknown): void {
  if (!(error instanceof StaleRef) || error.successor === null || followsRedrawnRefs(command)) return;
  error.matches = [error.successor];
  error.successor = null;
  actionsNotFollowed.add(error);
}

export function actionNotFollowed(error: unknown): boolean {
  return error instanceof StaleRef && actionsNotFollowed.has(error);
}
const SELECTOR_PREFIX = "--selector=";
const SELECTOR_FLAGS = new Set(["-s", "--selector"]);
const WITHIN_PREFIX = "--within=";
const WITHIN_FLAG = "--within";
const WITHIN_COMMANDS = new Set([
  "click", "dblclick", "hover", "focus", "fill", "type", "check", "uncheck", "select", "find", "fill-otp", "edit-cell",
]);
export const VALUE_FLAGS_TAKEN: ReadonlySet<string> = new Set([
  "--baseline", "--block", "--body", "--button", "--capability", "--categories", "--cdp-session", "--column", "--commit", "--concurrency", "--condition", "--content", "--content-type", "--count",
  "--credential-provider", "--curl", "--delay", "--depth", "--description", "--domain", "--duration", "--enable", "--eval", "--expires", "--field",
  "--fields", "--file", "--filter", "--fixture", "--flags", "--fn", "--format", "--from", "--headers", "--idle", "--index", "--init-script", "--item", "--keep", "--kind", "--label", "--limit",
  "--links", "--llms", "--load", "--match", "--max-chars", "--method", "--name", "--nth", "--origin", "--out", "--output", "--param", "--params",
  "--password", "--password-selector", "--patch", "--path", "--payload", "--port", "--position", "--prefix", "--profile", "--property", "--regex", "--region", "--resource-type", "--role",
  "--save", "--scale", "--scope", "--screenshot-dir", "--screenshot-format", "--screenshot-quality", "--since", "--site", "--state", "--status", "--step",   "--submit-selector", "--tab", "--tags", "--target", "--text", "--threshold", "--timeout", "--to", "--trace", "--type", "--url", "--username",
  "--url-file", "--username-selector", "--wait-until", "--where", "--with-screenshot", "--within",
]);
export const SHORT_VALUE_FLAGS: Readonly<Record<string, readonly string[]>> = {
  snapshot: ["-d"],
  diff: ["-b", "-d", "-o", "-t"],
  wait: ["-t", "-u", "-l", "-f"],
  script: ["-c", "-e", "-f"],
  repl: ["-c", "-e", "-f"],
};

function takesValue(command: string, word: string): boolean {
  return VALUE_FLAGS_TAKEN.has(word) || (own(SHORT_VALUE_FLAGS, command) ?? []).includes(word);
}

const SELECTOR_AT: Readonly<Record<string, readonly number[]>> = {
  click: [0], dblclick: [0], hover: [0], focus: [0], fill: [0], type: [0], check: [0], uncheck: [0], select: [0], drag: [0, 1], upload: [0],
  download: [0], scrollintoview: [0], wait: [0], highlight: [0], screenshot: [0], styles: [0], frame: [0], "edit-cell": [0], get: [1], is: [1],
};

function refForms(stale: string, fresh: string): [string, string][] {
  return [[`@${stale}`, `@${fresh}`], [`ref=${stale}`, `ref=${fresh}`], [`[ref=${stale}]`, `[ref=${fresh}]`], [stale, fresh]];
}

function fillRebound(command: readonly string[], swapped: (word: string) => string | null): string[] | null {
  let selector: { index: number; inline: boolean } | null = null;
  const withinFlags: { index: number; inline: boolean }[] = [];
  let seenNonDash = false;
  let posCount = 0;
  for (let index = 1; index < command.length; index += 1) {
    const word = command[index] as string;
    if (word === "--") {
      if (posCount === 0 && index + 1 < command.length) selector = { index: index + 1, inline: false };
      break;
    }
    if (posCount === 1) {
      posCount += 1;
      continue;
    }
    if (posCount === 0 && !seenNonDash && SELECTOR_FLAGS.has(word)) {
      const next = command[index + 1];
      if (next !== undefined && next !== "--") selector = { index: index + 1, inline: false };
      seenNonDash = true;
      posCount = 1;
      index += 1;
      continue;
    }
    if (posCount === 0 && !seenNonDash && word.startsWith(SELECTOR_PREFIX)) {
      selector = { index, inline: true };
      seenNonDash = true;
      posCount = 1;
      continue;
    }
    if (word === WITHIN_FLAG) {
      const next = command[index + 1];
      if (next !== undefined && next !== "--") withinFlags.push({ index: index + 1, inline: false });
      if (next !== undefined && !next.startsWith("-")) seenNonDash = true;
      index += 1;
      continue;
    }
    if (word.startsWith(WITHIN_PREFIX)) {
      withinFlags.push({ index, inline: true });
      continue;
    }
    if (word.startsWith("-") && word.length > 1) continue;
    seenNonDash = true;
    if (posCount === 0) selector = { index, inline: false };
    posCount += 1;
  }
  const out = [...command];
  let changed = false;
  for (const within of withinFlags) {
    const raw = within.inline ? (out[within.index] as string).slice(WITHIN_PREFIX.length) : (out[within.index] as string);
    const value = swapped(raw);
    if (value === null) continue;
    out[within.index] = within.inline ? `${WITHIN_PREFIX}${value}` : value;
    changed = true;
  }
  if (selector !== null) {
    const raw = selector.inline ? (out[selector.index] as string).slice(SELECTOR_PREFIX.length) : (out[selector.index] as string);
    const value = swapped(raw);
    if (value !== null) {
      out[selector.index] = selector.inline ? `${SELECTOR_PREFIX}${value}` : value;
      changed = true;
    }
  }
  return changed ? out : null;
}

export function rebound(command: readonly string[], stale: string, fresh: string): string[] | null {
  const name = command.length > 0 ? canonical(command[0] as string) : "";
  const forms = refForms(stale, fresh);
  const swapped = (word: string): string | null => forms.find(([from]) => from === word)?.[1] ?? null;
  if (name === "fill") return fillRebound(command, swapped);
  const positions = new Set(own(SELECTOR_AT, name) ?? []);
  const positionals: number[] = [];
  let lastFlag: { index: number; inline: boolean } | null = null;
  const withinFlags: { index: number; inline: boolean }[] = [];
  for (let index = 1; index < command.length; index += 1) {
    const word = command[index] as string;
    if (word === "--") {
      for (let rest = index + 1; rest < command.length; rest += 1) positionals.push(rest);
      break;
    }
    if (opaqueSlot(name, positionals.map((at) => command[at] as string))) {
      positionals.push(index);
      continue;
    }
    if (SELECTOR_FLAGS.has(word)) {
      const next = command[index + 1];
      if (next !== undefined && next !== "--") lastFlag = { index: index + 1, inline: false };
      index += 1;
      continue;
    }
    if (word.startsWith(SELECTOR_PREFIX)) {
      lastFlag = { index, inline: true };
      continue;
    }
    if (WITHIN_COMMANDS.has(name) && word === WITHIN_FLAG) {
      const next = command[index + 1];
      if (next !== undefined && next !== "--") withinFlags.push({ index: index + 1, inline: false });
      index += 1;
      continue;
    }
    if (WITHIN_COMMANDS.has(name) && word.startsWith(WITHIN_PREFIX)) {
      withinFlags.push({ index, inline: true });
      continue;
    }
    if (takesValue(name, word)) {
      index += 1;
      continue;
    }
    if (word.startsWith("-") && word.length > 1) continue;
    positionals.push(index);
  }
  const out = [...command];
  let changed = false;
  for (const within of withinFlags) {
    const raw = within.inline ? (out[within.index] as string).slice(WITHIN_PREFIX.length) : (out[within.index] as string);
    const value = swapped(raw);
    if (value === null) continue;
    out[within.index] = within.inline ? `${WITHIN_PREFIX}${value}` : value;
    changed = true;
  }
  if (lastFlag !== null) {
    const raw = lastFlag.inline ? (out[lastFlag.index] as string).slice(SELECTOR_PREFIX.length) : (out[lastFlag.index] as string);
    const value = swapped(raw);
    if (value !== null) {
      out[lastFlag.index] = lastFlag.inline ? `${SELECTOR_PREFIX}${value}` : value;
      changed = true;
    }
    return changed ? out : null;
  }
  if (name === "press" && positionals.length >= 2) positions.add(0);
  for (const slot of positions) {
    const index = positionals[slot];
    if (index === undefined) continue;
    const value = swapped(out[index] as string);
    if (value === null) continue;
    out[index] = value;
    changed = true;
  }
  return changed ? out : null;
}

export function staleMatches(state: Pick<State, "refs">, error: StaleRef): string {
  const listed = error.matches.map((id) => {
    const ref = state.refs.get(id);
    return ref === undefined ? `[ref=${id}]` : `${ref.role}${ref.name ? ` "${ref.name}"` : ""} [ref=${id}]`;
  });
  if (error.ambiguous) return `→ ${listed.length} match it now, so nothing was picked: ${listed.join(", ")}`;
  if (actionsNotFollowed.has(error)) return `→ not followed for you: ${ACTION_NOT_FOLLOWED}; on the page now: ${listed.join(", ")}`;
  if (error.text.includes(" is now @")) return `→ not followed for you: ${NOT_FOLLOWED}; on the page now: ${listed.join(", ")}`;
  return `→ on the page now: ${listed.join(", ")}`;
}

const NAV_HEAL_COMMANDS = new Set(["get", "is"]);
const NAV_HEAL_RISKY = /\b(delete|remove|erase|destroy|pay|payment|buy|purchase|order|checkout|check out|place|confirm|submit|send|transfer|subscribe|unsubscribe|cancel|sign out|log ?out|book|donate|publish|post|reset|refund|withdraw)\b/iu;

export type NavOrigins = Map<string, Set<string>>;

export function originOf(url: string): string {
  try {
    const origin = new URL(url).origin;
    return origin === "null" ? "" : origin;
  } catch {
    return "";
  }
}

type NavPage = { url: string; mainFrame: string | null };
type NavState = {
  navigatedRefs: ReadonlyMap<string, Ref>;
  pages: ReadonlyMap<string, NavPage>;
  redrawnAll(page: never, ref: Ref): Promise<{ unique: Ref | null; same: string[] }>;
};

export function noteOrigins(state: { pages?: ReadonlyMap<string, NavPage> }, origins: NavOrigins): void {
  for (const [target, page] of state.pages ?? []) {
    const origin = originOf(page.url);
    if (!origin) continue;
    let seen = origins.get(target);
    if (seen === undefined) origins.set(target, (seen = new Set()));
    seen.add(origin);
  }
}

export function navHealable(command: string, old: Ref, fresh: Ref, page: NavPage, origins: NavOrigins, liveAtStart: ReadonlySet<string>): boolean {
  if (!NAV_HEAL_COMMANDS.has(command)) return false;
  if (!liveAtStart.has(old.id)) return false;
  if (!old.role || !old.name || NAV_HEAL_RISKY.test(old.name)) return false;
  if (fresh.role !== old.role || fresh.name !== old.name || fresh.target !== old.target) return false;
  if (page.mainFrame === null || old.frame !== page.mainFrame || fresh.frame !== page.mainFrame) return false;
  const now = originOf(page.url);
  const seen = origins.get(old.target);
  return Boolean(now) && seen !== undefined && seen.size === 1 && seen.has(now);
}

export async function navSuccessor(state: NavState, error: StaleRef, command: string, origins: NavOrigins, liveAtStart: ReadonlySet<string>): Promise<Ref | null> {
  if (error.code !== SUPERSEDED || error.successor !== null) return null;
  const old = state.navigatedRefs.get(error.staleRef);
  if (old === undefined) return null;
  const page = state.pages.get(old.target);
  if (page === undefined) return null;
  let found: { unique: Ref | null; same: string[] };
  try {
    found = await state.redrawnAll(page as never, old);
  } catch (caught) {
    if (caught instanceof BrowseError && !(caught instanceof ConnectionLost)) return null;
    throw caught;
  }
  const fresh = found.unique;
  if (fresh === null || found.same.length !== 1) return null;
  return navHealable(command, old, fresh, page, origins, liveAtStart) ? fresh : null;
}
