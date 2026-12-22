import { ParamsError, strictJson } from "../cdp/params.ts";
import { BrowseError, Gated, Unreachable, Usage } from "../daemon-errors.ts";
import { Result } from "../daemon/render.ts";
import { flag } from "../metrics.ts";
import { appCall, ControlRefused, listedAppTab } from "../state/apptabs.ts";
import type { Page } from "../state/page.ts";
import { refuseOnBorrowed } from "./borrowed.ts";
import { allow, PERMISSIONS } from "./permissions.ts";
import { engineOffscreen, leaveOffscreen } from "./core.ts";
import type { Ctx } from "./ctx.ts";
import { canonical } from "../engine/command.ts";
import { register } from "./index.ts";
import { enableCredentials } from "../capture/network.ts";
import { need, parse } from "./parse.ts";
import { noteManagedThrottle } from "../changes/throttle.ts";
import { LEAN_UNSUPPORTED, setInstantMotion, setLeanMode } from "./setup.ts";
import { parseFloatText, parseIntText } from "../../util/numbers.ts";

export const OFFSCREEN_TIMEOUT = 10.0;
export const NEEDS_HIDDEN_TAB =
  "`set viewport` works on a tab this session opened that has never been shown: Ardia takes it off-screen first, so " +
  "an emulated page is never on screen";
export const OPEN_ONE = "Open one with `ardia browse open <url>` (without --show) and set its viewport there";
export const SET_USAGE = "set viewport|device|geo|offline|headers|credentials|media ...";

type Device = [number, number, number, boolean, string | null];

export const DEVICES: Readonly<Record<string, Device>> = {
  "iphone 14": [390, 844, 3, true, "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1"],
  "iphone 15 pro": [393, 852, 3, true, "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"],
  "iphone 12": [390, 844, 3, true, "Mozilla/5.0 (iPhone; CPU iPhone OS 14_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/14.0 Mobile/15E148 Safari/604.1"],
  "pixel 7": [412, 915, 2.625, true, "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"],
  "ipad pro 11": [834, 1194, 2, true, "Mozilla/5.0 (iPad; CPU OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1"],
  desktop: [1280, 800, 1, false, null],
};

export const PROMPT_NOTE =
  "granted ahead of any prompt; a permission prompt already on screen isn't answered by this (Ardia doesn't let the ardia command answer one yet), " +
  "so set it before the page asks";

export type CredentialsHook = (ctx: Ctx, page: Page, username: string, password: string) => Promise<void>;
export const setHooks: { credentials: CredentialsHook } = { credentials: (ctx, page, username, password) => enableCredentials(ctx, page, username, password) };

async function overridden(page: Page, method: string, params: Record<string, unknown>): Promise<void> {
  await page.send(method, params);
  page.overrides.set(method, params);
  noteManagedThrottle(page, method);
}

function viewport(args: string[]): { width: number; height: number; deviceScaleFactor: number; mobile: boolean } {
  need(args, 3, "set viewport <w> <h> [scale] | reset");
  const width = Number(parseIntText(args[1] as string));
  const height = Number(parseIntText(args[2] as string));
  const deviceScaleFactor = args.length > 3 ? parseFloatText(args[3] as string) : 1;
  if (![width, height].every((n) => Number.isSafeInteger(n) && n >= 0 && n <= 10_000_000) || !Number.isFinite(deviceScaleFactor) || deviceScaleFactor < 0) {
    throw new Usage("set viewport takes dimensions from 0 to 10000000 and a finite, non-negative scale", null, "bad_value");
  }
  return { width, height, deviceScaleFactor, mobile: false };
}

function coordinates(args: string[]): { latitude: number; longitude: number } {
  need(args, 3, "set geo <lat> <lng>");
  const latitude = parseFloatText(args[1] as string);
  const longitude = parseFloatText(args[2] as string);
  if (!(Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180)) throw new Usage("set geo takes latitude from -90 to 90 and longitude from -180 to 180", null, "bad_value");
  return { latitude, longitude };
}

function headerValues(args: string[]): Record<string, string> {
  need(args, 2, "set headers <json>");
  try {
    const value = strictJson(args.slice(1).join(" "), "set headers");
    if (value instanceof Map && [...value.values()].every((v) => typeof v === "string")) return Object.fromEntries(value) as Record<string, string>;
  } catch (error) {
    if (!(error instanceof ParamsError)) throw error;
    throw new Usage(error.message, null, "bad_value");
  }
  throw new Usage("set headers takes a JSON object with string values", null, "bad_value");
}

