import { describe, expect, test } from "bun:test";
import { daemonEnvironment } from "../src/browse/daemon/spawn.ts";
import { Found, Usage } from "../src/browse/args.ts";
import { checkEnvEndpoint, type Endpoint, endpointChoice, endpointKey, sessionKey, sessionOwner, wsKey } from "../src/browse/request.ts";
import type { JsonObject, Value } from "../src/json.ts";
import { LINUX } from "../src/paths.ts";
import { gpuiDataDir } from "../src/socket-folder.ts";

const ROOT = "/tmp/ardia-root";
const WS = "ws://127.0.0.1:9333/devtools/browser/abc?token=T0KENT0KENT0KEN";
const CDP = "ws://127.0.0.1:1/devtools/browser/q?token=T0KENT0KENT0KEN";
const NO_FLAGS: Endpoint = { ws: undefined, port: undefined, dataDir: undefined };

function reachedKey(endpoint: Endpoint, environment: NodeJS.ProcessEnv): string {
  const config: JsonObject = new Map<string, Value>([["ws", endpoint.ws ?? null], ["port", endpoint.port ?? null]]);
  const { config: folded, env } = daemonEnvironment(config, environment);
  const ws = folded.get("ws");
  if (typeof ws === "string") return wsKey(ws);
  const port = folded.get("port");
  if (typeof port === "bigint") return `port:${port}`;
  if (env["ARDIA_PORT"] !== undefined) return `port:${env["ARDIA_PORT"]}`;
  return LINUX ? `token:${ROOT}\0data:${gpuiDataDir(environment)}` : `token:${ROOT}`;
}

describe("endpointKey follows the endpoint the daemon reaches", () => {
  const cases: [string, Endpoint, NodeJS.ProcessEnv][] = [
    ["no endpoint", NO_FLAGS, {}],
    ["ARDIA_PORT", NO_FLAGS, { ARDIA_PORT: "9222" }],
    ["ARDIA_PORT read as Python reads an int", NO_FLAGS, { ARDIA_PORT: " +9_222 " }],
    ["ARDIA_PORT over ARDIA_CDP_URL", NO_FLAGS, { ARDIA_PORT: "9222", ARDIA_CDP_URL: CDP }],
    ["ARDIA_WS", NO_FLAGS, { ARDIA_WS: WS }],
    ["ARDIA_WS over ARDIA_PORT", NO_FLAGS, { ARDIA_WS: WS, ARDIA_PORT: "9222" }],
    ["ARDIA_CDP_URL", NO_FLAGS, { ARDIA_CDP_URL: CDP }],
    ["an invalid ARDIA_PORT", NO_FLAGS, { ARDIA_PORT: "nine", ARDIA_CDP_URL: CDP }],
    ["--port over ARDIA_PORT", { ...NO_FLAGS, port: 9333n }, { ARDIA_PORT: "9222", ARDIA_WS: WS }],
    ["--ws over ARDIA_PORT", { ...NO_FLAGS, ws: WS }, { ARDIA_PORT: "9222" }],
  ];
  for (const [name, endpoint, environment] of cases) {
    test(name, () => {
      expect(endpointKey(endpoint, ROOT, environment)).toBe(reachedKey(endpoint, environment));
    });
  }

  test("an ARDIA_PORT session doesn't share the native session's daemon", () => {
    const native = endpointKey(NO_FLAGS, ROOT, {});
    expect(endpointKey(NO_FLAGS, ROOT, { ARDIA_PORT: "9222" })).not.toBe(native);
    expect(endpointKey(NO_FLAGS, ROOT, { ARDIA_PORT: "nine" })).not.toBe(native);
    expect(endpointKey(NO_FLAGS, ROOT, { ARDIA_WS: WS })).not.toBe(native);
  });

  test("ARDIA_PORT and --port with the same port share a daemon", () => {
    expect(endpointKey(NO_FLAGS, ROOT, { ARDIA_PORT: "9222" })).toBe(endpointKey({ ...NO_FLAGS, port: 9222n }, ROOT, {}));
  });
});

describe("an ARDIA_PORT the daemon would refuse is refused before a session is claimed", () => {
  test("one that isn't a number", () => {
    expect(() => checkEnvEndpoint({ ARDIA_PORT: "nine" })).toThrow(new Usage("ARDIA_PORT must be a port number, not 'nine'"));
  });

  test("one out of range", () => {
    expect(() => checkEnvEndpoint({ ARDIA_PORT: "70000" })).toThrow(new Usage("ARDIA_PORT must be between 1 and 65535, not 70000"));
    expect(() => checkEnvEndpoint({ ARDIA_PORT: "0" })).toThrow(new Usage("ARDIA_PORT must be between 1 and 65535, not 0"));
  });

  test("a usable one, or one ARDIA_WS overrides", () => {
    for (const environment of [{}, { ARDIA_PORT: "9222" }, { ARDIA_PORT: "65535" }, { ARDIA_WS: WS, ARDIA_PORT: "nine" }, { ARDIA_CDP_URL: CDP }]) {
      expect(() => checkEnvEndpoint(environment)).not.toThrow();
    }
  });
});

