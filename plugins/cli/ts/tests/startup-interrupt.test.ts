import { expect, test } from "bun:test";
import "./libc-loaded.ts";
import { catchInterrupts, ControlFailure, withSession } from "../src/control.ts";
import { type StartupWatch } from "../src/startup.ts";
import { scratch } from "./m3/daemon-helpers.ts";

test("Ctrl-C stops a socket command that is waiting for a just-launched Ardia", async () => {
  const t = scratch();
  const release = catchInterrupts();
  let now = 0;
  const slept: number[] = [];
  const watch: StartupWatch = {
    seen: () => ({ running: true, uptime: 1 }),
    now: () => now,
    sleep: async (ms) => {
      slept.push(ms);
      now += ms;
      if (slept.length === 2) process.emit("SIGINT");
    },
  };
  try {
    const failure = await withSession(t.data, async () => "connected", undefined, watch).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ControlFailure);
    expect((failure as ControlFailure).failure.kind).toBe("interrupted");
    expect(slept.length).toBe(2);
  } finally {
    release();
    t.done();
  }
});
