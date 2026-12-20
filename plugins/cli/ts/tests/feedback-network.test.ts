import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createServer, type Server } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { lockHolder } from "./peers.ts";

const TS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROGRAM = process.env.ARDIA_TS_CLI ?? path.join(TS, "dist", "ardia-ts");

type Behaviour = (socket: import("node:net").Socket, request: string) => void;

async function serve(behaviour: Behaviour): Promise<[Server, number]> {
  const server = createServer((socket) => {
    let seen = "";
    socket.on("data", (chunk) => {
      seen += chunk.toString("latin1");
      if (seen.includes("\r\n\r\n")) behaviour(socket, seen);
    });
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return [server, (server.address() as import("node:net").AddressInfo).port];
}

async function feedback(port: number, home: string): Promise<{ status: number | null; out: string }> {
  const child = spawn(PROGRAM, ["feedback", "--title", "click did nothing", "the button stayed the same"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/usr/bin:/bin", HOME: home, ARDIA_CLI_HOME: path.join(home, "cli"), ARDIA_DATA_DIR: path.join(home, "data"), ARDIA_FEEDBACK_URL: `http://127.0.0.1:${port}` },
  });
  let out = "";
  child.stdout?.on("data", (chunk) => (out += chunk));
  const status = await new Promise<number | null>((resolve) => child.on("exit", resolve));
  return { status, out };
}

function slots(home: string): unknown {
  const usage = JSON.parse(fs.readFileSync(path.join(home, "cli", "Usage", "usage.json"), "utf8"));
  return usage.feedback;
}

for (const [name, behaviour] of [
  ["closes in the middle of the answer", (socket) => {
    socket.write("HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: 400\r\n\r\n{\"id\": \"FB-AB");
    setTimeout(() => socket.destroy(), 20);
  }],
  ["closes in the middle of a refusal", (socket) => {
    socket.write("HTTP/1.1 500 Oops\r\nContent-Length: 400\r\n\r\n{\"message\": \"no");
    setTimeout(() => socket.destroy(), 20);
  }],
  ["closes without answering", (socket) => socket.destroy()],
] as [string, Behaviour][]) {
  test(`a feedback service that ${name} leaves the report kept and the slot free`, async () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-feedback-")));
    fs.mkdirSync(path.join(home, "data"));
    const [server, port] = await serve(behaviour);
    try {
      const { status, out } = await feedback(port, home);
      assert.equal(status, 1, out);
      assert.match(out, /^Not sent: .*It's kept on this Mac: /);
      assert.deepEqual(slots(home), []);
      assert.equal(fs.readFileSync(path.join(home, "cli", "Usage", "feedback.jsonl"), "utf8").split("\n").filter(Boolean).length, 1);
    } finally {
      server.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
}

function waitFor(check: () => boolean, ms: number): Promise<void> {
  const until = Date.now() + ms;
  return new Promise((resolve, reject) => {
    const tick = () => (check() ? resolve() : Date.now() > until ? reject(new Error("timed out")) : setTimeout(tick, 20));
    tick();
  });
}

test("a report whose ardia died while uploading is sent again, not called a duplicate", async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-feedback-")));
  fs.mkdirSync(path.join(home, "data"));
  const attached = path.join(home, "notify-lines.log");
  fs.writeFileSync(attached, "inotify churn\n".repeat(64));
  let uploads = 0;
  let completed = 0;
  let stalled = true;
  const counted = new WeakSet<object>();
  const [server, port] = await serve((socket, request) => {
    const line = request.slice(0, request.indexOf("\r\n"));
    const answer = (status: string, body: string) =>
      socket.end(`HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    if (line.startsWith("PUT ")) {
      if (counted.has(socket)) return;
      counted.add(socket);
      uploads += 1;
      if (stalled) return;
      const length = Number(/content-length: (\d+)/i.exec(request)?.[1] ?? -1);
      assert.equal(length, fs.statSync(attached).size);
      return answer("200 OK", "{}");
    }
    if (line.includes("/complete")) {
      completed += 1;
      return answer("200 OK", "{\"name\": \"a tester\"}");
    }
    return answer("201 Created", "{\"id\": \"FB-TEST1\", \"upload_token\": \"token-abcdefgh\"}");
  });
  const run = () =>
    spawn(PROGRAM, ["feedback", "--kind", "slow", "--title", "watcher churns a core", "--attach", attached, "the cpu stays busy"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: "/usr/bin:/bin", HOME: home, ARDIA_CLI_HOME: path.join(home, "cli"), ARDIA_DATA_DIR: path.join(home, "data"), ARDIA_FEEDBACK_URL: `http://127.0.0.1:${port}` },
    });
  try {
    const first = run();
    await waitFor(() => uploads === 1, 10_000);
    first.kill("SIGKILL");
    await new Promise((resolve) => first.on("exit", resolve));
    assert.equal(completed, 0);
    stalled = false;
    const second = run();
    let out = "";
    second.stdout?.on("data", (chunk) => (out += chunk));
    const status = await new Promise<number | null>((resolve) => second.on("exit", resolve));
    assert.equal(status, 0, out);
    assert.match(out, /^Sent\. Reference FB-TEST1\./);
    assert.equal(completed, 1);
    const kept = slots(home) as Record<string, unknown>[];
    assert.equal(kept.length, 1);
    assert.equal("sending" in (kept[0] ?? {}), false);
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

async function holdUsageLock(home: string, ms: number): Promise<void> {
  const usage = path.join(home, "cli", "Usage");
  fs.mkdirSync(usage, { recursive: true, mode: 0o700 });
  const holder = await lockHolder(path.join(usage, "usage.lock"));
  setTimeout(() => holder.release(), ms);
}

test("a report sent while another ardia holds the usage lock is still recorded as sent", async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-feedback-")));
  fs.mkdirSync(path.join(home, "data"));
  let completed = 0;
  const [server, port] = await serve((socket, request) => {
    const line = request.slice(0, request.indexOf("\r\n"));
    const answer = (status: string, body: string) =>
      socket.end(`HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    if (line.includes("/complete")) {
      completed += 1;
      void holdUsageLock(home, 400).then(() => answer("200 OK", "{}"));
      return;
    }
    answer("201 Created", "{\"id\": \"FB-TEST2\", \"upload_token\": \"token-abcdefgh\"}");
  });
  try {
    const first = await feedback(port, home);
    assert.equal(first.status, 0, first.out);
    assert.match(first.out, /^Sent\. Reference FB-TEST2\./);
    const kept = slots(home) as Record<string, unknown>[];
    assert.equal(kept.length, 1);
    assert.equal("sending" in (kept[0] ?? {}), false);
    const second = await feedback(port, home);
    assert.equal(second.status, 0, second.out);
    assert.match(second.out, /^Not sent again: the same report already went out/);
    assert.equal(completed, 1);
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("an attachment swapped for a FIFO after it was checked is refused, not waited on", async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ardia-feedback-")));
  fs.mkdirSync(path.join(home, "data"));
  const attached = path.join(home, "notes.log");
  fs.writeFileSync(attached, "a line\n");
  const [server, port] = await serve((socket) => {
    fs.rmSync(attached);
    spawnSync("mkfifo", [attached], { timeout: 10_000 });
    const body = "{\"id\": \"FB-TEST3\", \"upload_token\": \"token-abcdefgh\"}";
    socket.end(`HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
  });
  try {
    const child = spawn(PROGRAM, ["feedback", "--title", "fifo swap", "--attach", attached, "the file changed"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: "/usr/bin:/bin", HOME: home, ARDIA_CLI_HOME: path.join(home, "cli"), ARDIA_DATA_DIR: path.join(home, "data"), ARDIA_FEEDBACK_URL: `http://127.0.0.1:${port}` },
    });
    let out = "";
    child.stdout?.on("data", (chunk) => (out += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
    const status = await new Promise<number | null>((resolve) => child.on("exit", resolve));
    clearTimeout(timer);
    assert.equal(status, 1, out);
    assert.match(out, /^Not sent: uploading notes\.log failed: notes\.log is no longer a regular file/);
    assert.deepEqual(slots(home), []);
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
