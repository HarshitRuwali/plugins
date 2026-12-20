import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { Usage } from "../src/browse/daemon-errors.ts";
import { answerDeadline } from "../src/browse/deadline.ts";
import { bareUnit, CLIENT_RULES, commandLimit, queueWait } from "../src/browse/limits.ts";
import { flagSeconds, parseTimeout } from "../src/browse/script/timeout.ts";
import { replArgv } from "../src/mcp/tools.ts";
import { PROGRAM, scratch } from "./m3/daemon-helpers.ts";

test("a bare --timeout on script, repl, eval and cdp is seconds, as ardia --help's --timeout S says", () => {
  expect(parseTimeout("60")).toBe(60);
  expect(parseTimeout("2")).toBe(2);
  expect(parseTimeout("1.5")).toBe(1.5);
  expect(parseTimeout("600")).toBe(600);
  expect(parseTimeout("90s")).toBe(90);
  expect(parseTimeout("3m")).toBe(180);
  expect(parseTimeout("1500ms")).toBe(1.5);
  expect(parseTimeout(undefined)).toBe(90);
});

test("a bare number above 600 is refused with the milliseconds spelling, never read as another time", () => {
  expect(() => parseTimeout("1500")).toThrow("--timeout 1500: a number without a unit is seconds, up to 600. Add a unit: 1500ms for milliseconds, or 30s, 2m");
  expect(() => parseTimeout("90000", "--duration")).toThrow("--duration 90000: a number without a unit is seconds");
  expect(() => parseTimeout("0")).toThrow(Usage);
  expect(() => parseTimeout("11m")).toThrow("--timeout takes a time above 0 and up to 10m, not 11m");
  expect(() => parseTimeout("soon")).toThrow("--timeout takes 30s, 2m, 500ms or a number of seconds, not soon");
});

test("tool, flow run and record read a bare --timeout and --idle as seconds too", () => {
  expect(flagSeconds("--timeout", "60")).toBe(60);
  expect(flagSeconds("--idle", "20")).toBe(20);
  expect(flagSeconds("--timeout", "20000ms")).toBe(20);
  expect(flagSeconds("--timeout", "90m")).toBe(5400);
  expect(() => flagSeconds("--idle", "20000")).toThrow("--idle 20000: a number without a unit is seconds, up to 600. Add a unit: 20000ms");
  expect(() => flagSeconds("--timeout", "0")).toThrow("--timeout takes 30s, 2m, 500ms or a number of seconds, not 0");
});

test("the client and daemon deadlines read each command's bare --timeout in that command's unit", () => {
  expect(commandLimit("script", ["--timeout", "60"], 25, CLIENT_RULES)).toBe(90);
  expect(commandLimit("script", ["--timeout=300"], 25)).toBe(330);
  expect(queueWait("script", ["--timeout", "60"])).toBe(60);
  expect(commandLimit("eval", ["x", "--timeout", "300"], 25)).toBe(330);
  expect(commandLimit("read-urls", ["https://a.test", "--timeout", "60"], 25, CLIENT_RULES)).toBe(120);
  expect(commandLimit("record", ["--timeout", "500"], 25)).toBe(600);
  expect(commandLimit("wait", ["--fn", "x", "--timeout", "200000"], 25)).toBe(230);
  expect(commandLimit("read", ["--timeout", "500000"], 25)).toBe(600);
});

test("the js and evaluate aliases get eval's bare-seconds deadline on the client and in the daemon", () => {
  const expression = "new Promise(() => {})";
  const evalClient = answerDeadline(["eval", "--timeout", "600", expression], 25000n);
  expect(evalClient).toBe(300 + 630 + 30);
  for (const alias of ["js", "evaluate"]) {
    expect(bareUnit(alias)).toBe("s");
    expect(commandLimit(alias, ["--timeout", "600", expression], 25)).toBe(630);
    expect(commandLimit(alias, ["--timeout", "600", expression], 25, CLIENT_RULES)).toBe(630);
    expect(answerDeadline([alias, "--timeout", "600", expression], 25000n)).toBe(evalClient);
    expect(queueWait(alias, ["--timeout", "600", expression], 30, true)).toBe(600);
  }
});

test("the MCP repl tool's timeoutMs reaches script as milliseconds", () => {
  const argv = replArgv({ code: "1", timeoutMs: 90000, reset: false, full: false }, true);
  expect(argv).toEqual(["script", "--repl", "--timeout", "90000ms", "-"]);
  expect(parseTimeout(argv[argv.indexOf("--timeout") + 1])).toBe(90);
});

test("ardia browse script refuses --timeout 1500 before anything runs and names the ms spelling", () => {
  const t = scratch();
  try {
    const result = spawnSync(PROGRAM, ["browse", "--session", "units", "script", "--timeout", "1500", "-e", "return 1"], {
      cwd: t.root,
      env: { PATH: process.env.PATH, HOME: t.root, ARDIA_DATA_DIR: t.data, ARDIA_CLI_HOME: path.join(t.root, "cli"), ARDIA_TELEMETRY: "off" },
      timeout: 20000,
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain("--timeout 1500: a number without a unit is seconds, up to 600. Add a unit: 1500ms");
  } finally {
    spawnSync(PROGRAM, ["browse", "--session", "units", "close"], { env: { PATH: process.env.PATH, HOME: t.root, ARDIA_DATA_DIR: t.data, ARDIA_TELEMETRY: "off" }, timeout: 10000 });
    t.done();
  }
}, 30000);
