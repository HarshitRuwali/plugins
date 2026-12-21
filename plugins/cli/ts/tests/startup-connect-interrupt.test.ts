import { expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import * as net from "node:net";
import path from "node:path";
import "./libc-loaded.ts";
import { scratch } from "./m3/daemon-helpers.ts";

const listen = net.createServer;
let destroyed = false;
const neverAccepted = () => {
  setTimeout(() => process.emit("SIGINT"), 20);
  return Object.assign(new EventEmitter(), {
    destroy: () => {
      destroyed = true;
    },
  });
};
mock.module("node:net", () => ({ ...net, createConnection: neverAccepted }));

const { catchInterrupts, ControlFailure, withSession } = await import("../src/control.ts");

test("Ctrl-C ends a connect that is still waiting for Ardia to accept", async () => {
  const t = scratch();
  const release = catchInterrupts();
  const saved = { home: process.env.HOME, host: process.env.ARDIA_HOST };
  process.env.HOME = t.root;
  delete process.env.ARDIA_HOST;
  const server = listen();
  await new Promise<void>((ready) => server.listen(path.join(t.data, "ArdiaControl.sock"), ready));
  try {
    const started = performance.now();
    const failure = await withSession(t.data, async () => "connected").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ControlFailure);
    expect((failure as InstanceType<typeof ControlFailure>).failure).toEqual({ kind: "interrupted" });
    expect(destroyed).toBe(true);
    expect(performance.now() - started).toBeLessThan(3000);
  } finally {
    process.env.HOME = saved.home;
    if (saved.host !== undefined) process.env.ARDIA_HOST = saved.host;
    server.close();
    release();
    t.done();
  }
});
