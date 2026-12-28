import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import "./libc-loaded.ts";
import { announcePath, announcePaths } from "../src/browse/daemon/announce.ts";
import { controlFilePath, DEVTOOLS_ENDPOINT_METHOD, fromControl, resolve } from "../src/browse/endpoint.ts";
import { endpointKey } from "../src/browse/request.ts";
import { NotConnected, releaseControlGrant, releaseControlGrants, SocketFull, UnsafeSocket } from "../src/browse/state/apptabs.ts";
import { call, ControlFailure, type Failure, HELLO_WAIT, socketFiles } from "../src/control.ts";
import { agentPaths, serviceUnit } from "../src/hooks/agent.ts";
import { hooksFile } from "../src/hooks/cli.ts";
import { hooksService } from "../src/hooks/commands.ts";
import { watchHooks } from "../src/hooks/service.ts";
import { SOCKET_FULL } from "../src/full-socket.ts";
import { LINUX } from "../src/paths.ts";
import { socketOrder } from "../src/socket-folder.ts";
import { connectStream } from "../src/stream.ts";
import { FakeArdia, until } from "./fake-ardia.ts";

const linuxTest = LINUX ? test : test.skip;
const scratch = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "lsf-")));
process.on("exit", () => fs.rmSync(scratch, { recursive: true, force: true }));
let counter = 0;

