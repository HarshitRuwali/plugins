import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import { browserRunning } from "../src/browser-process.ts";
import { installedDataDir, NOT_REACHABLE } from "../src/control.ts";
import { BrowseError } from "../src/browse/errors.ts";
import { browseRoot, DIR_NAME, openBrowseDir } from "../src/browse/session.ts";
import { LINUX } from "../src/paths.ts";
import { closeDir } from "../src/privatefs.ts";

const TS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROGRAM = process.env.ARDIA_TS_CLI ?? path.join(TS, "dist", "ardia-ts");
const VARIABLES = ["HOME", "XDG_CONFIG_HOME", "ARDIA_CONFIG_HOME", "XDG_DATA_HOME", "ARDIA_DATA_DIR"] as const;
type Env = Partial<Record<(typeof VARIABLES)[number], string>>;

const scratch = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "brc-")));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
let counter = 0;

function freshHome(): string {
  counter += 1;
  const dir = path.join(scratch, `h${counter}`);
  fs.mkdirSync(dir, { mode: 0o700 });
  return dir;
}

function withEnv<T>(values: Env, work: () => T): T {
  const saved = VARIABLES.map((name) => [name, process.env[name]] as const);
  for (const name of VARIABLES) {
    const value = values[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return work();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function withUmask<T>(mask: number, work: () => T): T {
  const saved = process.umask(mask);
  try {
    return work();
  } finally {
    process.umask(saved);
  }
}

function opened(root: string): void {
  closeDir(openBrowseDir(root));
}

function refusal(root: string): BrowseError {
  try {
    opened(root);
  } catch (error) {
    if (error instanceof BrowseError) return error;
    throw error;
  }
  throw new Error(`${root} was opened`);
}

function mode(file: string): number {
  return fs.lstatSync(file).mode & 0o777;
}

const linuxTest = LINUX ? test : test.skip;
const SPAWN_TIMEOUT_MS = 60_000;
const linuxUserTest = LINUX && process.getuid?.() !== 0 ? test : test.skip;

describe("the default data folder is created when missing", () => {
  test("a fresh HOME gets a private data folder and Browse folder, even with a permissive umask", () => {
    const home = freshHome();
    withEnv({ HOME: home }, () => {
      expect(fs.existsSync(installedDataDir())).toBe(false);
      const root = withUmask(0, () => browseRoot(undefined));
      expect(root).toBe(installedDataDir());
      expect(root.startsWith(home)).toBe(true);
      expect(mode(root)).toBe(0o700);
      withUmask(0, () => opened(root));
      expect(mode(path.join(root, DIR_NAME))).toBe(0o700);
    });
  });

  linuxTest("a config home that doesn't exist yet is created private, through XDG_CONFIG_HOME or ARDIA_CONFIG_HOME", () => {
    for (const variable of ["XDG_CONFIG_HOME", "ARDIA_CONFIG_HOME"] as const) {
      const home = freshHome();
      const configHome = path.join(home, "other", "config");
      withEnv({ HOME: home, [variable]: configHome }, () => {
        const root = withUmask(0, () => browseRoot(undefined));
        expect(root).toBe(path.join(configHome, "ardia"));
        withUmask(0, () => opened(root));
        for (const created of [path.join(home, "other"), configHome, root, path.join(root, DIR_NAME)]) expect(mode(created)).toBe(0o700);
      });
    }
  });

  test("an existing data folder is used as it is", () => {
    const home = freshHome();
    withEnv({ HOME: home }, () => {
      fs.mkdirSync(installedDataDir(), { recursive: true });
      fs.chmodSync(installedDataDir(), 0o755);
      const root = browseRoot(undefined);
      opened(root);
      expect(mode(root)).toBe(0o755);
      expect(mode(path.join(root, DIR_NAME))).toBe(0o700);
    });
  });

  test("opening twice reuses what the first open created", () => {
    const home = freshHome();
    withEnv({ HOME: home }, () => {
      const root = browseRoot(undefined);
      opened(root);
      fs.writeFileSync(path.join(root, DIR_NAME, "kept"), "");
      opened(root);
      expect(fs.existsSync(path.join(root, DIR_NAME, "kept"))).toBe(true);
    });
  });
});

describe("an unsafe or unusable default data folder is still refused", () => {
  test("a symbolic link to a folder is refused and nothing is created through it", () => {
    const home = freshHome();
    const target = path.join(home, "target");
    fs.mkdirSync(target, { mode: 0o700 });
    withEnv({ HOME: home }, () => {
      fs.mkdirSync(path.dirname(installedDataDir()), { recursive: true });
      fs.symlinkSync(target, installedDataDir());
      const root = browseRoot(undefined);
      const error = refusal(root);
      expect(error.fallback).toBe("unsafe_path");
      expect(error.exit).toBe(1);
      expect(error.text).toBe(`${root} is a symbolic link or not a folder`);
      expect(fs.readdirSync(target)).toEqual([]);
    });
  });

  test("a dangling symbolic link is refused and its target isn't created", () => {
    const home = freshHome();
    const target = path.join(home, "nowhere");
    withEnv({ HOME: home }, () => {
      fs.mkdirSync(path.dirname(installedDataDir()), { recursive: true });
      fs.symlinkSync(target, installedDataDir());
      const root = browseRoot(undefined);
      const error = refusal(root);
      expect(error.fallback).toBe("unsafe_path");
      expect(error.text).toBe(`${root} is a symbolic link or not a folder`);
      expect(fs.existsSync(target)).toBe(false);
    });
  });

  test("a file in its place is refused", () => {
    const home = freshHome();
    withEnv({ HOME: home }, () => {
      fs.mkdirSync(path.dirname(installedDataDir()), { recursive: true });
      fs.writeFileSync(installedDataDir(), "");
      const root = browseRoot(undefined);
      const error = refusal(root);
      expect(error.fallback).toBe("unsafe_path");
      expect(error.text).toBe(`${root} is a symbolic link or not a folder`);
    });
  });

  linuxUserTest("a folder that can't be created is refused", () => {
    const home = freshHome();
    const locked = path.join(home, "locked");
    fs.mkdirSync(locked, { mode: 0o500 });
    try {
      withEnv({ HOME: home, XDG_CONFIG_HOME: locked }, () => {
        const root = browseRoot(undefined);
        const error = refusal(root);
        expect(error.fallback).toBe("unsafe_path");
        expect(error.exit).toBe(1);
        expect(error.text).toBe(`${root} doesn't exist`);
      });
    } finally {
      fs.chmodSync(locked, 0o700);
    }
  });

  linuxTest("a relative config home is refused and nothing is created in the current folder", () => {
    const home = freshHome();
    const work = path.join(home, "work");
    fs.mkdirSync(work, { mode: 0o700 });
    const cwd = process.cwd();
    process.chdir(work);
    try {
      for (const variable of ["XDG_CONFIG_HOME", "ARDIA_CONFIG_HOME"] as const) {
        withEnv({ HOME: home, [variable]: "cfg" }, () => {
          const root = browseRoot(undefined);
          expect(path.isAbsolute(root)).toBe(false);
          const error = refusal(root);
          expect(error.fallback).toBe("unsafe_path");
          expect(error.text).toBe(`${root} doesn't exist`);
        });
      }
      expect(fs.readdirSync(work)).toEqual([]);
    } finally {
      process.chdir(cwd);
    }
  });

  test("a named data folder that doesn't exist is refused, not created", () => {
    const home = freshHome();
    withEnv({ HOME: home }, () => {
      const named = browseRoot(path.join(home, "typo"));
      expect(named).toBe(path.join(home, "typo"));
      const error = refusal(named);
      expect(error.fallback).toBe("unsafe_path");
      expect(error.text).toBe(`${named} doesn't exist`);
      expect(fs.existsSync(named)).toBe(false);
      expect(fs.existsSync(installedDataDir())).toBe(false);
    });
  });

  test("a data folder named by --data-dir or ARDIA_DATA_DIR is refused even when it is the default path", () => {
    for (const how of ["flag", "env"] as const) {
      const home = freshHome();
      const installed = withEnv({ HOME: home }, () => installedDataDir());
      withEnv(how === "env" ? { HOME: home, ARDIA_DATA_DIR: installed } : { HOME: home }, () => {
        const root = browseRoot(how === "flag" ? installed : undefined);
        expect(root).toBe(installed);
        const error = refusal(root);
        expect(error.fallback).toBe("unsafe_path");
        expect(error.text).toBe(`${root} doesn't exist`);
        expect(fs.existsSync(root)).toBe(false);
      });
    }
  });

  test("selecting the default earlier in the process doesn't let a named selection of that path create it", () => {
    for (const how of ["flag", "env"] as const) {
      const home = freshHome();
      withEnv({ HOME: home }, () => {
        const installed = browseRoot(undefined);
        opened(installed);
        fs.rmSync(installed, { recursive: true });
      });
      const installed = withEnv({ HOME: home }, () => installedDataDir());
      withEnv(how === "env" ? { HOME: home, ARDIA_DATA_DIR: installed } : { HOME: home }, () => {
        const root = browseRoot(how === "flag" ? installed : undefined);
        expect(root).toBe(installed);
        const error = refusal(root);
        expect(error.fallback).toBe("unsafe_path");
        expect(error.text).toBe(`${root} doesn't exist`);
        expect(fs.existsSync(root)).toBe(false);
      });
    }
  });
});

describe("ardia browse with a fresh HOME and no Ardia", () => {
  const notReachable = browserRunning() ? "Ardia is running, but " : NOT_REACHABLE;

  function run(home: string, args: string[], extra: Record<string, string> = {}) {
    const env = { HOME: home, PATH: "/usr/bin:/bin", LANG: "C.UTF-8", ARDIA_TELEMETRY: "0", DO_NOT_TRACK: "1", TMPDIR: os.tmpdir(), ...extra };
    const done = spawnSync(PROGRAM, args, { env, cwd: home, encoding: "utf8", timeout: 60_000 });
    return { status: done.status, output: `${done.stdout}${done.stderr}` };
  }

  function browseOnce(home: string, extra: Record<string, string> = {}) {
    try {
      return run(home, ["browse", "--session", "root-probe", "tab", "list"], extra);
    } finally {
      run(home, ["browse", "--session", "root-probe", "close"], extra);
    }
  }

  test("browse says Ardia isn't running, with exit 2 like call, and leaves a private data folder", () => {
    const home = freshHome();
    const call = run(home, ["call", "status"]);
    expect(call.status).toBe(2);
    expect(call.output).toContain(notReachable);
    const browse = browseOnce(home);
    expect(browse.output).toContain(notReachable);
    expect(browse.output).not.toContain("unsafe_path");
    expect(browse.status).toBe(2);
    const root = withEnv({ HOME: home }, () => installedDataDir());
    expect(mode(root)).toBe(0o700);
    expect(mode(path.join(root, DIR_NAME))).toBe(0o700);
  }, SPAWN_TIMEOUT_MS);

  linuxTest("browse with a config home that doesn't exist says Ardia isn't running, for XDG_CONFIG_HOME and ARDIA_CONFIG_HOME", () => {
    for (const variable of ["XDG_CONFIG_HOME", "ARDIA_CONFIG_HOME"]) {
      const home = freshHome();
      const browse = browseOnce(home, { [variable]: path.join(home, "other") });
      expect(browse.output).toContain(notReachable);
      expect(browse.status).toBe(2);
      expect(mode(path.join(home, "other", "ardia"))).toBe(0o700);
    }
  }, SPAWN_TIMEOUT_MS);
});
