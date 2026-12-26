import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "bun:test";
import "./libc-loaded.ts";
import table from "../assets/config-folders.json" with { type: "json" };
import { type Args, Io } from "../src/cli-command.ts";
import { runConfig } from "../src/config-cli.ts";
import { defaultFolder, places } from "../src/config-files.ts";
import { type AgentPaths, serviceUnit } from "../src/hooks/agent.ts";
import { hooksFile } from "../src/hooks/cli.ts";
import { LINUX } from "../src/paths.ts";
import { runPlugins } from "../src/plugins-cli.ts";
import { runTheme } from "../src/theme-cli.ts";

const linuxTest = LINUX ? test : test.skip;
const HERE = LINUX ? "linux" : process.platform === "win32" ? "windows" : "macos";
const scratch = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "cfd-")));
process.on("exit", () => fs.rmSync(scratch, { recursive: true, force: true }));
let counter = 0;

const VARIABLES = ["HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "ARDIA_CONFIG_HOME", "ARDIA_DATA_DIR", "ARDIA_HOST"];

function enter(env: Record<string, string>, installed: boolean): { root: string; home: string; leave: () => void } {
  counter += 1;
  const root = path.join(scratch, `r${counter}`);
  const home = path.join(root, "home");
  const filled = (text: string) => text.replaceAll("{root}", root).replaceAll("{home}", home);
  const values: Record<string, string> = { HOME: home };
  for (const [name, value] of Object.entries(env)) values[name] = filled(value);
  fs.mkdirSync(home, { recursive: true });
  if (installed) fs.mkdirSync(path.join(values.XDG_DATA_HOME || path.join(home, ".local", "share"), "ardia-gpui"), { recursive: true });
  const saved = VARIABLES.map((name) => [name, process.env[name]] as const);
  for (const name of VARIABLES) {
    const value = values[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  const leave = () => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  return { root, home, leave };
}

function withHome(env: Record<string, string>, installed: boolean, work: (root: string, home: string) => void): void {
  const { root, home, leave } = enter(env, installed);
  try {
    work(root, home);
  } finally {
    leave();
  }
}

function listening(json: boolean): { io: Io; heard: { out: string; said: string } } {
  const io = new Io(json, []);
  const heard = { out: "", said: "" };
  io.write = (text) => void (heard.out += text);
  io.complain = (text) => void (heard.said += `${text}\n`);
  return { io, heard };
}

function ran(run: (verb: string, args: Args, io: Io) => number, verb: string, args: Args, json = false): { code: number; out: string; said: string } {
  const { io, heard } = listening(json);
  const code = run(verb, args, io);
  return { code, ...heard };
}

async function listed(json: boolean): Promise<{ code: number; out: string; said: string }> {
  const { io, heard } = listening(json);
  const code = await runPlugins("list", { json }, io);
  return { code, ...heard };
}

function put(file: string, document: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(document));
}

const read = (file: string) => JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;

test("the command picks the config folder of the table it shares with the app", () => {
  let here = 0;
  for (const entry of table.cases) {
    const env: Record<string, string> = Object.fromEntries(Object.entries(entry.env).filter((pair): pair is [string, string] => typeof pair[1] === "string"));
    withHome(env, true, (root, home) => {
      const expected = entry.folder.replaceAll("{root}", root).replaceAll("{home}", home);
      if (env.ARDIA_DATA_DIR === undefined) assert.equal(defaultFolder(entry.system === "linux"), expected, entry.name);
      if (entry.system !== HERE) return;
      here += 1;
      assert.equal(places(undefined).folder, expected, entry.name);
    });
  }
  assert.ok(here > 0, `the table has no case for ${HERE}`);
});

linuxTest("a setting made with the command is where the app reads it", () => {
  withHome({}, true, (_root, home) => {
    const folder = path.join(home, ".config", "ardia");
    const made = ran(runConfig, "set", { key: "tabLayout", value: "top" });
    assert.equal(made.code, 0);
    assert.equal(made.out, 'tabLayout = "top"\n');
    assert.deepEqual(read(path.join(folder, "config.json")).settings, { tabLayout: "top" });
    assert.ok(!fs.existsSync(path.join(folder, "config")));
    assert.ok(!made.said.includes("doesn't read"), made.said);
  });
});

linuxTest("settings in the older folder are named with the command that copies them, and nothing is moved", () => {
  withHome({}, true, (_root, home) => {
    const folder = path.join(home, ".config", "ardia");
    const older = path.join(folder, "config", "config.json");
    put(older, { settings: { tabLayout: "top" } });
    const before = fs.readFileSync(older, "utf8");
    const hint = `ardia config: Ardia doesn't read the settings in ${older}. To use them: mkdir -p ${folder} && cp -rn ${folder}/config/. ${folder}/\n`;
    for (const [verb, args] of [["path", {}], ["get", { key: "tabLayout" }], ["list", {}], ["check", {}]] as [string, Args][]) {
      const told = ran(runConfig, verb, args);
      assert.equal(told.said.split(hint).length, 2, `${verb}: ${told.said}`);
    }
    assert.ok(!fs.existsSync(path.join(folder, "config.json")));
    assert.equal(fs.readFileSync(older, "utf8"), before);

    const made = ran(runConfig, "set", { key: "restoreSession", value: "true" });
    assert.ok(made.said.includes(`Ardia reads ${folder}/config.json, not the settings in ${older}`), made.said);
    assert.ok(!made.said.includes("cp -rn"), "cp -n would leave the new file as it is");
    assert.equal(ran(runConfig, "get", { key: "restoreSession" }).said, "");
    assert.ok(ran(runConfig, "path", {}).said.includes("not the settings in"));
    assert.equal(fs.readFileSync(older, "utf8"), before);
  });
});

linuxTest("an older file changes nothing in the normal output, with and without --json", () => {
  withHome({}, true, (_root, home) => {
    const folder = path.join(home, ".config", "ardia");
    put(path.join(folder, "config.json"), { theme: null, settings: { tabLayout: "sidebar" } });
    const calls: [string, Args, boolean][] = [];
    for (const json of [false, true]) {
      calls.push(["path", {}, json], ["get", { key: "tabLayout", json }, json], ["get", { json }, json], ["list", { json }, json], ["check", { json }, json]);
    }
    const answers = () => calls.map(([verb, args, json]) => ran(runConfig, verb, args, json)).map(({ code, out }) => ({ code, out }));
    const without = answers();
    put(path.join(folder, "config", "config.json"), { theme: null, settings: { tabLayout: "top" } });
    assert.deepEqual(answers(), without);
  });
});

linuxTest("a theme chosen in the older folder stays the active one", () => {
  withHome({}, true, (_root, home) => {
    const folder = path.join(home, ".config", "ardia");
    const older = path.join(folder, "config");
    put(path.join(older, "config.json"), { theme: "mine", settings: {} });
    put(path.join(older, "themes", "mine.json"), { dark: {} });
    for (const verb of ["init", "set"]) {
      fs.rmSync(path.join(folder, "config.json"), { force: true });
      assert.equal(ran(runConfig, verb, { key: "tabLayout", value: "top" }).code, 0);
      assert.ok(!("theme" in read(path.join(folder, "config.json"))), `${verb} would switch the theme off`);
    }
    assert.match(ran(runTheme, "list", {}).out, /^\* mine/m);
    put(path.join(older, "themes", "other.json"), { dark: {} });
    assert.equal(ran(runTheme, "use", { name: "other" }).code, 0);
    assert.equal(read(path.join(older, "config.json")).theme, "other");
    assert.ok(!("theme" in read(path.join(folder, "config.json"))));
  });
});

linuxTest("theme use takes a theme from the folder that has it, as long as the app would show it", () => {
  withHome({}, true, (_root, home) => {
    const folder = path.join(home, ".config", "ardia");
    const older = path.join(folder, "config");
    put(path.join(older, "config.json"), { theme: "nord" });
    put(path.join(older, "themes", "nord.json"), { dark: {} });
    for (let turn = 0; turn < 2; turn += 1) {
      assert.equal(ran(runTheme, "use", { name: "none" }).code, 0);
      assert.equal(read(path.join(older, "config.json")).theme, null);
    }
    assert.equal(ran(runTheme, "use", { name: "nord" }).code, 0);
    assert.equal(read(path.join(older, "config.json")).theme, "nord");
    assert.ok(!fs.existsSync(path.join(folder, "config.json")));

    put(path.join(folder, "themes", "mine.json"), { dark: {} });
    assert.equal(ran(runTheme, "use", { name: "mine" }).code, 0);
    assert.equal(read(path.join(folder, "config.json")).theme, "mine");
    assert.equal(read(path.join(older, "config.json")).theme, "nord");
    assert.match(ran(runTheme, "list", {}).out, /^\* mine/m);

    const told = ran(runTheme, "use", { name: "nord" });
    assert.equal(told.code, 1);
    assert.ok(told.said.includes(`nord is in ${older}/themes. To use it: mkdir -p ${folder}/themes && cp -n ${older}/themes/nord.json ${folder}/themes/`), told.said);
    assert.equal(read(path.join(folder, "config.json")).theme, "mine");
  });
});

linuxTest("theme list says how many more themes the older folder has, on stderr only", () => {
  withHome({}, true, (_root, home) => {
    const folder = path.join(home, ".config", "ardia");
    const older = path.join(folder, "config", "themes");
    put(path.join(folder, "config.json"), { theme: null, settings: {} });
    put(path.join(folder, "themes", "mine.json"), { dark: {} });
    const calls = () => [false, true].map((json) => ran(runTheme, "list", { json }, json));
    const without = calls();
    assert.deepEqual(without.map(({ said }) => said), ["", ""]);
    for (const name of ["nord", "rose"]) put(path.join(older, `${name}.json`), { dark: {} });
    const told = calls();
    assert.deepEqual(told.map(({ code, out }) => ({ code, out })), without.map(({ code, out }) => ({ code, out })));
    for (const { said } of told) assert.equal(said, `ardia theme list: 2 more themes are in ${older}. To list them here: mkdir -p ${folder}/themes && cp -n ${older}/*.json ${folder}/themes/\n`);
    put(path.join(folder, "themes", "nord.json"), { dark: {} });
    assert.match(ran(runTheme, "list", {}).said, /1 more theme is in .* To list it here/);
    fs.rmSync(older, { recursive: true });
    fs.symlinkSync("themes", older);
    for (const json of [false, true]) {
      const { code, said } = ran(runTheme, "list", { json }, json);
      assert.deepEqual({ code, said }, { code: 0, said: "" }, "an older folder that can't be read doesn't fail the list");
    }
  });
});

linuxTest("the older folder is the one the app reads, also under ARDIA_CONFIG_HOME", () => {
  withHome({ ARDIA_CONFIG_HOME: "{root}/engine" }, true, (root, home) => {
    const older = path.join(root, "engine", "ardia", "config");
    put(path.join(older, "config.json"), { theme: "nord", settings: { tabLayout: "top" } });
    put(path.join(older, "themes", "nord.json"), { dark: {} });
    assert.match(ran(runTheme, "list", {}).out, /^\* nord/m);
    const told = ran(runConfig, "path", {});
    assert.equal(told.out, `${path.join(home, ".config", "ardia")}\n`);
    assert.ok(told.said.includes(`the settings in ${older}/config.json`), told.said);
  });
});

test("the hooks service gets the XDG_CONFIG_HOME it was installed with, when that isn't the usual one", () => {
  const paths: AgentPaths = { home: "/home/x", cliHome: "/home/x/.local/share/ardia/cli", linux: true, configHome: "/home/x/.config", stateHome: "/home/x/.local/state", ardiaConfigHome: "/home/x/.config", ardiaDataHome: null, ardiaDataBase: null };
  assert.ok(!serviceUnit(paths, "/bin/ardia", undefined).includes("XDG_CONFIG_HOME"));
  assert.ok(serviceUnit({ ...paths, configHome: "/srv/x" }, "/bin/ardia", undefined).includes('"XDG_CONFIG_HOME=/srv/x"'));
});

linuxTest("the hooks file of the current app is the first one in the app's own order", () => {
  withHome({ XDG_CONFIG_HOME: "{root}/xdg" }, true, (root, home) => {
    const order = [path.join(root, "xdg", "ardia"), path.join(root, "xdg", "ardia", "config"), path.join(home, ".config", "ardia")].map((folder) => path.join(folder, "hooks.json"));
    const socket = path.join(home, ".local", "share", "ardia-gpui", "ArdiaControl.sock");
    assert.equal(hooksFile(undefined, socket), order[0]);
    for (const file of [...order].reverse()) {
      put(file, { hooks: [] });
      assert.equal(hooksFile(undefined, socket), file);
    }
  });
});

linuxTest("plugins left in the older folder are counted on stderr until they are installed again", async () => {
  const { home, leave } = enter({}, true);
  try {
    const folder = path.join(home, ".config", "ardia");
    const older = path.join(folder, "config", "plugins");
    const without = [await listed(false), await listed(true)];
    assert.deepEqual(without.map(({ said }) => said), ["", ""]);
    for (const name of ["one", "two"]) put(path.join(older, name, "plugin.json"), { manifest: 3, id: name, name, main: "main.js" });
    put(path.join(older, "broken", "plugin.json"), { manifest: 3, id: "broken" });
    put(path.join(older, "retired", "plugin.json"), { manifest: 1, name: "retired" });
    fs.mkdirSync(path.join(older, "empty"));
    fs.writeFileSync(path.join(older, "notes.txt"), "");
    for (const [index, json] of [false, true].entries()) {
      const { code, out, said } = await listed(json);
      assert.deepEqual({ code, out }, { code: without[index]?.code, out: without[index]?.out });
      assert.equal(said, `ardia plugins list: Ardia doesn't read the 2 plugins in ${older}. Install each again: ardia plugins install ${older}/NAME\n`);
    }
    put(path.join(folder, "plugins", "one", "plugin.json"), { manifest: 3, id: "one" });
    assert.match((await listed(false)).said, /the 1 plugin in .* Install it again/);
    put(path.join(folder, "plugins", "two", "plugin.json"), { manifest: 3, id: "two" });
    assert.equal((await listed(false)).said, "");
    assert.deepEqual(fs.readdirSync(older).sort(), ["broken", "empty", "notes.txt", "one", "retired", "two"]);
  } finally {
    leave();
  }
});