const VARIABLES = ["HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "ARDIA_CONFIG_HOME", "ARDIA_DATA_DIR", "ARDIA_CLI_HOME", "ARDIA_WS", "ARDIA_PORT", "ARDIA_CDP_URL"] as const;
type Env = Partial<Record<(typeof VARIABLES)[number], string>>;

async function withEnv<T>(values: Env, work: () => Promise<T> | T): Promise<T> {
  const saved = VARIABLES.map((name) => [name, process.env[name]] as const);
  for (const name of VARIABLES) {
    const value = values[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await work();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function home(): string {
  counter += 1;
  const dir = path.join(scratch, `h${counter}`);
  fs.mkdirSync(dir);
  return dir;
}

async function serve(folder: string, label: string): Promise<FakeArdia> {
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const server = new FakeArdia(path.join(folder, "ArdiaControl.sock"));
  server.replies.set("windows", () => [{ id: label }]);
  return server.start();
}

function text(failure: Failure): string {
  return "message" in failure && failure.message !== undefined ? failure.message : failure.kind;
}

async function windows(dataDir?: string): Promise<string[]> {
  try {
    const listed = await call(dataDir, "windows", undefined);
    return (listed as Map<string, string>[]).map((window) => window.get("id") as string);
  } catch (error) {
    throw new Error(error instanceof ControlFailure ? text(error.failure) : String(error));
  }
}

linuxTest("the Linux app keeps its socket in ~/.local/share/ardia-gpui, and the ardia command answers there", async () => {
  const root = home();
  const server = await serve(path.join(root, ".local", "share", "ardia-gpui"), "gpui");
  try {
    await withEnv({ HOME: root }, async () => {
      assert.deepEqual(await windows(), ["gpui"]);
    });
    assert.equal(server.of("hello").length, 1);
    assert.equal(server.of("windows").length, 1);
  } finally {
    await server.stop();
  }
});

linuxTest("XDG_DATA_HOME moves the app's folder, and an empty one counts as unset", async () => {
  const root = home();
  const moved = await serve(path.join(root, "data", "ardia-gpui"), "xdg");
  const usual = await serve(path.join(root, ".local", "share", "ardia-gpui"), "gpui");
  try {
    await withEnv({ HOME: root, XDG_DATA_HOME: path.join(root, "data") }, async () => {
      assert.deepEqual(await windows(), ["xdg"]);
    });
    await withEnv({ HOME: root, XDG_DATA_HOME: "" }, async () => {
      assert.deepEqual(await windows(), ["gpui"]);
    });
  } finally {
    await moved.stop();
    await usual.stop();
  }
});

linuxTest("an Ardia that still keeps its socket in the old ~/.config/ardia folder keeps answering", async () => {
  const root = home();
  const server = await serve(path.join(root, ".config", "ardia"), "webui");
  const elsewhere = await serve(path.join(root, "config-home", "ardia"), "config-home");
  try {
    await withEnv({ HOME: root }, async () => {
      assert.deepEqual(await windows(), ["webui"]);
    });
    await withEnv({ HOME: root, XDG_CONFIG_HOME: path.join(root, "config-home") }, async () => {
      assert.deepEqual(await windows(), ["config-home"]);
    });
    await withEnv({ HOME: root, ARDIA_CONFIG_HOME: path.join(root, "config-home") }, async () => {
      assert.deepEqual(await windows(), ["config-home"]);
    });
  } finally {
    await server.stop();
    await elsewhere.stop();
  }
});

linuxTest("with a socket in both folders, the app's own folder wins", async () => {
  const root = home();
  const old = await serve(path.join(root, ".config", "ardia"), "webui");
  const current = await serve(path.join(root, ".local", "share", "ardia-gpui"), "gpui");
  try {
    await withEnv({ HOME: root }, async () => {
      assert.deepEqual(await windows(), ["gpui"]);
    });
    assert.equal(old.connections, 0);
  } finally {
    await old.stop();
    await current.stop();
  }
});

linuxTest("a folder named with --data-dir or ARDIA_DATA_DIR is the only one looked in", async () => {
  const root = home();
  const app = await serve(path.join(root, ".local", "share", "ardia-gpui"), "gpui");
  const named = path.join(root, "scratch");
  fs.mkdirSync(named, { mode: 0o700 });
  try {
    await withEnv({ HOME: root }, async () => {
      await assert.rejects(windows(named), (error: Error) => error.message.endsWith(`(no ArdiaControl.sock in ${named})`));
    });
    await withEnv({ HOME: root, ARDIA_DATA_DIR: named }, async () => {
      await assert.rejects(windows(), (error: Error) => error.message.endsWith(`(no ArdiaControl.sock in ${named})`));
    });
    const scratchServer = await serve(named, "named");
    try {
      await withEnv({ HOME: root, ARDIA_DATA_DIR: named }, async () => {
        assert.deepEqual(await windows(), ["named"]);
      });
    } finally {
      await scratchServer.stop();
    }
    assert.equal(app.connections, 0);
  } finally {
    await app.stop();
  }
});

linuxTest("naming the old ~/.config/ardia folder itself with --data-dir or ARDIA_DATA_DIR uses only that folder's socket", async () => {
  const root = home();
  const old = path.join(root, ".config", "ardia");
  const named = await serve(old, "named");
  const app = await serve(path.join(root, ".local", "share", "ardia-gpui"), "gpui");
  try {
    await withEnv({ HOME: root }, async () => {
      assert.deepEqual(await windows(old), ["named"]);
      assert.deepEqual(await windows("~/.config/ardia"), ["named"]);
    });
    await withEnv({ HOME: root, ARDIA_DATA_DIR: old }, async () => {
      assert.deepEqual(await windows(), ["named"]);
    });
    assert.equal(app.connections, 0);
  } finally {
    await named.stop();
    await app.stop();
  }
});

test("the hooks service unit pins the data home the installing shell resolves, so a systemd manager's own XDG_DATA_HOME can't move it", async () => {
  const root = home();
  const unit = (values: Env) => withEnv(values, () => serviceUnit(agentPaths(true), "/x/ardia", "/usr/bin"));
  assert.ok((await unit({ HOME: root, XDG_DATA_HOME: "/srv/data" })).includes('"XDG_DATA_HOME=/srv/data"'));
  const usual = `"XDG_DATA_HOME=${path.join(root, ".local", "share")}"`;
  assert.ok((await unit({ HOME: root })).includes(usual));
  assert.ok((await unit({ HOME: root, XDG_DATA_HOME: "" })).includes(usual));
  assert.ok(!(await unit({ HOME: root })).includes("ARDIA_CLI_HOME"));
  assert.ok(!(await unit({ HOME: root, XDG_DATA_HOME: "/srv/data" })).includes("ARDIA_CLI_HOME"));
});

test("a relative XDG_DATA_HOME, which the CLI home ignores, doesn't move the hooks service's CLI home", async () => {
  const root = home();
  const unit = await withEnv({ HOME: root, XDG_DATA_HOME: "some/data" }, () => serviceUnit(agentPaths(true), "/x/ardia", "/usr/bin"));
  assert.ok(unit.includes(`"ARDIA_CLI_HOME=${path.join(root, ".local", "share", "ardia", "cli")}"`), unit);
});

linuxTest("a hooks service started by a manager with another XDG_DATA_HOME still reaches the app the installing shell reaches", async () => {
  const root = home();
  const shell = await serve(path.join(root, ".local", "share", "ardia-gpui"), "shell");
  const manager = await serve(path.join(root, "manager-data", "ardia-gpui"), "manager");
  try {
    const pinned = await withEnv({ HOME: root }, () => pinnedDataHome(serviceUnit(agentPaths(true), "/x/ardia", "/usr/bin")));
    await withEnv({ HOME: root, XDG_DATA_HOME: pinned }, async () => {
      assert.deepEqual(await windows(), ["shell"]);
    });
    assert.equal(manager.connections, 0);
  } finally {
    await shell.stop();
    await manager.stop();
  }
});

function pinnedDataHome(unit: string): string {
  const found = /"XDG_DATA_HOME=([^"]*)"/u.exec(unit);
  assert.ok(found, "the unit pins XDG_DATA_HOME");
  return found[1] as string;
}

linuxTest("the hooks service keeps a '..' behind a symlink in XDG_DATA_HOME for the kernel to resolve, as the shell's own ardia does", async () => {
  const root = home();
  const child = path.join(root, "real", "child");
  fs.mkdirSync(child, { recursive: true });
  fs.symlinkSync(child, path.join(root, "link"));
  const given = `${root}/link/../data`;
  const server = await serve(path.join(root, "real", "data", "ardia-gpui"), "behind-the-link");
  try {
    await withEnv({ HOME: root, XDG_DATA_HOME: given }, async () => {
      assert.deepEqual(await windows(), ["behind-the-link"]);
    });
    const pinned = await withEnv({ HOME: root, XDG_DATA_HOME: given }, () => pinnedDataHome(serviceUnit(agentPaths(true), "/x/ardia", "/usr/bin")));
    assert.deepEqual(fs.readdirSync(pinned), ["ardia-gpui"]);
    await withEnv({ HOME: root, XDG_DATA_HOME: pinned }, async () => {
      assert.deepEqual(await windows(), ["behind-the-link"]);
    });
  } finally {
    await server.stop();
  }
});

test("the hooks service keeps a relative XDG_DATA_HOME relative and starts in the installing shell's directory, so its socket path stays as short as the shell's", async () => {
  const root = home();
  const unit = await withEnv({ HOME: root, XDG_DATA_HOME: "some/data" }, () => serviceUnit(agentPaths(true), "/x/ardia", "/usr/bin"));
  assert.equal(pinnedDataHome(unit), "some/data");
  assert.ok(unit.includes(`\nWorkingDirectory=${process.cwd()}\n`), unit);
  assert.ok(unit.includes(`"ARDIA_CLI_HOME=${path.join(root, ".local", "share", "ardia", "cli")}"`), unit);
  const absolute = await withEnv({ HOME: root, XDG_DATA_HOME: "/srv/data" }, () => serviceUnit(agentPaths(true), "/x/ardia", "/usr/bin"));
  assert.ok(absolute.includes(`\nWorkingDirectory=${root}\n`), absolute);
});

linuxTest("with no socket anywhere, the line names the folder of the Ardia that was installed", async () => {
  const modern = home();
  fs.mkdirSync(path.join(modern, ".local", "share", "ardia-gpui"), { recursive: true, mode: 0o700 });
  await withEnv({ HOME: modern }, async () => {
    await assert.rejects(windows(), (error: Error) => error.message.endsWith(`(no ArdiaControl.sock in ${path.join(modern, ".local", "share", "ardia-gpui")})`));
  });
  const old = home();
  fs.mkdirSync(path.join(old, ".config", "ardia"), { recursive: true, mode: 0o700 });
  await withEnv({ HOME: old }, async () => {
    await assert.rejects(windows(), (error: Error) => error.message.endsWith(`(no ArdiaControl.sock in ${path.join(old, ".config", "ardia")})`));
  });
  const fresh = home();
  await withEnv({ HOME: fresh }, async () => {
    await assert.rejects(windows(), (error: Error) => error.message.includes(`no ArdiaControl.sock in ${path.join(fresh, ".local", "share", "ardia-gpui")}`));
  });
});

linuxTest("browse announces itself to the app's socket, not to one beside the control file it read in ~/.config/ardia", async () => {
  const root = home();
  const old = path.join(root, ".config", "ardia");
  const current = path.join(root, ".local", "share", "ardia-gpui");
  const file = path.join(old, "ArdiaControl.json");
  await withEnv({ HOME: root }, async () => {
    fs.mkdirSync(old, { recursive: true, mode: 0o700 });
    assert.equal(announcePath(file, true), path.join(old, "ArdiaControl.sock"));
    const server = await serve(current, "gpui");
    try {
      assert.equal(announcePath(file, true), path.join(current, "ArdiaControl.sock"));
      const scratchFile = path.join(root, "scratch", "ArdiaControl.json");
      assert.equal(announcePath(scratchFile, true), path.join(root, "scratch", "ArdiaControl.sock"));
    } finally {
      await server.stop();
    }
  });
  assert.equal(announcePath("/Users/me/Library/Application Support/com.ardia.browser/Chromium/ArdiaControl.json", false), "/Users/me/Library/Application Support/com.ardia.browser/ArdiaControl.sock");
});

function staleSocket(folder: string): string {
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = path.join(folder, "ArdiaControl.sock");
  const left = spawnSync(process.execPath, ["-e", `require("node:net").createServer().listen(${JSON.stringify(file)}, () => process.kill(process.pid, "SIGKILL"))`], { timeout: 10_000 });
  assert.equal(left.signal, "SIGKILL");
  assert.ok(fs.lstatSync(file).isSocket(), "a killed app leaves its socket file behind");
  return file;
}

test("a socket file nothing accepts on is passed over for the next one that answers", async () => {
  const root = home();
  const stale = staleSocket(path.join(root, "crashed"));
  const live = await serve(path.join(root, "running"), "running");
  try {
    const connection = await connectStream([stale, path.join(root, "running", "ArdiaControl.sock")], null);
    connection.close();
    assert.equal(live.of("hello").length, 1);
    await assert.rejects(connectStream([stale], null), (error: Error) => error.message.includes("Ardia isn't running"));
  } finally {
    await live.stop();
  }
});

linuxTest("a socket a crashed app left in ardia-gpui doesn't hide an Ardia answering in ~/.config/ardia", async () => {
  const root = home();
  staleSocket(path.join(root, ".local", "share", "ardia-gpui"));
  const old = await serve(path.join(root, ".config", "ardia"), "webui");
  try {
    await withEnv({ HOME: root }, async () => {
      assert.deepEqual(await windows(), ["webui"]);
    });
  } finally {
    await old.stop();
  }
});

linuxTest("browse asks the next socket for its DevTools endpoint when the app's own one is a crashed app's leftover", async () => {
  const root = home();
  const old = path.join(root, ".config", "ardia");
  const app = staleSocket(path.join(root, ".local", "share", "ardia-gpui"));
  const beside = staleSocket(old);
  const file = path.join(old, "ArdiaControl.json");
  fs.writeFileSync(file, JSON.stringify({ port: 9222, browser: "/devtools/browser/abc", pid: process.pid, generation: 3 }), { mode: 0o600 });
  const asked: string[] = [];
  const endpoint = await withEnv({ HOME: root }, () =>
    fromControl(file, null, async (socket) => {
      asked.push(socket);
      if (socket === app) throw new NotConnected("nothing accepts");
      return { port: 9222, token: "s".repeat(43), generation: 3 };
    }),
  );
  assert.deepEqual(asked, [app, beside]);
  assert.ok(endpoint.ws.startsWith("ws://127.0.0.1:9222/devtools/browser/abc"));
  assert.equal(endpoint.control, beside);
});

linuxTest("browse passes over an app socket the user may not connect to, as the control commands do, for the next one that answers", async () => {
  const root = home();
  const old = path.join(root, ".config", "ardia");
  const appFolder = path.join(root, ".local", "share", "ardia-gpui");
  fs.mkdirSync(appFolder, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(appFolder, "ArdiaControl.sock"), "not a socket the user's Ardia made");
  const server = await serve(old, "webui");
  server.replies.set("control.devtoolsEndpoint", () => ({ port: 9222, token: "s".repeat(43), generation: 3 }));
  const file = path.join(old, "ArdiaControl.json");
  fs.writeFileSync(file, JSON.stringify({ port: 9222, browser: "/devtools/browser/abc", pid: process.pid, generation: 3 }), { mode: 0o600 });
  try {
    await withEnv({ HOME: root }, async () => {
      assert.deepEqual(await windows(), ["webui"]);
      const endpoint = await fromControl(file, null);
      assert.equal(endpoint.control, path.join(old, "ArdiaControl.sock"));
      assert.ok(endpoint.ws.endsWith(`token=${"s".repeat(43)}`));
    });
    assert.equal(server.of("control.devtoolsEndpoint").length, 1);
  } finally {
    releaseControlGrant(path.join(old, "ArdiaControl.sock"), null, DEVTOOLS_ENDPOINT_METHOD);
    await server.stop();
  }
});

const TOKEN = "f".repeat(43);

function writeControl(file: string, pid: number, token?: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ port: 9222, browser: "/devtools/browser/abc", pid, generation: 3, ...(token === undefined ? {} : { token }) }), { mode: 0o600 });
}

