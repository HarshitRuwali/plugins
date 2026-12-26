import "./libc-loaded.ts";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { frontEnd } from "../src/argparse-cli.ts";
import type { Args, Io } from "../src/cli-command.ts";
import type { JsonObject } from "../src/json.ts";
import { versionProblem } from "../src/plugin-rules.ts";
import { runPlugins } from "../src/plugins-cli.ts";
import { loadJson } from "../src/util/json-decode.ts";
import { FakeArdia } from "./fake-ardia.ts";
import { PLUGINS_COMMANDS_NOW, STARTS_OFF_NOW } from "./plugins-help.ts";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-m3-"));
const COMPACT = path.resolve(import.meta.dir, "..", "..", "..", "compact-command-bar");
const UNKNOWN = "installed (Ardia isn't reachable, so on or off is unknown)";
const ONLY_3 = "Ardia 0.2.51 and later only run manifest 3 plugins, and this one";
const LOOK = ". Look for a manifest 3 version of it.";
const NOT_LOADED = "not loaded by Ardia 0.2.51 and later";
const setting = (params: string, where = data) => `. It only changes settings; to set them without a plugin: ardia call settings.set --params '${params}' --data-dir ${where}`;
const LIMIT_5 = () => setting('{"values": {"commandBarStart": {"openTabs": {"limit": 5}}}}');
const COMPACT_SETS = () => setting('{"values": {"commandBarStart": {"openTabs": {"hidePinned": true, "hideTopApps": true, "limit": 5}}}}');

let data: string;
let plugins: string;
let sources: string;
let ardia: FakeArdia | undefined;

beforeEach(() => {
  data = fs.mkdtempSync(path.join(ROOT, "d-"));
  plugins = path.join(data, "config", "plugins");
  sources = fs.mkdtempSync(path.join(ROOT, "s-"));
});

afterEach(async () => {
  await ardia?.stop();
  ardia = undefined;
});

afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

type Ran = { code: number; out: string; err: string; noted: string[] };

async function run(verb: string, args: Args = {}): Promise<Ran> {
  const out: string[] = [];
  const err: string[] = [];
  const noted: string[] = [];
  const io = {
    say: (line: string) => void out.push(line),
    complain: (line: string) => void err.push(line),
    noteError: (code: string) => void noted.push(code),
  } as unknown as Io;
  const code = await runPlugins(verb, { data_dir: data, json: false, force: false, ...args }, io);
  return { code, out: out.join("\n"), err: err.join("\n"), noted };
}

function plugin(root: string, folder: string, manifest: unknown, extra: Record<string, string> = {}): string {
  const dir = path.join(root, folder);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "plugin.json"), typeof manifest === "string" ? manifest : JSON.stringify(manifest));
  for (const [name, content] of Object.entries(extra)) fs.writeFileSync(path.join(dir, name), content);
  return dir;
}

const current = (id: string, version = "1.0.0") => ({ manifest: 3, id, name: "Current", version, main: "main.js" });
const second = (name: string) => ({ manifest: 2, name, title: "Second", version: "1.0.0", main: "index.js" });

async function start(errors: Record<string, { code: string; message: string }>): Promise<FakeArdia> {
  ardia = await new FakeArdia(path.join(data, "ArdiaControl.sock")).start();
  for (const [method, error] of Object.entries(errors)) ardia.errors.set(method, error);
  return ardia;
}

const METHODS = ["plugins", "plugins.enable", "plugins.disable", "plugins.remove", "plugins.call"];
const startCurrent = () => start(Object.fromEntries(METHODS.map((method) => [method, { code: "unknown_method", message: `There's no method ${method}.` }])));

const problemOf = (manifest: unknown, args: Args = { data_dir: data }) => versionProblem(args, loadJson(typeof manifest === "string" ? manifest : JSON.stringify(manifest)) as JsonObject);

