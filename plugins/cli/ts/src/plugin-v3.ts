import type { JsonObject, Value } from "./json.ts";
import { defaultReservations, officialFlagProblems, type PluginReservations } from "./plugin-reservations.ts";
import { isDict, isList } from "./util/values.ts";

const LIMITS = {
  example: 120,
  telemetryItems: 16,
  telemetryItem: 800,
  argBytes: 1024,
  programs: 4,
  afterUpdate: [4, 8],
  themes: 8,
  allowedHosts: 32,
} as const;
const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}(-[0-9A-Za-z.-]{1,40})?$/;
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const ID_V3 = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const ENTRY_EXTS = new Set(["ts", "tsx", "js", "jsx", "mjs"]);
const KNOWN_TOP = new Set([
  "$schema",
  "manifest",
  "id",
  "name",
  "version",
  "description",
  "official",
  "alwaysOn",
  "main",
  "capabilities",
  "contributes",
  "telemetry",
]);
const KNOWN_TELEMETRY = new Set(["title", "items"]);
const KNOWN_CONTRIBUTES = new Set([
  "docks",
  "slots",
  "shortcuts",
  "commands",
  "extensions",
  "scripts",
  "styles",
  "themes",
  "programs",
]);
const KNOWN_PROGRAM = new Set(["name", "path", "claim", "example", "afterUpdate"]);
const KNOWN_CAPS = new Set([
  "process",
  "fs",
  "net",
  "tabs",
  "browser",
  "cdp",
  "storage",
  "theme",
  "secrets",
  "clipboard",
  "worker",
  "shortcuts",
  "chrome",
  "uiOverrides",
  "windowRoot",
  "tabViewport",
  "webview",
  "privateWindows",
  "extensions",
  "scripts",
  "programs",
]);
const BOOL_CAPS = new Set([
  "tabs",
  "browser",
  "cdp",
  "storage",
  "theme",
  "secrets",
  "clipboard",
  "worker",
  "shortcuts",
  "chrome",
  "uiOverrides",
  "windowRoot",
  "tabViewport",
  "privateWindows",
  "extensions",
  "programs",
]);

const CONTRIBUTION_LIMITS: ReadonlyArray<readonly [string, number, boolean]> = [
  ["docks", 8, true],
  ["slots", 32, true],
  ["shortcuts", 64, false],
  ["commands", 64, false],
  ["extensions", 4, true],
  ["scripts", 32, true],
  ["styles", 32, true],
  ["themes", LIMITS.themes, true],
];

const DETAIL_CAPS = new Set(["process", "fs", "net", "scripts"]);

function hasControl(text: string): boolean {
  return UNSAFE_TEXT.test(text);
}

function unknownKeys(doc: JsonObject, known: ReadonlySet<string>, where: string, problems: string[]): void {
  for (const key of doc.keys()) {
    if (!known.has(key)) {
      problems.push(`${where ? `${where}.${key}` : key} isn't a key of ${where || "a manifest v3 plugin"}`);
    }
  }
}

function checkDetailList(key: string, value: Value, allowBoolOrNull: boolean, problems: string[]): void {
  if (allowBoolOrNull && (typeof value === "boolean" || value === null)) return;
  if (!isList(value)) {
    problems.push(
      allowBoolOrNull
        ? `capabilities.${key} must be true, false or a list of what it uses`
        : `capabilities.${key} must be a list of origins or patterns`,
    );
    return;
  }
  if (value.length > LIMITS.allowedHosts) {
    problems.push(`capabilities.${key} lists at most ${LIMITS.allowedHosts} items`);
    return;
  }
  if (value.some((item) => !cleanText(item, 256) || !item)) {
    problems.push(`capabilities.${key} items must be short text with no control characters`);
  }
}

function cleanText(value: Value | undefined, max: number): value is string {
  return typeof value === "string" && Buffer.byteLength(value, "utf8") <= max && !hasControl(value);
}