function granting(server: FakeArdia): FakeArdia {
  server.replies.set("control.devtoolsEndpoint", () => ({ port: 9222, token: TOKEN, generation: 3 }));
  return server;
}

const FOREIGN_ARDIA = `
const net = require("node:net");
const server = net.createServer((socket) => {
  let buffer = "";
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    buffer += chunk;
    for (let end = buffer.indexOf("\\n"); end >= 0; end = buffer.indexOf("\\n")) {
      const request = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      const result = request.method === "hello" ? { app: "Ardia", version: "9.9", protocol: 4 } : { port: 9222, token: "${TOKEN}", generation: 3 };
      socket.write(JSON.stringify({ id: request.id, result }) + "\\n");
    }
  });
});
server.listen(process.env.FAKE_SOCKET, () => process.stdout.write("ready\\n"));
`;

async function foreignArdia(folder: string): Promise<{ pid: number; stop(): Promise<void> }> {
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const child: ChildProcess = spawn(process.execPath, ["-e", FOREIGN_ARDIA], { env: { ...process.env, FAKE_SOCKET: path.join(folder, "ArdiaControl.sock") }, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((ready, failed) => {
    child.stdout?.on("data", (chunk: Buffer) => chunk.toString().includes("ready") && ready());
    child.once("exit", () => failed(new Error("the foreign Ardia exited")));
  });
  return {
    pid: child.pid as number,
    stop: () =>
      new Promise<void>((done) => {
        if (child.exitCode !== null) return done();
        child.once("exit", () => done());
        child.kill("SIGKILL");
      }),
  };
}

const eperm = () => {
  const error: NodeJS.ErrnoException = new Error("EPERM");
  error.code = "EPERM";
  throw error;
};

test("browse doesn't greet a socket served by another process than the one in the control file, and keeps no control socket for it", async () => {
  const root = home();
  const file = controlFilePath(root);
  const other = await foreignArdia(path.join(root, "other"));
  const beside = await new FakeArdia(announcePath(file)).start();
  try {
    writeControl(file, other.pid, "t".repeat(43));
    const endpoint = await fromControl(file, null);
    assert.equal(beside.of("hello").length, 0);
    assert.equal(endpoint.control, null);
    assert.ok(endpoint.ws.endsWith(`token=${"t".repeat(43)}`));
  } finally {
    releaseControlGrants();
    await beside.stop();
    await other.stop();
  }
});

linuxTest("with the old app owning ~/.config/ardia and another Ardia in ardia-gpui, browse is granted by and keeps the socket of the control file's own process", async () => {
  const root = home();
  const old = path.join(root, ".config", "ardia");
  const webui = await foreignArdia(old);
  const gpui = granting(await serve(path.join(root, ".local", "share", "ardia-gpui"), "gpui"));
  const file = path.join(old, "ArdiaControl.json");
  try {
    writeControl(file, webui.pid);
    await withEnv({ HOME: root }, async () => {
      const endpoint = await fromControl(file, null);
      assert.equal(endpoint.control, path.join(old, "ArdiaControl.sock"));
      releaseControlGrants();
      const dialed = gpui.connections;
      const probed = await fromControl(file, null, undefined, eperm);
      assert.equal(probed.control, path.join(old, "ArdiaControl.sock"));
      assert.equal(gpui.connections, dialed + 1, "only the sandbox probe dials ardia-gpui");
    });
    assert.equal(gpui.of("hello").length, 0);
  } finally {
    releaseControlGrants();
    await gpui.stop();
    await webui.stop();
  }
});

linuxTest("a socket that is full after a connection broke is the reason given, not an unsafe one tried before it", async () => {
  const root = home();
  const file = path.join(root, ".config", "ardia", "ArdiaControl.json");
  writeControl(file, process.pid, "t".repeat(43));
  let tried = 0;
  const call = () => {
    tried += 1;
    return Promise.reject(tried === 1 ? new UnsafeSocket() : new SocketFull(true));
  };
  const error = await withEnv({ HOME: root }, () => fromControl(file, null, call).catch((thrown: Error) => thrown));
  assert.equal(tried, 2);
  assert.equal((error as Error).message, SOCKET_FULL);
});

linuxTest("naming the old ~/.config/ardia folder itself to browse with --data-dir or ARDIA_DATA_DIR uses only that folder's socket", async () => {
  const root = home();
  const old = path.join(root, ".config", "ardia");
  const named = granting(await serve(old, "named"));
  const app = granting(await serve(path.join(root, ".local", "share", "ardia-gpui"), "gpui"));
  writeControl(path.join(old, "ArdiaControl.json"), process.pid);
  const besideSocket = path.join(old, "ArdiaControl.sock");
  try {
    await withEnv({ HOME: root }, async () => {
      assert.equal((await resolve({ data_dir: old }, null)).control, besideSocket);
      releaseControlGrants();
      assert.equal((await resolve({ data_dir: "~/.config/ardia" }, null)).control, besideSocket);
      releaseControlGrants();
    });
    await withEnv({ HOME: root, ARDIA_DATA_DIR: old }, async () => {
      assert.equal((await resolve({}, null)).control, besideSocket);
      releaseControlGrants();
      assert.equal((await fromControl(path.join(old, "ArdiaControl.json"), null, undefined, eperm, old)).control, besideSocket);
    });
    assert.equal(app.connections, 0);
    await withEnv({ HOME: root }, async () => {
      assert.equal((await resolve({}, null)).control, path.join(root, ".local", "share", "ardia-gpui", "ArdiaControl.sock"));
    });
  } finally {
    releaseControlGrants();
    await named.stop();
    await app.stop();
  }
});

test("both folders stay in the attempt list; which exists only decides the one tried and reported first", () => {
  const root = home();
  const first = path.join(root, "first", "ArdiaControl.sock");
  const second = path.join(root, "second", "ArdiaControl.sock");
  assert.deepEqual(socketOrder([first, second]), [first, second]);
  fs.mkdirSync(path.dirname(second));
  assert.deepEqual(socketOrder([first, second]), [second, first]);
  fs.mkdirSync(path.dirname(first));
  fs.writeFileSync(first, "");
  assert.deepEqual(socketOrder([first, second]), [first, second]);
});

linuxTest("browse passes over a regular file or a symlink in ardia-gpui without connecting through it, and reaches the old folder's Ardia", async () => {
  const root = home();
  const old = path.join(root, ".config", "ardia");
  const appFolder = path.join(root, ".local", "share", "ardia-gpui");
  const beside = granting(await serve(old, "webui"));
  const target = granting(await serve(path.join(root, "target"), "target"));
  const file = path.join(old, "ArdiaControl.json");
  writeControl(file, process.pid);
  try {
    fs.mkdirSync(appFolder, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(appFolder, "ArdiaControl.sock"), "");
    await withEnv({ HOME: root }, async () => {
      assert.equal((await fromControl(file, null)).control, path.join(old, "ArdiaControl.sock"));
    });
    releaseControlGrants();
    fs.rmSync(path.join(appFolder, "ArdiaControl.sock"));
    fs.symlinkSync(target.path, path.join(appFolder, "ArdiaControl.sock"));
    await withEnv({ HOME: root }, async () => {
      assert.equal((await fromControl(file, null)).control, path.join(old, "ArdiaControl.sock"));
    });
    assert.equal(target.connections, 0);
  } finally {
    releaseControlGrants();
    await beside.stop();
    await target.stop();
  }
});

linuxTest("when no socket answers, browse names the unusable entry rather than falling back past it", async () => {
  const root = home();
  const old = path.join(root, ".config", "ardia");
  staleSocket(path.join(root, ".local", "share", "ardia-gpui"));
  fs.mkdirSync(old, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(old, "ArdiaControl.sock"), "");
  const file = path.join(old, "ArdiaControl.json");
  writeControl(file, process.pid, "t".repeat(43));
  await withEnv({ HOME: root }, async () => {
    await assert.rejects(fromControl(file, null), (error: Error) => error.message.includes("isn't a socket the user owns"));
  });
});

function writeHooks(file: string, name: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ hooks: [{ name, on: "tab.opening", run: ["/bin/true"] }] }));
}

