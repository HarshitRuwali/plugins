import { expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import * as net from "node:net";
import path from "node:path";
import "./libc-loaded.ts";
import type { StartupWatch } from "../src/startup.ts";
import { scratch } from "./m3/daemon-helpers.ts";

const listen = net.createServer;
const hungUpOnConnect = () => {
  const socket = Object.assign(new EventEmitter(), { destroy: () => {} });
  setTimeout(() => socket.emit("error", Object.assign(new Error("connect ECONNRESET"), { code: "ECONNRESET", errno: -104 })), 1);
  return socket;
};
mock.module("node:net", () => ({ ...net, createConnection: hungUpOnConnect }));

const { connectStream } = await import("../src/stream.ts");

test("hooks name a full Ardia at once while the other socket is missing and Ardia starts", async () => {
  const t = scratch();
  const live = path.join(t.data, "ArdiaControl.sock");
  const missing = path.join(t.root, "ArdiaControl.sock");
  const server = listen();
  await new Promise<void>((ready) => server.listen(live, ready));
  let slept = 0;
  let now = 0;
  const watch: StartupWatch = {
    seen: () => ({ running: true, uptime: 1 }),
    now: () => now,
    sleep: async (ms) => {
      slept += 1;
      now += ms;
    },
  };
  try {
    for (const files of [[missing, live], [live, missing]] as const) {
      const failure = await connectStream(files, null, undefined, undefined, undefined, watch).catch((error: unknown) => error);
      expect((failure as Error).message).toMatch(/^Too many programs are connected to Ardia/u);
    }
    expect(slept).toBe(0);
  } finally {
    server.close();
    t.done();
  }
}, 20000);