describe("the manifest version", () => {
  const whole = "manifest must be a whole number, the manifest's version";
  const settings = { commandBarStart: { openTabs: { limit: 5 } } };
  const cases: [string, unknown, string | undefined][] = [
    ["no manifest field", { name: "a", main: "index.js" }, `${ONLY_3} has no manifest version${LOOK}`],
    ["0", { manifest: 0, name: "a", main: "index.js" }, `${ONLY_3} is manifest 0${LOOK}`],
    ["1", { manifest: 1, name: "a", process: {} }, `${ONLY_3} is manifest 1${LOOK}`],
    ["2", second("a"), `${ONLY_3} is manifest 2${LOOK}`],
    ["3", current("a"), undefined],
    ["4", { ...current("a"), manifest: 4 }, "manifest 4 needs a newer Ardia (this one reads up to 3)"],
    ["text", { ...current("a"), manifest: "3" }, whole],
    ["null", { ...current("a"), manifest: null }, whole],
    ["true", { ...current("a"), manifest: true }, whole],
    ["negative", { ...current("a"), manifest: -1 }, whole],
    ["a decimal", '{"manifest": 3.0, "id": "a", "name": "A", "main": "main.js"}', whole],
    ["settings and rows in 1", { manifest: 1, name: "a", settings: { defaults: settings, rows: [] } }, `${ONLY_3} is manifest 1${LOOK}`],
    ["settings and code", { name: "a", settings, process: { run: ["x"] } }, `${ONLY_3} has no manifest version${LOOK}`],
    ["empty settings", { name: "a", settings: {} }, `${ONLY_3} has no manifest version${LOOK}`],
    ["settings that aren't an object", { name: "a", settings: [1] }, `${ONLY_3} has no manifest version${LOOK}`],
    ["a setting that needs its own approval", { name: "a", settings: { launchActions: [] } }, `${ONLY_3} has no manifest version${LOOK}`],
  ];
  for (const [label, manifest, problem] of cases) test(label, () => expect(problemOf(manifest)).toBe(problem));

  test("a plugin that only changes settings gets the command that sets them", () => {
    expect(problemOf({ name: "a", title: "A", settings, reset: {}, requires: "0.2.46" })).toBe(`${ONLY_3} has no manifest version${LIMIT_5()}`);
    expect(problemOf({ manifest: 1, name: "a", settings: { defaults: settings } })).toBe(`${ONLY_3} is manifest 1${LIMIT_5()}`);
    expect(problemOf({ manifest: 2, name: "a", contributes: { settings: { defaults: settings } } })).toBe(`${ONLY_3} is manifest 2${LIMIT_5()}`);
    expect(problemOf({ name: "a", settings: { limit: 5 } }, {})).toEndWith(`ardia call settings.set --params '{"values": {"limit": 5}}'`);
    expect(problemOf({ name: "a", settings: { limit: 5 } }, { data_dir: "/tmp/my data" })).toEndWith(`'{"values": {"limit": 5}}' --data-dir '/tmp/my data'`);
  });

  test("the settings command names a data folder that came from the environment", () => {
    const before = process.env["ARDIA_DATA_DIR"];
    process.env["ARDIA_DATA_DIR"] = "/tmp/other profile";
    try {
      expect(problemOf({ name: "a", settings: { limit: 5 } }, {})).toEndWith(`'{"values": {"limit": 5}}' --data-dir '/tmp/other profile'`);
      expect(problemOf({ name: "a", settings: { limit: 5 } })).toEndWith(` --data-dir ${data}`);
      for (const [given, folder] of [["mine", "mine"], ["./~/mine", "~/mine"]] as const) {
        const command = problemOf({ name: "a", settings: { limit: 5 } }, { data_dir: given }) as string;
        expect(command.slice(command.indexOf("--data-dir ") + 11).replaceAll("'", "")).toBe(path.join(process.cwd(), folder));
      }
    } finally {
      if (before === undefined) delete process.env["ARDIA_DATA_DIR"];
      else process.env["ARDIA_DATA_DIR"] = before;
    }
  });

  test("the settings command keeps quotes, hides nothing and isn't printed when huge", () => {
    expect(problemOf({ name: "a", settings: { note: "it's \u202e\u001b[31m" } })).toContain(`--params '{"values": {"note": "it'"'"'s \\u202e\\u001b[31m"}}' --data-dir`);
    expect(problemOf({ name: "a", settings: { note: "x".repeat(5000) } })).toBe(`${ONLY_3} has no manifest version${setting('{"values": {…}}')}`);
  });

  test("a schema an older Ardia wrote doesn't bring manifest 2 back", () => {
    fs.mkdirSync(path.join(data, "config-schema"));
    fs.writeFileSync(path.join(data, "config-schema", "plugin.schema.json"), JSON.stringify({ properties: { manifest: { maximum: 2 } } }));
    expect(problemOf(second("a"))).toBe(`${ONLY_3} is manifest 2${LOOK}`);
    expect(problemOf(current("a"))).toBeUndefined();
  });
});

