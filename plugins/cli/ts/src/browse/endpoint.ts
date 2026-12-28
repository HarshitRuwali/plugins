import fs from "node:fs";
import http from "node:http";
import { constants } from "node:os";
import { dataTarget, installedDataDir, missingControl, namedDataRoot, NOT_REACHABLE } from "../control.ts";
import { parse, parseText } from "../json.ts";
import { codeOf, errnoOf, LINUX, uid } from "../paths.ts";
import { addSecret, redact } from "../redact.ts";
import { connectAt, peerPid, peerUid, socketInfoAt, strerror } from "../libc.ts";
import { announcePath, announcePaths, SOCKET_FILE } from "./daemon/announce.ts";
import { ControlRefused, controlGrant, MethodUnknown, NotConnected, OtherInstance, releaseControlGrant, socketDenied, SocketFull, socketProblem, UnsafeSocket } from "./state/apptabs.ts";
import { closeFd, readFdUpTo } from "./paths.ts";
import { Cancelled, checkCancelled, currentSignal } from "./cdp/cancel.ts";
import { CONTROL_FILE, controlFilePath, firstAccepting } from "../socket-folder.ts";
import { parseQsl, quote, urlsplit } from "../util/url.ts";
import { isSpace, strip } from "../util/space.ts";
import { codePoints } from "../util/codepoints.ts";
import { reprText } from "../util/repr.ts";
import { decimalValue } from "../util/unicode.ts";
import { type SeenProbe, type StartupWatch, SYSTEM_WATCH, UNSEEN, whileStarting } from "../startup.ts";

export { CONTROL_FILE, controlFilePath };
const BROWSER_PATH = /^\/devtools\/browser\/[0-9A-Za-z-]{1,128}\n?$/;
const TOKEN = /^[\x21-\x7e]{16,1024}\n?$/;
const MAX_CONTROL_FILE = 64 * 1024;
const PORT_TIMEOUT_MS = 3000;
const SOCKET_PROBE_MS = 500;
const EPERM = 1;
const ENOENT = 2;
const EACCES = 13;
const ECONNREFUSED = LINUX ? 111 : 61;
const S_IFMT = 0o170000;
const S_IFSOCK = 0o140000;
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK, O_DIRECTORY } = fs.constants;

export class EndpointError extends Error {
  override readonly name = "EndpointError";
}

export class ControlMissing extends EndpointError {}

export type Endpoint = {
  readonly ws: string;
  readonly source: string;
  readonly explicit: boolean;
  readonly active: string | null;
  readonly instance: string | null;
  readonly control?: string | null;
};

export type EndpointConfig = { ws?: unknown; port?: unknown; data_dir?: unknown };

export function registerUrlSecrets(url: string): void {
  for (const [name, value] of parseQsl(urlsplit(url).query, true)) if (name === "token") addSecret(value);
}

function fromWs(url: string, source: string): Endpoint {
  const parts = urlsplit(url);
  if ((parts.scheme !== "ws" && parts.scheme !== "wss") || !parts.netloc || !parts.path.startsWith("/devtools/browser/")) {
    throw new EndpointError(`${source} must be a ws://host:port/devtools/browser/<id> URL`);
  }
  registerUrlSecrets(url);
  const host = parts.netloc.slice(parts.netloc.lastIndexOf("@") + 1);
  return { ws: url, source, explicit: true, active: null, instance: `${host}${parts.path}` };
}

async function fromPort(given: bigint | number, source: string, signal: AbortSignal | null): Promise<Endpoint> {
  const exact = typeof given === "bigint" ? given : BigInt(Math.trunc(given));
  if (!(exact > 0n && exact < 65536n)) throw new EndpointError(`${source} must be between 1 and 65535, not ${exact}`);
  const port = Number(exact);
  let info: unknown;
  try {
    info = parseText((await versionBody(port, signal)).toString("utf8"));
  } catch (error) {
    if (error instanceof Cancelled) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    const errno = typeof code === "string" && Object.hasOwn(constants.errno, code) ? (constants.errno as Record<string, number>)[code] ?? 0 : 0;
    const reason = errno > 0 ? `[Errno ${errno}] ${strerror(errno)}` : error instanceof Error && error.message ? error.message : "can't connect";
    throw new EndpointError(`no DevTools server answers on 127.0.0.1:${port} (${redact(reason)})`);
  }
  const ws = info instanceof Map ? info.get("webSocketDebuggerUrl") : undefined;
  if (typeof ws !== "string") throw new EndpointError(`127.0.0.1:${port}/json/version has no webSocketDebuggerUrl`);
  return fromWs(ws, `${source} ${port}`);
}