async function servedHooks(root: string, server: FakeArdia): Promise<{ names: string[]; lines: string[] }> {
  const lines: string[] = [];
  const log = { write: (text: string) => void lines.push(text), close: () => {} };
  return withEnv({ HOME: root }, async () => {
    const { service, watch, watched } = hooksService(undefined, log, HELLO_WAIT, { start: 0.05, max: 0.1 });
    let stopped = false;
    const running = Promise.all([watchHooks(watched, watch, () => stopped, 0.05), service.runForever()]);
    try {
      await until(() => server.of("subscribe").some((request) => Array.isArray(request.params?.hooks)));
    } finally {
      stopped = true;
      await service.stop();
      await running;
    }
    const sent = server.of("subscribe").at(-1)?.params?.hooks as { name: string }[];
    return { names: sent.map((hook) => hook.name), lines };
  });
}

linuxTest("the hooks runner serves the hooks.json of the app it reaches: ~/.config/ardia/hooks.json for ardia-gpui, config/hooks.json in the old folder", async () => {
  const root = home();
  const gpuiHooks = path.join(root, ".config", "ardia", "hooks.json");
  const oldHooks = path.join(root, ".config", "ardia", "config", "hooks.json");
  writeHooks(gpuiHooks, "gpui-served");
  writeHooks(oldHooks, "old-served");
  const appFolder = path.join(root, ".local", "share", "ardia-gpui");
  await withEnv({ HOME: root }, () => {
    assert.equal(hooksFile(undefined), oldHooks);
  });
  const gpui = await serve(appFolder, "gpui");
  try {
    await withEnv({ HOME: root }, () => {
      assert.equal(hooksFile(undefined), gpuiHooks);
      assert.equal(hooksFile(path.join(root, "scratch")), path.join(root, "scratch", "config", "hooks.json"));
    });
    const reached = await servedHooks(root, gpui);
    assert.deepEqual(reached.names, ["gpui-served"]);
    assert.ok(reached.lines.includes(`ardia hooks run: watching ${gpuiHooks}`), reached.lines.join("\n"));
  } finally {
    await gpui.stop();
  }
  fs.rmSync(path.join(appFolder, "ArdiaControl.sock"), { force: true });
  staleSocket(appFolder);
  const old = await serve(path.join(root, ".config", "ardia"), "webui");
  try {
    const reached = await servedHooks(root, old);
    assert.deepEqual(reached.names, ["old-served"]);
    assert.ok(reached.lines.includes(`ardia hooks run: watching ${oldHooks}`), reached.lines.join("\n"));
    assert.ok(!old.of("subscribe").some((request) => JSON.stringify(request.params).includes("gpui-served")));
  } finally {
    await old.stop();
  }
});

