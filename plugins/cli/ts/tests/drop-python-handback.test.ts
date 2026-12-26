import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import "./libc-loaded.ts";
import { runFeedback } from "../src/feedback.ts";
import { dumpsXml } from "../src/plist.ts";
import { manifestProblems } from "../src/plugin-rules.ts";
import { choices, describe as describeSchema, validate } from "../src/schema-check.ts";
import { TELEMETRY_ERROR_CODES } from "../src/telemetry-schema.ts";
import { CliError } from "../src/util/exceptions.ts";
import { loadJson } from "../src/util/json-decode.ts";
import { PatternError, searchPattern, translatePattern } from "../src/util/regex.ts";
import { iterate, scalarText } from "../src/util/values.ts";
import { PlistError } from "../src/plist.ts";
import type { JsonObject, Value } from "../src/json.ts";

const TS = path.resolve(import.meta.dir, "..");
const SRC = path.join(TS, "src");
const PROGRAM = process.env.ARDIA_TS_CLI ?? path.join(TS, "dist", "ardia-ts");
const INSTALL = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";

const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-101-")));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
let counter = 0;

function makeBox(): { root: string; home: string; cliHome: string; data: string } {
  counter += 1;
  const root = path.join(scratch, `b${counter}`);
  const home = path.join(root, "home");
  const cliHome = path.join(root, "cli");
  const data = path.join(root, "data");
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(cliHome, { recursive: true, mode: 0o700 });
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  return { root, home, cliHome, data };
}

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTs(full));
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

function runBuilt(argv: string[], box: { home: string; cliHome: string; data: string }, extraEnv: Record<string, string> = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(PROGRAM, argv, {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: "/usr/bin:/bin",
        HOME: box.home,
        ARDIA_CLI_HOME: box.cliHome,
        ARDIA_DATA_DIR: box.data,
        ARDIA_TELEMETRY_URL: "http://127.0.0.1:1/otel",
        ...extraEnv,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => (stdout += chunk));
    child.stderr?.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("exit", (status) => resolve({ status, stdout, stderr }));
  });
}

function lastTelemetryEvent(dataDir: string): Record<string, unknown> | undefined {
  const localDir = path.join(dataDir, "Telemetry", "local");
  if (!fs.existsSync(localDir)) return undefined;
  const files = fs.readdirSync(localDir).filter((name) => name.endsWith(".jsonl")).sort();
  const lastFile = files.at(-1);
  if (lastFile === undefined) return undefined;
  const lines = fs.readFileSync(path.join(localDir, lastFile), "utf8").split("\n").filter(Boolean);
  const lastLine = lines.at(-1);
  return lastLine === undefined ? undefined : (JSON.parse(lastLine) as Record<string, unknown>);
}

function expectCliError(fn: () => unknown, pattern: RegExp, errorCode: string, exitCode = 1): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CliError);
  const err = caught as CliError;
  expect(err.message).toMatch(pattern);
  expect(err.exitCode).toBe(exitCode);
  expect(err.errorCode).toBe(errorCode);
  expect(TELEMETRY_ERROR_CODES.has(err.errorCode)).toBe(true);
}