describe("check and install", () => {
  test("refuse this repo's settings-only plugin and copy nothing", async () => {
    const problem = `${ONLY_3} has no manifest version${COMPACT_SETS()}`;
    for (const source of [COMPACT, path.join(COMPACT, "plugin.json")]) {
      const checked = await run("check", { target: source });
      expect(checked).toMatchObject({ code: 1, out: `${source}: \n  ${problem}` });
      expect(await run("install", { source })).toMatchObject({ code: 1, out: "", err: `ardia plugins install: ${problem}` });
    }
    const json = await run("check", { target: COMPACT, json: true });
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out)).toEqual({ ok: false, plugins: [{ file: COMPACT, problems: [problem] }] });
    expect(fs.existsSync(plugins)).toBe(false);
  });

  test("an older Ardia that still runs manifest 1 and 2 gets them, checked as before", async () => {
    const fake = await start({});
    fake.replies.set("plugins", () => []);
    const source = plugin(sources, "tool", second("tool"));
    const target = path.join(plugins, "tool");
    const off = "It's off: turn it on in Ardia's Settings › Plugins, or with ardia plugins enable tool.";
    expect(await run("check", { target: source })).toMatchObject({ code: 0, out: `${source}: ok` });
    expect(fake.requests.filter(({ method }) => method === "plugins")).toHaveLength(1);
    expect(await run("install", { source })).toMatchObject({ code: 0, out: `Installed tool in ${target}. ${off}` });
    expect((await run("install", { source })).err).toContain("already installed");
    expect((await run("install", { source, force: true })).out).toBe(`Replaced tool in ${target}. ${off}`);
    fake.errors.set("plugins.disable", { code: "failed", message: "It's busy." });
    expect((await run("install", { source, force: true })).out).toBe(`Replaced tool in ${target}. Turn it on or off in Ardia's Settings › Plugins.`);
    const broken = plugin(sources, "broken", { ...second("tool"), bogus: 1, official: true, contributes: 7 });
    expect((await run("install", { source: broken, force: true })).code).toBe(1);
    expect((await run("check", { target: broken })).out).toContain("bogus");
    for (const name of ["../../escape", "", 7]) expect((await run("install", { source: plugin(sources, "bad", { ...second("x"), name }) })).code).toBe(1);
    expect((await run("install", { source: plugin(sources, "later", { ...current("later"), manifest: 4 }) })).code).toBe(1);
    expect(fs.readdirSync(plugins)).toEqual(["tool"]);
    expect(JSON.parse(fs.readFileSync(path.join(target, "plugin.json"), "utf8"))).toEqual(second("tool"));
  });

  test("a manifest that changes after its check is checked again before it's installed", async () => {
    const source = plugin(sources, "tool", second("tool"));
    (await start({})).replies.set("plugins", () => {
      plugin(sources, "tool", { ...second("tool"), bogus: 1 });
      return [];
    });
    const ran = await run("install", { source });
    expect(ran.code).toBe(1);
    expect(ran.err).toContain("bogus");
    expect(fs.readdirSync(plugins)).toEqual([]);
  });

  test("check asks Ardia once for many old plugins and never for a manifest 3 one", async () => {
    for (const name of ["one", "two"]) plugin(plugins, name, second(name));
    plugin(plugins, "tool", current("tool"));
    const fake = await startCurrent();
    const asked = () => fake.requests.filter(({ method }) => method === "plugins").length;
    expect((await run("check", { target: "tool" })).code).toBe(0);
    expect(asked()).toBe(0);
    const refused = (name: string) => `${path.join(plugins, name)}: \n  ${ONLY_3} is manifest 2${LOOK}`;
    expect((await run("check")).out).toBe([refused("one"), `${path.join(plugins, "tool")}: ok`, refused("two")].join("\n"));
    expect(asked()).toBe(1);
  });

  test("a running Ardia without the plugin methods gets no manifest 2 plugin", async () => {
    await startCurrent();
    expect(await run("install", { source: plugin(sources, "tool", second("tool")) })).toMatchObject({ code: 1, err: `ardia plugins install: ${ONLY_3} is manifest 2${LOOK}` });
    expect(fs.existsSync(plugins)).toBe(false);
  });

  test("a manifest 3 version replaces an installed manifest 2 plugin", async () => {
    plugin(plugins, "tool", second("tool"));
    await startCurrent();
    const source = plugin(sources, "tool", current("tool", "2.0.0"));
    expect((await run("install", { source })).err).toContain("(--force replaces it)");
    expect((await run("install", { source, force: true })).code).toBe(0);
    expect((await run("list")).out).toBe("tool 2.0.0  installed (Ardia's Settings › Plugins shows if it's on)");
  });

  test("a forced install of a manifest 2 plugin leaves the installed one alone", async () => {
    plugin(plugins, "tool", current("tool"));
    const source = plugin(sources, "tool", second("tool"));
    expect((await run("install", { source, force: true })).code).toBe(1);
    expect(JSON.parse(fs.readFileSync(path.join(plugins, "tool", "plugin.json"), "utf8")).manifest).toBe(3);
    expect(fs.readdirSync(plugins)).toEqual(["tool"]);
  });

  test("a manifest 3 plugin installs from a folder or a lone plugin.json, and only --force replaces it", async () => {
    const source = plugin(sources, "tool", current("tool"), { "main.js": "one" });
    const target = path.join(plugins, "tool");
    expect(await run("install", { source })).toMatchObject({ code: 0, out: `Installed tool in ${target}. Turn it on or off in Ardia's Settings › Plugins.` });
    expect(await run("install", { source })).toMatchObject({ code: 1, err: "ardia plugins install: tool is already installed (--force replaces it)" });
    fs.writeFileSync(path.join(source, "main.js"), "two");
    expect((await run("install", { source, force: true })).out).toBe(`Replaced tool in ${target}. Turn it on or off in Ardia's Settings › Plugins.`);
    expect(fs.readFileSync(path.join(target, "main.js"), "utf8")).toBe("two");
    const lone = path.join(sources, "lone.json");
    fs.writeFileSync(lone, JSON.stringify(current("lone")));
    expect((await run("install", { source: lone })).code).toBe(0);
    expect(fs.readdirSync(plugins).sort()).toEqual(["lone", "tool"]);
  });

  test("a replaced plugin is called off only when Ardia turned it off", async () => {
    const source = plugin(sources, "tool", current("tool"));
    plugin(plugins, "tool", current("tool"));
    const fake = await startCurrent();
    const target = path.join(plugins, "tool");
    expect((await run("install", { source, force: true })).out).toBe(`Replaced tool in ${target}. Turn it on or off in Ardia's Settings › Plugins.`);
    fake.errors.set("plugins.disable", { code: "failed", message: "It's busy." });
    expect((await run("install", { source, force: true })).out).toContain("Turn it on or off in");
    fake.errors.delete("plugins.disable");
    expect((await run("install", { source, force: true })).out).toBe(`Replaced tool in ${target}. It's off: turn it on in Ardia's Settings › Plugins, or with ardia plugins enable tool.`);
  });

  test("a link inside a plugin is refused", async () => {
    const source = plugin(sources, "tool", current("tool"));
    fs.symlinkSync("/etc/hosts", path.join(source, "escape"));
    expect(await run("install", { source })).toMatchObject({ code: 1, err: `ardia plugins install: ${path.join(source, "escape")} is a link; a plugin's files must be real files` });
    expect(fs.readdirSync(plugins)).toEqual([]);
  });

  test("check names an installed folder that isn't its plugin's id", async () => {
    plugin(plugins, "renamed", current("tool"));
    const renamed = `${path.join(plugins, "renamed")}: \n  id is tool, but its folder is renamed`;
    expect(await run("check", { target: "renamed" })).toMatchObject({ code: 1, out: renamed });
    plugin(plugins, "fine", current("fine"));
    fs.mkdirSync(path.join(plugins, ".staging"));
    expect(await run("check")).toMatchObject({ code: 1, out: `${path.join(plugins, "fine")}: ok\n${renamed}` });
  });
});