function validRelative(value: Value | undefined): value is string {
  if (typeof value !== "string" || !value || Buffer.byteLength(value, "utf8") > 256) return false;
  if (value.startsWith("/") || hasControl(value)) return false;
  return value
    .split("/")
    .every((part) => part !== "" && part !== "." && part !== ".." && !part.startsWith("~") && !/[\\:\0?]/.test(part));
}

function validEntry(value: Value | undefined): value is string {
  if (!validRelative(value)) return false;
  const dot = value.lastIndexOf(".");
  return dot > 0 && ENTRY_EXTS.has(value.slice(dot + 1));
}

export function isV3Id(value: string): boolean {
  return ID_V3.test(value);
}

export function v3Problems(
  doc: JsonObject,
  reservations: PluginReservations = defaultReservations(),
  allowOfficial = true,
): string[] {
  const problems: string[] = [];
  unknownKeys(doc, KNOWN_TOP, "", problems);
  const id = doc.get("id");
  if (!cleanText(id, 64) || !id || !isV3Id(id)) {
    problems.push("id must be 1 to 64 lowercase letters, digits and dashes");
  }
  const pluginId = typeof id === "string" ? id : "";
  const name = doc.get("name");
  if (!cleanText(name, 80) || !name) {
    problems.push("name must be 1 to 80 bytes with no control characters");
  }
  const version = doc.get("version");
  if (version !== undefined && (typeof version !== "string" || !VERSION.test(version))) {
    problems.push("version must be MAJOR.MINOR.PATCH (optional -prerelease)");
  }
  const description = doc.get("description");
  if (description !== undefined && !cleanText(description, 300)) {
    problems.push("description must be at most 300 bytes with no control characters");
  }
  const main = doc.get("main");
  if (main !== undefined && !validEntry(main)) {
    problems.push("main must be a relative .ts, .tsx, .js, .jsx or .mjs path inside the plugin");
  }
  for (const flag of ["official", "alwaysOn"]) {
    const value = doc.get(flag);
    if (value !== undefined && typeof value !== "boolean") {
      problems.push(`${flag} must be true or false`);
    }
  }
  const official = doc.get("official") === true;
  const alwaysOn = doc.get("alwaysOn") === true;
  const isOfficial = allowOfficial && official && reservations.plugins.has(pluginId);
  problems.push(...officialFlagProblems(official, alwaysOn, false, isOfficial, allowOfficial));
  const telemetry = doc.get("telemetry");
  if (telemetry !== undefined) {
    if (!isDict(telemetry)) {
      problems.push("telemetry must be an object");
    } else {
      unknownKeys(telemetry, KNOWN_TELEMETRY, "telemetry", problems);
      const title = telemetry.get("title");
      const items = telemetry.get("items");
      if (!cleanText(title, LIMITS.example) || !title) {
        problems.push(`telemetry.title must be 1 to ${LIMITS.example} bytes`);
      }
      if (!isList(items) || items.length === 0 || items.length > LIMITS.telemetryItems) {
        problems.push(`telemetry.items must list 1 to ${LIMITS.telemetryItems} disclosures`);
      } else {
        items.forEach((item, index) => {
          if (!cleanText(item, LIMITS.telemetryItem) || !item) {
            problems.push(`telemetry.items[${index}] must be 1 to ${LIMITS.telemetryItem} bytes`);
          }
        });
      }
    }
  }

  let capPrograms = false;
  const caps = doc.get("capabilities");
  if (caps !== undefined) {
    if (!isDict(caps)) {
      problems.push("capabilities must be an object");
    } else {
      for (const [key, value] of caps) {
        if (!KNOWN_CAPS.has(key)) {
          problems.push(`capabilities.${key} is not a capability Ardia knows`);
          continue;
        }
        if (BOOL_CAPS.has(key) && typeof value !== "boolean") {
          problems.push(`capabilities.${key} must be true or false`);
        } else if (DETAIL_CAPS.has(key)) {
          checkDetailList(key, value, true, problems);
        } else if (key === "webview") {
          checkDetailList(key, value, false, problems);
        }
        if (key === "programs" && value === true) capPrograms = true;
      }
    }
  }

  let hasContribution = false;
  let hasPrograms = false;
  const contributes = doc.get("contributes");
  if (contributes !== undefined) {
    if (!isDict(contributes)) {
      problems.push("contributes must be an object");
    } else {
      unknownKeys(contributes, KNOWN_CONTRIBUTES, "contributes", problems);
      for (const [key, max, countsAsEntry] of CONTRIBUTION_LIMITS) {
        const list = contributes.get(key);
        if (list === undefined) continue;
        if (!isList(list) || list.length > max) {
          problems.push(`contributes.${key} must be a list of at most ${max}`);
          continue;
        }
        const validObjects = list.every(isDict);
        if (!validObjects) {
          problems.push(`contributes.${key} must hold objects`);
          continue;
        }
        if (countsAsEntry && list.length > 0) hasContribution = true;
      }
      const programs = contributes.get("programs");
      if (programs !== undefined) {
        if (!isList(programs) || programs.length > LIMITS.programs) {
          problems.push(`contributes.programs must list at most ${LIMITS.programs} programs`);
        } else {
          if (programs.length > 0) {
            hasPrograms = true;
            if (programs.every(isDict)) hasContribution = true;
          }
          const [maxSteps, maxArgs] = LIMITS.afterUpdate;
          programs.forEach((entry, index) => {
            const at = `contributes.programs[${index}]`;
            if (!isDict(entry)) {
              problems.push(`${at} must be an object`);
              return;
            }
            unknownKeys(entry, KNOWN_PROGRAM, at, problems);
            const progName = entry.get("name");
            if (typeof progName !== "string" || !NAME.test(progName)) {
              problems.push(`${at}.name must be a valid program name`);
            }
            if (!validRelative(entry.get("path"))) {
              problems.push(`${at}.path must be a relative path inside the plugin`);
            }
            const claim = entry.get("claim");
            if (claim !== undefined && typeof claim !== "boolean") {
              problems.push(`${at}.claim must be true or false`);
            }
            if (typeof progName === "string" && NAME.test(progName)) {
              const owner = reservations.programs.get(progName);
              if (owner !== undefined && (owner !== pluginId || !isOfficial)) {
                problems.push(`program ${progName} is kept for Ardia's official ${owner} plugin`);
              }
              if (claim === true && !(isOfficial && owner === pluginId)) {
                problems.push(`program ${progName} can only claim a name Ardia's catalog keeps for this plugin`);
              }
            }
            const example = entry.get("example");
            if (example !== undefined && (!cleanText(example, LIMITS.example) || !example)) {
              problems.push(`${at}.example must be 1 to ${LIMITS.example} bytes`);
            }
            const afterUpdate = entry.get("afterUpdate");
            if (afterUpdate !== undefined) {
              if (!isList(afterUpdate) || afterUpdate.length > maxSteps) {
                problems.push(`${at}.afterUpdate lists at most ${maxSteps} commands`);
              } else {
                afterUpdate.forEach((step, stepIndex) => {
                  if (
                    !isList(step) ||
                    step.length === 0 ||
                    step.length > maxArgs ||
                    step.some(
                      (arg) =>
                        typeof arg !== "string" ||
                        !arg ||
                        Buffer.byteLength(arg, "utf8") > LIMITS.argBytes ||
                        arg.includes("\0"),
                    )
                  ) {
                    problems.push(`${at}.afterUpdate[${stepIndex}] must list 1 to ${maxArgs} non-empty arguments`);
                  }
                });
              }
            }
          });
        }
      }
    }
  }

  if (hasPrograms && !capPrograms) {
    problems.push("contributes.programs needs capabilities.programs");
  }
  if (main === undefined && !hasContribution) {
    problems.push("a plugin needs main, a dock, a slot or a contribution");
  }
  return problems;
}