function versionBody(port: number, signal: AbortSignal | null): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Cancelled());
      return;
    }
    let settled = false;
    const finish = (fail: unknown, body?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      signal?.removeEventListener("abort", aborted);
      if (fail === null) resolve(body as Buffer);
      else reject(fail);
    };
    const request = http.get({ host: "127.0.0.1", port, path: "/json/version", timeout: PORT_TIMEOUT_MS, agent: false }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        if (size <= MAX_CONTROL_FILE) chunks.push(chunk);
        size += chunk.length;
      });
      response.on("end", () => {
        if ((response.statusCode ?? 0) >= 400) finish(new Error(`HTTP Error ${response.statusCode}: ${response.statusMessage ?? ""}`));
        else finish(null, Buffer.concat(chunks).subarray(0, MAX_CONTROL_FILE));
      });
      response.on("error", (error) => finish(error));
    });
    const aborted = () => {
      finish(new Cancelled());
      request.destroy();
    };
    const deadline = setTimeout(() => {
      finish(new Error("timed out"));
      request.destroy();
    }, PORT_TIMEOUT_MS);
    signal?.addEventListener("abort", aborted, { once: true });
    request.on("timeout", () => {
      finish(new Error("timed out"));
      request.destroy();
    });
    request.on("error", (error) => finish(error));
  });
}

function intSpace(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  return code < 0x80 ? " \t\n\v\f\r".includes(ch) : isSpace(ch);
}

export function pythonInt(text: string): bigint | null {
  const body = strip(text, intSpace);
  let sign = 1n;
  let at = 0;
  if (body.startsWith("+") || body.startsWith("-")) {
    if (body.startsWith("-")) sign = -1n;
    at = 1;
  }
  const points = codePoints(body.slice(at));
  if (points.length === 0 || points[0] === "_" || points[points.length - 1] === "_") return null;
  let digits = "";
  let previous = "";
  for (const point of points) {
    if (point === "_") {
      if (previous === "_") return null;
    } else {
      const value = decimalValue(point.codePointAt(0) as number);
      if (value < 0) return null;
      digits += String(value);
    }
    previous = point;
  }
  return sign * BigInt(digits);
}

export function portNumber(text: string): bigint {
  const value = pythonInt(text);
  if (value === null) throw new EndpointError(`ARDIA_PORT must be a port number, not ${reprText(text)}`);
  return value;
}

export type PidState = "running" | "gone" | "unsignalable";

export function pidState(pid: number, signal: (pid: number, sig: 0) => unknown = (target, sig) => process.kill(target, sig)): PidState {
  try {
    signal(pid, 0);
    return "running";
  } catch (error) {
    return codeOf(error) === "EPERM" ? "unsignalable" : "gone";
  }
}

export type SocketProbe = (folder: string, name: string, pid: number) => void;

export class SocketUntrusted extends Error {
  override readonly name = "SocketUntrusted";

  constructor(
    message: string,
    readonly stale = false,
  ) {
    super(message);
  }
}

function verifiedSocket(folder: string, name: string, pid: number): void {
  const dir = fs.openSync(folder, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    const info = socketInfoAt(dir, name);
    if ((info.mode & S_IFMT) !== S_IFSOCK) throw new SocketUntrusted("isn't a socket");
    if (info.uid !== uid()) throw new SocketUntrusted("belongs to another user");
    const fd = connectAt(dir, name, SOCKET_PROBE_MS);
    try {
      if (peerUid(fd) !== uid()) throw new SocketUntrusted("isn't served by your user");
      if (peerPid(fd) !== pid) throw new SocketUntrusted(`is served by another process than pid ${pid}, so the control file is stale`, true);
    } finally {
      closeFd(fd);
    }
  } finally {
    closeFd(dir);
  }
}

type SocketTrouble = { readonly text: string; readonly startupCanFix: boolean };

function socketTrouble(pid: number, socketPath: string, probe: SocketProbe): SocketTrouble | undefined {
  const at = socketPath.lastIndexOf("/");
  const lead = `pid ${pid} can't be signalled`;
  try {
    probe(at <= 0 ? "/" : socketPath.slice(0, at), socketPath.slice(at + 1), pid);
    return undefined;
  } catch (error) {
    if (error instanceof SocketUntrusted) return { text: `${lead} and ${socketPath} ${error.message}`, startupCanFix: error.stale };
    const errno = errnoOf(error);
    if (errno === ENOENT) return { text: `${lead} and there's no ${socketPath}`, startupCanFix: true };
    if (errno === ECONNREFUSED) return { text: `${lead} and nothing accepts on ${socketPath}`, startupCanFix: true };
    const reason = errno > 0 ? strerror(errno) : "couldn't connect";
    if (errno === EPERM || errno === EACCES) return { text: `${lead} and ${socketPath} refused a connection (${reason}); a sandbox or the folder's permissions may be blocking it`, startupCanFix: false };
    return { text: `${lead} and ${socketPath} couldn't be reached (${reason})`, startupCanFix: false };
  }
}

