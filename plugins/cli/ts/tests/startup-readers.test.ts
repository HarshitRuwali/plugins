import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import path from "node:path";
import "./libc-loaded.ts";
import { answerOf, type Ask, browserProcesses, browserSeen, childProcess, exactLaunch, heldLocksOf, type Launch, linuxLaunch, linuxLaunchLine, servesDataDir } from "../src/browser-process.ts";
import { ControlMissing, fromControl, resolve, resolveInstance } from "../src/browse/endpoint.ts";
import { ControlFailure, dataTarget, installedDataDir, socketFiles, socketState, withSession } from "../src/control.ts";
import { requireControl } from "../src/control-file.ts";
import { controlFilePath } from "../src/socket-folder.ts";
import { firstAccepting } from "../src/socket-folder.ts";
import { type StartupWatch, STARTUP_GRACE, SYSTEM_WATCH } from "../src/startup.ts";
import { announcePaths } from "../src/browse/daemon/announce.ts";
import { controlGrant, ControlRefused, NotConnected, onceDevToolsRun, releaseControlGrant, SocketFull, UnsafeSocket } from "../src/browse/state/apptabs.ts";
import { connectStream, Stopped, Unreachable } from "../src/stream.ts";
import { FakeArdia } from "./fake-ardia.ts";
import { scratch } from "./m3/daemon-helpers.ts";
import { ardiaBinary, retitledArdia } from "./young-ardia.ts";

const NOT_LINUX = process.platform !== "linux";
const SAVED = ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "ARDIA_CONFIG_HOME", "ARDIA_DATA_DIR", "ARDIA_HOST"] as const;
const WAITED = (STARTUP_GRACE + 1 - 1) * 1000;

let t: ReturnType<typeof scratch>;
let before: (string | undefined)[];

beforeEach(() => {
  t = scratch();
  before = SAVED.map((name) => process.env[name]);
  for (const name of SAVED) delete process.env[name];
  process.env.HOME = t.root;
  process.env.ARDIA_HOST = "local";
});

afterEach(() => {
  SAVED.forEach((name, at) => {
    if (before[at] === undefined) delete process.env[name];
    else process.env[name] = before[at];
  });
  t.done();
});

type Watched = StartupWatch & { slept: number[]; clock: () => number };

function watching(running: boolean, onSleep: (count: number) => void | Promise<void> = () => {}): Watched {
  let now = 0;
  const slept: number[] = [];
  return {
    slept,
    clock: () => now,
    seen: () => (running ? { running: true, uptime: 1 } : { running: false }),
    now: () => now,
    sleep: async (ms) => {
      slept.push(ms);
      now += ms;
      await onSleep(slept.length);
    },
  };
}

