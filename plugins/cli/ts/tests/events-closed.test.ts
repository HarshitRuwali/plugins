import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import "./libc-loaded.ts";
import { EVENTS_CLOSED } from "../src/automation-cli.ts";
import { NOT_REACHABLE } from "../src/control.ts";
import { FakeArdia, until } from "./fake-ardia.ts";

const scratch = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "ec-")));
process.on("exit", () => fs.rmSync(scratch, { recursive: true, force: true }));
const ARDIA = path.join(import.meta.dir, "..", "dist", "ardia-ts");

type Ran = { status: number | null; stdout: string; stderr: string };

async function run(name: string, serve: (socketPath: string) => Promise<() => Promise<void>>): Promise<Ran> {
  const dir = path.join(scratch, name);
  fs.mkdirSync(dir, { mode: 0o700 });
  const finish = await serve(path.join(dir, "ArdiaControl.sock"));
  const child = spawn(ARDIA, ["events", "--data-dir", dir], { env: { ...process.env, HOME: dir }, stdio: ["ignore", "pipe", "pipe"] });
  const ran: Ran = { status: null, stdout: "", stderr: "" };
  child.stdout.on("data", (chunk) => (ran.stdout += chunk));
  child.stderr.on("data", (chunk) => (ran.stderr += chunk));
  const ended = new Promise<void>((resolve) => child.on("close", (status) => { ran.status = status; resolve(); }));
  await finish();
  await ended;
  return ran;
}

async function events(name: string, during: (ardia: FakeArdia) => Promise<void>): Promise<Ran> {
  let ardia: FakeArdia | undefined;
  const ran = await run(name, async (socketPath) => {
    const served = await new FakeArdia(socketPath).start();
    ardia = served;
    return () => during(served);
  });
  await ardia?.stop();
  return ran;
}

function hangUp(ardia: FakeArdia): void {
  for (const socket of ardia.sockets) socket.end();
}

test("events that Ardia hangs up on prints what it had, then says Ardia closed the connection", async () => {
  const ran = await events("subscribed", async (ardia) => {
    await until(() => ardia.subscribers.size > 0);
    ardia.send({ event: "app.activated", time: 1 });
    ardia.send({ event: "app.deactivated", time: 2 });
    hangUp(ardia);
  });
  assert.equal(ran.stdout.trim().split("\n").length, 2, ran.stdout);
  assert.equal(ran.stderr, `ardia: ${EVENTS_CLOSED}\n`);
  assert.equal(ran.status, 2);
});

test("events that never got to subscribe keeps saying Ardia isn't reachable", async () => {
  const ran = await events("refused", async (ardia) => {
    ardia.replies.set("subscribe", () => {
      hangUp(ardia);
      for (const socket of ardia.sockets) socket.destroy();
      return true;
    });
  });
  assert.equal(ran.stdout, "");
  assert.ok(ran.stderr.startsWith(`ardia: ${NOT_REACHABLE} (`), ran.stderr);
  assert.equal(ran.status, 2);
});

const BREAKS = `
import json, select, socket, sys
server = socket.socket(socket.AF_UNIX)
server.bind(sys.argv[1])
server.listen(1)
print("ready", flush=True)
client = server.accept()[0]
client.makefile("rb", 0).readline()
client.sendall(json.dumps({"id": 1, "result": {"app": "Ardia", "version": "9.9", "protocol": 4}}).encode() + b"\\n")
client.recv(1, socket.MSG_PEEK)
client.sendall(json.dumps({"id": 2, "result": True}).encode() + b"\\n")
select.select([], [], [], 0.3)
client.close()
`;

test("events whose connection breaks with an error says the same and keeps the system's reason", async () => {
  const ran = await run("reset", async (socketPath) => {
    const server = spawn("python3", ["-c", BREAKS, socketPath], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((resolve, reject) => {
      server.stdout.once("data", () => resolve());
      server.once("error", reject);
      server.once("exit", (status) => reject(new Error(`the server ended early with ${status}`)));
    });
    return async () => {};
  });
  const reason = process.platform === "linux" ? " (Connection reset by peer)" : "";
  assert.equal(ran.stderr, `ardia: ${EVENTS_CLOSED}${reason}\n`);
  assert.equal(ran.status, 2);
});
