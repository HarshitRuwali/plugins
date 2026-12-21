import type { Args } from "./cli-command.ts";
import * as files from "./config-files.ts";
import type { JsonObject, Value } from "./json.ts";
import { reservationsOf } from "./plugin-reservations.ts";
import { isV3Id, v3Problems } from "./plugin-v3.ts";
import shippedSchema from "../assets/plugin.schema.json" with { type: "text" };
import { CliError } from "./util/exceptions.ts";
import { isDict, truthy } from "./util/values.ts";
import { loadJson } from "./util/json-decode.ts";

export const MANIFEST = "plugin.json";
export const SCHEMA = "plugin.schema.json";
const NAME = /^[a-z0-9][a-z0-9-]{0,39}\n?$/u;
const CURRENT_MANIFEST = 3n;
const DESCRIBES_A_PLUGIN = new Set(["$schema", "manifest", "name", "title", "description", "version", "requires", "reset", "icon"]);

export function isPluginName(name: string): boolean {
  return NAME.test(name);
}

export function isPluginId(name: string): boolean {
  return NAME.test(name) || isV3Id(name);
}

export function manifestId(manifest: JsonObject): Value | undefined {
  return manifest.get("manifest") === CURRENT_MANIFEST ? manifest.get("id") : manifest.get("name");
}

export function manifestTitle(manifest: JsonObject): Value | undefined {
  return manifest.get("manifest") === CURRENT_MANIFEST ? manifest.get("name") : manifest.get("title");
}

function dictOr(value: Value | undefined): JsonObject {
  if (value === undefined || !truthy(value)) return new Map();
  if (!isDict(value)) throw new CliError("plugin schema section must be a JSON object", 1, "invalid_value");
  return value;
}

export function pluginSchema(where: files.Places): JsonObject {
  const written = files.findSchema(where, SCHEMA).document;
  if (written !== undefined) return written;
  const shipped = loadJson(shippedSchema as unknown as string);
  if (!isDict(shipped)) throw new CliError("shipped plugin.schema.json is not a JSON object; reinstall ardia", 1, "internal_error");
  return shipped;
}

function onlySetsSettings(manifest: JsonObject, version: bigint): boolean {
  const steps = [["settings"], ["settings", "defaults"], ["contributes", "settings", "defaults"]][Number(version)] as string[];
  const [section] = steps;
  if ([...manifest.keys()].some((key) => key !== section && !DESCRIBES_A_PLUGIN.has(key))) return false;
  let at = manifest;
  for (const step of steps) {
    if (at !== manifest && at.size !== 1) return false;
    const next = at.get(step);
    if (!isDict(next)) return false;
    at = next;
  }
  return at.size > 0;
}

function retiredManifest(manifest: JsonObject): string | undefined {
  const given = manifest.has("manifest") ? manifest.get("manifest") : 0n;
  if (typeof given !== "bigint" || given < 0n || given >= CURRENT_MANIFEST) return undefined;
  const which = manifest.has("manifest") ? `is manifest ${String(given)}` : "has no manifest version";
  const instead = onlySetsSettings(manifest, given) ? `; it only changes settings, and ardia call settings.set --params '{"values": {…}}' can set those` : "";
  return `Ardia only runs manifest 3 plugins, and this one ${which}${instead}`;
}

export type ManifestCheckOptions = {
  allowOfficial?: boolean;
};

export function versionProblem(manifest: JsonObject): string | undefined {
  const retired = retiredManifest(manifest);
  if (retired !== undefined) return retired;
  const version = manifest.get("manifest");
  if (typeof version !== "bigint" || version < 0n) return "manifest must be a whole number, the manifest's version";
  return version > CURRENT_MANIFEST ? `manifest ${String(version)} needs a newer Ardia (this one reads up to ${String(CURRENT_MANIFEST)})` : undefined;
}

export function manifestProblems(args: Args, manifest: JsonObject, options: ManifestCheckOptions = {}): string[] {
  const version = versionProblem(manifest);
  if (version !== undefined) return [version];
  const rules = dictOr(pluginSchema(files.places(args["data_dir"] as string | undefined)).get("x-ardia-rules"));
  return [...new Set(v3Problems(manifest, reservationsOf(rules), options.allowOfficial ?? true))];
}