function folder(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

function controlFile(dir: string, pid = process.pid): void {
  const file = controlFilePath(dir, undefined, true);
  folder(path.dirname(file));
  writeFileSync(`${file}.new`, JSON.stringify({ port: 9, browser: "/devtools/browser/x", token: "t".repeat(32), pid }), { mode: 0o600 });
  renameSync(`${file}.new`, file);
}

async function refusingSocket(file: string): Promise<void> {
  const server = net.createServer();
  await new Promise<void>((ready) => server.listen(`${file}.live`, ready));
  renameSync(`${file}.live`, file);
  await new Promise((closed) => server.close(closed));
}

function messageOf(error: unknown): string {
  if (error instanceof ControlFailure) return error.failure.kind === "unreachable" ? error.failure.message : error.failure.kind;
  return error instanceof Error ? error.message : String(error);
}

const failing = (work: Promise<unknown>) => work.then(() => "succeeded", messageOf);
const session = (dataDir: string | undefined, watch: StartupWatch) => withSession(dataDir, async () => "connected", undefined, watch);
const stream = (files: readonly [string, ...string[]], watch: StartupWatch, stopped?: AbortSignal) => connectStream(files, null, undefined, undefined, stopped, watch);

test("a refusal is reported over a missing candidate, in either order, and equal failures keep the first", async () => {
  const report = (order: readonly [string, ...string[]]) =>
    failing(firstAccepting(order, (file) => Promise.reject(new Error(file)), () => true, (error) => messageOf(error).startsWith("missing")));
  expect(await report(["missing", "refused"])).toBe("refused");
  expect(await report(["refused", "missing"])).toBe("refused");
  expect(await report(["missing 1", "missing 2"])).toBe("missing 1");
  expect(await report(["refused 1", "refused 2"])).toBe("refused 1");
});

test("a hook whose first socket is missing names the second one's refusal", async () => {
  const second = path.join(t.data, "ArdiaControl.sock");
  const files = [path.join(t.root, "ArdiaControl.sock"), second] as const;
  const missing = await failing(stream(files, watching(false)));
  writeFileSync(second, "");
  expect(await failing(stream(files, watching(false)))).toContain("isn't a socket");
  expect(missing).not.toContain("isn't a socket");
});

test.skipIf(NOT_LINUX || process.getuid?.() === 0)("a command whose first socket is missing names the second one's refusal", async () => {
  const gpui = folder(path.join(t.root, ".local/share/ardia-gpui"));
  process.env.XDG_CONFIG_HOME = path.join(t.root, "xdg");
  const second = folder(installedDataDir());
  expect(await failing(session(undefined, watching(false)))).toContain(`no ArdiaControl.sock in ${gpui}`);
  chmodSync(second, 0);
  try {
    expect(await failing(session(undefined, watching(false)))).toContain(`${second}/ArdiaControl.sock: Permission denied`);
  } finally {
    chmodSync(second, 0o700);
  }
});

test("a full Ardia is named at once while it starts, never after the startup wait, in either socket order", async () => {
  const live = path.join(t.data, "ArdiaControl.sock");
  const missing = path.join(t.root, "ArdiaControl.sock");
  const server = net.createServer((socket) => socket.destroy());
  await new Promise<void>((ready) => server.listen(live, ready));
  try {
    for (const files of [[missing, live], [live, missing]] as const) {
      const watch = watching(true);
      expect(await failing(stream(files, watch))).toMatch(/^Too many programs are connected to Ardia/u);
      expect(watch.slept).toEqual([]);
    }
    const watch = watching(true);
    expect(await failing(session(t.data, watch))).toMatch(/^Too many programs are connected to Ardia/u);
    expect(watch.slept).toEqual([]);
  } finally {
    server.close();
  }
}, 20000);

test("a full socket is final for the startup wait, whatever the other candidate says", async () => {
  const full = new ControlFailure({ kind: "unreachable", message: "full", sent: false, full: true });
  expect(socketState(full)).toBe("final");
});

test("a socket left by a crash is retried until the starting Ardia replaces it", async () => {
  const file = path.join(t.data, "ArdiaControl.sock");
  for (const connect of [(watch: StartupWatch) => session(t.data, watch), async (watch: StartupWatch) => (await stream([file], watch)).close()]) {
    await refusingSocket(file);
    let fake: FakeArdia | undefined;
    const watch = watching(true, async (count) => {
      if (count !== 3) return;
      rmSync(file);
      fake = await new FakeArdia(file).start();
    });
    try {
      await connect(watch);
      expect(watch.slept.length).toBe(3);
    } finally {
      await fake?.stop();
      rmSync(file, { force: true });
    }
  }
});

test("a file in the socket's place, which waiting can't fix, fails at once while Ardia starts", async () => {
  const file = path.join(t.data, "ArdiaControl.sock");
  writeFileSync(file, "");
  const watch = watching(true);
  expect(await failing(session(t.data, watch))).toContain("isn't a socket");
  expect(await failing(stream([file], watch))).toContain("isn't a socket");
  expect(watch.slept).toEqual([]);
});

test("history, bookmarks and scripts wait for a starting Ardia's control file", async () => {
  const watch = watching(true, (count) => {
    if (count === 4) controlFile(t.data);
  });
  expect((await requireControl(t.data, true, watch)).pid).toBe(BigInt(process.pid));
  expect(watch.slept.length).toBe(4);
});

test("a control file whose Ardia is gone is waited out only while another starts", async () => {
  controlFile(t.data, 2 ** 31 - 2);
  const watch = watching(true, (count) => {
    if (count === 2) controlFile(t.data);
  });
  expect((await requireControl(t.data, true, watch)).pid).toBe(BigInt(process.pid));
  expect(watch.slept.length).toBe(2);
  controlFile(t.data, 2 ** 31 - 2);
  const idle = watching(false);
  await expect(resolve({ ws: null, port: null, data_dir: t.data }, null, idle)).rejects.toBeInstanceOf(ControlMissing);
  expect(idle.slept).toEqual([]);
});

test("an Ardia that never opens control ends the readers' wait with the settings message", async () => {
  const reading = watching(true);
  expect(await failing(requireControl(t.data, true, reading))).toContain("Enable Settings › Plugins › Command Line");
  expect(reading.clock()).toBe(WAITED);
  const hooking = watching(true);
  expect(await failing(stream([path.join(t.data, "ArdiaControl.sock")], hooking))).toContain("Enable Settings › Plugins › Command Line");
  expect(hooking.clock()).toBe(WAITED);
  const unsafe = watching(true);
  controlFile(t.data);
  chmodSync(controlFilePath(t.data, undefined, true), 0o644);
  expect(await failing(requireControl(t.data, true, unsafe))).toContain("must be mode 0600");
  expect(unsafe.slept).toEqual([]);
});

test("an uptime counts the probe's time after it was read, and none before", async () => {
  const pause = () => new Promise((settle) => setTimeout(settle, 300));
  const pid = process.pid + 1;
  const ageOf = async (platform: NodeJS.Platform, answer: (ask: Ask) => Promise<string>) => {
    const seen = await browserSeen(undefined, STARTUP_GRACE, undefined, platform, answer);
    return seen.running ? seen.uptime ?? Number.NaN : Number.NaN;
  };
  const mac = await ageOf("darwin", async (ask) => {
    if (ask.args.includes("-U")) return `${pid} S 00:03 /Applications/Ardia.app/Contents/MacOS/Ardia`;
    await pause();
    return "/Applications/Ardia.app/Contents/MacOS/Ardia";
  });
  expect(mac).toBeGreaterThan(3.25);
  expect(mac).toBeLessThan(5);
  const windows = await ageOf("win32", async (ask) => {
    await pause();
    return ask.command.includes("tasklist") ? TASKS : '4242 3 "C:\\Ardia\\Ardia.exe"';
  });
  expect(windows).toBeGreaterThanOrEqual(3);
  expect(windows).toBeLessThan(3.2);
});

test.skipIf(process.getuid?.() === 0)("a socket folder the user can't search is a denial, not a missing socket", async () => {
  const file = controlFilePath(folder(path.join(t.root, "elsewhere")), undefined, true);
  folder(path.dirname(file));
  writeFileSync(file, JSON.stringify({ port: 9, browser: "/devtools/browser/x", pid: process.pid }), { mode: 0o600 });
  const outer = path.dirname(announcePaths(file, undefined, path.join(t.root, "elsewhere"))[0]);
  const refuse = async () => {
    chmodSync(outer, 0);
    throw new NotConnected("the control socket isn't there");
  };
  try {
    const failure = await fromControl(file, null, refuse, undefined, path.join(t.root, "elsewhere")).catch((error: unknown) => error);
    expect(failure).not.toBeInstanceOf(ControlMissing);
    expect(messageOf(failure)).toContain("permission denied");
  } finally {
    chmodSync(outer, 0o700);
  }
});

test.skipIf(process.getuid?.() === 0)("a sandbox that denies both the pid and the socket is reported at once", async () => {
  controlFile(t.data);
  const socket = path.join(t.data, "ArdiaControl.sock");
  const denied = () => {
    throw Object.assign(new Error("EPERM"), { code: "EPERM", errno: -1 });
  };
  const outcome = () => fromControl(controlFilePath(t.data, undefined, true), null, undefined, denied, t.data).catch((error: unknown) => error);
  await refusingSocket(socket);
  expect(await outcome()).toBeInstanceOf(ControlMissing);
  rmSync(socket);
  const live = await new FakeArdia(socket).start();
  chmodSync(socket, 0);
  try {
    const failure = await outcome();
    expect(messageOf(failure)).toContain("refused a connection");
    expect(failure).not.toBeInstanceOf(ControlMissing);
  } finally {
    await live.stop();
  }
});

test("a gone Ardia's control file is waited out even when a plain file blocks the socket path", async () => {
  controlFile(t.data, 2 ** 31 - 2);
  writeFileSync(path.join(t.data, "ArdiaControl.sock"), "");
  const watch = watching(true, (count) => {
    if (count === 2) controlFile(t.data);
  });
  expect((await requireControl(t.data, true, watch)).pid).toBe(BigInt(process.pid));
  expect(watch.slept.length).toBe(2);
});

test.skipIf(NOT_LINUX)("ardia browse waits for a socket that may still open beside a denied or blocked one", async () => {
  const file = path.join(folder(installedDataDir()), "ArdiaControl.json");
  writeFileSync(file, JSON.stringify({ port: 9, browser: "/devtools/browser/x", pid: process.pid }), { mode: 0o600 });
  const candidates = announcePaths(file);
  expect(candidates.length).toBe(2);
  for (const denied of candidates) {
    await refusingSocket(path.join(folder(path.dirname(denied)), "ArdiaControl.sock"));
    const call = (candidate: string) => Promise.reject(new NotConnected(candidate === denied ? "connect EACCES" : "the control socket isn't there"));
    const failure = await fromControl(file, null, call).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ControlMissing);
    expect(messageOf(failure)).toContain("EACCES");
    for (const other of ["the control socket isn't there", "connect ECONNREFUSED"]) {
      const blocked = (candidate: string) => Promise.reject(candidate === denied ? new UnsafeSocket() : new NotConnected(other));
      const waited = await fromControl(file, null, blocked).catch((error: unknown) => error);
      expect(waited).toBeInstanceOf(ControlMissing);
      expect(messageOf(waited)).toContain("isn't a socket the user owns");
    }
    const full = (candidate: string) => Promise.reject(candidate === denied ? new SocketFull() : new NotConnected("the control socket isn't there"));
    const turnedAway = await fromControl(file, null, full).catch((error: unknown) => error);
    expect(turnedAway).not.toBeInstanceOf(ControlMissing);
    expect(messageOf(turnedAway)).toMatch(/^Too many programs are connected to Ardia/u);
    expect(await fromControl(file, null, () => Promise.reject(new UnsafeSocket())).catch((error: unknown) => error)).not.toBeInstanceOf(ControlMissing);
    rmSync(denied);
  }
});