linuxTest("browse runs a separate daemon for --data-dir or ARDIA_DATA_DIR naming ~/.config/ardia, since it resolves differently from plain browse", async () => {
  const root = home();
  const old = path.join(root, ".config", "ardia");
  const plain = { ws: undefined, port: undefined, dataDir: undefined };
  await withEnv({ HOME: root }, () => {
    const implicit = endpointKey(plain, old, {});
    assert.equal(implicit, `token:${old}`);
    assert.notEqual(endpointKey({ ...plain, dataDir: old }, old, {}), implicit);
    assert.notEqual(endpointKey(plain, old, { ARDIA_DATA_DIR: old }), implicit);
    assert.equal(endpointKey({ ...plain, dataDir: old }, old, {}), endpointKey(plain, old, { ARDIA_DATA_DIR: old }));
    const scratchRoot = path.join(root, "scratch");
    assert.equal(endpointKey({ ...plain, dataDir: scratchRoot }, scratchRoot, {}), `token:${scratchRoot}`);
  });
});

test("Linux pairs the GPUI control file, Chromium profiles and socket without escaping a named root", async () => {
  const { chromiumDir } = await import("../src/control-file.ts");
  const root = home();
  const old = path.join(root, "config", "ardia");
  const current = path.join(root, "data", "ardia-gpui");
  const named = path.join(root, "chosen");
  await withEnv({ HOME: root, XDG_CONFIG_HOME: path.join(root, "config"), XDG_DATA_HOME: path.join(root, "data") }, () => {
    const legacy = path.join(old, "ArdiaControl.json");
    const fresh = path.join(current, "Chromium", "ArdiaControl.json");
    writeControl(legacy, process.pid);
    assert.equal(controlFilePath(old, true), legacy);
    assert.equal(chromiumDir(old, true), old);
    writeControl(fresh, process.pid);
    assert.equal(controlFilePath(old, true), fresh);
    assert.equal(chromiumDir(old, true), path.dirname(fresh));
    assert.equal(announcePath(fresh, true), path.join(current, "ArdiaControl.sock"));
    assert.equal(controlFilePath(old, true, true), legacy);
    writeControl(path.join(named, "Chromium", "ArdiaControl.json"), process.pid);
    assert.equal(chromiumDir(named, true), path.join(named, "Chromium"));
    assert.equal(announcePath(controlFilePath(named, true), true), path.join(named, "ArdiaControl.sock"));
    const explicit = path.join(named, "Chromium");
    assert.deepEqual(announcePaths(controlFilePath(explicit, true, true), true, explicit), [path.join(explicit, "ArdiaControl.sock")]);
  });
});

