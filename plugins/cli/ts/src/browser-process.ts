import { execFile, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import { purePath, realpath, uid } from "./paths.ts";

export type BrowserSeen = { running: false } | { running: true; uptime: number | null };

export type DataTarget = { readonly root: string; readonly isDefault: boolean; readonly alsoServedBy?: readonly string[] };

export type ExactLaunch = { readonly args: readonly string[]; readonly env: readonly string[]; readonly lockedDirs?: readonly string[] };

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
    if (platform === "linux" && (command === "ardia" || command === "chrome")) {
      try {
        if (executable(row[1]).replace(/ \(deleted\)$/u, "").endsWith(`/lib/ardia/${command}`)) found.push(ardia);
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

export function realDir(text: string): string {
  return realpath(comparableDir(text));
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

const DATA_DIR_LOCKS = new Set(["ardia-engine.lock", "ardia-profile.lock", "ardia.lock"]);

export function linuxLaunch(cmdline: string, environ: string, openFiles: () => readonly string[]): ExactLaunch | undefined {
  const launch = exactLaunch(cmdline, environ);
  const titleReplacedThem = launch.env.length === 0 || (launch.args.length === 1 && / --/u.test(launch.args[0] as string));
  if (!titleReplacedThem || childProcess(launch)) return launch;
  const lockedDirs = openFiles().filter((file) => DATA_DIR_LOCKS.has(basename(file))).map((file) => dirname(file));
  return lockedDirs.length === 0 ? undefined : { ...launch, lockedDirs };
}

function exactDataDirs(launch: ExactLaunch): readonly string[] {
  if (launch.lockedDirs !== undefined) return launch.lockedDirs;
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
  const wanted = [target.root, ...(target.alsoServedBy ?? [])].flatMap((dir) => [comparableDir(dir), realDir(dir)]);
  const serves = (value: string) => value !== "" && (wanted.includes(comparableDir(value)) || (value.startsWith("/") && existsSync(value) && wanted.includes(realDir(value))));
  if (typeof launch !== "string") {
    const named = exactDataDirs(launch);
    return named.length === 0 ? target.isDefault : named.some(serves);
  }
  const named = [...launch.matchAll(NAMES_DATA_DIR)].map((found) => launch.slice(found.index + found[0].length));
  if (named.length === 0) return target.isDefault;
  return named.some((rest) => namedValues(rest).some(serves));
}

const CHILD_PROCESS = /(?:^|\s)--type(?:=|\s)/u;

export function childProcess(launch: Launch | null): boolean {
  if (launch === null) return false;
  if (typeof launch === "string") return CHILD_PROCESS.test(launch);
  return launch.args.some((arg) => arg === "--type" || arg.startsWith("--type=")) || (launch.args.length === 1 && CHILD_PROCESS.test(launch.args[0] as string));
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

export type Ask = { readonly command: string; readonly args: readonly string[]; readonly timeout: number };

type Asking<T> = Generator<Ask, T, string | null>;

function answerNow({ command, args, timeout }: Ask): string | null {
  const result = spawnSync(command, args, { encoding: "utf8", timeout, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  return result.status === 0 ? result.stdout : null;
}

export function answerSoon({ command, args, timeout }: Ask, signal?: AbortSignal): Promise<string | null> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(null);
    const abandon = () => {
      child.kill("SIGKILL");
      resolve(null);
    };
    const child = execFile(command, args, { encoding: "utf8", timeout, windowsHide: true }, (error, stdout) => {
      signal?.removeEventListener("abort", abandon);
      resolve(error === null ? stdout : null);
    });
    signal?.addEventListener("abort", abandon, { once: true });
  });
}

function sameFile(first: string, second: string): boolean {
  try {
    const [a, b] = [statSync(first), statSync(second)];
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

export function openFilesOf(pid: number, proc = "/proc"): string[] {
  const folder = `${proc}/${pid}/fd`;
  return readdirSync(folder).flatMap((fd) => {
    try {
      const file = readlinkSync(`${folder}/${fd}`);
      return [!DATA_DIR_LOCKS.has(basename(file)) || sameFile(`${folder}/${fd}`, file) ? file : `(another mount namespace)${file}`];
    } catch {
      return [];
    }
  });
}

const LOCK_TRIES = 10;
const LOCK_PAUSE: Ask = { command: "/bin/sleep", args: ["0.05"], timeout: 500 };

function* launchLine(ardia: ArdiaProcess, platform: NodeJS.Platform): Asking<Launch | null | "exited"> {
  if (ardia.launch !== undefined) return ardia.launch;
  if (platform !== "linux") return (yield { command: "/bin/ps", args: ["-E", "-ww", "-o", "command=", "-p", String(ardia.pid)], timeout: 500 })?.trim() ?? null;
  for (let tries = 1; ; tries += 1) {
    let title: string;
    try {
      const read = (part: string) => readFileSync(`/proc/${ardia.pid}/${part}`, "utf8");
      const cmdline = read("cmdline");
      if (cmdline === "") return "exited";
      const launch = linuxLaunch(cmdline, read("environ"), () => openFilesOf(ardia.pid));
      if (launch !== undefined) return launch;
      title = exactLaunch(cmdline, "").args.join(" ");
    } catch (error) {
      return ["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "") ? "exited" : null;
    }
    if (tries === LOCK_TRIES) return title;
    yield LOCK_PAUSE;
  }
}

const WINDOWS_PROCESSES = `Get-CimInstance Win32_Process -Filter "Name='Ardia.exe'" | ForEach-Object { "$($_.ProcessId) $([long]((Get-Date) - $_.CreationDate).TotalSeconds) $($_.CommandLine)" }`;
const WINDOWS_LISTING: Ask = { command: "C:\\Windows\\System32\\tasklist.exe", args: ["/FI", "IMAGENAME eq Ardia.exe", "/FO", "CSV", "/NH"], timeout: 500 };
const WINDOWS_DETAILS: Ask = { command: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_PROCESSES], timeout: 3000 };

function* looking(target: DataTarget | undefined, youngerThan: number, platform: NodeJS.Platform): Asking<BrowserSeen> {
  const windows = platform === "win32";
  const listing = yield windows ? WINDOWS_LISTING : { command: "/bin/ps", args: ["-U", String(uid()), "-o", "pid=,stat=,etime=,comm="], timeout: 500 };
  if (listing === null) return { running: false };
  let sampled = performance.now();
  let found = ardiaProcesses(listing, platform);
  if (found.length === 0) return { running: false };
  if (windows) {
    const detailed = yield WINDOWS_DETAILS;
    sampled = performance.now();
    found = detailed === null ? [] : windowsProcesses(detailed);
    if (found.length === 0) return { running: true, uptime: null };
  }
  const launches = new Map<number, Launch | null>();
  const alive: ArdiaProcess[] = [];
  for (const ardia of found) {
    if (ardia.uptime !== null && ardia.uptime < youngerThan) {
      const launch = yield* launchLine(ardia, platform);
      if (launch === "exited") continue;
      launches.set(ardia.pid, launch);
    }
    alive.push(ardia);
  }
  const seen = seenFor(alive, target, youngerThan, (ardia) => launches.get(ardia.pid) ?? null);
  return seen.running && seen.uptime !== null ? { running: true, uptime: seen.uptime + (performance.now() - sampled) / 1000 } : seen;
}

export function browserSeen(target?: DataTarget, youngerThan = Number.POSITIVE_INFINITY): BrowserSeen {
  try {
    const asking = looking(target, youngerThan, process.platform);
    let step = asking.next();
    while (!step.done) step = asking.next(answerNow(step.value));
    return step.value;
  } catch {
    return { running: false };
  }
}

export async function browserSeenSoon(
  target?: DataTarget,
  youngerThan = Number.POSITIVE_INFINITY,
  signal?: AbortSignal,
  platform: NodeJS.Platform = process.platform,
  answer: (ask: Ask, signal?: AbortSignal) => Promise<string | null> = answerSoon,
): Promise<BrowserSeen> {
  try {
    const asking = looking(target, youngerThan, platform);
    let step = asking.next();
    while (!step.done && !signal?.aborted) step = asking.next(await answer(step.value, signal));
    return step.done ? step.value : { running: false };
  } catch {
    return { running: false };
  }
}
