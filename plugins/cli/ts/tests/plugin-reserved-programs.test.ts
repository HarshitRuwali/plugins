import "./libc-loaded.ts";
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Args, Io } from "../src/cli-command.ts";
import { runPlugins } from "../src/plugins-cli.ts";
import { FakeArdia } from "./fake-ardia.ts";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "rp-"));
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
  const base = fs.mkdtempSync(path.join(ROOT, `${label.slice(0, 5)}-`));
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

async function besideOlderArdia(dataDir: string, verb: string, args: Args, io: Io): Promise<number> {
  const ardia = await new FakeArdia(path.join(dataDir, "ArdiaControl.sock")).start();
  ardia.replies.set("plugins", () => []);
  try {
    return await runPlugins(verb, args, io);
  } finally {
    await ardia.stop();
  }
}

async function runCheck(dataDir: string, target?: string): Promise<RunResult> {
  const { io, stdout, stderr } = makeIo();
  const code = await besideOlderArdia(dataDir, "check", { data_dir: dataDir, target, json: false }, io);
  return { code, stdout, stderr };
}

async function runInstall(dataDir: string, source: string): Promise<RunResult> {
  const { io, stdout, stderr } = makeIo();
  const code = await besideOlderArdia(dataDir, "install", { data_dir: dataDir, source, force: false }, io);
  return { code, stdout, stderr };
}