export function sandboxHint(pid: number, socketPath: string, probe: SocketProbe = verifiedSocket): string | undefined {
  return socketTrouble(pid, socketPath, probe)?.text;
}

function pyInt(value: unknown): bigint | undefined {
  if (typeof value === "bigint") return value;
  if (typeof value === "boolean") return value ? 1n : 0n;
  return undefined;
}

function pyIntText(value: unknown): string {
  return typeof value === "boolean" ? (value ? "True" : "False") : String(value);
}

export type ControlRecord = {
  readonly file: string;
  readonly label: string;
  readonly port: bigint;
  readonly browser: string;
  readonly token: string | null;
  readonly pid: bigint;
  readonly generation: bigint | null;
  readonly served?: string;
};

export function readControlFile(file: string, signal: (pid: number, sig: 0) => unknown = (target, sig) => process.kill(target, sig), probeSocket = true, named?: string, seen: SeenProbe = UNSEEN): ControlRecord {
  const label = file.slice(file.lastIndexOf("/") + 1);
  let fd: number;
  try {
    fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new ControlMissing(missingControl(label, seen()));
    const errno = -((error as NodeJS.ErrnoException).errno ?? 0);
    const reason = code === "ELOOP" ? "is a symbolic link" : strerror(errno);
    throw new EndpointError(`${NOT_REACHABLE} (${label} ${reason})`);
  }
  let raw: Buffer;
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile()) throw new EndpointError(`${NOT_REACHABLE} (${label} isn't a regular file)`);
    if (info.uid !== process.getuid?.()) throw new EndpointError(`${NOT_REACHABLE} (${label} belongs to another user)`);
    if ((info.mode & 0o7777) !== 0o600) throw new EndpointError(`${NOT_REACHABLE} (${label} must be mode 0600)`);
    raw = readFdUpTo(fd, MAX_CONTROL_FILE);
  } finally {
    closeFd(fd);
  }
  const control = parse(raw, Number.POSITIVE_INFINITY);
  if (control === undefined) throw new EndpointError(`${NOT_REACHABLE} (${label} isn't valid JSON)`);
  if (!(control instanceof Map)) throw new EndpointError(`${NOT_REACHABLE} (${label} isn't valid)`);
  const port = pyInt(control.get("port"));
  const browser = control.get("browser");
  const token = control.get("token");
  const pid = pyInt(control.get("pid"));
  if (!(port !== undefined && port > 0n && port < 65536n)) throw new EndpointError(`${NOT_REACHABLE} (${label} has no valid port)`);
  if (!(typeof browser === "string" && BROWSER_PATH.test(browser))) throw new EndpointError(`${NOT_REACHABLE} (${label} has no valid browser path)`);
  if (token !== undefined && !(typeof token === "string" && TOKEN.test(token))) throw new EndpointError(`${NOT_REACHABLE} (${label} has no valid token)`);
  if (typeof token === "string") addSecret(token);
  if (!(pid !== undefined && pid > 1n && pid < 2n ** 31n)) throw new EndpointError(NOT_REACHABLE);
  const state = pidState(Number(pid), signal);
  if (state === "gone") throw new ControlMissing(NOT_REACHABLE);
  const sockets = announcePaths(file, LINUX, named);
  const probed = state === "unsignalable" && probeSocket ? servedSocket(Number(pid), sockets) : undefined;
  if (probed !== undefined && "problem" in probed) {
    const message = `${NOT_REACHABLE} (${probed.problem})`;
    throw probed.startupCanFix ? new ControlMissing(message) : new EndpointError(message);
  }
  const record = { file, label, port, browser, token: typeof token === "string" ? token : null, pid, generation: pyInt(control.get("generation")) ?? null };
  return probed === undefined ? record : { ...record, served: probed.served };
}

function servedSocket(pid: number, candidates: readonly [string, ...string[]]): { served: string } | { problem: string; startupCanFix: boolean } {
  const troubles: SocketTrouble[] = [];
  for (const candidate of candidates) {
    const trouble = socketTrouble(pid, candidate, verifiedSocket);
    if (trouble === undefined) return { served: candidate };
    troubles.push(trouble);
  }
  return { problem: (troubles[0] as SocketTrouble).text, startupCanFix: troubles.some((trouble) => trouble.startupCanFix) };
}