test("ardia browse reports a denied connect at once", async () => {
  const file = controlFilePath(t.data, undefined, true);
  folder(path.dirname(file));
  writeFileSync(file, JSON.stringify({ port: 9, browser: "/devtools/browser/x", pid: process.pid }), { mode: 0o600 });
  await refusingSocket(path.join(t.data, "ArdiaControl.sock"));
  const failing = (message: string) => fromControl(file, null, () => Promise.reject(new NotConnected(message)), undefined, t.data).catch((error: unknown) => error);
  expect(await failing("connect ECONNREFUSED")).toBeInstanceOf(ControlMissing);
  expect(await failing("connect EACCES")).not.toBeInstanceOf(ControlMissing);
  expect(messageOf(await failing("connect EACCES"))).toContain("EACCES");
});

test("a plain file at one socket path doesn't stop the wait for the other path Ardia is about to open", async () => {
  const blocked = path.join(t.root, "ArdiaControl.sock");
  const opening = path.join(t.data, "ArdiaControl.sock");
  writeFileSync(blocked, "");
  let fake: FakeArdia | undefined;
  const watch = watching(true, async (count) => {
    if (count === 2) fake = await new FakeArdia(opening).start();
  });
  try {
    const connection = await stream([blocked, opening], watch);
    expect([connection.path, watch.slept.length]).toEqual([opening, 2]);
    connection.close();
  } finally {
    await fake?.stop();
  }
});