export function offscreenRefusal(error: unknown): unknown {
  if (!(error instanceof ControlRefused)) return error;
  if (error.code === "unknown_method") return new BrowseError("This Ardia can't take a tab off-screen for a viewport yet; update Ardia", null, "viewport_unsupported");
  if (["not_connected", "unsafe"].includes(error.code)) return new Unreachable(`Couldn't ask Ardia to take the tab off-screen: ${error.message}`, null, "unreachable");
  if (["unreachable", "timeout", "too_long", "bad_reply"].includes(error.code)) {
    return new BrowseError(`Couldn't ask Ardia to take the tab off-screen (${error.message})`, null, "viewport_unsupported");
  }
  return new BrowseError(`${NEEDS_HIDDEN_TAB}. ${error.message} ${OPEN_ONE}`, null, "viewport_needs_hidden_tab");
}

async function goOffscreen(ctx: Ctx, page: Page): Promise<boolean> {
  const state = ctx.state;
  if (state.endpoint === null || state.endpoint.explicit) return false;
  if (await engineOffscreen(state, page.targetId)) return true;
  const appTab = await listedAppTab(state, page.targetId, { created: state.created.has(page.targetId) });
  try {
    if (!appTab) {
      await appCall(state, "windows", null);
      throw new BrowseError(`${NEEDS_HIDDEN_TAB}. Ardia doesn't list this session's tab. ${OPEN_ONE}`, null, "viewport_needs_hidden_tab");
    }
    await appCall(state, "offscreen", { tab: appTab }, OFFSCREEN_TIMEOUT);
  } catch (error) {
    throw offscreenRefusal(error);
  }
  state.setOffscreen(page.targetId, true);
  state.appTabs.delete(page.targetId);
  state.dropRecorded(appTab);
  return true;
}

function originOf(page: Page): string | null {
  return (page.mainFrame === null ? undefined : page.frames.get(page.mainFrame)?.origin) || null;
}

async function setPermission(ctx: Ctx, page: Page, args: string[]): Promise<Result> {
  need(args, 2, "set permission geolocation|notifications|camera|microphone|clipboard [more …]");
  const names = args.slice(1).flatMap((part) => part.split(",")).filter((part) => part);
  const unknown = names.filter((name) => !Object.hasOwn(PERMISSIONS, name));
  if (unknown.length > 0) throw new Usage(`Unknown permission: ${unknown.join(", ")} (${Object.keys(PERMISSIONS).join(", ")})`);
  const origin = originOf(page);
  if (!origin || !/^https?:\/\//u.test(origin)) {
    throw new BrowseError("Permissions are granted to the tab's web origin, and this tab isn't on a web page yet; `open <url>` first", null, "not_a_web_page");
  }
  await allow(ctx.state.browser as NonNullable<typeof ctx.state.browser>, origin, names);
  flag("permission_granted", true);
  return new Result({ origin, granted: names }, `✓ ${names.join(", ")} allowed for ${origin}: ${PROMPT_NOTE}`);
}

async function setCredentials(ctx: Ctx, argv: string[]): Promise<Result> {
  const named = argv[0] as string;
  if (argv.length < 3) throw new Usage(`Usage: ardia browse set ${named} <user> <pass>`);
  const username = argv[1] as string;
  const password = argv[2] as string;
  const page = await ctx.state.page();
  refuseOnBorrowed(ctx, page, `change the ${canonical(named)} of`);
  try {
    await setHooks.credentials(ctx, page, username, password);
  } catch (error) {
    if (error instanceof Gated) throw error.during(`set ${canonical(named)}`);
    throw error;
  }
  return new Result({ username });
}

