import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  addPairedHost,
  clearHostOverride,
  clientAuthHash,
  clientAuthToken,
  deriveSessionKeys,
  formatPairingUri,
  hostAuthToken,
  loadHostStore,
  localOnlyCommandError,
  openRemoteSession,
  parsePairingUri,
  RemoteCallError,
  remoteControl,
  remoteControlCall,
  RemoteCryptoSession,
  resolveRemoteHost,
  serveHostCommand,
  setHostOverride,
} from "../src/remote.ts";
import { call as controlCall, ControlFailure, withSession } from "../src/control.ts";
import { Io } from "../src/cli-command.ts";
import { runPlugins } from "../src/plugins-cli.ts";

beforeAll(() => {
  remoteControl.available = true;
});

afterAll(() => {
  remoteControl.available = false;
});

describe("Remote Control pairing, store, and CLI host commands", () => {
  test("pairing URI round-trip and insecure relay rejection", () => {
    const key = randomBytes(32).toString("base64url");
    const uri = formatPairingUri({ relay: "wss://relay.ardia.dev", hostId: "host-01", name: "Studio Mac", key });
    const parsed = parsePairingUri(uri);
    expect(parsed).toEqual({ relay: "wss://relay.ardia.dev", hostId: "host-01", name: "Studio Mac", key });
    expect(() =>
      formatPairingUri({ relay: "ws://example.com:8787", hostId: "host-01", name: "Bad", key }),
    ).toThrow();
    expect(() =>
      parsePairingUri("ardia-remote://v1?relay=ws://127.0.0.1:8787&host=host-01&key=short"),
    ).toThrow();
  });

  test("host subcommands manage paired hosts without leaking keys", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ardia-remote-store-"));
    const storeFile = path.join(dir, "remote-hosts.json");
    try {
      const key = randomBytes(32).toString("base64url");
      const uri = formatPairingUri({ relay: "ws://127.0.0.1:8787", hostId: "host-mac1", name: "MacBook", key });

      const added = serveHostCommand(["add", uri, "--default"], storeFile);
      expect(added.status).toBe(0);
      expect(added.out).toContain("MacBook");
      expect(added.out).not.toContain(key);

      const listed = serveHostCommand(["list", "--json"], storeFile);
      expect(listed.status).toBe(0);
      expect(listed.out).not.toContain(key);
      const parsedList = JSON.parse(listed.out) as { defaultHost: string; hosts: Array<{ id: string; default: boolean }> };
      expect(parsedList.defaultHost).toBe("host-mac1");
      expect(parsedList.hosts[0]?.default).toBe(true);

      const statusRemote = serveHostCommand(["status", "--json"], storeFile);
      expect(JSON.parse(statusRemote.out)).toMatchObject({ mode: "remote", hostId: "host-mac1", name: "MacBook" });

      setHostOverride("local");
      expect(resolveRemoteHost(storeFile)).toBeNull();
      setHostOverride("remote");
      expect(resolveRemoteHost(storeFile)?.id).toBe("host-mac1");
      clearHostOverride();

      const useLocal = serveHostCommand(["use", "local"], storeFile);
      expect(useLocal.status).toBe(0);
      expect(resolveRemoteHost(storeFile)).toBeNull();

      const removed = serveHostCommand(["remove", "MacBook"], storeFile);
      expect(removed.status).toBe(0);
      expect(JSON.parse(serveHostCommand(["list", "--json"], storeFile).out).hosts).toEqual([]);
    } finally {
      clearHostOverride();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("crypto session rejects replay, reorder, wrong direction, and tamper", () => {
    const secret = randomBytes(32);
    const cNonce = randomBytes(16);
    const hNonce = randomBytes(16);
    const keys = deriveSessionKeys(secret, "host-01", "cli-01", "ses-01", cNonce, hNonce);
    const sender = new RemoteCryptoSession("host-01", "cli-01", "ses-01", keys);
    const receiver = new RemoteCryptoSession("host-01", "cli-01", "ses-01", keys);

    const f1 = sender.seal("c2h", "hello");
    const f2 = sender.seal("c2h", "world");
    expect(receiver.open("c2h", f1.seq, f1.ct).toString("utf8")).toBe("hello");
    expect(() => receiver.open("c2h", f1.seq, f1.ct)).toThrow("replayed");
    expect(() => receiver.open("h2c", f2.seq, f2.ct)).toThrow();
    const raw = Buffer.from(f2.ct, "base64");
    raw[0] = raw[0]! ^ 0xff;
    expect(() => receiver.open("c2h", f2.seq, raw.toString("base64"))).toThrow();
    expect(receiver.open("c2h", f2.seq, f2.ct).toString("utf8")).toBe("world");
  });
});

describe("Remote Control E2E encrypted RPC over WebSocket relay", () => {
  test("executes encrypted hello and control RPC through a live relay", async () => {
    const secret = randomBytes(32);
    const hostId = "host-live1";
    const expectedHash = clientAuthHash(secret, hostId);
    const expectedHostToken = hostAuthToken(secret, hostId);
    expect(expectedHostToken.length).toBeGreaterThan(20);
    expect(clientAuthToken(secret, hostId).length).toBeGreaterThan(20);

    const seenCiphertexts: string[] = [];
    const seenMethods: string[] = [];
    let switchToLocal = false;
    const sessions = new Map<string, { crypto: RemoteCryptoSession; greeted: boolean }>();

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === `/v1/client/${hostId}` && srv.upgrade(req)) return;
        return new Response("not found", { status: 404 });
      },
      websocket: {
        message(ws, message) {
          const msg = JSON.parse(String(message)) as Record<string, unknown>;
          if (msg["type"] === "join") {
            const tokenHash = createHash("sha256").update(String(msg["clientAuthToken"] ?? ""), "utf8").digest("hex");
            if (tokenHash !== expectedHash) {
              ws.send(JSON.stringify({ type: "error", code: "unauthorized", message: "bad token" }));
              return;
            }
            const sid = String(msg["sessionId"]);
            const cid = String(msg["clientId"]);
            const cNonce = Buffer.from(String(msg["clientNonce"]), "base64url");
            const hNonce = randomBytes(16);
            const keys = deriveSessionKeys(secret, hostId, cid, sid, cNonce, hNonce);
            sessions.set(sid, { crypto: new RemoteCryptoSession(hostId, cid, sid, keys), greeted: false });
            ws.send(JSON.stringify({ type: "ready", sessionId: sid, hostNonce: hNonce.toString("base64url") }));
            return;
          }
          if (msg["type"] === "frame") {
            const sid = String(msg["sessionId"]);
            const ct = String(msg["ct"]);
            seenCiphertexts.push(ct);
            const state = sessions.get(sid);
            if (!state) return;
            const plain = state.crypto.open("c2h", Number(msg["seq"]), ct).toString("utf8");
            const req = JSON.parse(plain) as { id: number; method: string };
            seenMethods.push(req.method);
            if (req.method === "plugins.remove" && switchToLocal) serveHostCommand(["use", "local"], storeFile);
            const replyObj =
              req.method === "hello"
                ? { id: req.id, result: { app: "Ardia", version: "0.3.0", protocol: 4, minClientProtocol: 4 } }
                : req.method === "fail.me"
                  ? { id: req.id, error: { code: "refused", message: "plugin refused" } }
                  : req.method === "drop.after.send"
                    ? null
                    : req.method.startsWith("plugins")
                      ? { id: req.id, error: { code: "unknown_method", message: `There's no method ${req.method}.` } }
                      : { id: req.id, result: [{ id: "tab-remote-1", title: "Remote Page" }] };
            if (replyObj === null) {
              ws.close();
              return;
            }
            const sealed = state.crypto.seal("h2c", JSON.stringify(replyObj));
            ws.send(JSON.stringify({ type: "frame", sessionId: sid, dir: "h2c", seq: sealed.seq, ct: sealed.ct }));
          }
        },
      },
    });

    const dir = mkdtempSync(path.join(os.tmpdir(), "ardia-remote-e2e-"));
    const storeFile = path.join(dir, "remote-hosts.json");
    const prevEnv = process.env["ARDIA_REMOTE_HOSTS_PATH"];
    try {
      process.env["ARDIA_REMOTE_HOSTS_PATH"] = storeFile;
      const uri = formatPairingUri({
        relay: `ws://127.0.0.1:${server.port}`,
        hostId,
        name: "Live Mac",
        key: secret.toString("base64url"),
      });
      const host = addPairedHost(uri, true, storeFile);

      const direct = await remoteControlCall(host, "tabs.list", undefined, 5);
      expect(Array.isArray(direct)).toBe(true);
      const first = (direct as Array<Map<string, unknown>>)[0]!;
      expect(first.get("id")).toBe("tab-remote-1");
      expect(first.get("title")).toBe("Remote Page");

      setHostOverride("Live Mac");
      const viaControl = await controlCall(undefined, "tabs.list", undefined, 5);
      expect(Array.isArray(viaControl)).toBe(true);
      expect(((viaControl as Array<Map<string, unknown>>)[0]!).get("id")).toBe("tab-remote-1");

      const viaSession = await withSession(undefined, async (session) => {
        const tabs = await session.call("tabs.list", undefined, 5);
        let methodErr: ControlFailure | null = null;
        try {
          await session.call("fail.me", undefined, 5);
        } catch (err) {
          methodErr = err as ControlFailure;
        }
        return { tabs, methodErr };
      });
      expect(Array.isArray(viaSession.tabs)).toBe(true);
      expect(viaSession.methodErr).toBeInstanceOf(ControlFailure);
      expect(viaSession.methodErr?.failure).toEqual({ kind: "method", code: "refused", message: "plugin refused" });

      let dropErr: ControlFailure | null = null;
      try {
        await controlCall(undefined, "drop.after.send", undefined, 5);
      } catch (err) {
        dropErr = err as ControlFailure;
      }
      expect(dropErr).toBeInstanceOf(ControlFailure);
      expect(dropErr?.failure.kind).toBe("unreachable");
      if (dropErr?.failure.kind === "unreachable") {
        expect(dropErr.failure.sent).toBe(true);
      }

      const data = path.join(dir, "local-data");
      const local = path.join(data, "config", "plugins", "tool");
      mkdirSync(local, { recursive: true });
      writeFileSync(path.join(local, "plugin.json"), JSON.stringify({ manifest: 2, name: "tool" }));
      const refused: [string, string, string?][] = [
        ["list", "see that Ardia's Settings › Plugins; it doesn't list its plugins to the ardia command"],
        ["enable", "turn tool on in that Ardia's Settings › Plugins; it doesn't take that from the ardia command"],
        ["disable", "turn elsewhere off in that Ardia's Settings › Plugins; it doesn't take that from the ardia command", "elsewhere"],
        ["remove", "that Ardia doesn't take it from the ardia command; remove tool on its own machine"],
      ];
      for (const [verb, message, name = "tool"] of refused) {
        const said: string[] = [];
        const io = new Io(false, ["plugins", verb]);
        io.say = (line: string) => void said.push(line);
        io.complain = (line: string) => void said.push(line);
        expect(await runPlugins(verb, { data_dir: data, name }, io)).toBe(1);
        expect(said).toEqual([`ardia plugins ${verb}: ${message}`]);
      }
      clearHostOverride();
      switchToLocal = true;
      const switched: string[] = [];
      const switchedIo = new Io(false, ["plugins", "remove"]);
      switchedIo.say = (line: string) => void switched.push(line);
      switchedIo.complain = (line: string) => void switched.push(line);
      expect(await runPlugins("remove", { data_dir: data, name: "tool" }, switchedIo)).toBe(1);
      expect(switched).toEqual(["ardia plugins remove: that Ardia doesn't take it from the ardia command; remove tool on its own machine"]);
      expect(resolveRemoteHost(storeFile)).toBeNull();
      expect(existsSync(local)).toBe(true);

      switchToLocal = false;
      serveHostCommand(["use", "Live Mac"], storeFile);
      const asked = seenMethods.length;
      const noHosts = path.join(dir, "no-hosts.json");
      const corrupt = path.join(dir, "corrupt.json");
      writeFileSync(corrupt, "{not-json");
      const whileStoreChanges = async (first: string, verb: string, args: Record<string, unknown>): Promise<number> => {
        const realEnv = process.env;
        let reads = 0;
        process.env = new Proxy(realEnv, {
          get: (env, key) => (key !== "ARDIA_REMOTE_HOSTS_PATH" ? env[key as string] : reads++ === 0 ? first : storeFile),
        });
        try {
          return await runPlugins(verb, { data_dir: data, ...args }, switchedIo);
        } finally {
          process.env = realEnv;
        }
      };
      expect(await whileStoreChanges(corrupt, "remove", { name: "tool" })).toBe(2);
      expect(switched.at(-1)).toContain("malformed JSON");
      expect(existsSync(local)).toBe(true);
      const source = path.join(dir, "source");
      mkdirSync(source);
      writeFileSync(path.join(source, "plugin.json"), JSON.stringify({ manifest: 3, id: "tool", name: "Tool", main: "main.js" }));
      expect(await whileStoreChanges(noHosts, "install", { source, force: true })).toBe(0);
      expect(switched.at(-1)).toContain("Turn it on or off in");
      writeFileSync(path.join(dir, "old.json"), JSON.stringify({ manifest: 2, name: "old", title: "Old", main: "index.js" }));
      expect(await whileStoreChanges(noHosts, "install", { source: path.join(dir, "old.json"), force: false })).toBe(1);
      expect(await whileStoreChanges(noHosts, "remove", { name: "tool" })).toBe(0);
      expect(existsSync(local)).toBe(false);
      expect(seenMethods.slice(asked)).toEqual([]);

      expect(seenCiphertexts.length).toBeGreaterThanOrEqual(8);
      expect(seenCiphertexts.join("|")).not.toContain("tabs.list");
      expect(seenCiphertexts.join("|")).not.toContain("Remote Page");
    } finally {
      clearHostOverride();
      if (prevEnv === undefined) delete process.env["ARDIA_REMOTE_HOSTS_PATH"];
      else process.env["ARDIA_REMOTE_HOSTS_PATH"] = prevEnv;
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ignores unsolicited event frames and honors interrupt signals during connect and RPC", async () => {
    const secret = randomBytes(32);
    const hostId = "host-evt01";
    const expectedHash = clientAuthHash(secret, hostId);
    const sessions = new Map<string, { crypto: RemoteCryptoSession }>();

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === `/v1/client/${hostId}` && srv.upgrade(req)) return;
        return new Response("not found", { status: 404 });
      },
      websocket: {
        message(ws, message) {
          const msg = JSON.parse(String(message)) as Record<string, unknown>;
          if (msg["type"] === "join") {
            const tokenHash = createHash("sha256").update(String(msg["clientAuthToken"] ?? ""), "utf8").digest("hex");
            if (tokenHash !== expectedHash) {
              ws.send(JSON.stringify({ type: "error", code: "unauthorized", message: "bad token" }));
              return;
            }
            const sid = String(msg["sessionId"]);
            const cid = String(msg["clientId"]);
            const cNonce = Buffer.from(String(msg["clientNonce"]), "base64url");
            const hNonce = randomBytes(16);
            const keys = deriveSessionKeys(secret, hostId, cid, sid, cNonce, hNonce);
            sessions.set(sid, { crypto: new RemoteCryptoSession(hostId, cid, sid, keys) });
            ws.send(JSON.stringify({ type: "ready", sessionId: sid, hostNonce: hNonce.toString("base64url") }));
            return;
          }
          if (msg["type"] === "frame") {
            const sid = String(msg["sessionId"]);
            const state = sessions.get(sid);
            if (!state) return;
            const plain = state.crypto.open("c2h", Number(msg["seq"]), String(msg["ct"])).toString("utf8");
            const req = JSON.parse(plain) as { id: number; method: string };
            if (req.method === "hang.forever") return;
            const sendPlain = (payload: unknown) => {
              const sealed = state.crypto.seal("h2c", JSON.stringify(payload));
              ws.send(JSON.stringify({ type: "frame", sessionId: sid, dir: "h2c", seq: sealed.seq, ct: sealed.ct }));
            };
            sendPlain({ event: "tab.updated", tab: "tab-noise" });
            sendPlain({ id: 9999, result: "wrong-id" });
            if (req.method === "hello") {
              sendPlain({ id: req.id, result: { app: "Ardia", version: "0.3.0", protocol: 4, minClientProtocol: 4 } });
            } else {
              sendPlain({ id: req.id, result: { ok: true, method: req.method } });
            }
          }
        },
      },
    });

    const dir = mkdtempSync(path.join(os.tmpdir(), "ardia-remote-evt-"));
    const storeFile = path.join(dir, "remote-hosts.json");
    try {
      const uri = formatPairingUri({
        relay: `ws://127.0.0.1:${server.port}`,
        hostId,
        name: "Event Mac",
        key: secret.toString("base64url"),
      });
      const host = addPairedHost(uri, true, storeFile);

      const res = await remoteControlCall(host, "tabs.list", undefined, 5);
      expect(res instanceof Map).toBe(true);
      expect((res as Map<string, unknown>).get("ok")).toBe(true);
      expect((res as Map<string, unknown>).get("method")).toBe("tabs.list");

      let flag = false;
      let wake: (() => void) | undefined;
      const handle = await openRemoteSession(host, 5, {
        interrupted: () => flag,
        subscribe: (fn) => {
          wake = fn;
        },
      });
      const pendingCall = handle.call("hang.forever", undefined, 10);
      flag = true;
      wake?.();
      let caught: unknown;
      try {
        await pendingCall;
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(RemoteCallError);
      expect((caught as RemoteCallError).kind).toBe("interrupted");
      handle.close();

      let preErr: unknown;
      try {
        await openRemoteSession(host, 5, { interrupted: () => true });
      } catch (err) {
        preErr = err;
      }
      expect(preErr).toBeInstanceOf(RemoteCallError);
      expect((preErr as RemoteCallError).kind).toBe("interrupted");
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails closed on corrupt host store and rejects plugins install on remote hosts", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "ardia-remote-failclosed-"));
    const corruptFile = path.join(dir, "corrupt.json");
    const validFile = path.join(dir, "valid.json");
    const prevEnv = process.env["ARDIA_REMOTE_HOSTS_PATH"];
    try {
      writeFileSync(corruptFile, "{not-json", "utf8");
      expect(() => loadHostStore(corruptFile)).toThrow("malformed JSON");
      expect(() => resolveRemoteHost(corruptFile)).toThrow("malformed JSON");
      const absentDefaultFile = path.join(dir, "absent-default.json");
      writeFileSync(absentDefaultFile, JSON.stringify({ defaultHost: "host-absent", hosts: [] }), "utf8");
      expect(() => resolveRemoteHost(absentDefaultFile)).toThrow("not found");
      setHostOverride("local");
      expect(resolveRemoteHost(corruptFile)).toBeNull();
      expect(resolveRemoteHost(absentDefaultFile)).toBeNull();
      clearHostOverride();

      const uri = formatPairingUri({
        relay: "ws://127.0.0.1:1",
        hostId: "host-inst1",
        name: "Remote Box",
        key: randomBytes(32).toString("base64url"),
      });
      addPairedHost(uri, true, validFile);
      process.env["ARDIA_REMOTE_HOSTS_PATH"] = validFile;
      setHostOverride("Remote Box");
      const complaints: string[] = [];
      const io = new Io(false, ["plugins", "install"]);
      io.say = () => undefined;
      io.complain = (msg: string) => {
        complaints.push(msg);
      };
      const exit = await runPlugins("install", { source: path.join(dir, "nonexistent") }, io);
      expect(exit).toBe(1);
      expect(complaints.join("\n")).toContain("cannot target a remote host");

      const listComplaints: string[] = [];
      const listOut: string[] = [];
      const listIo = new Io(false, ["plugins", "list"]);
      listIo.say = (msg: string) => {
        listOut.push(msg);
      };
      listIo.complain = (msg: string) => {
        listComplaints.push(msg);
      };
      const listExit = await runPlugins("list", { json: true }, listIo);
      expect(listExit).not.toBe(0);
      expect(listOut).toEqual([]);

      expect(localOnlyCommandError("browse", validFile)).toContain("does not support remote host Remote Box");
      expect(localOnlyCommandError("hooks", validFile)).toContain("does not support remote host Remote Box");
      expect(localOnlyCommandError("on", validFile)).toContain("does not support remote host Remote Box");
      expect(localOnlyCommandError("mcp", validFile)).toContain("does not support remote host Remote Box");
      setHostOverride("no-such-host");
      expect(() => localOnlyCommandError("browse", validFile)).toThrow("unknown remote host");
      setHostOverride("local");
      expect(localOnlyCommandError("browse", validFile)).toBeNull();
    } finally {
      clearHostOverride();
      if (prevEnv === undefined) delete process.env["ARDIA_REMOTE_HOSTS_PATH"];
      else process.env["ARDIA_REMOTE_HOSTS_PATH"] = prevEnv;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