linuxTest("a fresh GPUI profile resolves the same instance through browse and its socket", async () => {
  const root = home();
  const current = path.join(root, ".local", "share", "ardia-gpui");
  const server = granting(await serve(current, "gpui"));
  const file = path.join(current, "Chromium", "ArdiaControl.json");
  try {
    writeControl(file, process.pid);
    await withEnv({ HOME: root }, async () => {
      const { resolveInstance } = await import("../src/browse/endpoint.ts");
      const endpoint = await resolve({});
      assert.equal(endpoint.source, file);
      assert.equal(endpoint.control, path.join(current, "ArdiaControl.sock"));
      assert.equal(await resolveInstance({}), endpoint.instance);
    });
  } finally {
    releaseControlGrants();
    await server.stop();
  }
});

linuxTest("a missing GPUI socket checks the adopted control file without escaping an explicit data directory", async () => {
  const root = home();
  const current = path.join(root, ".local", "share", "ardia-gpui");
  const legacy = path.join(root, ".config", "ardia", "ArdiaControl.json");
  fs.mkdirSync(current, { recursive: true, mode: 0o700 });
  writeControl(legacy, process.pid);
  fs.chmodSync(legacy, 0o644);
  await withEnv({ HOME: root }, async () => {
    await assert.rejects(windows(), /ArdiaControl.json must be mode 0600/);
    const missingCurrent = (error: Error) => error.message.includes(current) && !error.message.includes("mode 0600");
    await assert.rejects(windows(current), missingCurrent);
    await withEnv({ HOME: root, ARDIA_DATA_DIR: current }, () => assert.rejects(windows(), missingCurrent));
    await assert.rejects(connectStream(socketFiles(undefined), null), /ArdiaControl.json must be mode 0600/);
    writeControl(path.join(current, "Chromium", "ArdiaControl.json"), process.pid);
    await assert.rejects(windows(), missingCurrent);
    await assert.rejects(windows(path.dirname(legacy)), /ArdiaControl.json must be mode 0600/);
  });
});