describe("an empty --ws reads as no --ws", () => {
  test("the session key and the daemon reach the same ARDIA_PORT", () => {
    const saved = { port: process.env["ARDIA_PORT"], cdp: process.env["AGENT_BROWSER_CDP"] };
    process.env["ARDIA_PORT"] = "9222";
    delete process.env["AGENT_BROWSER_CDP"];
    try {
      const found = new Found();
      found.values.set("ws", "");
      const endpoint = endpointChoice(found);
      expect(endpoint.ws).toBeUndefined();
      expect(endpointKey(endpoint, ROOT, process.env)).toBe(reachedKey(endpoint, process.env));
      expect(endpointKey(endpoint, ROOT, process.env)).toBe("port:9222");
    } finally {
      if (saved.port === undefined) delete process.env["ARDIA_PORT"];
      else process.env["ARDIA_PORT"] = saved.port;
      if (saved.cdp !== undefined) process.env["AGENT_BROWSER_CDP"] = saved.cdp;
    }
  });
});

function withProcessEnv<T>(vars: Record<string, string | undefined>, run: () => T): T {
  const saved = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]));
  for (const [name, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return run();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

describe("on Linux the default data root's key follows the app data folder the daemon reads", () => {
  const home = "/home/someone";

  test("shells with different XDG_DATA_HOME values get different daemons", () => {
    const first = endpointKey(NO_FLAGS, ROOT, { HOME: home, XDG_DATA_HOME: "/data/a" }, true);
    const second = endpointKey(NO_FLAGS, ROOT, { HOME: home, XDG_DATA_HOME: "/data/b" }, true);
    expect(first).toBe(`token:${ROOT}\0data:/data/a/ardia-gpui`);
    expect(second).toBe(`token:${ROOT}\0data:/data/b/ardia-gpui`);
  });

  test("the key names the folder, not how the shell spelled it", () => {
    const unset = endpointKey(NO_FLAGS, ROOT, { HOME: home }, true);
    expect(unset).toBe(`token:${ROOT}\0data:${home}/.local/share/ardia-gpui`);
    expect(endpointKey(NO_FLAGS, ROOT, { HOME: home, XDG_DATA_HOME: "" }, true)).toBe(unset);
    expect(endpointKey(NO_FLAGS, ROOT, { HOME: home, XDG_DATA_HOME: `${home}/.local/share` }, true)).toBe(unset);
    expect(endpointKey(NO_FLAGS, ROOT, { HOME: home, XDG_DATA_HOME: `${home}/.local/share/` }, true)).toBe(unset);
  });

  test("a named data dir doesn't read the app data folder, so XDG_DATA_HOME leaves its key alone", () => {
    for (const named of [{ endpoint: { ...NO_FLAGS, dataDir: ROOT }, environment: {} }, { endpoint: NO_FLAGS, environment: { ARDIA_DATA_DIR: ROOT } }]) {
      const a = endpointKey(named.endpoint, ROOT, { ...named.environment, HOME: home, XDG_DATA_HOME: "/data/a" }, true);
      const b = endpointKey(named.endpoint, ROOT, { ...named.environment, HOME: home, XDG_DATA_HOME: "/data/b" }, true);
      expect(a).toBe(`token:${ROOT}`);
      expect(b).toBe(a);
    }
  });

  test("naming the default data root keeps its own key, apart from the unnamed one", () => {
    const configHome = "/home/someone/.config";
    withProcessEnv({ ARDIA_CONFIG_HOME: undefined, XDG_CONFIG_HOME: configHome }, () => {
      const installed = `${configHome}/ardia`;
      const named = endpointKey(NO_FLAGS, installed, { ARDIA_DATA_DIR: installed, HOME: home, XDG_DATA_HOME: "/data/a" }, true);
      const unnamed = endpointKey(NO_FLAGS, installed, { HOME: home, XDG_DATA_HOME: "/data/a" }, true);
      expect(named).toBe(`token-named:${installed}`);
      expect(unnamed).not.toBe(named);
    });
  });

  test("a port or a WebSocket endpoint doesn't depend on the app data folder", () => {
    for (const environment of [{ ARDIA_PORT: "9222" }, { ARDIA_WS: WS }]) {
      const a = endpointKey(NO_FLAGS, ROOT, { ...environment, HOME: home, XDG_DATA_HOME: "/data/a" }, true);
      expect(endpointKey(NO_FLAGS, ROOT, { ...environment, HOME: home, XDG_DATA_HOME: "/data/b" }, true)).toBe(a);
    }
    expect(endpointKey({ ...NO_FLAGS, port: 9222n }, ROOT, { HOME: home, XDG_DATA_HOME: "/data/a" }, true)).toBe("port:9222");
  });

  test("on macOS the data root alone names the endpoint", () => {
    expect(endpointKey(NO_FLAGS, ROOT, { HOME: home, XDG_DATA_HOME: "/data/a" }, false)).toBe(`token:${ROOT}`);
    expect(endpointKey(NO_FLAGS, ROOT, { HOME: home, XDG_DATA_HOME: "/data/b" }, false)).toBe(`token:${ROOT}`);
  });

  test("different app data folders give different session files, under the owner earlier releases recorded tabs for", () => {
    const a = endpointKey(NO_FLAGS, ROOT, { HOME: home, XDG_DATA_HOME: "/data/a" }, true);
    const b = endpointKey(NO_FLAGS, ROOT, { HOME: home, XDG_DATA_HOME: "/data/b" }, true);
    expect(sessionKey("", a, "s")).not.toBe(sessionKey("", b, "s"));
    expect(sessionOwner("", a, "s")).toBe(sessionOwner("", `token:${ROOT}`, "s"));
    expect(sessionOwner("", b, "s")).toBe(sessionOwner("", `token:${ROOT}`, "s"));
  });
});
