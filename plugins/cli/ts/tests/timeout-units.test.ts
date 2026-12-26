import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Usage } from "../src/browse/daemon-errors.ts";
import { answerDeadline } from "../src/browse/deadline.ts";
import { bareUnit, CLIENT_RULES, commandLimit, queueWait } from "../src/browse/limits.ts";
import { begin, bareTimeNote } from "../src/browse/metrics.ts";
import { flagSeconds, parseTimeout } from "../src/browse/script/timeout.ts";
import { replArgv } from "../src/mcp/tools.ts";
import { scratch, TS_DIR } from "./m3/daemon-helpers.ts";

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

test("a bare number above 600 is milliseconds, as in 0.11.0", () => {
  expect(parseTimeout("601")).toBeCloseTo(0.601, 9);
  expect(parseTimeout("1500")).toBe(1.5);
  expect(parseTimeout("60000")).toBe(60);
  expect(parseTimeout("600000")).toBe(600);
  expect(parseTimeout("500", "--duration", "ms")).toBe(0.5);
  expect(parseTimeout("5s", "--duration", "ms")).toBe(5);
  expect(() => parseTimeout("600001")).toThrow("--timeout takes a time above 0 and up to 10m, not 600001");
  expect(() => parseTimeout("0")).toThrow(Usage);
  expect(() => parseTimeout("11m")).toThrow("--timeout takes a time above 0 and up to 10m, not 11m");
  expect(() => parseTimeout("soon")).toThrow("--timeout takes 30s, 2m, 500ms or a number of seconds, not soon");
});

test("tool and flow run read a bare --timeout the same way, and record keeps milliseconds for every number", () => {
  expect(flagSeconds("--timeout", "60")).toBe(60);
  expect(flagSeconds("--timeout", "600")).toBe(600);
  expect(flagSeconds("--timeout", "601")).toBeCloseTo(0.601, 9);
  expect(flagSeconds("--idle", "20", { bare: "ms" })).toBe(0.02);
  expect(flagSeconds("--idle", "20000", { bare: "ms" })).toBe(20);
  expect(flagSeconds("--idle", "20s", { bare: "ms" })).toBe(20);
  expect(flagSeconds("--timeout", "600000")).toBe(600);
  expect(flagSeconds("--timeout", "20000ms")).toBe(20);
  expect(flagSeconds("--timeout", "90m")).toBe(5400);
  expect(() => flagSeconds("--timeout", "0")).toThrow("--timeout takes 30s, 2m, 500ms or a number of seconds, not 0");
  expect(flagSeconds("--timeout", "0", { zero: true })).toBe(0);
});

test("the note says once how every bare number was read", () => {
  const noted = (...values: string[]) =>
    begin({ argv: ["record"] }, (metrics) => {
      for (const value of values) flagSeconds("--timeout", value);
      return bareTimeNote(metrics.bareTimes);
    });
  expect(noted("60000")).toBe("read as 60000ms; write 60s\n");
  expect(noted("60000", "60000")).toBe("read as 60000ms; write 60s\n");
  expect(noted("1500", "20000")).toBe("read as 1500ms, 20000ms; write 1500ms, 20s\n");
  expect(noted("60")).toBe("read as 60s; write 60s or 60ms\n");
  expect(noted("1.5", "600")).toBe("read as 1.5s, 600s; write 1.5s or 1.5ms, 600s or 600ms\n");
  expect(noted("60s", "1500ms", "2m")).toBe("");
});

test("the client and daemon deadlines read each command's bare --timeout in that command's unit", () => {
  expect(commandLimit("script", ["--timeout", "60"], 25, CLIENT_RULES)).toBe(90);
  expect(commandLimit("script", ["--timeout=300"], 25)).toBe(330);
  expect(queueWait("script", ["--timeout", "60"])).toBe(60);
  expect(commandLimit("eval", ["x", "--timeout", "300"], 25)).toBe(330);
  expect(commandLimit("read-urls", ["https://a.test", "--timeout", "60"], 25, CLIENT_RULES)).toBe(120);
  expect(commandLimit("read-urls", ["https://a.test", "--timeout", "60000"], 25, CLIENT_RULES)).toBe(120);
  expect(commandLimit("record", ["--timeout", "500"], 25)).toBe(600);
  expect(commandLimit("record", ["--timeout", "599000"], 25)).toBe(629);
  expect(commandLimit("wait", ["5m"], 25)).toBe(330);
  expect(commandLimit("wait", ["--text", "5m"], 25)).toBe(120);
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

const TIMED = ["script", "eval", "js", "evaluate", "cdp", "tool", "flow", "record", "read-urls", "read", "wait", "batch", "get"];
const GIVEN = ["1", "60", "600", "600.5", "601", "1500", "60000", "300000", "600000", "1500ms", "300s", "600s", "10m"];

test("the client waits longer than the daemon allows, for every command and every way to write the time", () => {
  for (const name of TIMED) {
    for (const given of GIVEN) {
      const argv = [name, "--timeout", given, "x"];
      const daemon = queueWait(name, argv.slice(1)) + commandLimit(name, argv.slice(1), 25);
      expect(answerDeadline(argv, 25000n) as number, argv.join(" ")).toBeGreaterThan(daemon);
    }
  }
});

test("the C launcher waits exactly as long as the TypeScript client", () => {
  const t = scratch();
  try {
    const native = path.join(TS_DIR, "native", "thin");
    const main = path.join(t.root, "deadline.c");
    fs.writeFileSync(
      main,
      `#include "thin_internal.h"
int main(int argc, char **argv) {
  int64_t ms = 0;
  if (!compute_deadline_ms((const char **)(argv + 1), (size_t)(argc - 1), DEFAULT_TIMEOUT_MS, &ms)) return 3;
  printf("%lld\\n", (long long)ms);
  return 0;
}
`,
    );
    const sources = fs.readdirSync(native).filter((name) => name.endsWith(".c") && name !== "thin_main.c").map((name) => path.join(native, name));
    const program = path.join(t.root, "deadline");
    const flags = process.platform === "linux" ? ["-D_GNU_SOURCE", "-pthread"] : [];
    const built = spawnSync("cc", [...flags, "-w", "-I", native, '-DARDIA_CLI_VERSION="0"', '-DARDIA_CLI_BUILD="0"', main, ...sources, "-lm", "-o", program], { encoding: "utf8", timeout: 30_000 });
    expect(built.stderr).toBe("");
    for (const name of TIMED) {
      for (const given of GIVEN) {
        const argv = name === "wait" && given.endsWith("0") ? [name, given] : [name, "--timeout", given, "x"];
        const done = spawnSync(program, argv, { encoding: "utf8", timeout: 5_000 });
        expect(Number(done.stdout), argv.join(" ")).toBeCloseTo((answerDeadline(argv, 25000n) as number) * 1000, -1);
      }
    }
    for (const argv of [["wait", "300s"], ["wait", "10m"], ["wait", "--text", "10m"], ["wait", "#a", "--text", "400000"]]) {
      expect(Number(spawnSync(program, argv, { encoding: "utf8", timeout: 5_000 }).stdout), argv.join(" ")).toBeCloseTo((answerDeadline(argv, 25000n) as number) * 1000, -1);
    }
    const twoDays = spawnSync(program, ["tool", "slow", "--timeout", "172800000"], { encoding: "utf8", timeout: 5_000 });
    expect(Number(twoDays.stdout)).toBe((300 + 86400 + 30 + 30) * 1000);
  } finally {
    t.done();
  }
}, 60000);