export async function cmdSet(ctx: Ctx, argv: string[]): Promise<Result> {
  if (argv[0] === "credentials" || argv[0] === "auth") return setCredentials(ctx, argv);
  const [, args] = parse(argv);
  need(args, 1, SET_USAGE);
  const setting = canonical(args[0] as string);
  const reset = args.length === 2 && (args[1] === "reset" || args[1] === "off");
  const size = setting === "viewport" && !reset ? viewport(args) : null;
  const location = setting === "geo" ? coordinates(args) : null;
  const headers = setting === "headers" ? headerValues(args) : null;
  const page = await ctx.state.page();
  refuseOnBorrowed(ctx, page, `change the ${setting} of`);
  try {
    if (setting === "viewport") {
      if (size === null) {
        if (await engineOffscreen(ctx.state, page.targetId)) {
          const fresh = await leaveOffscreen(ctx, page);
          const tab = ctx.state.leftOffscreen;
          ctx.state.leftOffscreen = null;
          return new Result({ reset: true, tabId: tab, url: fresh.url }, `✓ Viewport reset: the page was reloaded in a new background tab [${tab}]`);
        }
        try {
          await page.send("Emulation.clearDeviceMetricsOverride");
        } catch (error) {
          if (!(error instanceof BrowseError)) throw error;
        }
        page.overrides.delete("Emulation.setDeviceMetricsOverride");
        ctx.state.leases.delete("emulation");
        return new Result({ reset: true }, "✓ Viewport reset");
      }
      const { width, height, deviceScaleFactor: scale } = size;
      const offscreen = await goOffscreen(ctx, page);
      await overridden(page, "Emulation.setDeviceMetricsOverride", size);
      if (!offscreen) ctx.state.leases.add("emulation");
      flag("viewport_set", true);
      return new Result({ width, height, deviceScaleFactor: scale, mobile: false });
    }
    if (setting === "device") {
      need(args, 2, "set device <name>");
      const wanted = args.slice(1).join(" ");
      const device = DEVICES[wanted.toLowerCase()];
      if (device === undefined || !Object.hasOwn(DEVICES, wanted.toLowerCase())) throw new BrowseError(`Unknown device: ${wanted} (${Object.keys(DEVICES).sort().join(", ")})`);
      const [width, height, scale, mobile, agent] = device;
      await overridden(page, "Emulation.setTouchEmulationEnabled", { enabled: mobile });
      await overridden(page, "Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile });
      if (agent) await overridden(page, "Emulation.setUserAgentOverride", { userAgent: agent });
      ctx.state.leases.add("emulation");
      return new Result({ device: wanted, width, height });
    }
    if (location !== null) {
      const { latitude, longitude } = location;
      await overridden(page, "Emulation.setGeolocationOverride", { latitude, longitude, accuracy: 10 });
      ctx.state.leases.add("emulation");
      return new Result({ latitude, longitude });
    }
    if (setting === "offline") {
      const offline = ["on", "true", "1"].includes((args[1] ?? "on").toLowerCase());
      await page.enableNetwork();
      await overridden(page, "Network.emulateNetworkConditions", { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      ctx.state.leases.add("emulation");
      return new Result({ offline });
    }
    if (headers !== null) {
      await page.enableNetwork();
      await overridden(page, "Network.setExtraHTTPHeaders", { headers });
      ctx.state.leases.add("emulation");
      const names = Object.keys(headers);
      return new Result({ headers: names.sort() });
    }
    if (setting === "media") {
      const userFeatures: Record<string, string>[] = [];
      const scheme = args.slice(1).find((value) => ["dark", "light", "no-preference"].includes(value));
      if (scheme) userFeatures.push({ name: "prefers-color-scheme", value: scheme });
      if (args.slice(1).includes("reduced-motion")) userFeatures.push({ name: "prefers-reduced-motion", value: "reduce" });
      const effective = page.overrides.has("Animation.setPlaybackRate")
        ? [...userFeatures.filter((item) => item["name"] !== "prefers-reduced-motion"), { name: "prefers-reduced-motion", value: "reduce" }]
        : userFeatures;
      await overridden(page, "Emulation.setEmulatedMedia", { features: effective });
      page.userMediaFeatures = userFeatures;
      ctx.state.leases.add("emulation");
      return new Result({ features: effective });
    }
    if (setting === "lean") {
      if (args.length > 2) throw new Usage("set lean on|off");
      const raw = (args[1] ?? "on").toLowerCase();
      if (!["on", "off", "true", "false", "1", "0"].includes(raw)) throw new Usage("set lean on|off");
      const enabled = raw === "on" || raw === "true" || raw === "1";
      const { mode, active } = await setLeanMode(ctx.state, page, enabled, true);
      if (enabled && mode === "unsupported") throw new BrowseError(`Lean mode isn't on: ${LEAN_UNSUPPORTED}; update Ardia for its engine filter`, null, "lean_unsupported");
      const text = enabled ? "✓ Lean mode on (images, fonts and media blocked)" : active ? "✓ This session's lean lease released (another session still keeps lean mode on)" : "✓ Lean mode off";
      const payload: Record<string, unknown> = { lean: active, mode };
      if (!enabled && active) payload["heldByOtherSession"] = true;
      return new Result(payload, text);
    }
    if (setting === "motion") {
      if (args.length > 2) throw new Usage("set motion instant|normal");
      const raw = (args[1] ?? "instant").toLowerCase();
      if (raw !== "instant" && raw !== "normal") throw new Usage("set motion instant|normal");
      const enabled = raw === "instant";
      const { active } = await setInstantMotion(ctx.state, page, enabled);
      if (!enabled && active) {
        return new Result({ motion: "instant", heldByOtherSession: true }, "✓ This session's instant motion released (another session still keeps it on)");
      }
      return new Result({ motion: enabled ? "instant" : "normal" }, enabled ? "✓ Instant motion on (animations collapsed)" : "✓ Motion restored to normal");
    }
    if (setting === "permission" || setting === "permissions") return await setPermission(ctx, page, args);
  } catch (error) {
    if (error instanceof Gated) throw error.during(`set ${setting}`, (error.data as Record<string, unknown> | null)?.["detail"] as string | null | undefined);
    throw error;
  }
  throw new Usage(`Unknown setting: ${setting}`);
}

register("set", cmdSet);