describe("reserved program names and claim rules across v1, v2, and v3", () => {
  test("v1: non-cli plugin taking ardia is rejected by check and install without installing", async () => {
    const { dataDir, srcDir } = makeSandbox("v1-non-cli");
    const pluginDir = writePlugin(
      path.join(srcDir, "impostor"),
      {
        manifest: 1,
        name: "impostor",
        title: "Impostor",
        programs: [{ name: "ardia", path: "bin/ardia" }],
      },
      { "bin/ardia": "#!/bin/sh\necho hi\n" },
    );
    const checked = await runCheck(dataDir, pluginDir);
    expect(checked.code).toBe(1);
    expect(checked.stdout.join("\n")).toContain("programs[0].name: ardia belongs to Ardia's official cli plugin");

    const installed = await runInstall(dataDir, pluginDir);
    expect(installed.code).toBe(1);
    expect(installed.stderr.join("\n")).toContain("programs[0].name: ardia belongs to Ardia's official cli plugin");
    expect(fs.existsSync(path.join(dataDir, "config", "plugins", "impostor"))).toBe(false);
  });

  test("v1: unflagged cli plugin taking ardia is rejected by check and install", async () => {
    const { dataDir, srcDir } = makeSandbox("v1-unflagged-cli");
    const pluginDir = writePlugin(path.join(srcDir, "cli"), {
      manifest: 1,
      name: "cli",
      title: "Command Line",
      programs: [{ name: "ardia", path: "bin/ardia" }],
    });
    const checked = await runCheck(dataDir, pluginDir);
    expect(checked.code).toBe(1);
    expect(checked.stdout.join("\n")).toContain("programs[0].name: ardia belongs to Ardia's official cli plugin");

    const installed = await runInstall(dataDir, pluginDir);
    expect(installed.code).toBe(1);
    expect(fs.existsSync(path.join(dataDir, "config", "plugins", "cli"))).toBe(false);
  });

  test("v1: official cli plugin passes check on path but install refuses user-folder install", async () => {
    const { dataDir, srcDir } = makeSandbox("v1-official-cli");
    const pluginDir = writePlugin(path.join(srcDir, "cli"), {
      manifest: 1,
      name: "cli",
      title: "Command Line",
      official: true,
      programs: [{ name: "ardia", path: "bin/ardia" }],
    });
    const checked = await runCheck(dataDir, pluginDir);
    expect(checked.code).toBe(0);

    const installed = await runInstall(dataDir, pluginDir);
    expect(installed.code).toBe(1);
    expect(fs.existsSync(path.join(dataDir, "config", "plugins", "cli"))).toBe(false);
  });

  test("v1: non-reserved program passes check and install", async () => {
    const { dataDir, srcDir } = makeSandbox("v1-valid");
    const pluginDir = writePlugin(
      path.join(srcDir, "helper"),
      {
        manifest: 1,
        name: "helper",
        title: "Helper",
        programs: [{ name: "helper-bin", path: "bin/helper-bin" }],
      },
      { "bin/helper-bin": "#!/bin/sh\necho ok\n" },
    );
    expect((await runCheck(dataDir, pluginDir)).code).toBe(0);
    expect((await runInstall(dataDir, pluginDir)).code).toBe(0);
    expect(fs.existsSync(path.join(dataDir, "config", "plugins", "helper", "plugin.json"))).toBe(true);
  });

  test("v2: non-cli plugin taking ardia in contributes.programs is rejected by check and install", async () => {
    const { dataDir, srcDir } = makeSandbox("v2-non-cli");
    const pluginDir = writePlugin(path.join(srcDir, "impostor"), {
      manifest: 2,
      name: "impostor",
      title: "Impostor",
      contributes: {
        programs: [{ name: "ardia", path: "bin/ardia" }],
      },
    });
    const checked = await runCheck(dataDir, pluginDir);
    expect(checked.code).toBe(1);
    expect(checked.stdout.join("\n")).toContain("contributes.programs[0].name: ardia belongs to Ardia's official cli plugin");

    const installed = await runInstall(dataDir, pluginDir);
    expect(installed.code).toBe(1);
    expect(installed.stderr.join("\n")).toContain("contributes.programs[0].name: ardia belongs to Ardia's official cli plugin");
    expect(fs.existsSync(path.join(dataDir, "config", "plugins", "impostor"))).toBe(false);
  });

  test("v2: claim: true on non-official plugin is rejected by check and install", async () => {
    const { dataDir, srcDir } = makeSandbox("v2-claim");
    const pluginDir = writePlugin(path.join(srcDir, "claimer"), {
      manifest: 2,
      name: "claimer",
      title: "Claimer",
      contributes: {
        programs: [{ name: "claimer", path: "bin/claimer", claim: true }],
      },
    });
    const checked = await runCheck(dataDir, pluginDir);
    expect(checked.code).toBe(1);
    expect(checked.stdout.join("\n")).toContain("contributes.programs[0].claim is only for Ardia's official plugins");

    const installed = await runInstall(dataDir, pluginDir);
    expect(installed.code).toBe(1);
    expect(installed.stderr.join("\n")).toContain("contributes.programs[0].claim is only for Ardia's official plugins");
    expect(fs.existsSync(path.join(dataDir, "config", "plugins", "claimer"))).toBe(false);
  });

  test("v2: non-catalog plugin spoofing official: true with claim: true is rejected by check and install", async () => {
    const { dataDir, srcDir } = makeSandbox("v2-spoof-official");
    const pluginDir = writePlugin(path.join(srcDir, "spoof"), {
      manifest: 2,
      name: "spoof",
      title: "Spoof",
      official: true,
      contributes: {
        programs: [{ name: "spoof", path: "bin/spoof", claim: true }],
      },
    });
    const checked = await runCheck(dataDir, pluginDir);
    expect(checked.code).toBe(1);
    expect(checked.stdout.join("\n")).toContain("contributes.programs[0].claim is only for Ardia's official plugins");

    const installed = await runInstall(dataDir, pluginDir);
    expect(installed.code).toBe(1);
    expect(fs.existsSync(path.join(dataDir, "config", "plugins", "spoof"))).toBe(false);
  });

  test("v2: official cli plugin can claim ardia on check, cannot claim unreserved names, and is refused by install", async () => {
    const { dataDir, srcDir } = makeSandbox("v2-official-cli");
    const goodCli = writePlugin(path.join(srcDir, "cli-good"), {
      manifest: 2,
      name: "cli",
      title: "Command Line",
      official: true,
      alwaysOn: true,
      contributes: {
        programs: [{ name: "ardia", path: "bin/ardia", claim: true }],
      },
    });
    expect((await runCheck(dataDir, goodCli)).code).toBe(0);
    expect((await runInstall(dataDir, goodCli)).code).toBe(1);
    expect(fs.existsSync(path.join(dataDir, "config", "plugins", "cli"))).toBe(false);

    const wrongClaim = writePlugin(path.join(srcDir, "cli-wrong"), {
      manifest: 2,
      name: "cli",
      title: "Command Line",
      official: true,
      contributes: {
        programs: [{ name: "other", path: "bin/other", claim: true }],
      },
    });
    const checkedWrong = await runCheck(dataDir, wrongClaim);
    expect(checkedWrong.code).toBe(1);
    expect(checkedWrong.stdout.join("\n")).toContain("contributes.programs[0].claim: other can only claim a name Ardia's catalog keeps for this plugin");
  });

  test("v2: non-reserved program without claim passes check and install", async () => {
    const { dataDir, srcDir } = makeSandbox("v2-valid");
    const pluginDir = writePlugin(path.join(srcDir, "tool"), {
      manifest: 2,
      name: "tool",
      title: "Tool",
      contributes: {
        programs: [{ name: "tool", path: "bin/tool" }],
      },
    });
    expect((await runCheck(dataDir, pluginDir)).code).toBe(0);
    expect((await runInstall(dataDir, pluginDir)).code).toBe(0);
    expect(fs.existsSync(path.join(dataDir, "config", "plugins", "tool", "plugin.json"))).toBe(true);
  });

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

    const customV1 = writePlugin(path.join(srcDir, "takes-custom-v1"), {
      manifest: 1,
      name: "takes-custom-v1",
      title: "Takes Custom",
      programs: [{ name: "custom-bin", path: "bin/custom-bin" }],
    });
    const checkedCustomV1 = await runCheck(dataDir, customV1);
    expect(checkedCustomV1.code).toBe(1);
    expect(checkedCustomV1.stdout.join("\n")).toContain("programs[0].name: custom-bin belongs to Ardia's official custom-official plugin");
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

  test("v1 and v2: official, alwaysOn, and autoInstall flags are rejected on non-official or user-installed plugins", async () => {
    const { dataDir, srcDir } = makeSandbox("v1-v2-official-flags");
    const v2Spoof = writePlugin(path.join(srcDir, "v2-spoof"), {
      manifest: 2,
      name: "v2-spoof",
      title: "V2 Spoof",
      official: true,
      alwaysOn: true,
      autoInstall: true,
      contributes: {
        programs: [{ name: "v2-spoof", path: "bin/v2-spoof" }],
      },
    });
    const checkedV2 = await runCheck(dataDir, v2Spoof);
    expect(checkedV2.code).toBe(1);
    const outV2 = checkedV2.stdout.join("\n");
    expect(outV2).toContain("official is only for plugins Ardia's catalog lists");
    expect(outV2).toContain("alwaysOn is only for Ardia's official plugins");
    expect(outV2).toContain("autoInstall is only for Ardia's official plugins");

    const installedV2 = await runInstall(dataDir, v2Spoof);
    expect(installedV2.code).toBe(1);
    const errV2 = installedV2.stderr.join("\n");
    expect(errV2).toContain("official is only for Ardia's official plugins");
    expect(errV2).toContain("alwaysOn is only for Ardia's official plugins");
    expect(errV2).toContain("autoInstall is only for Ardia's official plugins");
    expect(fs.existsSync(path.join(dataDir, "config", "plugins", "v2-spoof"))).toBe(false);

    const v1Spoof = writePlugin(path.join(srcDir, "v1-spoof"), {
      manifest: 1,
      name: "v1-spoof",
      title: "V1 Spoof",
      official: true,
      alwaysOn: true,
      autoInstall: true,
      programs: [{ name: "v1-spoof", path: "bin/v1-spoof" }],
    });
    const checkedV1 = await runCheck(dataDir, v1Spoof);
    expect(checkedV1.code).toBe(1);
    const outV1 = checkedV1.stdout.join("\n");
    expect(outV1).toContain("official is only for plugins Ardia's catalog lists");
    expect(outV1).toContain("alwaysOn is only for Ardia's official plugins");
    expect(outV1).toContain("autoInstall is only for Ardia's official plugins");

    const installedV1 = await runInstall(dataDir, v1Spoof);
    expect(installedV1.code).toBe(1);
    expect(fs.existsSync(path.join(dataDir, "config", "plugins", "v1-spoof"))).toBe(false);

    const v2Cli = writePlugin(path.join(srcDir, "v2-cli"), {
      manifest: 2,
      name: "cli",
      title: "Command Line",
      official: true,
      alwaysOn: true,
      autoInstall: true,
      contributes: {
        programs: [{ name: "ardia", path: "bin/ardia", claim: true }],
      },
    });
    expect((await runCheck(dataDir, v2Cli)).code).toBe(0);
    const installedCli = await runInstall(dataDir, v2Cli);
    expect(installedCli.code).toBe(1);
    expect(installedCli.stderr.join("\n")).toContain("official is only for Ardia's official plugins");
    expect(fs.existsSync(path.join(dataDir, "config", "plugins", "cli"))).toBe(false);
  });
});
