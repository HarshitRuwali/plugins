import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { cachedCaller } from "./caller.ts";
import { dumps, parseText, type Value } from "./json.ts";
import { home, join } from "./paths.ts";
import { PROTOCOL } from "./protocol.ts";

export const REMOTE_PROTOCOL_VERSION = "ardia-remote-v1";
export const REMOTE_PAIRING_SCHEME = "ardia-remote";
export const MAX_REMOTE_FRAME_BYTES = 1_048_576;
export const REMOTE_UNAVAILABLE = "Controlling an Ardia on another computer isn't available yet.";
export const remoteControl = { available: false };
const SAFE_ID = /^[A-Za-z0-9._-]{4,64}$/u;

export type RemoteHost = {
  id: string;
  name: string;
  relay: string;
  key: string;
  clientId: string;
};

export type RemoteHostStore = {
  defaultHost: string | null;
  hosts: RemoteHost[];
};

export type RemoteDirection = "c2h" | "h2c";

export function validRemoteId(raw: string): boolean {
  return SAFE_ID.test(raw);
}

export function validRelayUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "wss:") return parsed.hostname !== "";
    if (parsed.protocol === "ws:") {
      return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
    }
    return false;
  } catch {
    return false;
  }
}

export function parsePairingUri(raw: string): { relay: string; hostId: string; name: string; key: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error("invalid pairing URI");
  }
  if (parsed.protocol !== `${REMOTE_PAIRING_SCHEME}:` || parsed.hostname !== "v1") {
    throw new Error("unsupported pairing URI version");
  }
  const relay = parsed.searchParams.get("relay") ?? "";
  const hostId = parsed.searchParams.get("host") ?? "";
  const rawName = (parsed.searchParams.get("name") ?? "").trim().slice(0, 64);
  const key = parsed.searchParams.get("key") ?? "";
  if (!validRelayUrl(relay)) throw new Error("relay URL must use wss:// (or loopback ws://)");
  if (!validRemoteId(hostId)) throw new Error("invalid host ID in pairing URI");
  const secret = Buffer.from(key, "base64url");
  if (secret.length !== 32) throw new Error("pairing key must decode to 32 bytes");
  return { relay, hostId, name: rawName || hostId, key: secret.toString("base64url") };
}

export function formatPairingUri(bundle: { relay: string; hostId: string; name: string; key: string }): string {
  if (!validRelayUrl(bundle.relay)) throw new Error("relay URL must use wss:// (or loopback ws://)");
  if (!validRemoteId(bundle.hostId)) throw new Error("invalid host ID");
  const secret = Buffer.from(bundle.key, "base64url");
  if (secret.length !== 32) throw new Error("pairing key must be 32 bytes");
  const url = new URL(`${REMOTE_PAIRING_SCHEME}://v1`);
  url.searchParams.set("relay", bundle.relay);
  url.searchParams.set("host", bundle.hostId);
  url.searchParams.set("name", bundle.name);
  url.searchParams.set("key", secret.toString("base64url"));
  return url.toString();
}

export function hostAuthToken(secret: Buffer, hostId: string): string {
  return createHmac("sha256", secret).update(`${REMOTE_PROTOCOL_VERSION}|host-auth|${hostId}`, "utf8").digest("base64url");
}

export function clientAuthToken(secret: Buffer, hostId: string): string {
  return createHmac("sha256", secret).update(`${REMOTE_PROTOCOL_VERSION}|client-auth|${hostId}`, "utf8").digest("base64url");
}

export function clientAuthHash(secret: Buffer, hostId: string): string {
  return createHash("sha256").update(clientAuthToken(secret, hostId), "utf8").digest("hex");
}

export function deriveSessionKeys(
  secret: Buffer,
  hostId: string,
  clientId: string,
  sessionId: string,
  clientNonce: Buffer,
  hostNonce: Buffer,
): { c2h: Buffer; h2c: Buffer } {
  const salt = Buffer.concat([clientNonce, hostNonce]);
  const info = Buffer.from(`${REMOTE_PROTOCOL_VERSION}|${hostId}|${clientId}|${sessionId}`, "utf8");
  const okm = Buffer.from(hkdfSync("sha256", secret, salt, info, 64));
  return { c2h: okm.subarray(0, 32), h2c: okm.subarray(32, 64) };
}