test("stopping hooks ends their startup wait", async () => {
  const controller = new AbortController();
  const watch = watching(true, (count) => {
    if (count === 2) controller.abort();
  });
  const failure = await stream([path.join(t.data, "ArdiaControl.sock")], watch, controller.signal).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Stopped);
  expect(failure).toBeInstanceOf(Unreachable);
  expect(watch.slept.length).toBe(2);
});

test("the installed folder named explicitly is the default target, however it is spelled", () => {
  const installed = folder(installedDataDir());
  symlinkSync(installed, path.join(t.root, "link"));
  const named = [undefined, installed, `${installed}/`, path.join(t.root, "link"), path.relative(process.cwd(), installed)];
  if (process.platform === "linux") named.push(path.join(t.root, ".local/share/ardia-gpui"));
  for (const root of named) expect([root, dataTarget(root).isDefault]).toEqual([root, true]);
  for (const root of [`${installed}2`, path.join(installed, "Default"), path.dirname(installed), t.data]) expect([root, dataTarget(root).isDefault]).toEqual([root, false]);
  expect(socketFiles(installed)).toEqual([path.join(installed, "ArdiaControl.sock")]);
});

test("the Linux probe knows Ardia by its current and its older executable name, and not the ardia command", () => {
  const seen = (name: string, exe: string) => browserProcesses(`${process.pid + 1} S 00:03 ${name}`, "linux", () => exe).running;
  expect(seen("ardia", "/usr/lib/ardia/ardia")).toBe(true);
  expect(seen("ardia", "/usr/lib/ardia/ardia (deleted)")).toBe(true);
  expect(seen("chrome", "/usr/lib/ardia/chrome")).toBe(true);
  expect(seen("ardia", "/home/me/.local/share/ardia/cli/0.11.0/bin/ardia")).toBe(false);
  expect(seen("chrome", "/opt/google/chrome/chrome")).toBe(false);
});