describe("list", () => {
  function install(): void {
    plugin(plugins, "broken", "{ nope");
    plugin(plugins, "compact", { name: "compact", settings: { a: 1 } });
    plugin(plugins, "old", second("old"));
    plugin(plugins, "later", { ...current("later"), manifest: 4, name: "later" });
    plugin(plugins, "tool", current("tool"));
    plugin(plugins, "wrong", current("other"));
  }

  const listing = (state: string) =>
    [
      "broken  not loaded by Ardia",
      `  problem: ${path.join(plugins, "broken", "plugin.json")} doesn't parse: line 1 column 3: Expecting property name enclosed in double quotes`,
      `compact  ${NOT_LOADED}`,
      `  problem: ${ONLY_3} has no manifest version${setting('{"values": {"a": 1}}')}`,
      "later 1.0.0  not loaded by Ardia",
      "  problem: manifest 4 needs a newer Ardia (this one reads up to 3)",
      `old 1.0.0  ${NOT_LOADED}`,
      `  problem: ${ONLY_3} is manifest 2${LOOK}`,
      `tool 1.0.0  ${state}`,
      "wrong 1.0.0  not loaded by Ardia",
      "  problem: id is other, but its folder is wrong",
    ].join("\n");

  test("an Ardia that isn't running", async () => {
    install();
    expect(await run("list")).toMatchObject({ code: 0, out: listing(UNKNOWN), err: "" });
  });

  test("a running Ardia that doesn't list plugins is never called unreachable", async () => {
    install();
    await startCurrent();
    expect(await run("list")).toMatchObject({ code: 0, out: listing("installed (Ardia's Settings › Plugins shows if it's on)"), err: "" });
  });

  test("a running Ardia that fails to answer", async () => {
    install();
    await start({ plugins: { code: "failed", message: "It's busy." } });
    expect(await run("list")).toMatchObject({ code: 0, out: listing("installed (Ardia didn't say if it's on or off)") });
  });

  test("an Ardia that took the question and hung up isn't called unreachable", async () => {
    install();
    const fake = await start({});
    fake.replies.set("plugins", () => void fake.sockets.forEach((socket) => socket.destroy()));
    expect(await run("list")).toMatchObject({ code: 0, out: listing("installed (Ardia didn't say if it's on or off)") });
  });

  test("an older Ardia's own answer is printed as it came", async () => {
    plugin(plugins, "old", second("old"));
    (await start({})).replies.set("plugins", () => [{ name: "old", version: "1.0.0", enabled: true, active: true }]);
    expect((await run("list")).out).toBe("old 1.0.0  on");
  });

  test("--json stays a list with the same keys", async () => {
    plugin(plugins, "old", second("old"));
    await startCurrent();
    expect(JSON.parse((await run("list", { json: true })).out)).toEqual([{ name: "old", title: "Second", version: "1.0.0", enabled: null, problems: [`${ONLY_3} is manifest 2${LOOK}`] }]);
  });
});

