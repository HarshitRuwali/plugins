import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TAG } from "./calls.ts";
import { type Answer, browserPath, type Expected, Rig, type Stored } from "./rig.ts";

const HERE = import.meta.dirname;
const TS_DIR = path.join(HERE, "..", "..");

function must(command: string, args: string[], cwd: string): string {
  const done = spawnSync(command, args, { cwd, encoding: "utf8", maxBuffer: 1 << 28, timeout: 300_000 });
  if (done.status !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${done.stderr}`);
  return done.stdout;
}

const stored = ({ exit, out }: Answer): Stored => ({ exit, out });

const chrome = browserPath();
if (chrome === undefined) throw new Error("set ARDIA_M3_CHROME to a headless Chrome for Testing");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-old-build-"));
try {
  const repo = must("git", ["rev-parse", "--show-toplevel"], TS_DIR).trim();
  must("git", ["clone", "-q", "--shared", "--no-checkout", repo, scratch], repo);
  must("git", ["checkout", "-q", TAG], scratch);
  const old = path.join(scratch, "plugins", "cli", "ts");
  must("bun", ["install", "--frozen-lockfile", "--ignore-scripts"], old);
  must("sh", ["scripts/build.sh"], old);
  const program = path.join(old, "dist", "ardia-ts");
  const rig = await Rig.open(chrome);
  try {
    const first = await rig.all(program, ["plain", "json"]);
    const again = await rig.all(program, ["plain", "json"]);
    const calls: Expected["calls"] = {};
    const moving: string[] = [];
    for (const id of Object.keys(first).sort()) {
      const answer = { plain: stored(first[id]?.plain as Answer), json: stored(first[id]?.json as Answer) };
      const repeat = { plain: stored(again[id]?.plain as Answer), json: stored(again[id]?.json as Answer) };
      if (JSON.stringify(answer) !== JSON.stringify(repeat)) moving.push(`${id}\n  ${JSON.stringify(answer)}\n  ${JSON.stringify(repeat)}`);
      calls[id] = answer;
    }
    if (moving.length > 0) throw new Error(`these answers change on every run, so normalise them in rig.ts:\n${moving.join("\n")}`);
    const expected: Expected = { tag: TAG, commit: must("git", ["rev-parse", "HEAD"], scratch).trim(), browser: rig.browser, calls };
    fs.writeFileSync(path.join(HERE, "expected.json"), `${JSON.stringify(expected, null, 1)}\n`);
    process.stdout.write(`${Object.keys(calls).length} calls stored from ${TAG}\n`);
  } finally {
    rig.close();
  }
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
