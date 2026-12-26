import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { REMOTE_UNAVAILABLE } from "../../src/remote.ts";
import { PROGRAM } from "../m3/daemon-helpers.ts";
import { type Call, groups, TAG } from "./calls.ts";
import { type Answer, browserPath, type Expected, type Mode, Rig } from "./rig.ts";

const stored = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "expected.json"), "utf8")) as Expected;
const chrome = browserPath();
const RUN_MS = 280_000;
const listed = groups("http://127.0.0.1:<port>").flatMap((group) => group.calls);

function without(value: unknown, keys: readonly string[]): unknown {
  if (Array.isArray(value)) return value.map((item) => without(item, keys));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)).map(([key, item]) => [key, without(item, keys)]));
}

function comparable(call: Call, mode: Mode, answer: { exit: number | null; out: string }): unknown {
  if (mode !== "json" || call.addedJson === undefined) return { exit: answer.exit, out: answer.out };
  return { exit: answer.exit, out: without(JSON.parse(answer.out), call.addedJson.keys) };
}

test("the stored answers are 0.11.0's own, one for every listed call", () => {
  expect(stored.tag).toBe(TAG);
  expect(Object.keys(stored.calls).sort()).toEqual(listed.map((call) => call.id).sort());
});

test("on CI the browser is there, so the comparison never skips quietly", () => {
  if (process.env["CI"] && !(process.platform === "linux" && process.arch === "arm64")) expect(chrome).toBeDefined();
});

describe.skipIf(chrome === undefined)(`calls that worked in ${TAG} answer the same`, () => {
  let rig: Rig;
  let found: Record<string, Partial<Record<Mode, Answer>>> = {};

  beforeAll(async () => {
    rig = await Rig.open(chrome as string);
    found = await rig.all(PROGRAM, ["plain", "json", "host"]);
  }, RUN_MS);

  afterAll(() => rig?.close());

  for (const call of listed) {
    const why = call.accepted === undefined ? "" : ` (accepted: ${call.accepted.why})`;
    test(`${call.id}${why}`, () => {
      const source = stored.calls[call.accepted?.sameAs ?? call.id] as Expected["calls"][string];
      if (call.accepted !== undefined) expect(stored.calls[call.id]).not.toEqual(source);
      for (const mode of ["plain", "json", "host"] as const) {
        const answer = found[call.id]?.[mode] as Answer;
        expect({ mode, answer: comparable(call, mode, answer) }).toEqual({ mode, answer: comparable(call, mode, source[mode === "json" ? "json" : "plain"]) });
        const notes = answer.err.split("\n").filter((line) => /^(read as |→ Redirected|--format )/u.test(line));
        expect({ mode, notes }).toEqual({ mode, notes: mode === "json" || call.note === undefined ? [] : [call.note.replaceAll(rig.siteUrl, "http://127.0.0.1:<port>")] });
      }
    });
  }

  test("nothing went to the paired computer while ARDIA_HOST and a leftover hosts file were set", () => {
    expect(rig.relayRequests).toBe(0);
  });

  test("asking for another computer gets one plain answer and connects, pairs and writes nothing", async () => {
    const place = await rig.place("app", "host");
    try {
      const hosts = path.join(place.env["HOME"] as string, ".config", "ardia", "remote-hosts.json");
      const before = fs.readFileSync(hosts, "utf8");
      const asked = [
        ["host"], ["host", "--help"], ["host", "list"], ["host", "status"], ["host", "use", "local"], ["host", "remove", "studio"],
        ["host", "add", `ardia-remote://v1?relay=ws://127.0.0.1:1&host=host-new1&name=New&key=${Buffer.alloc(32, 9).toString("base64url")}`],
        ["--host", "studio", "windows"], ["--host=studio", "windows"], ["--host", "nobody", "browse", "get", "title"], ["--host", "studio", "mcp"], ["--host=", "windows"], ["--host"],
      ];
      for (const argv of asked) {
        expect({ argv, ...(await rig.run(PROGRAM, argv, place)) }).toEqual({ argv, exit: 2, out: "", err: `${REMOTE_UNAVAILABLE}\n` });
        if (argv.length === 1 && argv[0] === "--host") continue;
        const json = await rig.run(PROGRAM, [...argv, "--json"], place);
        expect({ argv, exit: json.exit, out: JSON.parse(json.out), err: json.err }).toEqual({ argv, exit: 2, out: { success: false, data: null, error: REMOTE_UNAVAILABLE, code: "unsupported" }, err: "" });
      }
      const plain = await rig.run(PROGRAM, ["--host", "studio", "browse", "--json", "--json=false", "get", "title"], place);
      expect({ exit: plain.exit, out: plain.out, err: plain.err }).toEqual({ exit: 2, out: "", err: `${REMOTE_UNAVAILABLE}\n` });
      expect(fs.readFileSync(hosts, "utf8")).toBe(before);
      expect(rig.relayRequests).toBe(0);
      const here = await rig.run(PROGRAM, ["--host", "local", "windows"], place);
      expect({ exit: here.exit, out: here.out }).toEqual(stored.calls["ardia windows"]?.plain as { exit: number; out: string });
    } finally {
      await place.done();
    }
  }, 60_000);

  test("no help text names the switched-off host commands", async () => {
    const place = await rig.place("help", "plain");
    for (const argv of [["--help"], ["--help-all"], ["browse", "--help"], ["browse", "--help-all"], ["mcp", "--help"]]) {
      const help = await rig.run(PROGRAM, argv, place);
      expect(help.exit).toBe(0);
      expect(help.out).not.toMatch(/--host\b|ARDIA_HOST|ardia host|remote-hosts/u);
    }
  });
});