describe("enable, disable, call and remove", () => {
  test("a current Ardia: the message says where to do it", async () => {
    plugin(plugins, "tool", current("tool"));
    await startCurrent();
    const noted = ["unknown_method"];
    expect(await run("enable", { name: "tool" })).toEqual({ code: 1, out: "", err: "ardia plugins enable: turn tool on in Ardia's Settings › Plugins; it doesn't take that from the ardia command", noted });
    expect(await run("disable", { name: "tool" })).toEqual({ code: 1, out: "", err: "ardia plugins disable: turn tool off in Ardia's Settings › Plugins; it doesn't take that from the ardia command", noted });
    expect(await run("call", { name: "tool", tool: "x" })).toEqual({ code: 1, out: "", err: "ardia plugins call: this Ardia doesn't run plugin tools for the ardia command", noted });
    expect(await run("remove", { name: "tool" })).toEqual({ code: 0, out: "Removed tool.", err: "ardia plugins remove: Ardia remembers whether tool was on, so a plugin installed later as tool can start on. Settings › Plugins turns it off.", noted: [] });
    expect(fs.existsSync(path.join(plugins, "tool"))).toBe(false);
  });

  test("an official plugin is left to Ardia's own Settings while it runs", async () => {
    plugin(plugins, "cli", { ...current("cli"), official: true });
    await startCurrent();
    expect(await run("remove", { name: "cli" })).toMatchObject({ code: 1, out: "", err: "ardia plugins remove: remove cli in Ardia's Settings › Plugins, or quit Ardia and run this again if it isn't there" });
    expect(fs.existsSync(path.join(plugins, "cli"))).toBe(true);
    await ardia?.stop();
    ardia = undefined;
    expect(await run("remove", { name: "cli" })).toMatchObject({ code: 0, out: "Removed cli." });
  });

  test("a plugin Ardia doesn't load can't be turned on, but can be removed while it runs", async () => {
    plugin(plugins, "old", second("old"));
    await startCurrent();
    expect(await run("enable", { name: "old" })).toMatchObject({ code: 1, err: `ardia plugins enable: Ardia doesn't load old: ${ONLY_3} is manifest 2${LOOK}` });
    plugin(plugins, "later", { ...current("later"), manifest: 4 });
    expect((await run("enable", { name: "later" })).err).toBe("ardia plugins enable: Ardia doesn't load later: manifest 4 needs a newer Ardia (this one reads up to 3)");
    plugin(plugins, "wrong", current("other"));
    expect((await run("enable", { name: "wrong" })).err).toBe("ardia plugins enable: Ardia doesn't load wrong: id is other, but its folder is wrong");
    expect(await run("remove", { name: "old" })).toMatchObject({ code: 0, out: "Removed old.", err: "" });
    expect(fs.existsSync(path.join(plugins, "old"))).toBe(false);
  });

  test("a folder Ardia can't read is removed while it runs, a missing one and a path aren't", async () => {
    plugin(plugins, "broken", "{ nope");
    await startCurrent();
    expect((await run("enable", { name: "broken" })).err).toContain("ardia plugins enable: Ardia doesn't load broken: ");
    expect(await run("remove", { name: "broken" })).toMatchObject({ code: 0, out: "Removed broken." });
    for (const name of ["cli", "../plugins"]) {
      for (const verb of ["enable", "disable", "remove"]) {
        expect(await run(verb, { name })).toMatchObject({ code: 1, err: `ardia plugins ${verb}: there's no plugin ${name} in ${plugins}; the ones Ardia installed are in its Settings › Plugins` });
      }
    }
    expect(fs.existsSync(plugins)).toBe(true);
  });

  test("an older Ardia still takes them, and its own refusals are printed", async () => {
    plugin(plugins, "old", second("old"));
    const fake = await start({ "plugins.remove": { code: "failed", message: "It's busy." } });
    fake.replies.set("plugins.enable", () => ({ waiting: true }));
    expect(await run("enable", { name: "old" })).toMatchObject({ code: 0, out: "Ardia is showing what old gets; turn it on there." });
    expect(await run("disable", { name: "old" })).toMatchObject({ code: 0, out: "old is off." });
    expect(await run("remove", { name: "old" })).toMatchObject({ code: 1, err: "ardia plugins remove: It's busy." });
    expect(fs.existsSync(path.join(plugins, "old"))).toBe(true);
  });

  test("with Ardia away, enable says so and remove works on the files", async () => {
    plugin(plugins, "tool", current("tool"));
    expect(await run("enable", { name: "tool" })).toMatchObject({ code: 2, noted: ["unreachable"] });
    expect(await run("remove", { name: "tool" })).toMatchObject({ code: 0, out: "Removed tool." });
    expect(await run("remove", { name: "tool" })).toMatchObject({ code: 1, err: "ardia plugins remove: there's no plugin tool" });
  });
});

test("plugins --help says what current Ardia takes", () => {
  const { stdout } = frontEnd(["plugins", "--help"], {}).result;
  expect(stdout).toContain(PLUGINS_COMMANDS_NOW);
  expect(stdout).toContain(STARTS_OFF_NOW);
});