function endpointOf(record: ControlRecord, port: bigint, token: string, control: string | null): Endpoint {
  const query = `token=${quote(token, "")}`;
  return {
    ws: `ws://127.0.0.1:${port}${record.browser}?${query}`,
    source: record.file,
    explicit: false,
    active: `http://127.0.0.1:${port}/ardia/active?${query}`,
    instance: `${record.pid}:${record.generation ?? 0n}:${record.browser}`,
    control,
  };
}

export function fromControlFile(file: string, signal: (pid: number, sig: 0) => unknown = (target, sig) => process.kill(target, sig)): Endpoint {
  const record = readControlFile(file, signal);
  if (record.token === null) throw new EndpointError(`${NOT_REACHABLE} (${record.label} has no valid token)`);
  return endpointOf(record, record.port, record.token, record.served ?? announcePath(file));
}

export const DEVTOOLS_ENDPOINT_METHOD = "control.devtoolsEndpoint";
export const DEVTOOLS_ENDPOINT_TIMEOUT = 70;

export type EndpointCall = (socketFile: string, signal: AbortSignal | null, servedBy: number) => Promise<unknown>;

const askSocket: EndpointCall = (socketFile, signal, servedBy) => controlGrant(socketFile, null, DEVTOOLS_ENDPOINT_METHOD, null, DEVTOOLS_ENDPOINT_TIMEOUT, signal, servedBy);

function grantedEndpoint(answer: unknown): { port: bigint; token: string; generation: bigint } {
  const fields = answer instanceof Map ? Object.fromEntries(answer) : (answer as Record<string, unknown> | null) ?? {};
  const whole = (value: unknown) => (typeof value === "number" ? (Number.isSafeInteger(value) ? BigInt(value) : undefined) : pyInt(value));
  const port = whole(fields["port"]);
  const token = fields["token"];
  const generation = whole(fields["generation"]);
  if (!(port !== undefined && port > 0n && port < 65536n) || !(typeof token === "string" && TOKEN.test(token)) || generation === undefined) {
    throw new EndpointError(`${NOT_REACHABLE} (Ardia's control socket answered ${DEVTOOLS_ENDPOINT_METHOD} without a valid port, token and generation)`);
  }
  addSecret(token);
  return { port, token, generation };
}

function neverConnected(error: unknown): boolean {
  return error instanceof NotConnected && !(error instanceof SocketFull && error.afterBreak);
}

function saysOnlyNotConnected(error: unknown): boolean {
  return error instanceof NotConnected && !(error instanceof SocketFull || error instanceof OtherInstance);
}

function passedOver(error: unknown): boolean {
  return neverConnected(error) || error instanceof UnsafeSocket;
}