function frameNonce(dir: RemoteDirection, seq: number): Buffer {
  const buf = Buffer.alloc(12);
  buf[0] = dir === "c2h" ? 1 : 2;
  buf.writeBigUInt64BE(BigInt(seq), 4);
  return buf;
}

function frameAad(hostId: string, clientId: string, sessionId: string, dir: RemoteDirection, seq: number): Buffer {
  return Buffer.from(`${REMOTE_PROTOCOL_VERSION}|${hostId}|${clientId}|${sessionId}|${dir}|${seq}`, "utf8");
}

export class RemoteCryptoSession {
  private nextSendSeq = 1;
  private lastRecvSeq = 0;

  constructor(
    readonly hostId: string,
    readonly clientId: string,
    readonly sessionId: string,
    private readonly keys: { c2h: Buffer; h2c: Buffer },
  ) {}

  seal(dir: RemoteDirection, plain: Buffer | string): { seq: number; ct: string } {
    const bytes = typeof plain === "string" ? Buffer.from(plain, "utf8") : plain;
    if (bytes.length > MAX_REMOTE_FRAME_BYTES) throw new Error("remote frame exceeds 1 MiB limit");
    const seq = this.nextSendSeq;
    this.nextSendSeq += 1;
    const key = dir === "c2h" ? this.keys.c2h : this.keys.h2c;
    const cipher = createCipheriv("aes-256-gcm", key, frameNonce(dir, seq));
    cipher.setAAD(frameAad(this.hostId, this.clientId, this.sessionId, dir, seq));
    const enc = Buffer.concat([cipher.update(bytes), cipher.final()]);
    return { seq, ct: Buffer.concat([enc, cipher.getAuthTag()]).toString("base64") };
  }

  open(dir: RemoteDirection, seq: number, ctB64: string): Buffer {
    if (!Number.isSafeInteger(seq) || seq < 1 || seq <= this.lastRecvSeq) {
      throw new Error("replayed or out-of-order remote frame");
    }
    const raw = Buffer.from(ctB64, "base64");
    if (raw.length < 16 || raw.length > MAX_REMOTE_FRAME_BYTES + 16) {
      throw new Error("invalid remote frame size");
    }
    const key = dir === "c2h" ? this.keys.c2h : this.keys.h2c;
    const decipher = createDecipheriv("aes-256-gcm", key, frameNonce(dir, seq));
    decipher.setAAD(frameAad(this.hostId, this.clientId, this.sessionId, dir, seq));
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    const plain = Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]);
    this.lastRecvSeq = seq;
    return plain;
  }
}

export function hostStorePath(): string {
  const custom = process.env["ARDIA_REMOTE_HOSTS_PATH"];
  if (typeof custom === "string" && custom.trim() !== "") return custom.trim();
  return join(home(), ".config", "ardia", "remote-hosts.json");
}

export function loadHostStore(file = hostStorePath()): RemoteHostStore {
  let rawText: string;
  try {
    rawText = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { defaultHost: null, hosts: [] };
    }
    throw new Error(`failed to read remote host store ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`remote host store ${file} is malformed JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`remote host store ${file} must be a JSON object`);
  }
  const raw = parsed as Record<string, unknown>;
  const defaultHost = typeof raw["defaultHost"] === "string" && raw["defaultHost"] !== "" ? raw["defaultHost"] : null;
  const hosts = Array.isArray(raw["hosts"])
    ? raw["hosts"]
        .filter((item): item is Record<string, unknown> => item !== null && typeof item === "object")
        .map((item) => ({
          id: String(item["id"] ?? ""),
          name: String(item["name"] ?? ""),
          relay: String(item["relay"] ?? ""),
          key: String(item["key"] ?? ""),
          clientId: String(item["clientId"] ?? ""),
        }))
        .filter((item) => validRemoteId(item.id) && validRelayUrl(item.relay) && item.key !== "" && validRemoteId(item.clientId))
    : [];
  return { defaultHost, hosts };
}