test("a Linux Ardia whose title replaced its arguments and environment is known by the locks it holds", () => {
  const title = "/usr/lib/ardia/ardia --data-dir --no-sandbox /tmp/my data\0";
  const blank = "\0".repeat(40);
  const held = (...files: string[]) => linuxLaunch(title, blank, () => files) as Launch;
  const scratchDir = { root: "/tmp/my data", isDefault: false };
  expect(servesDataDir(held("/tmp/my data/ardia-engine.lock"), scratchDir)).toBe(true);
  expect(servesDataDir(held("/tmp/other/ardia-engine.lock"), scratchDir)).toBe(false);
  expect(servesDataDir(held("/tmp/other/ardia-engine.lock"), dataTarget())).toBe(false);
  const installed = held("/home/me/.config/ardia/ardia-profile.lock", "/home/me/.local/share/ardia-gpui/ardia.lock");
  for (const root of ["/home/me/.config/ardia", "/home/me/.local/share/ardia-gpui"]) expect(servesDataDir(installed, { root, isDefault: true })).toBe(true);
  expect(linuxLaunch(title, blank, () => [])).toBeUndefined();
  expect(linuxLaunch("/usr/lib/ardia/ardia\0", "HOME=/home/me\0", () => ["/tmp/other/ardia.lock"])?.lockedDirs).toBeUndefined();
  const renderer = linuxLaunch("/usr/lib/ardia/ardia --type=renderer --lang=en-US\0", blank, () => []);
  expect(childProcess(renderer as Launch)).toBe(true);
  expect(childProcess(held("/tmp/my data/ardia.lock"))).toBe(false);
  const spilled = linuxLaunch("/usr/lib/ardia/ardia --no-sandbox --password-store=ba", "sic\0", () => ["/tmp/my data/ardia.lock"]);
  expect(servesDataDir(spilled, scratchDir)).toBe(true);
});

const startingAlone = async (pid: number, root: string | undefined, pause: () => Promise<void>) => {
  const onlyThis = async (ask: Ask) => (ask.command === "/bin/ps" ? `${pid} S 00:01 ardia` : null);
  const seen = await browserSeen(root === undefined ? dataTarget() : { root, isDefault: false }, STARTUP_GRACE, undefined, "linux", onlyThis, pause);
  return seen.running && seen.uptime !== null && seen.uptime < STARTUP_GRACE;
};

async function until(ready: () => boolean): Promise<void> {
  while (!ready()) await new Promise((settle) => setTimeout(settle, 10));
}

test.skipIf(NOT_LINUX)("the probe waits the moment between a new title and the first lock", async () => {
  const lock = path.join(t.data, "ardia-engine.lock");
  const browser = await retitledArdia(t.root, lock);
  const pid = browser.pid as number;
  try {
    const takeLock = async () => {
      writeFileSync(`${lock}.go`, "");
      await until(() => heldLocksOf(pid).length > 0);
    };
    expect(await startingAlone(pid, t.data, takeLock)).toBe(true);
    expect(heldLocksOf(pid)).toEqual([lock]);
    expect(await startingAlone(pid, t.root, async () => {})).toBe(false);
  } finally {
    browser.kill();
  }
}, 30000);

test.skipIf(NOT_LINUX)("an Ardia that exits while the probe looks at it is not starting", async () => {
  const browser = await retitledArdia(t.root);
  const exited = once(browser, "exit");
  const exit = async () => {
    browser.kill("SIGKILL");
    await exited;
  };
  expect(await startingAlone(browser.pid as number, undefined, exit)).toBe(false);
});