async function withMockControl(dataDir: string, answerFor: (method: string) => unknown, run: () => Promise<void> | void): Promise<void> {
  const sockPath = path.join(dataDir, "ArdiaControl.sock");
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
        const req = JSON.parse(buffer.slice(0, at)) as { id: number; method: string };
        buffer = buffer.slice(at + 1);
        const result = req.method === "hello" ? { app: "Ardia", version: "0.5.0", protocol: 3 } : answerFor(req.method);
        socket.write(`${JSON.stringify({ id: req.id, result })}\n`);
      }
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(sockPath, resolve));
  fs.chmodSync(sockPath, 0o600);
  try {
    await run();
  } finally {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("Python hand-back removal", () => {
  test("no Python hand-back identifiers or strings remain in src/", () => {
    const forbidden = [
      /\bNeedsPython\b/,
      /\bnotInThisBuild\b/,
      /\bHAND_BACK\b/,
      /\bbundledPython\b/,
      /\bhandBackReason\b/,
      /\bservesNatively\b/,
      /\bSERVING_SIDES\b/,
      /served\.txt/,
      /this command still runs on Python/,
      /--out runs on Python/,
      /python:\s*string\s*\|\s*null/,
      /kind:\s*"python"/,
    ];
    const hits: string[] = [];
    for (const file of walkTs(SRC)) {
      const content = fs.readFileSync(file, "utf8");
      for (const pattern of forbidden) {
        if (pattern.test(content)) hits.push(`${path.relative(TS, file)} matches ${pattern}`);
      }
    }
    expect(hits).toEqual([]);
    expect(fs.existsSync(path.join(SRC, "routed.ts"))).toBe(false);
    expect(fs.existsSync(path.join(TS, "assets", "served.txt"))).toBe(false);
  });

  test("util/regex throws PatternError with invalid_value instead of handing back", () => {
    expect(() => translatePattern("(?P<x>a)", true)).toThrow(PatternError);
    expectCliError(() => translatePattern("(?P<x>a)", true), /unsupported syntax.*group extension/i, "invalid_value");
    expectCliError(() => translatePattern("\\1", true), /unsupported syntax.*back reference/i, "invalid_value");
    expectCliError(() => searchPattern("[a-z", true, "a"), /unsupported syntax.*unterminated class/i, "invalid_value");
    expectCliError(() => searchPattern("(abc", true, "abc"), /valid regular expression/i, "invalid_value");
  });

  test("util/values throws CliError on uniterable values and formats non-scalars via scalarText", () => {
    expectCliError(() => iterate(42n), /expected a list, string, or object, got int/i, "invalid_value");
    expect(scalarText([1n, "a"])).toBe("[1, 'a']");
    expect(scalarText(new Map<string, Value>([["k", 2n]]))).toBe("{'k': 2}");
  });

  test("schema-check throws CliError with invalid_value on malformed schemas", () => {
    expectCliError(() => choices([]), /schema enum has no allowed values/i, "invalid_value");
    expectCliError(() => describeSchema(loadJson('{"type": [1]}')), /schema type entry must be a string/i, "invalid_value");
    expectCliError(() => describeSchema(loadJson('{"type": "array", "prefixItems": "nope"}')), /schema prefixItems must be a list/i, "invalid_value");
    expectCliError(() => validate([], loadJson('{"type": "array", "minItems": true}')), /schema item count must be a whole number/i, "invalid_value");
  });

  test("plugin-rules throws CliError on malformed schema sections and unhashable names", () => {
    const box = makeBox();
    const schemaDir = path.join(box.data, "config-schema");
    fs.mkdirSync(schemaDir, { recursive: true });
    fs.writeFileSync(path.join(schemaDir, "config.schema.json"), JSON.stringify({ properties: "not-an-object" }));
    expectCliError(
      () => manifestProblems({ data_dir: box.data }, loadJson('{"manifest": 1, "name": "demo"}') as JsonObject),
      /plugin schema section must be a JSON object/i,
      "invalid_value",
    );
    fs.unlinkSync(path.join(schemaDir, "config.schema.json"));
    fs.writeFileSync(
      path.join(schemaDir, "plugin.schema.json"),
      JSON.stringify({ type: "object", "x-ardia-rules": { approvedSettings: "not-a-list" } }),
    );
    expectCliError(
      () => manifestProblems({ data_dir: box.data }, loadJson('{"manifest": 1, "name": "demo"}') as JsonObject),
      /plugin schema rules entry must be a list/i,
      "invalid_value",
    );
    fs.writeFileSync(
      path.join(schemaDir, "plugin.schema.json"),
      JSON.stringify({ type: "object" }),
    );
    expectCliError(
      () =>
        manifestProblems(
          { data_dir: box.data },
          loadJson('{"manifest": 1, "name": "demo", "tools": [{"name": ["bad"]}]}') as JsonObject,
        ),
      /manifest entry name must be a string/i,
      "invalid_value",
    );
  });

  test("plist dumpsXml throws PlistError on control characters or unsupported values", () => {
    expect(() => dumpsXml(new Map([["Label", "bad\x07value"]]))).toThrow(PlistError);
    expectCliError(() => dumpsXml(new Map([["Label", "bad\x07value"]])), /control characters/i, "invalid_value");
    expectCliError(() => dumpsXml(new Map([["Bad", null]])), /unsupported value in plist/i, "invalid_value");
  });

  test("feedback refuses ARDIA_FEEDBACK_URL containing line breaks or tabs with invalid_value", async () => {
    const box = makeBox();
    const prevUrl = process.env.ARDIA_FEEDBACK_URL;
    const prevHome = process.env.ARDIA_CLI_HOME;
    process.env.ARDIA_FEEDBACK_URL = "http://127.0.0.1:9999/api\n";
    process.env.ARDIA_CLI_HOME = box.cliHome;
    try {
      const said = await runFeedback({ text: ["it broke"], title: "bad url", kind: "bug", attach: [], about: undefined, dataDir: box.data });
      expect(said.status).toBe(1);
      expect(said.errorCode).toBe("invalid_value");
      expect(said.out[0]).toContain("ARDIA_FEEDBACK_URL can't contain line breaks or tabs");
      expect(said.out[0]).not.toContain("Python");
    } finally {
      if (prevUrl === undefined) delete process.env.ARDIA_FEEDBACK_URL;
      else process.env.ARDIA_FEEDBACK_URL = prevUrl;
      if (prevHome === undefined) delete process.env.ARDIA_CLI_HOME;
      else process.env.ARDIA_CLI_HOME = prevHome;
    }
  });
});

describe("built binary error paths", () => {
  test("feedback with newline in ARDIA_FEEDBACK_URL exits 1 with invalid_value telemetry", async () => {
    const box = makeBox();
    fs.writeFileSync(path.join(box.data, "telemetry.json"), JSON.stringify({ sharing: true, installId: INSTALL }), { mode: 0o600 });
    const res = await runBuilt(["feedback", "--title", "test", "body"], box, { ARDIA_FEEDBACK_URL: "http://127.0.0.1:1/api\n" });
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("ARDIA_FEEDBACK_URL can't contain line breaks or tabs");
    expect(res.stderr).not.toContain("Python");
    const event = lastTelemetryEvent(box.data);
    expect((event?.["properties"] as Record<string, unknown>)?.["error_code"]).toBe("invalid_value");
  });

  test("plugins remove on a regular file exits 1 with file_error", async () => {
    const box = makeBox();
    const pluginsDir = path.join(box.data, "config", "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    fs.writeFileSync(path.join(pluginsDir, "demo"), "not a folder");
    const res = await runBuilt(["plugins", "remove", "demo"], box);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("isn't a folder; remove it manually");
    expect(res.stderr).not.toContain("Python");
    const event = lastTelemetryEvent(box.data);
    expect((event?.["properties"] as Record<string, unknown>)?.["error_code"]).toBe("file_error");
  });

  test("plugins list on malformed Ardia reply exits 1 with invalid_value", async () => {
    const box = makeBox();
    await withMockControl(box.data, () => [{ version: "1.0.0" }], async () => {
      const res = await runBuilt(["plugins", "list"], box);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("Ardia returned a plugin entry without a name");
      expect(res.stderr).not.toContain("Python");
      const event = lastTelemetryEvent(box.data);
      expect((event?.["properties"] as Record<string, unknown>)?.["error_code"]).toBe("invalid_value");
    });
  });

  test("methods on malformed Ardia reply exits 1 with invalid_value", async () => {
    const box = makeBox();
    await withMockControl(box.data, () => ({ windows: { name: 123 } }), async () => {
      const res = await runBuilt(["methods"], box);
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("Ardia returned a method entry without a string name");
      expect(res.stderr).not.toContain("Python");
      const event = lastTelemetryEvent(box.data);
      expect((event?.["properties"] as Record<string, unknown>)?.["error_code"]).toBe("invalid_value");
    });
  });

  test("tabs on group entry missing profile exits 1 with invalid_value", async () => {
    const box = makeBox();
    await withMockControl(
      box.data,
      () => ({ windows: [{ id: 1, spaces: [{ profile: "p1", tabs: [{ type: "group", id: "g1", label: "Work", window: 1 }] }] }] }),
      async () => {
        const res = await runBuilt(["tabs"], box);
        expect(res.status).toBe(1);
        expect(res.stderr).toContain("missing a required field");
        expect(res.stderr).not.toContain("Python");
        const event = lastTelemetryEvent(box.data);
        expect((event?.["properties"] as Record<string, unknown>)?.["error_code"]).toBe("invalid_value");
      },
    );
  });

  test("config check on schema with unsupported regex exits 1 with invalid_value", async () => {
    const box = makeBox();
    const configDir = path.join(box.data, "config");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ settings: { label: "hello" } }));
    fs.writeFileSync(
      path.join(configDir, "config.schema.json"),
      JSON.stringify({
        type: "object",
        properties: { settings: { type: "object", properties: { label: { type: "string", pattern: "(?P<x>a)" } } } },
      }),
    );
    const res = await runBuilt(["config", "check"], box);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("ardia config check: schema pattern uses unsupported syntax");
    expect(res.stderr).not.toContain("Python");
    const event = lastTelemetryEvent(box.data);
    expect((event?.["properties"] as Record<string, unknown>)?.["error_code"]).toBe("invalid_value");
  });

  test("tabs with overflowing --pid exits 2 with usage_error instead of handing back", async () => {
    const box = makeBox();
    const res = await runBuilt(["tabs", "--pid", "18446744073709551616"], box);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("unsupported argument syntax");
    expect(res.stderr).not.toContain("Python");
    const event = lastTelemetryEvent(box.data);
    expect((event?.["properties"] as Record<string, unknown>)?.["error_code"]).toBe("usage_error");
  });

  test("browse with unsupported locale exits 1 with invalid_value instead of handing back", async () => {
    const box = makeBox();
    const res = await runBuilt(["browse", "--json", "get", "title"], box, { LC_ALL: "../bad" });
    expect(res.status).toBe(1);
    const body = JSON.parse(res.stdout) as Record<string, unknown>;
    expect(body["success"]).toBe(false);
    expect(body["code"]).toBe("invalid_value");
    expect(String(body["error"])).toContain("UTF-8 locale");
    expect(String(body["error"])).not.toContain("Python");
  });
});
