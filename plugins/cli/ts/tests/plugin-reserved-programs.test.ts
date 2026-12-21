import "./libc-loaded.ts";
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Io } from "../src/cli-command.ts";
import { runPlugins } from "../src/plugins-cli.ts";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-reserved-programs-"));
const CLI_PLUGIN = path.resolve(import.meta.dir, "..", "..", "plugin.json");

afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

type RunResult = {
  code: number;
  stdout: string[];
  stderr: string[];
};

function makeIo(): { io: Io; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io = {
    broken: false,
    committed: false,
    commit() {
      io.committed = true;
    },
    write(text: string) {
      io.committed = true;
      stdout.push(text);
    },
    say(text: string) {
      io.committed = true;
      stdout.push(text);
    },
    complain(text: string) {
      io.committed = true;
      stderr.push(text);
    },
    noteError() {},
  };
  return { io: io as unknown as Io, stdout, stderr };
}

function makeSandbox(label: string): { dataDir: string; srcDir: string } {
  const base = fs.mkdtempSync(path.join(ROOT, `${label}-`));
  const dataDir = path.join(base, "data");
  const srcDir = path.join(base, "src");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(srcDir, { recursive: true });
  return { dataDir, srcDir };
}

function writePlugin(dir: string, manifest: Record<string, unknown>, extraFiles: Record<string, string> = {}): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify(manifest, null, 2));
  for (const [rel, content] of Object.entries(extraFiles)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

async function runCheck(dataDir: string, target?: string): Promise<RunResult> {
  const { io, stdout, stderr } = makeIo();
  const code = await runPlugins("check", { data_dir: dataDir, target, json: false }, io);
  return { code, stdout, stderr };
}

async function runInstall(dataDir: string, source: string): Promise<RunResult> {
  const { io, stdout, stderr } = makeIo();
  const code = await runPlugins("install", { data_dir: dataDir, source, force: false }, io);
  return { code, stdout, stderr };
}

describe("reserved program names and claim rules", () => {
  test("v3: non-cli plugin taking ardia or claim: true is rejected by check and install", async () => {
    const { dataDir, srcDir } = makeSandbox("v3-non-cli");
    const reservedDir = writePlugin(path.join(srcDir, "tool"), {
      manifest: 3,
      id: "tool",
      name: "Tool",
      capabilities: { programs: true },
      contributes: {
        programs: [{ name: "ardia", path: "bin/ardia" }],
      },
    });
    const checkedReserved = await runCheck(dataDir, reservedDir);
    expect(checkedReserved.code).toBe(1);
    expect(checkedReserved.stdout.join("\n")).toContain("program ardia is kept for Ardia's official cli plugin");

    const installedReserved = await runInstall(dataDir, reservedDir);
    expect(installedReserved.code).toBe(1);
    expect(installedReserved.stderr.join("\n")).toContain("program ardia is kept for Ardia's official cli plugin");
    expect(fs.existsSync(path.join(dataDir, "config", "plugins", "tool"))).toBe(false);

    const claimDir = writePlugin(path.join(srcDir, "claimer"), {
      manifest: 3,
      id: "claimer",
      name: "Claimer",
      capabilities: { programs: true },
      contributes: {
        programs: [{ name: "claimer", path: "bin/claimer", claim: true }],
      },
    });
    const checkedClaim = await runCheck(dataDir, claimDir);
    expect(checkedClaim.code).toBe(1);
    expect(checkedClaim.stdout.join("\n")).toContain("program claimer can only claim a name Ardia's catalog keeps for this plugin");

    const installedClaim = await runInstall(dataDir, claimDir);
    expect(installedClaim.code).toBe(1);
    expect(installedClaim.stderr.join("\n")).toContain("program claimer can only claim a name Ardia's catalog keeps for this plugin");
    expect(fs.existsSync(path.join(dataDir, "config", "plugins", "claimer"))).toBe(false);
  });

  test("v3: official, alwaysOn, and unflagged cli rules match the app", async () => {
    const { dataDir, srcDir } = makeSandbox("v3-flags");
    const spoofOfficial = writePlugin(path.join(srcDir, "spoof"), {
      manifest: 3,
      id: "spoof",
      name: "Spoof",
      official: true,
      main: "dist/main.js",
    });
    const checkedOfficial = await runCheck(dataDir, spoofOfficial);
    expect(checkedOfficial.code).toBe(1);
    expect(checkedOfficial.stdout.join("\n")).toContain("official is only for plugins Ardia's catalog lists");

    const alwaysOn = writePlugin(path.join(srcDir, "always"), {
      manifest: 3,
      id: "always",
      name: "Always",
      alwaysOn: true,
      main: "dist/main.js",
    });
    const checkedAlways = await runCheck(dataDir, alwaysOn);
    expect(checkedAlways.code).toBe(1);
    expect(checkedAlways.stdout.join("\n")).toContain("alwaysOn is only for Ardia's official plugins");

    const unflaggedCli = writePlugin(path.join(srcDir, "cli"), {
      manifest: 3,
      id: "cli",
      name: "Command Line",
      capabilities: { programs: true },
      contributes: {
        programs: [{ name: "ardia", path: "bin/ardia" }],
      },
    });
    const checkedUnflagged = await runCheck(dataDir, unflaggedCli);
    expect(checkedUnflagged.code).toBe(1);
    expect(checkedUnflagged.stdout.join("\n")).toContain("program ardia is kept for Ardia's official cli plugin");
  });

  test("v3: official cli plugin passes check on path, fails user-folder install, and non-reserved v3 program installs cleanly", async () => {
    const { dataDir, srcDir } = makeSandbox("v3-official-cli");
    expect((await runCheck(dataDir, CLI_PLUGIN)).code).toBe(0);
    expect((await runInstall(dataDir, CLI_PLUGIN)).code).toBe(1);
    expect(fs.existsSync(path.join(dataDir, "config", "plugins", "cli"))).toBe(false);

    const validTool = writePlugin(path.join(srcDir, "valid-tool"), {
      manifest: 3,
      id: "valid-tool",
      name: "Valid Tool",
      capabilities: { programs: true },
      contributes: {
        programs: [{ name: "valid-tool", path: "bin/valid-tool", claim: false }],
      },
    });
    expect((await runCheck(dataDir, validTool)).code).toBe(0);
    expect((await runInstall(dataDir, validTool)).code).toBe(0);
    expect(fs.existsSync(path.join(dataDir, "config", "plugins", "valid-tool", "plugin.json"))).toBe(true);
  });

  test("stale schema still enforces ardia reservation and schema x-ardia-rules.reservedPrograms extends reservations", async () => {
    const { dataDir, srcDir } = makeSandbox("schema-rules");
    const schemaDir = path.join(dataDir, "config-schema");
    fs.mkdirSync(schemaDir, { recursive: true });
    fs.writeFileSync(
      path.join(schemaDir, "plugin.schema.json"),
      JSON.stringify({
        type: "object",
        "x-ardia-rules": {
          reservedPrograms: {
            "custom-bin": "custom-official",
          },
        },
      }),
    );

    const ardiaV3 = writePlugin(path.join(srcDir, "takes-ardia"), {
      manifest: 3,
      id: "takes-ardia",
      name: "Takes Ardia",
      capabilities: { programs: true },
      contributes: { programs: [{ name: "ardia", path: "bin/ardia" }] },
    });
    expect((await runCheck(dataDir, ardiaV3)).code).toBe(1);

    const customV3 = writePlugin(path.join(srcDir, "takes-custom"), {
      manifest: 3,
      id: "takes-custom",
      name: "Takes Custom",
      capabilities: { programs: true },
      contributes: { programs: [{ name: "custom-bin", path: "bin/custom-bin" }] },
    });
    const checkedCustom = await runCheck(dataDir, customV3);
    expect(checkedCustom.code).toBe(1);
    expect(checkedCustom.stdout.join("\n")).toContain("program custom-bin is kept for Ardia's official custom-official plugin");
  });

  test("installed check flags a manually copied user plugin claiming official or ardia", async () => {
    const { dataDir } = makeSandbox("installed-spoof");
    const installedDir = path.join(dataDir, "config", "plugins", "cli");
    writePlugin(installedDir, {
      manifest: 3,
      id: "cli",
      name: "Spoofed CLI",
      official: true,
      capabilities: { programs: true },
      contributes: { programs: [{ name: "ardia", path: "bin/ardia", claim: true }] },
    });
    const checked = await runCheck(dataDir, "cli");
    expect(checked.code).toBe(1);
    expect(checked.stdout.join("\n")).toContain("program ardia is kept for Ardia's official cli plugin");
  });
});
