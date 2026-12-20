import { expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import "./libc-loaded.ts";
import { browserProcesses, elapsedSeconds, exactLaunch, seenFor, servesDataDir, windowsProcesses } from "../src/browser-process.ts";
import { checkSocket, ControlFailure, controlMissing, missingControl, NOT_REACHABLE, STILL_STARTING, withSession } from "../src/control.ts";
import { ControlMissing, resolve } from "../src/browse/endpoint.ts";
import { Cancelled } from "../src/browse/cdp/cancel.ts";
import { type StartupWatch, STARTUP_GRACE, starting, whileStarting } from "../src/startup.ts";
import { FakeArdia } from "./fake-ardia.ts";
import { PROGRAM, scratch } from "./m3/daemon-helpers.ts";
import { youngArdia } from "./young-ardia.ts";

type Watched = StartupWatch & { slept: number[]; clock: () => number };

function virtual(uptime: number | null, running = true, onSleep: (count: number) => void | Promise<void> = () => {}): Watched {
  let now = 0;
  const slept: number[] = [];
  return {
    slept,
    clock: () => now,
    seen: () => (running ? { running: true, uptime } : { running: false }),
    now: () => now,
    sleep: async (ms) => {
      slept.push(ms);
      now += ms;
      await onSleep(slept.length);
    },
  };
}

function missingFailure(): ControlFailure {
  return new ControlFailure({ kind: "unreachable", message: "gone", sent: false, missing: true });
}

test("ps elapsed times parse in every form ps prints", () => {
  expect(elapsedSeconds("00:01")).toBe(1);
  expect(elapsedSeconds("06:34:10")).toBe(6 * 3600 + 34 * 60 + 10);
  expect(elapsedSeconds("2-03:04:05")).toBe(2 * 86400 + 3 * 3600 + 4 * 60 + 5);
  expect(elapsedSeconds("soon")).toBeNull();
});

test("the youngest Ardia main process decides how long Ardia has been up", () => {
  const pid = process.pid + 1;
  const listing = [`${pid} S 01:00:00 /Applications/Ardia.app/Contents/MacOS/Ardia`, `${pid + 1} S 00:02 /Users/me/Test Builds/Ardia.app/Contents/MacOS/Ardia`, `${pid + 2} S 00:01 /Applications/Ardia.app/Contents/Frameworks/Ardia Helper.app/Contents/MacOS/Ardia Helper`].join("\n");
  expect(browserProcesses(listing, "darwin")).toEqual({ running: true, uptime: 2 });
  expect(browserProcesses(`${pid} S 00:03 chrome`, "linux", () => "/usr/lib/ardia/chrome")).toEqual({ running: true, uptime: 3 });
  expect(browserProcesses(`${pid} S 00:03 chrome`, "linux", () => "/usr/lib/chromium/chrome")).toEqual({ running: false });
  expect(browserProcesses(`"Ardia.exe","${pid}","Console"`, "win32")).toEqual({ running: true, uptime: null });
  const windows = windowsProcesses(`${pid} 120 "C:\\Program Files\\Ardia\\Ardia.exe"\r\n${pid + 1} 4\r\n${process.pid} 0`);
  expect(windows).toEqual([
    { pid, uptime: 120, launch: '"C:\\Program Files\\Ardia\\Ardia.exe"' },
    { pid: pid + 1, uptime: 4, launch: null },
  ]);
});

test("only a young Ardia that opens the command's data dir counts as starting", () => {
  const scratchDir = { root: "/tmp/my dir/data", isDefault: false };
  const installed = { root: "/Users/me/Library/Application Support/com.ardia.browser", isDefault: true };
  expect(servesDataDir("/A.app/Contents/MacOS/Ardia --data-dir /tmp/my dir/data", scratchDir)).toBe(true);
  expect(servesDataDir("/A.app/Contents/MacOS/Ardia --data-dir=/tmp/my dir/data --background", scratchDir)).toBe(true);
  expect(servesDataDir("/A.app/Contents/MacOS/Ardia HOME=/Users/me ARDIA_DATA_DIR=/tmp/my dir/data", scratchDir)).toBe(true);
  expect(servesDataDir('"C:\\Ardia\\Ardia.exe" --data-dir "/tmp/my dir/data"', scratchDir)).toBe(true);
  expect(servesDataDir("/A.app/Contents/MacOS/Ardia --data-dir /tmp/my dir/data2", scratchDir)).toBe(false);
  expect(servesDataDir("/A.app/Contents/MacOS/Ardia ARDIA_DATA_DIR=/tmp/other", scratchDir)).toBe(false);
  expect(servesDataDir("/A.app/Contents/MacOS/Ardia HOME=/Users/me", scratchDir)).toBe(false);
  expect(servesDataDir("/A.app/Contents/MacOS/Ardia HOME=/Users/me", installed)).toBe(true);
  expect(servesDataDir("/A.app/Contents/MacOS/Ardia ARDIA_DATA_DIR=/tmp/other", installed)).toBe(false);
  expect(servesDataDir(null, installed)).toBe(true);
  expect(servesDataDir(null, scratchDir)).toBe(false);
  const launches = new Map([
    [1, "/A.app/Contents/MacOS/Ardia --data-dir /tmp/elsewhere"],
    [2, "/A.app/Contents/MacOS/Ardia --data-dir /tmp/my dir/data"],
    [3, "/A.app/Contents/MacOS/Ardia"],
  ]);
  const launchOf = (ardia: { pid: number }) => launches.get(ardia.pid) ?? null;
  const elsewhereYoung = [{ pid: 1, uptime: 2 }, { pid: 3, uptime: 7200 }];
  expect(seenFor(elsewhereYoung, scratchDir, STARTUP_GRACE, launchOf)).toEqual({ running: true, uptime: 7200 });
  expect(seenFor([{ pid: 1, uptime: 2 }], scratchDir, STARTUP_GRACE, launchOf)).toEqual({ running: true, uptime: Number.POSITIVE_INFINITY });
  expect(seenFor([{ pid: 1, uptime: 2 }, { pid: 2, uptime: 5 }], scratchDir, STARTUP_GRACE, launchOf)).toEqual({ running: true, uptime: 5 });
  expect(seenFor([{ pid: 3, uptime: 1 }], installed, STARTUP_GRACE, launchOf)).toEqual({ running: true, uptime: 1 });
  expect(seenFor(elsewhereYoung, undefined, STARTUP_GRACE, launchOf)).toEqual({ running: true, uptime: 2 });
});

test("a missing control connection says Ardia is starting only while it is young", () => {
  expect(missingControl("ArdiaControl.json", { running: false })).toBe(NOT_REACHABLE);
  expect(missingControl("ArdiaControl.json", { running: true, uptime: 1 })).toBe(STILL_STARTING);
  const settled = missingControl("ArdiaControl.json", { running: true, uptime: STARTUP_GRACE });
  expect(settled).toContain("Enable Settings › Plugins › Command Line");
  expect(settled).not.toContain("starting");
  expect(missingControl("ArdiaControl.json", { running: true, uptime: null })).toContain("If Ardia started in the last few seconds, run the command again first.");
  expect(starting({ running: true, uptime: STARTUP_GRACE - 1 })).toBe(true);
  expect(starting({ running: true, uptime: null })).toBe(false);
});

test("a data dir named with trailing or doubled separators still matches the command's normalized one", () => {
  const profile = { root: "/tmp/profile", isDefault: false };
  expect(servesDataDir("/A.app/Contents/MacOS/Ardia --data-dir /tmp/profile/", profile)).toBe(true);
  expect(servesDataDir("/A.app/Contents/MacOS/Ardia --data-dir=/tmp//profile// --background", profile)).toBe(true);
  expect(servesDataDir("/A.app/Contents/MacOS/Ardia --data-dir /tmp/./profile", profile)).toBe(true);
  expect(servesDataDir("/A.app/Contents/MacOS/Ardia HOME=/Users/me ARDIA_DATA_DIR=/tmp/profile/ TERM=xterm", profile)).toBe(true);
  expect(servesDataDir("/A.app/Contents/MacOS/Ardia --data-dir /tmp/profile2/", profile)).toBe(false);
  expect(servesDataDir("/A.app/Contents/MacOS/Ardia --data-dir /tmp/profile/sub", profile)).toBe(false);
  const windows = { root: "C:\\profile", isDefault: false };
  expect(servesDataDir('"C:\\Program Files\\Ardia\\Ardia.exe" --data-dir C:\\profile\\', windows)).toBe(true);
  expect(servesDataDir('"C:\\Program Files\\Ardia\\Ardia.exe" --data-dir "C:\\profile\\"', windows)).toBe(true);
  expect(servesDataDir('"C:\\Program Files\\Ardia\\Ardia.exe" --data-dir=C:\\profile', { root: "C:\\profile\\", isDefault: false })).toBe(true);
  expect(servesDataDir('"C:\\Program Files\\Ardia\\Ardia.exe" --data-dir C:\\profile2\\', windows)).toBe(false);
});

test("on Linux a data dir with a space matches only itself, never a shorter path, because /proc keeps argument boundaries", () => {
  const profile = { root: "/tmp/profile", isDefault: false };
  const two = { root: "/tmp/profile two", isDefault: false };
  const installed = { root: "/home/me/.config/ardia", isDefault: true };
  const flagged = exactLaunch("/usr/lib/ardia/chrome\0--data-dir\0/tmp/profile two\0", "HOME=/home/me\0PATH=/usr/bin\0");
  const assigned = exactLaunch("/usr/lib/ardia/chrome\0--data-dir=/tmp/profile two/\0", "HOME=/home/me\0");
  const fromEnv = exactLaunch("/usr/lib/ardia/chrome\0--no-sandbox\0", "HOME=/home/me\0ARDIA_DATA_DIR=/tmp/profile two\0");
  for (const launch of [flagged, assigned, fromEnv]) {
    expect(servesDataDir(launch, profile)).toBe(false);
    expect(servesDataDir(launch, two)).toBe(true);
    expect(servesDataDir(launch, installed)).toBe(false);
  }
  const unnamed = exactLaunch("/usr/lib/ardia/chrome\0--no-sandbox\0", "HOME=/home/me\0");
  expect(servesDataDir(unnamed, installed)).toBe(true);
  expect(servesDataDir(unnamed, profile)).toBe(false);
  expect(servesDataDir(exactLaunch("/usr/lib/ardia/chrome\0--data-dir\0", ""), installed)).toBe(true);
});

test("a new Chromium child process never makes a long-running Ardia look freshly launched", () => {
  const installed = { root: "/home/me/.config/ardia", isDefault: true };
  const linux = new Map([
    [1, exactLaunch("/usr/lib/ardia/chrome\0--no-sandbox\0", "HOME=/home/me\0")],
    [2, exactLaunch("/usr/lib/ardia/chrome\0--type=renderer\0--renderer-client-id=7\0", "HOME=/home/me\0")],
    [3, exactLaunch("/usr/lib/ardia/chrome\0--type\0gpu-process\0", "HOME=/home/me\0")],
  ]);
  const linuxLaunch = (ardia: { pid: number }) => linux.get(ardia.pid) ?? null;
  const mainAndChildren = [{ pid: 1, uptime: 3600 }, { pid: 2, uptime: 1 }, { pid: 3, uptime: 2 }];
  expect(seenFor(mainAndChildren, installed, STARTUP_GRACE, linuxLaunch)).toEqual({ running: true, uptime: 3600 });
  expect(seenFor(mainAndChildren, undefined, STARTUP_GRACE, linuxLaunch)).toEqual({ running: true, uptime: 3600 });
  expect(seenFor([{ pid: 1, uptime: 1 }, { pid: 2, uptime: 1 }], installed, STARTUP_GRACE, linuxLaunch)).toEqual({ running: true, uptime: 1 });
  expect(seenFor([{ pid: 2, uptime: 1 }], installed, STARTUP_GRACE, linuxLaunch)).toEqual({ running: true, uptime: Number.POSITIVE_INFINITY });
  const text = new Map([
    [1, "/Applications/Ardia.app/Contents/MacOS/Ardia HOME=/Users/me"],
    [2, "/Applications/Ardia.app/Contents/MacOS/Ardia --type renderer HOME=/Users/me"],
  ]);
  expect(seenFor([{ pid: 1, uptime: 3600 }, { pid: 2, uptime: 1 }], installed, STARTUP_GRACE, (ardia) => text.get(ardia.pid) ?? null)).toEqual({ running: true, uptime: 3600 });
  const windows = windowsProcesses('41 3600 "C:\\Program Files\\Ardia\\Ardia.exe"\r\n42 1 "C:\\Program Files\\Ardia\\Ardia.exe" --type=renderer --lang=en-US', 1);
  expect(seenFor(windows, installed, STARTUP_GRACE, (ardia) => ardia.launch ?? null)).toEqual({ running: true, uptime: 3600 });
});

test("a just-launched Ardia is waited for until its control file appears", async () => {
  let appeared = false;
  const watch = virtual(1, true, (count) => {
    if (count === 4) appeared = true;
  });
  const answer = await whileStarting(
    async () => {
      if (!appeared) throw missingFailure();
      return "connected";
    },
    controlMissing,
    watch,
  );
  expect(answer).toBe("connected");
  expect(watch.slept).toEqual([250, 250, 250, 250]);
});

test("the wait ends once Ardia has been up past the grace, and other failures never wait", async () => {
  const watch = virtual(3);
  await expect(whileStarting(() => Promise.reject(missingFailure()), controlMissing, watch)).rejects.toBeInstanceOf(ControlFailure);
  expect(watch.clock()).toBe((STARTUP_GRACE + 1 - 3) * 1000);
  for (const idle of [virtual(STARTUP_GRACE), virtual(null), virtual(1, false)]) {
    await expect(whileStarting(() => Promise.reject(missingFailure()), controlMissing, idle)).rejects.toBeInstanceOf(ControlFailure);
    expect(idle.slept).toEqual([]);
  }
  const other = virtual(1);
  const refused = new ControlFailure({ kind: "unreachable", message: "refused", sent: false });
  await expect(whileStarting(() => Promise.reject(refused), controlMissing, other)).rejects.toBe(refused);
  expect(other.slept).toEqual([]);
});

test("ardia commands reach a control socket that opens moments after launch", async () => {
  const t = scratch();
  const socket = path.join(t.data, "ArdiaControl.sock");
  let fake: FakeArdia | undefined;
  try {
    const watch = virtual(1, true, async (count) => {
      if (count === 2) fake = await new FakeArdia(socket).start();
    });
    const answer = await withSession(t.data, (session) => session.call("ping", undefined), undefined, watch);
    expect(answer).toBe(true);
    expect(watch.slept.length).toBe(2);
  } finally {
    await fake?.stop();
    t.done();
  }
});

test("ardia browse waits for ArdiaControl.json while Ardia is starting", async () => {
  const t = scratch();
  try {
    const watch = virtual(2);
    await expect(resolve({ ws: null, port: null, data_dir: t.data }, null, watch)).rejects.toBeInstanceOf(ControlMissing);
    expect(watch.slept.length).toBeGreaterThan(0);
    expect(watch.clock()).toBe((STARTUP_GRACE + 1 - 2) * 1000);
  } finally {
    t.done();
  }
});

test("cancelling ardia browse while it waits for a starting Ardia ends in Cancelled, not an unreachable browser", async () => {
  const t = scratch();
  const controller = new AbortController();
  try {
    const watch = virtual(2, true, (count) => {
      if (count === 2) controller.abort();
    });
    const failure = await resolve({ ws: null, port: null, data_dir: t.data }, controller.signal, watch).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Cancelled);
    expect(watch.slept.length).toBe(2);
  } finally {
    t.done();
  }
});

