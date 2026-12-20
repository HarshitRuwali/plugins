import { expect, mock, test } from "bun:test";
import "./libc-loaded.ts";
import { type BrowserSeen } from "../src/browser-process.ts";
import { scratch } from "./m3/daemon-helpers.ts";

let probes = 0;
const youngArdia = (): BrowserSeen => {
  probes += 1;
  return { running: true, uptime: 1 };
};
const real = await import("../src/browser-process.ts");
mock.module("../src/browser-process.ts", () => ({ ...real, browserSeen: youngArdia }));

const { ControlFailure, STILL_STARTING, withSession } = await import("../src/control.ts");
const { ControlMissing, resolve } = await import("../src/browse/endpoint.ts");
const { STARTUP_GRACE } = await import("../src/startup.ts");

function virtualWatch() {
  let now = 0;
  let sleeps = 0;
  return {
    sleeps: () => sleeps,
    seen: youngArdia,
    now: () => now,
    sleep: async (ms: number) => {
      sleeps += 1;
      now += ms;
    },
  };
}

test("the socket startup wait probes Ardia's processes once, however many times it retries", async () => {
  const t = scratch();
  probes = 0;
  const watch = virtualWatch();
  try {
    const failure = await withSession(t.data, async () => "connected", undefined, watch).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ControlFailure);
    expect(watch.sleeps()).toBe((STARTUP_GRACE + 1 - 1) * 4);
    expect(probes).toBe(1);
    const reported = (failure as InstanceType<typeof ControlFailure>).failure;
    const message = reported.kind === "unreachable" ? reported.message : reported.kind;
    expect(message).toContain("Enable Settings › Plugins › Command Line");
    expect(message).not.toContain(STILL_STARTING);
  } finally {
    t.done();
  }
});

test("the ArdiaControl.json startup wait probes Ardia's processes once, however many times it retries", async () => {
  const t = scratch();
  probes = 0;
  const watch = virtualWatch();
  try {
    const failure = await resolve({ ws: null, port: null, data_dir: t.data }, null, watch).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ControlMissing);
    expect(watch.sleeps()).toBe((STARTUP_GRACE + 1 - 1) * 4);
    expect(probes).toBe(1);
    expect((failure as Error).message).toContain("Enable Settings › Plugins › Command Line");
  } finally {
    t.done();
  }
});
