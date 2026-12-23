import { BrowseError, Usage } from "../daemon-errors.ts";
import { OUTPUT_CAP, Result } from "../daemon/render.ts";
import { add, clock, count, flag } from "../metrics.ts";
import { dedupeChrome } from "../read/chrome.ts";
import { blockedReason, DEFAULT_CONCURRENCY, extractedOf, fetchingPage, fetchInTab, inTabFetchOf, MAX_OVERALL, MAX_TIMEOUT, MAX_URLS, urlOrigin } from "../read/tabfetch.ts";
import { record } from "../state/records.ts";
import { safeHead } from "../untrusted.ts";
import type { Ctx } from "./ctx.ts";
import { register } from "./index.ts";
import { parse } from "./parse.ts";
import { formatG, groupThousands } from "../../util/numbers.ts";
import { codePointCount } from "../../util/codepoints.ts";
import { urljoin, urlsplit } from "../../util/url.ts";
import { unitMillis } from "../../util/duration.ts";

export const MAX_CONCURRENCY = 10;
export const DEFAULT_TIMEOUT = 15;
export const MIN_SHARE = 400;
export const DEFAULT_SHARE = 4000;
export const FAILED_SHOWN = 300;
export const MAX_CHARS = 200_000;
export const MAX_TITLE = 300;

export type Fetched = {
  url: string;
  finalUrl: string | null;
  status: number | null;
  ok: boolean;
  contentType: string;
  title: string;
  content: string;
  chars: number;
  truncated: boolean;
  error: string | null;
};

function intFlag(value: unknown, name: string, fallback: number, low: number, high: number): number {
  if (value === undefined || value === null) return fallback;
  const text = String(value);
  if (!/^[0-9]+(\.[0-9]+)?$/u.test(text)) throw new Usage(`${name} takes a number, not ${text}`);
  return Math.min(Math.max(Number(text), low), high);
}

export function absoluteUrls(given: readonly string[], base: string): string[] {
  return given.map((url) => {
    let full: string;
    try {
      full = new URL(url, base && !base.startsWith("about:") ? base : undefined).href;
    } catch {
      full = urljoin(base, url);
    }
    const scheme = urlsplit(full).scheme;
    if (scheme !== "http" && scheme !== "https") throw new Usage(`read-urls fetches http and https addresses; ${url} isn't one (on about:blank, give full addresses)`);
    return full;
  });
}

export function share(total: number, urls: number, given: number | null): number {
  if (given !== null) return given;
  if (total <= 0) return DEFAULT_SHARE * 4;
  return Math.max(MIN_SHARE, Math.floor(total / Math.max(urls, 1)));
}

export function fetchedOf(raw: Record<string, unknown>, origin: string, perUrl: number, overall = MAX_OVERALL): Fetched {
  const item = inTabFetchOf(raw);
  const { url, status, finalUrl } = item;
  if (item.error !== null) {
    return { url, finalUrl: null, status: null, ok: false, contentType: "", title: "", content: "", chars: 0, truncated: false, error: blockedReason(item.error, origin, overall) };
  }
  const type = item.contentType;
  if (item.binary) {
    return { url, finalUrl, status, ok: false, contentType: type, title: "", content: "", chars: 0, truncated: false, error: `${type || "the body"} isn't text; \`ardia browse read --http ${url} --out <file>\` saves it` };
  }
  const extracted = extractedOf(item, item.selectorMatched !== null);
  const content = extracted.content;
  const rawTitle = extracted.title;
  const budget = perUrl > 0 ? Math.min(perUrl, MAX_CHARS) : MAX_CHARS;
  const titleLimit = Math.min(MAX_TITLE, budget);
  const titleCut = codePointCount(rawTitle) > titleLimit;
  const title = titleCut ? (titleLimit > 1 ? `${safeHead(rawTitle, titleLimit - 1)}…` : "") : rawTitle;
  const chars = codePointCount(content);
  const limit = Math.max(0, budget - codePointCount(title));
  const cut = chars > limit;
  const shown = cut ? safeHead(content, limit) : content;
  const failed = status !== null && status >= 400;
  return {
    url,
    finalUrl,
    status,
    ok: !failed,
    contentType: type,
    title,
    content: shown,
    chars,
    truncated: cut || titleCut || item.truncated,
    error: failed ? `HTTP ${status}` : null,
  };
}

