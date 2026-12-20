import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { once } from "node:events";
import { PROGRAM, scratch } from "./m3/daemon-helpers.ts";

function client(root: string, data: string, extra: Record<string, string> = {}) {
  return (...argv: string[]) => {
    const result = spawnSync(PROGRAM, argv, {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: root, ARDIA_DATA_DIR: data, ARDIA_CLI_HOME: path.join(root, "cli"), ARDIA_TELEMETRY: "off", ...extra },
      timeout: 10000,
      encoding: "utf8",
    });
    if (result.error) throw result.error;
    return result;
  };
}

test.skipIf(process.platform !== "darwin")("a running browser without a socket points to both switches and reports unsafe permissions", async () => {
  const t = scratch();
  const run = client(t.root, t.data, { ARDIA_TEST_STARTUP_GRACE_S: "0" });
  const binary = path.join(t.root, "Ardia.app", "Contents", "MacOS", "Ardia");
  mkdirSync(path.dirname(binary), { recursive: true });
  copyFileSync("/bin/sleep", binary);
  const browser = spawn(binary, ["30"], { stdio: "ignore" });
  try {
    await once(browser, "spawn");
    for (const command of ["windows", "tabs", "methods"]) {
      const result = run(command);
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("Ardia is running");
      expect(result.stderr).toContain("control socket");
      expect(result.stderr).toContain("Settings › Plugins › Command Line");
      expect(result.stderr).toContain("Settings › Advanced › Let programs control Ardia");
    }
    const browse = run("browse", "--session", "probe", "--json", "read");
    expect(JSON.parse(browse.stdout).error).toContain("Ardia is running");
    chmodSync(t.data, 0o775);
    expect(run("windows").stderr).toContain("chmod go-w");
    chmodSync(t.data, 0o700);
    mkdirSync(path.join(t.data, "Chromium"));
    const control = path.join(t.data, "Chromium", "ArdiaControl.json");
    writeFileSync(control, "{}");
    chmodSync(control, 0o644);
    expect(run("methods").stderr).toContain("ArdiaControl.json must be mode 0600");
    chmodSync(control, 0o600);
    writeFileSync(control, JSON.stringify({ port: 9222, browser: "/devtools/browser/abc", pid: browser.pid, generation: 1 }));
    const tokenless = run("browse", "--session", "probe", "--json", "read");
    expect(JSON.parse(tokenless.stdout).error).toContain("Ardia is running, but no control socket");
  } finally {
    browser.kill();
    run("browse", "--session", "probe", "close");
    t.done();
  }
});

test("browse returns structured command errors without a daemon crash and remains usable", () => {
  const t = scratch();
  const run = client(t.root, t.data);
  const browse = (...args: string[]) => run("browse", "--session", "check", "--json", ...args);
  try {
    const cases: [string[], number, string][] = [
      [["diff", "screenshot", "--baseline", "missing.png"], 1, "file_error"],
      [["read"], 2, "unreachable"],
      [["open", "https://example.invalid"], 2, "unreachable"],
      [["wait", "--regex", "["], 1, "usage"],
      [["wait", "--state=wrong", "#x"], 1, "usage"],
      [["set", "headers", "{"], 1, "bad_value"],
      [["set", "headers", "[]"], 1, "bad_value"],
      [["set", "geo", "NaN", "1"], 1, "bad_value"],
      [["set", "viewport", "bad", "300"], 1, "bad_value"],
      [["script", "--file", "missing.js"], 1, "file_error"],
      [["script", "-e", "const ="], 1, "script_syntax"],
      [["batch", "[broken"], 1, "usage"],
      [["batch", "get 'title"], 1, "usage"],
      [["batch", "wait 1", "wait --regex ["], 1, "usage"],
      [["--bad-flag"], 1, "unknown_command"],
    ];
    const observed = cases.map(([args]) => {
      const result = browse(...args);
      const answer = JSON.parse(result.stdout);
      const failure = Array.isArray(answer) ? answer.find((row) => !row.success) ?? {} : answer;
      return [args, result.status, failure.code, failure.success];
    });
    expect(observed).toEqual(cases.map(([args, status, code]) => [args, status, code, false]));
    expect(JSON.parse(browse("wait", "1").stdout).success).toBe(true);
    for (const file of readdirSync(t.browse).filter((name) => name.endsWith(".log"))) {
      expect(readFileSync(path.join(t.browse, file), "utf8")).not.toContain("crashed");
    }
  } finally {
    browse("close");
    t.done();
  }
}, 30000);