export function saveHostStore(store: RemoteHostStore, file = hostStorePath()): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function addPairedHost(uri: string, makeDefault = false, file = hostStorePath()): RemoteHost {
  const parsed = parsePairingUri(uri);
  const store = loadHostStore(file);
  const existing = store.hosts.find((h) => h.id === parsed.hostId);
  const entry: RemoteHost = {
    id: parsed.hostId,
    name: parsed.name,
    relay: parsed.relay,
    key: parsed.key,
    clientId: existing?.clientId ?? `cli-${randomBytes(6).toString("hex")}`,
  };
  const nextHosts = [...store.hosts.filter((h) => h.id !== entry.id), entry];
  const defaultHost = makeDefault ? entry.id : store.defaultHost;
  saveHostStore({ defaultHost, hosts: nextHosts }, file);
  return entry;
}

export function findHost(store: RemoteHostStore, selector: string): RemoteHost | undefined {
  const needle = selector.trim().toLowerCase();
  if (needle === "") return undefined;
  return (
    store.hosts.find((h) => h.id.toLowerCase() === needle) ??
    store.hosts.find((h) => h.name.toLowerCase() === needle)
  );
}

export function useDefaultHost(selector: string, file = hostStorePath()): string {
  const trimmed = selector.trim();
  const store = loadHostStore(file);
  if (trimmed.toLowerCase() === "local") {
    saveHostStore({ ...store, defaultHost: null }, file);
    return "local";
  }
  const match = findHost(store, trimmed);
  if (!match) throw new Error(`unknown remote host: ${selector}`);
  saveHostStore({ ...store, defaultHost: match.id }, file);
  return match.id;
}

export function removePairedHost(selector: string, file = hostStorePath()): RemoteHost {
  const store = loadHostStore(file);
  const match = findHost(store, selector);
  if (!match) throw new Error(`unknown remote host: ${selector}`);
  const hosts = store.hosts.filter((h) => h.id !== match.id);
  const defaultHost = store.defaultHost === match.id ? null : store.defaultHost;
  saveHostStore({ defaultHost, hosts }, file);
  return match;
}

let hostOverride: string | undefined;

export function setHostOverride(host: string | undefined): void {
  hostOverride = host?.trim() || undefined;
}

export function clearHostOverride(): void {
  hostOverride = undefined;
}

export function resolveRemoteHost(file = hostStorePath()): RemoteHost | null {
  if (!remoteControl.available) return null;
  const raw = hostOverride ?? process.env["ARDIA_HOST"]?.trim() ?? undefined;
  if (raw !== undefined && raw !== "" && raw.toLowerCase() === "local") {
    return null;
  }
  const store = loadHostStore(file);
  if (raw !== undefined && raw !== "") {
    if (raw.toLowerCase() === "remote") {
      if (store.hosts.length === 1) return store.hosts[0]!;
      if (store.hosts.length === 0) throw new Error("no remote hosts paired; run `ardia host add <pairing-uri>`");
      throw new Error("multiple remote hosts are paired; pass an id or device name to --host");
    }
    const found = findHost(store, raw);
    if (!found) throw new Error(`unknown remote host: ${raw}`);
    return found;
  }
  if (store.defaultHost !== null) {
    const found = findHost(store, store.defaultHost);
    if (!found) {
      throw new Error(`configured default remote host "${store.defaultHost}" was not found in ${file}; pass --host local or run \`ardia host use local\``);
    }
    return found;
  }
  return null;
}

export function asksForRemote(host: string | undefined, command: string | undefined): boolean {
  if (remoteControl.available) return false;
  return command === "host" || (host !== undefined && host.trim().toLowerCase() !== "local");
}

export function localOnlyCommandError(command: string, file = hostStorePath()): string | null {
  const remote = resolveRemoteHost(file);
  if (remote === null) return null;
  return `${command} does not support remote host ${remote.name} yet; pass --host local or use control RPC commands (e.g. ardia --host ${remote.name} call tabs.list)`;
}

export class RemoteCallError extends Error {
  constructor(
    readonly kind: "method" | "unreachable" | "invalid" | "incompatible" | "interrupted",
    message: string,
    readonly code: string = "failed",
    readonly sent: boolean = false,
  ) {
    super(message);
    this.name = "RemoteCallError";
  }
}

export interface RemoteSessionSignal {
  interrupted?: () => boolean;
  subscribe?: (wake: (() => void) | undefined) => void;
}

export interface RemoteSessionHandle {
  call(method: string, params: Value | undefined, timeoutSeconds?: number, requireOutcome?: boolean): Promise<Value>;
  close(): void;
}