test.skipIf(NOT_LINUX)("an exited Ardia its parent hasn't reaped yet is not starting", async () => {
  const parent = spawn("/bin/sh", ["-c", 'env -i "$0" -e "setTimeout(() => {}, 60000)" & echo $!; exec sleep 60', ardiaBinary(t.root)], { stdio: ["ignore", "pipe", "ignore"] });
  const [line] = await once(parent.stdout, "data");
  const pid = Number(String(line).trim());
  const exit = async () => {
    process.kill(pid, "SIGKILL");
    await until(() => readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z "));
  };
  try {
    await until(() => readlinkSync(`/proc/${pid}/exe`).endsWith("/lib/ardia/ardia"));
    expect(await startingAlone(pid, undefined, exit)).toBe(false);
  } finally {
    parent.kill();
  }
}, 30000);

test.skipIf(NOT_LINUX)("an Ardia whose program is still being loaded, so its arguments read empty, is looked at again", async () => {
  const proc = path.join(t.root, "proc");
  const files = folder(path.join(proc, "7"));
  folder(path.join(files, "fd"));
  writeFileSync(path.join(files, "cmdline"), "");
  writeFileSync(path.join(files, "environ"), "");
  const loaded = async () => {
    writeFileSync(path.join(files, "cmdline"), `/usr/lib/ardia/ardia\0--data-dir\0${t.data}\0`);
    writeFileSync(path.join(files, "environ"), "HOME=/home/me\0");
  };
  const launch = await linuxLaunchLine(7, loaded, proc);
  expect(launch).not.toBe("exited");
  expect(servesDataDir(launch as Launch, { root: t.data, isDefault: false })).toBe(true);
  writeFileSync(path.join(files, "cmdline"), "");
  expect(await linuxLaunchLine(7, async () => {}, proc)).toBe("exited");
});

test.skipIf(NOT_LINUX)("an Ardia that takes no lock in time is judged by its title", async () => {
  const browser = await retitledArdia(t.root, undefined, [`--data-dir=${t.data}`]);
  const judged = (root?: string) => startingAlone(browser.pid as number, root, async () => {});
  try {
    expect([await judged(t.data), await judged(), await judged(t.root)]).toEqual([true, false, false]);
  } finally {
    browser.kill();
  }
});

test.skipIf(NOT_LINUX)("only locks a process holds count, and one whose path names another file here belongs to another mount namespace", () => {
  const proc = path.join(t.root, "proc");
  const fds = folder(path.join(proc, "7", "fd"));
  const infos = folder(path.join(proc, "7", "fdinfo"));
  const lock = path.join(t.data, "ardia.lock");
  const profileLock = path.join(t.data, "ardia-profile.lock");
  const engineLock = path.join(t.data, "ardia-engine.lock");
  for (const file of [lock, profileLock, engineLock]) writeFileSync(file, "");
  const open = (fd: string, file: string, held: boolean) => {
    symlinkSync(file, path.join(fds, fd));
    writeFileSync(path.join(infos, fd), `pos:\t0\nflags:\t02100002\n${held ? "lock:\t1: FLOCK  ADVISORY  WRITE 7 08:01:1 0 EOF\n" : ""}`);
  };
  open("3", lock, true);
  open("4", path.join(t.root, "absent", "ardia.lock"), true);
  open("5", path.join(t.data, "LOCK"), true);
  open("6", lock, false);
  open("7", profileLock, true);
  open("8", engineLock, true);
  expect(heldLocksOf(7, proc).sort()).toEqual([lock, profileLock, engineLock, `(another mount namespace)${t.root}/absent/ardia.lock`].sort());
  const other = linuxLaunch("/usr/lib/ardia/ardia --no-sandbox\0", "", () => [`(another mount namespace)${lock}`]);
  expect(other?.lockedDirs?.length).toBe(1);
  expect(servesDataDir(other, { root: t.data, isDefault: false })).toBe(false);
  expect(servesDataDir(other, { root: t.data, isDefault: true })).toBe(false);
});

test("the browse daemon's check for a gone Ardia never looks at processes", async () => {
  const failure = await resolveInstance({ data_dir: t.data }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ControlMissing);
  expect(messageOf(failure)).toMatch(/^Ardia isn't running/);
});

test.skipIf(NOT_LINUX)("a command with no data dir knows a browser launched on either installed folder", () => {
  const gpui = path.join(t.root, ".local/share/ardia-gpui");
  const launch = (dir: string) => exactLaunch(`/usr/lib/ardia/ardia\0--data-dir=${dir}\0`, "");
  for (const dir of [gpui, installedDataDir()]) expect(servesDataDir(launch(dir), dataTarget())).toBe(true);
  expect(servesDataDir(launch(t.data), dataTarget())).toBe(false);
  expect(servesDataDir(launch(gpui), dataTarget(installedDataDir()))).toBe(false);
});

test("ardia browse retries a refusing socket whose control file holds no token", async () => {
  const file = controlFilePath(t.data, undefined, true);
  folder(path.dirname(file));
  writeFileSync(file, JSON.stringify({ port: 9, browser: "/devtools/browser/x", pid: process.pid }), { mode: 0o600 });
  await refusingSocket(path.join(t.data, "ArdiaControl.sock"));
  const watch = watching(true);
  const failure = await resolve({ ws: null, port: null, data_dir: t.data }, null, watch).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ControlMissing);
  expect(messageOf(failure)).toContain("ECONNREFUSED");
  expect(watch.clock()).toBe(WAITED);
});

test("ardia browse asks again on the same connection until Ardia's DevTools connection runs", async () => {
  const file = path.join(t.data, "ArdiaControl.sock");
  let connections = 0;
  let refusals = ["The DevTools token connection isn't running.", "The DevTools token connection isn't running."];
  const server = net.createServer((socket) => {
    connections += 1;
    let text = "";
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      const lines = (text += chunk).split("\n");
      text = lines.pop() as string;
      for (const line of lines) {
        const { id, method } = JSON.parse(line) as { id: number; method: string };
        const refusal = method === "hello" ? undefined : refusals.shift();
        const reply = refusal === undefined ? { result: method === "hello" ? { app: "Ardia", version: "9.9", protocol: 4 } : "granted" } : { error: { code: "failed", message: refusal } };
        socket.write(`${JSON.stringify({ id, ...reply })}\n`);
      }
    });
  });
  await new Promise<void>((ready) => server.listen(file, ready));
  const ask = () => controlGrant(file, null, "control.devtoolsEndpoint", null, 10, null);
  try {
    expect(await ask()).toBe("granted");
    expect([connections, refusals]).toEqual([1, []]);
    releaseControlGrant(file, null, "control.devtoolsEndpoint");
    refusals = ["Ardia couldn't read the DevTools token.", "unused"];
    expect(await failing(ask())).toContain("couldn't read the DevTools token");
    expect([connections, refusals]).toEqual([2, ["unused"]]);
  } finally {
    releaseControlGrant(file, null, "control.devtoolsEndpoint");
    server.close();
  }
});

