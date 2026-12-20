import { spawnSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import { purePath, uid } from "./paths.ts";

export type BrowserSeen = { running: false } | { running: true; uptime: number | null };

export type DataTarget = { readonly root: string; readonly isDefault: boolean };

export type ExactLaunch = { readonly args: readonly string[]; readonly env: readonly string[] };

export type Launch = string | ExactLaunch;

export type ArdiaProcess = { readonly pid: number; readonly uptime: number | null; readonly launch?: Launch | null };

export function elapsedSeconds(text: string): number | null {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/u.exec(text);
  if (match === null) return null;
  const [, days, hours, minutes, seconds] = match;
  return ((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes)) * 60 + Number(seconds);
}

export function youngest(ages: readonly (number | null)[]): BrowserSeen {
  if (ages.length === 0) return { running: false };
  if (ages.some((age) => age === null)) return { running: true, uptime: null };
  return { running: true, uptime: Math.min(...(ages as number[])) };
}

export function ardiaProcesses(listing: string, platform: NodeJS.Platform, executable = (pid: string) => readlinkSync(`/proc/${pid}/exe`)): ArdiaProcess[] {
  const found: ArdiaProcess[] = [];
  for (const line of listing.split(/\r?\n/u)) {
    if (platform === "win32") {
      const match = /^"Ardia\.exe","(\d+)",/iu.exec(line);
      if (match && Number(match[1]) !== process.pid) found.push({ pid: Number(match[1]), uptime: null });
      continue;
    }
    const row = /^\s*(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/u.exec(line);
    if (!row?.[1] || Number(row[1]) === process.pid || row[2]?.startsWith("Z")) continue;
    const ardia = { pid: Number(row[1]), uptime: elapsedSeconds(row[3] ?? "") };
    const command = row[4] ?? "";
    if (platform === "darwin" && /\.app\/Contents\/MacOS\/[Aa]rdia$/u.test(command)) found.push(ardia);
    if (platform === "linux" && command === "chrome") {
      try {
        if (executable(row[1]).replace(/ \(deleted\)$/u, "").endsWith("/lib/ardia/chrome")) found.push(ardia);
      } catch {}
    }
  }
  return found;
}

export function browserProcesses(listing: string, platform: NodeJS.Platform, executable?: (pid: string) => string): BrowserSeen {
  return youngest(ardiaProcesses(listing, platform, executable).map((ardia) => ardia.uptime));
}

export function browserProcess(listing: string, platform: NodeJS.Platform, executable?: (pid: string) => string): boolean {
  return browserProcesses(listing, platform, executable).running;
}

export function windowsProcesses(listing: string, self: number = process.pid): ArdiaProcess[] {
  const found: ArdiaProcess[] = [];
  for (const line of listing.split(/\r?\n/u)) {
    const match = /^\s*(\d+)\s+(\d+)(?:\s+(.*\S))?\s*$/u.exec(line);
    if (match && Number(match[1]) !== self) found.push({ pid: Number(match[1]), uptime: Number(match[2]), launch: match[3] ?? null });
  }
  return found;
}

const NAMES_DATA_DIR = /(?:^|\s)(?:--data-dir(?:=|\s+)|ARDIA_DATA_DIR=)/gu;

export function comparableDir(text: string): string {
  return purePath(text.replaceAll("\\", "/"));
}

function namedValues(rest: string): string[] {
  if (rest.startsWith('"')) {
    const end = rest.indexOf('"', 1);
    return end < 0 ? [] : [rest.slice(1, end)];
  }
  const values: string[] = [];
  for (let at = rest.indexOf(" "); at >= 0; at = rest.indexOf(" ", at + 1)) values.push(rest.slice(0, at));
  values.push(rest);
  return values;
}

export function exactLaunch(cmdline: string, environ: string): ExactLaunch {
  const entries = (text: string) => text.split("\0").filter((entry) => entry !== "");
  return { args: entries(cmdline), env: entries(environ) };
}

function exactDataDirs(launch: ExactLaunch): string[] {
  const named: string[] = [];
  launch.args.forEach((arg, at) => {
    if (arg === "--data-dir" && at + 1 < launch.args.length) named.push(launch.args[at + 1] as string);
    else if (arg.startsWith("--data-dir=")) named.push(arg.slice("--data-dir=".length));
  });
  for (const entry of launch.env) if (entry.startsWith("ARDIA_DATA_DIR=")) named.push(entry.slice("ARDIA_DATA_DIR=".length));
  return named;
}

export function servesDataDir(launch: Launch | null | undefined, target: DataTarget): boolean {
  if (launch === null || launch === undefined) return target.isDefault;
  const wanted = comparableDir(target.root);
  if (typeof launch !== "string") {
    const named = exactDataDirs(launch);
    return named.length === 0 ? target.isDefault : named.some((value) => value !== "" && comparableDir(value) === wanted);
  }
  const named = [...launch.matchAll(NAMES_DATA_DIR)].map((found) => launch.slice(found.index + found[0].length));
  if (named.length === 0) return target.isDefault;
  return named.some((rest) => namedValues(rest).some((value) => value !== "" && comparableDir(value) === wanted));
}

const CHILD_PROCESS = /(?:^|\s)--type(?:=|\s)/u;

export function childProcess(launch: Launch | null): boolean {
  if (launch === null) return false;
  if (typeof launch === "string") return CHILD_PROCESS.test(launch);
  return launch.args.some((arg) => arg === "--type" || arg.startsWith("--type="));
}

export function seenFor(found: readonly ArdiaProcess[], target: DataTarget | undefined, youngerThan: number, launchOf: (ardia: ArdiaProcess) => Launch | null): BrowserSeen {
  const ages: (number | null)[] = [];
  for (const ardia of found) {
    if (ardia.uptime === null || ardia.uptime >= youngerThan) {
      ages.push(ardia.uptime);
      continue;
    }
    const launch = launchOf(ardia);
    if (childProcess(launch)) continue;
    ages.push(target === undefined || servesDataDir(launch, target) ? ardia.uptime : Number.POSITIVE_INFINITY);
  }
  return ages.length === 0 && found.length > 0 ? { running: true, uptime: Number.POSITIVE_INFINITY } : youngest(ages);
}

function quiet(command: string, args: readonly string[], timeout: number): string | null {
  const result = spawnSync(command, args, { encoding: "utf8", timeout, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  return result.status === 0 ? result.stdout : null;
}

function launchLine(ardia: ArdiaProcess): Launch | null {
  if (ardia.launch !== undefined) return ardia.launch;
  try {
    if (process.platform === "linux") {
      const read = (part: string) => readFileSync(`/proc/${ardia.pid}/${part}`, "utf8");
      return exactLaunch(read("cmdline"), read("environ"));
    }
    return quiet("/bin/ps", ["-E", "-ww", "-o", "command=", "-p", String(ardia.pid)], 500)?.trim() ?? null;
  } catch {
    return null;
  }
}

const WINDOWS_PROCESSES = `Get-CimInstance Win32_Process -Filter "Name='Ardia.exe'" | ForEach-Object { "$($_.ProcessId) $([long]((Get-Date) - $_.CreationDate).TotalSeconds) $($_.CommandLine)" }`;

function windowsListing(): ArdiaProcess[] | null {
  const listing = quiet("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_PROCESSES], 3000);
  return listing === null ? null : windowsProcesses(listing);
}

export function browserSeen(target?: DataTarget, youngerThan = Number.POSITIVE_INFINITY): BrowserSeen {
  try {
    const windows = process.platform === "win32";
    const listing = windows
      ? quiet("C:\\Windows\\System32\\tasklist.exe", ["/FI", "IMAGENAME eq Ardia.exe", "/FO", "CSV", "/NH"], 500)
      : quiet("/bin/ps", ["-U", String(uid()), "-o", "pid=,stat=,etime=,comm="], 500);
    if (listing === null) return { running: false };
    const found = ardiaProcesses(listing, process.platform);
    if (found.length === 0) return { running: false };
    if (!windows) return seenFor(found, target, youngerThan, launchLine);
    const detailed = windowsListing();
    return detailed === null || detailed.length === 0 ? { running: true, uptime: null } : seenFor(detailed, target, youngerThan, launchLine);
  } catch {
    return { running: false };
  }
}