test("a closed output pipe ends listings, help, version and browse without an exception", async () => {
  const { pipe } = await import("./parity/ffi.ts");
  const { closeSync } = await import("node:fs");
  const { FakeArdia } = await import("./fake-ardia.ts");
  const t = scratch();
  const app = await new FakeArdia(path.join(t.data, "ArdiaControl.sock")).start();
  const windows = [{ id: "one", tabs: [{ id: "tab-1", title: "one" }] }];
  app.replies.set("windows", () => windows);
  app.replies.set("workspace", () => ({ windows }));
  const run = client(t.root, t.data);
  const channel = pipe();
  closeSync(channel.read);
  try {
    const observed = [];
    for (const args of [["windows", "--json"], ["tabs", "--json"], ["--help"], ["--version"], ["tabs", "--help"], ["windows", "--help"], ["browse", "--help"], ["browse", "--json", "--port", "bad", "read"], ["browse", "--json", "--session", "pipe", "wait", "1"]]) {
      const child = spawn(PROGRAM, args, {
        env: { PATH: process.env.PATH, HOME: t.root, ARDIA_DATA_DIR: t.data, ARDIA_CLI_HOME: path.join(t.root, "cli"), ARDIA_TELEMETRY: "off" },
        stdio: ["ignore", channel.write, "pipe"],
        timeout: 10000,
      });
      let error = "";
      child.stderr?.on("data", (chunk) => { error += chunk.toString(); });
      const [status, signal] = await once(child, "close");
      if (status !== 141 || signal || error) observed.push({ args, status, signal, error });
    }
    expect(observed).toEqual([]);
  } finally {
    closeSync(channel.write);
    run("browse", "--session", "pipe", "close");
    await app.stop();
    t.done();
  }
}, 30000);

test("browser detection distinguishes the main executable from helpers and stale processes", async () => {
  const { browserProcess } = await import("../src/browser-process.ts");
  const pid = process.pid + 1;
  expect(browserProcess(`${pid} S 00:05 /Applications/Ardia.app/Contents/MacOS/Ardia`, "darwin")).toBe(true);
  expect(browserProcess(`${pid} S 00:05 /Applications/Ardia Helper.app/Contents/MacOS/Ardia Helper`, "darwin")).toBe(false);
  expect(browserProcess(`${pid} Z 00:05 /Applications/Ardia.app/Contents/MacOS/Ardia`, "darwin")).toBe(false);
  expect(browserProcess(`"Ardia.exe","${pid}","Console"`, "win32")).toBe(true);
  expect(browserProcess(`"Ardia.exe","${process.pid}","Console"`, "win32")).toBe(false);
  expect(browserProcess(`"Ardia Helper.exe","${pid}","Console"`, "win32")).toBe(false);
  expect(browserProcess(`${pid} S 00:05 chrome`, "linux", () => "/usr/lib/chromium/chrome")).toBe(false);
  expect(browserProcess(`${pid} S 00:05 chrome`, "linux", () => "/usr/lib/ardia/chrome (deleted)")).toBe(true);
  expect(browserProcess(`${pid} S 00:05 chrome`, "linux", () => "/usr/lib/chromium/chrome (deleted)")).toBe(false);
  expect(browserProcess(`${pid} S 00:05 chrome`, "linux", () => "/usr/lib/ardia/chrome helper")).toBe(false);
  expect(browserProcess(`${pid} S 00:05 chrome\n${pid + 1} R 00:05 chrome`, "linux", (id) => {
    if (Number(id) === pid) throw new Error("gone");
    return "/usr/lib/ardia/chrome";
  })).toBe(true);
});