export function fetchedText(fetched: readonly Fetched[], origin: string, seconds: number, omitted = 0, displayContents?: readonly string[]): string {
  const good = fetched.filter((item) => item.error === null).length;
  const took = seconds < 1 ? `${Math.round(seconds * 1000)} ms` : `${formatG(Math.round(seconds * 10) / 10)} s`;
  const chrome = omitted > 0 ? `; ${omitted} shared chrome line${omitted === 1 ? "" : "s"} omitted` : "";
  const lines = [`read-urls: ${good} of ${fetched.length} read in ${took}, from ${origin || "this tab"} with its cookies${chrome}`];
  fetched.forEach((item, index) => {
    const where = item.finalUrl && item.finalUrl !== item.url ? `${item.url} → ${item.finalUrl}` : item.url;
    if (item.error !== null) {
      lines.push("", `## [${index + 1}] ✗ ${where}: ${item.error}`);
      if (item.content) lines.push(safeHead(item.content, FAILED_SHOWN));
      return;
    }
    const kind = item.contentType ? `, ${item.contentType.split(";")[0]}` : "";
    lines.push("", `## [${index + 1}] ${item.title ? `${item.title} — ` : ""}${where} (${item.status ?? "?"}${kind})`);
    const shown = displayContents ? (displayContents[index] ?? item.content) : item.content;
    lines.push(shown || "(no text)");
    if (item.truncated) lines.push(`[cut at ${groupThousands(String(codePointCount(item.content)))} of ${groupThousands(String(item.chars))} characters; --max-chars or --full shows more]`);
  });
  return lines.join("\n");
}

export type ParsedReadUrls = {
  args: string[];
  selector: string | null;
  concurrency: number;
  timeout: number;
  given: number | null;
};

export function parseReadUrls(argv: string[]): ParsedReadUrls {
  const [options, args] = parse(argv, { "--concurrency": "value", "--timeout": "value", "--max-chars": "value", "--selector": "value" }, { "-s": "--selector" });
  if (args.length === 0) throw new Usage("Usage: ardia browse read-urls <url> [url...] [-s <selector>] [--concurrency n] [--timeout s] [--max-chars n]");
  if (args.length > MAX_URLS) throw new Usage(`read-urls takes up to ${MAX_URLS} addresses at once; split the list`);
  const selector = options["selector"] === undefined ? null : String(options["selector"]);
  const givenConcurrency = options["concurrency"];
  if (givenConcurrency !== undefined && !/^[0-9]+$/u.test(String(givenConcurrency))) throw new Usage(`--concurrency takes a whole number of requests at once, not ${String(givenConcurrency)}`);
  const concurrency = intFlag(givenConcurrency, "--concurrency", DEFAULT_CONCURRENCY, 1, MAX_CONCURRENCY);
  const givenMillis = unitMillis(options["timeout"]);
  const timeout = intFlag(givenMillis === undefined ? options["timeout"] : givenMillis / 1000, "--timeout", DEFAULT_TIMEOUT, 1, MAX_TIMEOUT);
  const given = options["max_chars"] === undefined ? null : intFlag(options["max_chars"], "--max-chars", DEFAULT_SHARE, 1, 10_000_000);
  return { args, selector, concurrency, timeout, given };
}

export async function cmdReadUrls(ctx: Ctx, argv: string[]): Promise<Result> {
  const { args, selector, concurrency, timeout, given } = parseReadUrls(argv);
  await ctx.state.connect();
  const { page, notice } = await fetchingPage(ctx);
  const urls = absoluteUrls(args, page.url);
  const origin = urlOrigin(page.url);
  const started = clock();
  const { raw, overall } = await fetchInTab(page, urls, selector, timeout, !selector && !ctx.options["full"], concurrency);
  const seconds = clock() - started;
  if (!Array.isArray(raw)) throw new BrowseError("read-urls got no answer from the page", null, "page_script_error");
  const cap = ctx.options["full"] ? 0 : ctx.options["max_output"] === undefined || ctx.options["max_output"] === null ? OUTPUT_CAP : Number(ctx.options["max_output"]);
  const perUrl = share(cap - urls.length * 120, urls.length, given);
  const fetched = raw.map((item) => fetchedOf(record(item), origin === "null" ? "" : origin, cap === 0 && given === null ? 0 : perUrl, overall));
  let omitted = 0;
  let displayContents: string[] | undefined;
  if (!ctx.options["full"] && !selector) {
    const itemOrigins = fetched.map((item, idx) => (item.error !== null || record(raw[idx])["mainScoped"] ? "" : urlOrigin(item.finalUrl || item.url)));
    const deduped = dedupeChrome(
      fetched.map((item) => (item.error === null ? item.content : "")),
      itemOrigins,
    );
    omitted = deduped.omitted;
    if (omitted > 0) displayContents = deduped.texts;
  }
  if (fetched.some((item) => item.error !== null && (item.error.includes(`${overall} s limit`)))) flag("read_urls_deadline", true);
  flag("read_urls", true);
  count("read_urls_count", urls.length);
  add("read_urls_failed", fetched.filter((item) => item.error !== null).length);
  const result = new Result({ origin, results: fetched }, fetchedText(fetched, origin === "null" ? "" : origin, seconds, omitted, displayContents), true);
  if (fetched.every((item) => item.error !== null)) result.failed = true;
  result.notice = notice;
  return result;
}

register("read-urls", cmdReadUrls);