test("asking again for Ardia's DevTools connection spends one time limit, not a new one each time", async () => {
  const left: number[] = [];
  const refuse = async (timeout: number) => {
    left.push(timeout);
    await new Promise((settle) => setTimeout(settle, 150));
    throw new ControlRefused("failed", "The DevTools token connection isn't running.");
  };
  expect(await failing(onceDevToolsRun(refuse, 2, null))).toContain("isn't running");
  expect(left.length).toBeGreaterThan(1);
  left.reduce((before, now) => {
    expect(before - now).toBeGreaterThan(0.2);
    return now;
  });
  expect(left.at(-1)).toBeGreaterThan(0);
});

test.skipIf(NOT_LINUX)("with a pid it can't signal, ardia browse names the socket that refuses, not the missing one", async () => {
  const root = folder(installedDataDir());
  const file = path.join(root, "ArdiaControl.json");
  writeFileSync(file, JSON.stringify({ port: 9, browser: "/devtools/browser/x", token: "t".repeat(32), pid: process.pid }), { mode: 0o600 });
  const denied = () => {
    throw Object.assign(new Error("EPERM"), { code: "EPERM", errno: -1 });
  };
  const candidates = announcePaths(file);
  expect(candidates.length).toBe(2);
  const said = async () => messageOf(await fromControl(file, null, undefined, denied).catch((error: unknown) => error));
  expect(await said()).toContain(`there's no ${candidates[0]}`);
  for (const refusing of candidates) {
    folder(path.dirname(refusing));
    await refusingSocket(refusing);
    expect(await said()).toContain(`nothing accepts on ${refusing}`);
    rmSync(refusing);
  }
});

test("a hook names the socket that refuses, in either order", async () => {
  const refusing = path.join(t.data, "ArdiaControl.sock");
  const missing = path.join(t.root, "ArdiaControl.sock");
  await refusingSocket(refusing);
  for (const files of [[missing, refusing], [refusing, missing]] as const) expect(await failing(stream(files, watching(false)))).toContain(`nothing accepts on ${refusing}`);
});

test("ardia browse stops asking for the DevTools connection after 2 s, also when a retry would start just past them", async () => {
  let asked = 0;
  const refuse = async () => {
    asked += 1;
    if (asked === 2) await new Promise((settle) => setTimeout(settle, 1850));
    throw new ControlRefused("failed", "The DevTools token connection isn't running.");
  };
  expect(await failing(onceDevToolsRun(refuse, 30, null))).toContain("isn't running");
  expect(asked).toBe(2);
});

test.skipIf(process.getuid?.() === 0)("a connection that broke never leads to the saved token, even if the socket's folder is closed off meanwhile", async () => {
  const root = path.join(t.root, "elsewhere");
  const file = controlFilePath(folder(root), undefined, true);
  folder(path.dirname(file));
  writeFileSync(file, JSON.stringify({ port: 9, browser: "/devtools/browser/x", token: "t".repeat(32), pid: process.pid }), { mode: 0o600 });
  const outer = path.dirname(announcePaths(file, undefined, root)[0]);
  const closedOff = (error: Error) => async () => {
    chmodSync(outer, 0);
    throw error;
  };
  const outcome = async (error: Error) => {
    try {
      return await fromControl(file, null, closedOff(error), undefined, root).then(() => "the saved token", messageOf);
    } finally {
      chmodSync(outer, 0o700);
    }
  };
  expect(await outcome(new SocketFull(true))).toContain("Too many programs are connected to Ardia");
  expect(await outcome(new NotConnected("the control socket isn't there"))).toBe("the saved token");
});