export async function fromControl(
  file: string,
  signal: AbortSignal | null = currentSignal(),
  call: EndpointCall = askSocket,
  pids?: (pid: number, sig: 0) => unknown,
  named?: string,
  seen: SeenProbe = UNSEEN,
): Promise<Endpoint> {
  let record = readControlFile(file, pids, true, named, seen);
  const candidates = record.served === undefined ? announcePaths(file, LINUX, named) : ([record.served] as const);
  const servedBy = Number(record.pid);
  const others = new Set<string>();
  const absent = new Set<unknown>();
  let unaccepted = 0;
  const used: { socket: string | null; unsafe: UnsafeSocket | null } = { socket: null, unsafe: null };
  let answer: unknown;
  try {
    answer = await firstAccepting(
      candidates,
      async (candidate) => {
        try {
          const granted = await call(candidate, signal, servedBy);
          used.socket = candidate;
          return granted;
        } catch (thrown) {
          const error = saysOnlyNotConnected(thrown) && socketDenied(candidate) ? new NotConnected(`${candidate}: permission denied; a sandbox or the folder's permissions may be blocking it`) : thrown;
          if (error instanceof OtherInstance) others.add(candidate);
          else if (error instanceof UnsafeSocket) used.unsafe ??= error;
          else if (!(error instanceof NotConnected)) used.socket = candidate;
          else if (socketProblem(candidate) === "missing" && !socketDenied(candidate)) absent.add(error);
          else if (error.message.includes("ECONNREFUSED")) unaccepted += 1;
          throw error;
        }
      },
      passedOver,
      (error) => absent.has(error),
    );
  } catch (thrown) {
    const error = thrown instanceof NotConnected && used.unsafe !== null ? used.unsafe : thrown;
    if (error instanceof Cancelled) throw error;
    if (!(error instanceof ControlRefused)) throw error;
    if (error instanceof MethodUnknown || (neverConnected(error) && record.token !== null)) {
      if (record.token === null) throw new EndpointError(`${NOT_REACHABLE} (${record.label} has no valid token)`);
      return endpointOf(record, record.port, record.token, used.socket ?? candidates.find((candidate) => !others.has(candidate)) ?? null);
    }
    if (error instanceof NotConnected && absent.size === candidates.length) {
      throw new ControlMissing(`${missingControl(SOCKET_FILE, seen())} (${redact(error.message)})`);
    }
    if (error instanceof SocketFull) throw new EndpointError(error.message);
    if (passedOver(error) && absent.size + unaccepted > 0) throw new ControlMissing(`${NOT_REACHABLE} (${redact(error.message)})`);
    if (error.code === "refused") throw new EndpointError(`Ardia didn't let this program control it (${redact(error.message)})`);
    throw new EndpointError(`${NOT_REACHABLE} (${redact(error.message)})`);
  }
  const granter = used.socket as string;
  try {
    const granted = grantedEndpoint(answer);
    const sameServer = (seen: ControlRecord) => seen.generation === granted.generation && seen.port === granted.port;
    if (!sameServer(record)) {
      record = readControlFile(file, pids, true, named, seen);
      if (!sameServer(record)) throw new EndpointError(`${NOT_REACHABLE} (Ardia restarted its DevTools connection while this command connected; run it again)`);
    }
    return endpointOf(record, granted.port, granted.token, granter);
  } catch (error) {
    releaseControlGrant(granter, null, DEVTOOLS_ENDPOINT_METHOD);
    throw error;
  }
}

function setting(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

export type EnvEndpoint = { kind: "ws"; url: string; source: string } | { kind: "port"; port: bigint; source: string };

export function envEndpoint(env: NodeJS.ProcessEnv = process.env): EnvEndpoint | null {
  const ws = env["ARDIA_WS"];
  if (ws) return { kind: "ws", url: ws, source: "ARDIA_WS" };
  const port = env["ARDIA_PORT"];
  if (port) return { kind: "port", port: portNumber(port), source: "ARDIA_PORT" };
  const cdp = env["ARDIA_CDP_URL"];
  if (cdp) return { kind: "ws", url: cdp, source: "ARDIA_CDP_URL" };
  return null;
}

export async function resolve(config: EndpointConfig, signal: AbortSignal | null = currentSignal(), watch: StartupWatch = SYSTEM_WATCH): Promise<Endpoint> {
  checkCancelled(signal);
  const ws = setting(config.ws);
  if (ws !== null) return fromWs(ws, "--ws");
  if (typeof config.port === "number" || typeof config.port === "bigint") return fromPort(typeof config.port === "bigint" ? config.port : Number(config.port), "--port", signal);
  const fromEnv = envEndpoint();
  if (fromEnv !== null) return fromEnv.kind === "ws" ? fromWs(fromEnv.url, fromEnv.source) : fromPort(fromEnv.port, fromEnv.source, signal);
  const named = namedDataRoot(setting(config.data_dir) ?? undefined);
  const found = await whileStarting(
    (seen) => {
      checkCancelled(signal);
      return fromControl(controlFilePath(named ?? installedDataDir(), LINUX, named !== undefined), signal, undefined, undefined, named, seen);
    },
    (error) => error instanceof ControlMissing,
    watch,
    dataTarget(named),
    signal ?? undefined,
  );
  checkCancelled(signal);
  return found;
}

export async function resolveInstance(config: EndpointConfig, signal: AbortSignal | null = currentSignal()): Promise<string | null> {
  if (setting(config.ws) !== null || typeof config.port === "number" || typeof config.port === "bigint" || envEndpoint() !== null) {
    return (await resolve(config, signal)).instance;
  }
  const named = namedDataRoot(setting(config.data_dir) ?? undefined);
  const record = readControlFile(controlFilePath(named ?? installedDataDir(), LINUX, named !== undefined), undefined, false, named);
  return `${record.pid}:${record.generation ?? 0n}:${record.browser}`;
}

export function unreachableMessage(endpoint: Endpoint, error: unknown): string {
  if (!endpoint.explicit) return NOT_REACHABLE;
  const detail = (error instanceof Error && error.message) || (error instanceof Error ? error.name : "Error");
  return redact(`can't connect to ${endpoint.source} (${detail})`);
}
