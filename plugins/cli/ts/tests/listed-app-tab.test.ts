import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { type AppTabState, APP_TAB_POLL, CREATED_TAB_WAIT, listedAppTab } from "../src/browse/state/apptabs.ts";

const state = { endpoint: null, caller: null, dataDir: null, targetInfos: new Map(), appTabs: new Map(), appGenerations: new Map() } as AppTabState;

function scripted(listings: ReadonlyArray<ReadonlyMap<string, string>>) {
  let clock = 0;
  const pauses: number[] = [];
  let lookups = 0;
  return {
    pauses,
    get lookups() {
      return lookups;
    },
    options: {
      lookup: async () => listings[Math.min(lookups++, listings.length - 1)] as ReadonlyMap<string, string>,
      pause: async (seconds: number) => {
        pauses.push(seconds);
        clock += seconds;
      },
      now: () => clock,
    },
  };
}

describe("listedAppTab waits for Ardia to list a tab this session just created (ardia#12912)", () => {
  test("a tab Ardia lists only after the open returned is found once Ardia lists it", async () => {
    const empty = new Map<string, string>();
    const run = scripted([empty, empty, new Map([["T", "tab-new"]])]);
    expect(await listedAppTab(state, "T", { created: true, ...run.options })).toBe("tab-new");
    expect(run.lookups).toBe(3);
    expect(run.pauses).toEqual([APP_TAB_POLL, APP_TAB_POLL]);
  });

  test("a tab already listed answers at once", async () => {
    const run = scripted([new Map([["T", "tab-now"]])]);
    expect(await listedAppTab(state, "T", { created: true, ...run.options })).toBe("tab-now");
    expect(run.pauses).toEqual([]);
  });

  test("a tab this session didn't create is looked up once, as before", async () => {
    const run = scripted([new Map(), new Map([["T", "tab-late"]])]);
    expect(await listedAppTab(state, "T", { created: false, ...run.options })).toBeUndefined();
    expect(run.lookups).toBe(1);
    expect(run.pauses).toEqual([]);
  });

  test("a created tab Ardia never lists gives up at the deadline without overshooting it", async () => {
    const run = scripted([new Map()]);
    expect(await listedAppTab(state, "T", { created: true, ...run.options })).toBeUndefined();
    const waited = run.pauses.reduce((sum, seconds) => sum + seconds, 0);
    expect(waited).toBeCloseTo(CREATED_TAB_WAIT, 9);
    expect(run.lookups).toBe(run.pauses.length + 1);
    expect(Math.max(...run.pauses)).toBeLessThanOrEqual(APP_TAB_POLL);
  });
});

test("commands never fail on a one-shot appTabMap read, which misses a tab Ardia hasn't listed yet (ardia#12912)", () => {
  const commands = path.join(import.meta.dir, "../src/browse/commands");
  const oneShot = /\(\s*await\s+appTabMap\([^)]*\)\s*\)\s*\.get\(/u;
  const offenders = fs
    .readdirSync(commands, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .filter((file) => oneShot.test(fs.readFileSync(path.join(commands, file), "utf8")));
  expect(offenders).toEqual([]);
});