export async function openRemoteSession(
  host: RemoteHost,
  connectTimeoutSeconds = 30,
  signal?: RemoteSessionSignal,
): Promise<RemoteSessionHandle> {
  if (signal?.interrupted?.()) {
    throw new RemoteCallError("interrupted", "interrupted", "interrupted", false);
  }
  const secret = Buffer.from(host.key, "base64url");
  const sessionId = `ses-${randomBytes(8).toString("hex")}`;
  const clientNonce = randomBytes(16);
  const base = host.relay.replace(/\/+$/u, "");
  const wsUrl = `${base}/v1/client/${encodeURIComponent(host.id)}`;
  const openTimeoutMs = Math.max(1000, Math.round(connectTimeoutSeconds * 1000));

  return new Promise<RemoteSessionHandle>((resolveOpen, rejectOpen) => {
    const ws = new WebSocket(wsUrl);
    let session: RemoteCryptoSession | null = null;
    let opened = false;
    let closed = false;
    let nextId = 2;
    let pending: {
      id: number;
      method: string;
      requireOutcome: boolean;
      sent: boolean;
      timer: ReturnType<typeof setTimeout>;
      resolve: (value: Value) => void;
      reject: (error: Error) => void;
    } | null = null;

    const failPending = (error: Error) => {
      if (pending) {
        const cur = pending;
        pending = null;
        clearTimeout(cur.timer);
        cur.reject(error);
      }
    };

    const closeAll = (reason?: Error) => {
      if (closed) return;
      closed = true;
      clearTimeout(openTimer);
      signal?.subscribe?.(undefined);
      try {
        ws.close();
      } catch {}
      if (!opened) {
        opened = true;
        rejectOpen(reason ?? new RemoteCallError("unreachable", `remote session to ${host.name} closed`, "failed", false));
      } else if (reason) {
        failPending(reason);
      }
    };

    signal?.subscribe?.(() => {
      closeAll(new RemoteCallError("interrupted", "interrupted", "interrupted", pending?.sent ?? false));
    });
    if (signal?.interrupted?.()) {
      closeAll(new RemoteCallError("interrupted", "interrupted", "interrupted", false));
      return;
    }

    const openTimer = setTimeout(() => {
      closeAll(new RemoteCallError("unreachable", `remote host ${host.name} timed out after ${connectTimeoutSeconds}s`, "timeout", false));
    }, openTimeoutMs);

    ws.addEventListener("open", () => {
      ws.send(
        JSON.stringify({
          type: "join",
          hostId: host.id,
          clientId: host.clientId,
          sessionId,
          clientAuthToken: clientAuthToken(secret, host.id),
          clientNonce: clientNonce.toString("base64url"),
        }),
      );
    });

    ws.addEventListener("error", () => {
      const sent = pending?.sent ?? false;
      closeAll(new RemoteCallError("unreachable", `could not connect to relay ${host.relay}`, "failed", sent));
    });

    ws.addEventListener("close", () => {
      const sent = pending?.sent ?? false;
      closeAll(new RemoteCallError("unreachable", `remote session to ${host.name} closed unexpectedly`, "failed", sent));
    });

    ws.addEventListener("message", (event) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(event.data)) as Record<string, unknown>;
      } catch {
        closeAll(new RemoteCallError("invalid", "relay sent non-JSON frame", "failed", pending?.sent ?? false));
        return;
      }
      if (msg["type"] === "error" || msg["type"] === "refused" || msg["type"] === "close") {
        const text = String(msg["message"] ?? msg["reason"] ?? msg["code"] ?? "remote session closed");
        const sent = pending?.sent ?? false;
        closeAll(new RemoteCallError("unreachable", text, String(msg["code"] ?? "failed"), sent));
        return;
      }
      if (!opened && msg["type"] === "ready" && typeof msg["hostNonce"] === "string") {
        try {
          const hostNonce = Buffer.from(msg["hostNonce"], "base64url");
          if (hostNonce.length !== 16) throw new Error("invalid host nonce");
          const keys = deriveSessionKeys(secret, host.id, host.clientId, sessionId, clientNonce, hostNonce);
          session = new RemoteCryptoSession(host.id, host.clientId, sessionId, keys);
          let callerObj: Record<string, unknown> = { name: "ardia" };
          try {
            const caller = cachedCaller();
            callerObj = caller instanceof Map ? Object.fromEntries(caller) : caller;
          } catch {}
          const helloLine = JSON.stringify({
            id: 1,
            method: "hello",
            params: { protocol: PROTOCOL, caller: callerObj },
          });
          const sealed = session.seal("c2h", helloLine);
          ws.send(JSON.stringify({ type: "frame", sessionId, dir: "c2h", seq: sealed.seq, ct: sealed.ct }));
        } catch (error) {
          closeAll(new RemoteCallError("unreachable", error instanceof Error ? error.message : String(error), "failed", false));
        }
        return;
      }
      if (msg["type"] === "frame" && session !== null) {
        try {
          const seq = Number(msg["seq"]);
          const ct = String(msg["ct"] ?? "");
          const plain = session.open("h2c", seq, ct).toString("utf8");
          const parsed = parseText(plain);
          if (!(parsed instanceof Map)) throw new Error("invalid control reply");
          const replyId = parsed.get("id");
          if (replyId === undefined) return;
          const err = parsed.get("error");
          if (!opened) {
            if (replyId !== 1n) return;
            if (err instanceof Map) {
              const code = String(err.get("code") ?? "failed");
              const message = String(err.get("message") ?? "hello failed");
              const kind = code === "unsupported_protocol" ? "incompatible" : "unreachable";
              closeAll(new RemoteCallError(kind, kind === "incompatible" ? message : `hello failed: ${message}`, code, false));
              return;
            }
            clearTimeout(openTimer);
            opened = true;
            resolveOpen({
              call: (method, params, timeoutSeconds = 30, requireOutcome = false) => {
                if (signal?.interrupted?.()) {
                  return Promise.reject(new RemoteCallError("interrupted", "interrupted", "interrupted", false));
                }
                if (closed || session === null) {
                  return Promise.reject(new RemoteCallError("unreachable", `remote session to ${host.name} is closed`, "failed", false));
                }
                if (pending !== null) {
                  return Promise.reject(new RemoteCallError("invalid", "remote session already has a request in flight", "failed", false));
                }
                const id = nextId++;
                return new Promise<Value>((resolveCall, rejectCall) => {
                  const timer = setTimeout(() => {
                    const wasSent = pending?.sent ?? true;
                    closeAll(new RemoteCallError("unreachable", `remote call ${method} timed out after ${timeoutSeconds}s`, "timeout", wasSent));
                  }, Math.max(1000, Math.round(timeoutSeconds * 1000)));
                  pending = { id, method, requireOutcome, sent: false, timer, resolve: resolveCall, reject: rejectCall };
                  try {
                    const body = params === undefined ? "{}" : dumps(params, "compact");
                    const reqLine = `{"id":${id},"method":${JSON.stringify(method)},"params":${body}}`;
                    const sealed = session!.seal("c2h", reqLine);
                    ws.send(JSON.stringify({ type: "frame", sessionId, dir: "c2h", seq: sealed.seq, ct: sealed.ct }));
                    if (pending && pending.id === id) pending.sent = true;
                  } catch (error) {
                    const cur = pending;
                    pending = null;
                    clearTimeout(timer);
                    cur?.reject(new RemoteCallError("unreachable", error instanceof Error ? error.message : String(error), "failed", false));
                  }
                });
              },
              close: () => {
                closeAll();
              },
            });
            return;
          }
          if (pending === null || replyId !== BigInt(pending.id)) return;
          const cur = pending;
          pending = null;
          clearTimeout(cur.timer);
          if (err instanceof Map) {
            const code = String(err.get("code") ?? "failed");
            const message = String(err.get("message") ?? "failed");
            cur.reject(new RemoteCallError("method", message, code, true));
            return;
          }
          const result = parsed.get("result");
          if (cur.requireOutcome && result === undefined) {
            cur.reject(new RemoteCallError("invalid", `Ardia's answer to ${cur.method} had neither a result nor an error`, "failed", true));
            return;
          }
          cur.resolve(result ?? null);
        } catch (error) {
          closeAll(new RemoteCallError("invalid", error instanceof Error ? error.message : String(error), "failed", pending?.sent ?? false));
        }
      }
    });
  });
}