test.skipIf(process.platform !== "darwin" && process.platform !== "linux")("a command run right after Ardia launches succeeds once Ardia opens its control socket", async () => {
  const t = scratch();
  const browser = await youngArdia(t.root, t.data);
  let fake: FakeArdia | undefined;
  try {
    const command = spawn(PROGRAM, ["call", "ping"], {
      cwd: t.root,
      env: { PATH: process.env.PATH, HOME: t.root, ARDIA_DATA_DIR: t.data, ARDIA_CLI_HOME: path.join(t.root, "cli"), ARDIA_TELEMETRY: "off", ARDIA_TEST_STARTUP_GRACE_S: "60" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    command.stdout.on("data", (chunk) => (stdout += chunk));
    command.stderr.on("data", (chunk) => (stderr += chunk));
    const exited = once(command, "exit");
    await new Promise((settle) => setTimeout(settle, 1000));
    expect(command.exitCode).toBeNull();
    fake = await new FakeArdia(path.join(t.data, "ArdiaControl.sock")).start();
    const [code] = await exited;
    expect([code, stderr]).toEqual([0, ""]);
    expect(stdout.trim()).toBe("true");
    expect(fake.of("ping").length).toBe(1);
  } finally {
    browser.kill();
    await fake?.stop();
    t.done();
  }
}, 30000);

for (const [label, named] of [["another data dir", "elsewhere"], ["the default data dir", null]] as const) {
  test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(`a young Ardia on ${label} doesn't hold up a command for an empty data dir`, async () => {
    const other = scratch();
    const t = scratch();
    const browser = await youngArdia(other.root, named === null ? null : path.join(other.root, named));
    try {
      const started = performance.now();
      const result = spawnSync(PROGRAM, ["call", "ping"], {
        cwd: t.root,
        env: { PATH: process.env.PATH, HOME: t.root, ARDIA_DATA_DIR: t.data, ARDIA_CLI_HOME: path.join(t.root, "cli"), ARDIA_TELEMETRY: "off" },
        encoding: "utf8",
        timeout: 20000,
      });
      const seconds = (performance.now() - started) / 1000;
      expect(result.status).toBe(2);
      expect(result.stderr).not.toContain("still starting");
      expect(seconds).toBeLessThan(STARTUP_GRACE / 3);
    } finally {
      browser.kill();
      other.done();
      t.done();
    }
  }, 30000);
}

test.skipIf(process.platform !== "darwin" && process.platform !== "linux")("a young Ardia on another data dir never makes a missing socket read as still starting", async () => {
  const other = scratch();
  const t = scratch();
  const browser = await youngArdia(other.root, path.join(other.root, "elsewhere"));
  try {
    let message = "";
    try {
      checkSocket(path.join(t.data, "ArdiaControl.sock"));
    } catch (error) {
      message = error instanceof ControlFailure && error.failure.kind === "unreachable" ? error.failure.message : String(error);
    }
    expect(message).toContain("ArdiaControl.sock");
    expect(message).not.toContain(STILL_STARTING);
  } finally {
    browser.kill();
    other.done();
    t.done();
  }
});
