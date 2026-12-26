import { expect, test } from "bun:test";
import "./libc-loaded.ts";
import { catchInterrupts, ControlFailure } from "../src/control.ts";
import { requireControl } from "../src/control-file.ts";
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { type StartupWatch } from "../src/startup.ts";
import { PROGRAM, scratch } from "./m3/daemon-helpers.ts";
import { youngArdia } from "./young-ardia.ts";

test("Ctrl-C during the process probe cancels it and ends a control-file reader's wait", async () => {
  const t = scratch();
  const release = catchInterrupts();
  let cancelled = false;
  const watch: StartupWatch = {
    seen: (_target, signal) =>
      new Promise((resolve) => {
        signal?.addEventListener("abort", () => {
          cancelled = true;
          resolve({ running: true, uptime: 1 });
        });
        process.emit("SIGINT");
      }),
    now: () => 0,
    sleep: async () => {
      throw new Error("slept after Ctrl-C");
    },
  };
  try {
    const failure = await requireControl(t.data, true, watch).catch((error: unknown) => error);
    expect(cancelled).toBe(true);
    expect((failure as ControlFailure).failure).toEqual({ kind: "interrupted" });
  } finally {
    release();
    t.done();
  }
});

for (const command of ["history", "pinned", "scripts"]) {
  test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(`Ctrl-C ends ardia ${command} while Ardia starts`, async () => {
    const t = scratch();
    const browser = await youngArdia(t.root, t.data);
    try {
      const interruptedAfter = async (ms: number) => {
        const running = spawn(PROGRAM, command === "scripts" ? ["scripts", "uninstall", "none"] : [command], {
          cwd: t.root,
          env: { PATH: process.env.PATH, HOME: t.root, ARDIA_DATA_DIR: t.data, ARDIA_CLI_HOME: path.join(t.root, "cli"), ARDIA_TELEMETRY: "off", ARDIA_TEST_STARTUP_GRACE_S: "60" },
          stdio: ["ignore", "ignore", "pipe"],
        });
        let stderr = "";
        running.stderr.on("data", (chunk) => (stderr += chunk));
        const closed = once(running, "close");
        await new Promise((settle) => setTimeout(settle, ms));
        expect(running.exitCode).toBeNull();
        running.kill("SIGINT");
        const [code, signal] = await closed;
        return [code, signal, stderr];
      };
      let ending = await interruptedAfter(1000);
      const beforeItsHandler = () => ending[1] === "SIGINT" && ending[2] === "";
      for (const ms of [3000, 9000]) if (beforeItsHandler()) ending = await interruptedAfter(ms);
      expect(ending).toEqual(command === "scripts" ? [null, "SIGINT", "KeyboardInterrupt\n"] : [130, null, `ardia ${command}: interrupted\n`]);
    } finally {
      browser.kill();
      t.done();
    }
  }, 30000);
}