export async function remoteControlCall(
  host: RemoteHost,
  method: string,
  params: Value | undefined,
  timeoutSeconds = 30,
  requireOutcome = false,
): Promise<Value> {
  const handle = await openRemoteSession(host, timeoutSeconds);
  try {
    return await handle.call(method, params, timeoutSeconds, requireOutcome);
  } finally {
    handle.close();
  }
}

const HOST_HELP = `Usage: ardia host <command> [options]

Manage paired remote Ardia hosts for E2E-encrypted Remote Control (--host <device>)

Commands:
  list [--json]                   List paired remote hosts (never prints keys)
  add <pairing-uri> [--default]   Pair a remote host from an ardia-remote://v1 URI
  use <host|local>                Select the default host (or 'local' for this machine)
  status [--json]                 Show the active default host
  remove <host>                   Remove a paired remote host
`;

export function serveHostCommand(argv: readonly string[], file = hostStorePath()): { status: number; out: string; err: string } {
  const jsonFlag = argv.includes("--json");
  const args = argv.filter((arg) => arg !== "--json");
  const sub = args[0];
  if (!sub || sub === "-h" || sub === "--help") {
    return { status: 0, out: HOST_HELP, err: "" };
  }
  try {
    if (sub === "list") {
      const store = loadHostStore(file);
      const rows = store.hosts.map((h) => ({
        id: h.id,
        name: h.name,
        relay: h.relay,
        clientId: h.clientId,
        default: store.defaultHost === h.id,
      }));
      if (jsonFlag) return { status: 0, out: `${JSON.stringify({ defaultHost: store.defaultHost ?? "local", hosts: rows })}\n`, err: "" };
      if (rows.length === 0) return { status: 0, out: "No remote hosts paired. Run `ardia host add <pairing-uri>`.\n", err: "" };
      const lines = rows.map((r) => `${r.default ? "*" : " "} ${r.id}\t${r.name}\t${r.relay}`);
      return { status: 0, out: `${lines.join("\n")}\n`, err: "" };
    }
    if (sub === "add") {
      const makeDefault = args.includes("--default");
      const uri = args.slice(1).find((a) => !a.startsWith("-"));
      if (!uri) return { status: 2, out: "", err: "ardia host add needs a pairing URI\n" };
      const added = addPairedHost(uri, makeDefault, file);
      if (jsonFlag) {
        return {
          status: 0,
          out: `${JSON.stringify({ id: added.id, name: added.name, relay: added.relay, clientId: added.clientId, default: makeDefault })}\n`,
          err: "",
        };
      }
      return { status: 0, out: `Paired host ${added.name} (${added.id})\n`, err: "" };
    }
    if (sub === "use") {
      const target = args[1];
      if (!target) return { status: 2, out: "", err: "ardia host use needs a host id, name, or 'local'\n" };
      const selected = useDefaultHost(target, file);
      if (jsonFlag) return { status: 0, out: `${JSON.stringify({ defaultHost: selected })}\n`, err: "" };
      return { status: 0, out: `Default host set to ${selected}\n`, err: "" };
    }
    if (sub === "status") {
      const store = loadHostStore(file);
      const current = store.defaultHost ? findHost(store, store.defaultHost) : null;
      const summary = current
        ? { mode: "remote", hostId: current.id, name: current.name, relay: current.relay }
        : { mode: "local", hostId: null, name: "local", relay: null };
      if (jsonFlag) return { status: 0, out: `${JSON.stringify(summary)}\n`, err: "" };
      return { status: 0, out: current ? `remote: ${current.name} (${current.id}) via ${current.relay}\n` : "local\n", err: "" };
    }
    if (sub === "remove") {
      const target = args[1];
      if (!target) return { status: 2, out: "", err: "ardia host remove needs a host id or name\n" };
      const removed = removePairedHost(target, file);
      if (jsonFlag) return { status: 0, out: `${JSON.stringify({ removed: removed.id })}\n`, err: "" };
      return { status: 0, out: `Removed host ${removed.name} (${removed.id})\n`, err: "" };
    }
    return { status: 2, out: "", err: `ardia host: unknown subcommand ${sub}\n${HOST_HELP}` };
  } catch (error) {
    return { status: 1, out: "", err: `ardia host: ${error instanceof Error ? error.message : String(error)}\n` };
  }
}