test("a control file whose pid now belongs to someone else counts as not open yet", async () => {
  controlFile(t.data);
  const denied = () => {
    throw Object.assign(new Error("EPERM"), { code: "EPERM", errno: -1 });
  };
  await expect(fromControl(controlFilePath(t.data, undefined, true), null, undefined, denied, t.data)).rejects.toBeInstanceOf(ControlMissing);
  writeFileSync(path.join(t.data, "ArdiaControl.sock"), "");
  const blocked = await fromControl(controlFilePath(t.data, undefined, true), null, undefined, denied, t.data).catch((error: unknown) => error);
  expect(messageOf(blocked)).toContain("isn't a socket");
  expect(blocked).not.toBeInstanceOf(ControlMissing);
});

test("a launch and a command that name one folder through a symlink match", () => {
  const real = folder(path.join(t.root, "real dir"));
  const link = path.join(t.root, "link");
  symlinkSync(real, link);
  const launch = (dir: string) => exactLaunch(`/usr/lib/ardia/chrome\0--data-dir\0${dir}\0`, "");
  expect(servesDataDir(launch(real), { root: link, isDefault: false })).toBe(true);
  expect(servesDataDir(launch(link), { root: real, isDefault: false })).toBe(true);
  expect(servesDataDir(launch(link), { root: t.data, isDefault: false })).toBe(false);
  expect(servesDataDir(`/A.app/Contents/MacOS/Ardia --data-dir ${link} HOME=/Users/me`, { root: real, isDefault: false })).toBe(true);
  expect(servesDataDir(`/A.app/Contents/MacOS/Ardia --data-dir ${link}2 HOME=/Users/me`, { root: real, isDefault: false })).toBe(false);
});

const TASKS = '"Ardia.exe","4242","Console","1","200,000 K"';

test("the Windows startup probe asks tasklist, then PowerShell, without blocking", async () => {
  const asked: string[] = [];
  const answer = (details: string | null) => async (ask: Ask) => {
    asked.push(path.win32.basename(ask.command));
    return asked.length === 1 ? TASKS : details;
  };
  const target = { root: "C:\\data", isDefault: false };
  expect(await browserSeen(target, STARTUP_GRACE, undefined, "win32", answer('4242 3 "C:\\Ardia\\Ardia.exe" --data-dir C:\\data'))).toMatchObject({ running: true, uptime: expect.closeTo(3, 0) });
  expect(asked).toEqual(["tasklist.exe", "powershell.exe"]);
  asked.length = 0;
  expect(await browserSeen(target, STARTUP_GRACE, undefined, "win32", answer(null))).toEqual({ running: true, uptime: null });
  expect(await browserSeen(target, STARTUP_GRACE, undefined, "win32", async () => "")).toEqual({ running: false });
});

test("cancelling during the Windows probe asks nothing more", async () => {
  const controller = new AbortController();
  let asked = 0;
  const seen = await browserSeen(undefined, STARTUP_GRACE, controller.signal, "win32", async () => {
    asked += 1;
    controller.abort();
    return TASKS;
  });
  expect([seen, asked]).toEqual([{ running: false }, 1]);
});

test("a slow process probe and a sleep both end as soon as they are cancelled", async () => {
  const slow = { command: "/bin/sleep", args: ["5"], timeout: 5000 };
  for (const work of [(signal: AbortSignal) => answerOf(slow, signal), (signal: AbortSignal) => SYSTEM_WATCH.sleep(5000, signal)]) {
    const controller = new AbortController();
    const started = performance.now();
    setTimeout(() => controller.abort(), 50);
    expect(await work(controller.signal)).toBeFalsy();
    expect(performance.now() - started).toBeLessThan(2000);
    expect(await work(controller.signal)).toBeFalsy();
    expect(performance.now() - started).toBeLessThan(2000);
  }
  expect(await answerOf({ command: "/bin/echo", args: ["up"], timeout: 5000 })).toBe("up\n");
  expect(await answerOf({ command: "/bin/sleep", args: ["5"], timeout: 50 })).toBeNull();
});
