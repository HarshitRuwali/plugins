import { checkManifest } from "./app-manifest/pluginManifest.ts";
import { Float, type JsonObject, type Value } from "./json.ts";
import { defaultReservations, officialFlagProblems, type PluginReservations } from "./plugin-reservations.ts";
import { isDict, isList } from "./util/values.ts";

export function plain(value: Value): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "bigint") return Number(value);
  if (value instanceof Float) return value.value;
  if (Array.isArray(value)) return value.map(plain);
  const out: Record<string, unknown> = {};
  for (const [key, item] of value) Object.defineProperty(out, key, { value: plain(item), enumerable: true, writable: true, configurable: true });
  return out;
}

function strings(value: Value | undefined): string[] {
  return isList(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export function v2Problems(
  doc: JsonObject,
  rules: JsonObject,
  reservations: PluginReservations = defaultReservations(),
  allowOfficial = true,
): string[] {
  const read = checkManifest(plain(doc) as Record<string, unknown>, 2);
  if (read.manifest === null) return read.problems;
  const manifest = read.manifest;
  const problems: string[] = [];
  for (const key of strings(rules.get("approvedSettings"))) {
    if (Object.hasOwn(manifest.settings.defaults, key)) problems.push(`contributes.settings.defaults: ${key} needs its own approval in Settings, so a plugin can't set it`);
  }
  const untabbed = strings(rules.get("untabbedEvents"));
  const decides = strings(rules.get("decideEvents"));
  manifest.hooks.forEach((name, index) => {
    if ((decides.includes(name) || !untabbed.includes(name)) && !manifest.permissions.tabs) problems.push(`contributes.hooks[${index}]: ${name} needs the tabs permission`);
  });
  const isOfficial = allowOfficial && manifest.official && reservations.plugins.has(manifest.name);
  problems.push(...officialFlagProblems(manifest.official, manifest.alwaysOn, manifest.autoInstall, isOfficial, allowOfficial));
  manifest.programs.forEach((program, index) => {
    const at = `contributes.programs[${index}]`;
    const owner = reservations.programs.get(program.name);
    if (owner !== undefined && (owner !== manifest.name || !isOfficial)) {
      problems.push(`${at}.name: ${program.name} belongs to Ardia's official ${owner} plugin`);
    }
    if (program.claim && !(isOfficial && owner === manifest.name)) {
      problems.push(
        isOfficial
          ? `${at}.claim: ${program.name} can only claim a name Ardia's catalog keeps for this plugin`
          : `${at}.claim is only for Ardia's official plugins`,
      );
    }
  });
  return problems;
}

export function v2Defaults(doc: JsonObject): Value | undefined {
  const contributes = doc.get("contributes");
  const settings = isDict(contributes) ? contributes.get("settings") : undefined;
  return isDict(settings) ? settings.get("defaults") : undefined;
}
