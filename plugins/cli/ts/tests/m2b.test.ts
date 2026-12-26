import assert from "node:assert/strict";
import { test } from "bun:test";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import type { Value } from "../src/json.ts";
import { validate } from "../src/schema-check.ts";
import { getCloseMatches } from "../src/util/diff.ts";
import { JsonDecodeError, loadJson } from "../src/util/json-decode.ts";
import { PatternError, searchPattern, translatePattern } from "../src/util/regex.ts";
import { splitShellWords as split } from "../src/util/shell-words.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const oracle = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures", "m2b-oracle.json"), "utf8"));
const WORDS = ["tabLayout", "selectedTabGlow", "warnBeforeQuitting", "glassTintAmount", "sidebarWidth", "searchEngine", "cmd", "command", "opt", "option", "alt", "ctrl", "control", "shift", "fn", "pagedown", "pageup", "escape", "return"];

test("difflib: close matches agree with CPython's", () => {
    for (const [word, expected] of oracle.difflib.slice(0, -1)) assert.deepEqual([word, getCloseMatches(word, WORDS)], [word, expected]);
    const [word, expected] = oracle.difflib.at(-1);
    assert.deepEqual(getCloseMatches(word, ["ab".repeat(150), "x".repeat(300)]), expected);
});

test("pyjson: errors read as CPython's", () => {
    for (const [text, expected] of oracle.json) {
      let got: string | null = null;
      try {
        loadJson(text);
      } catch (error) {
        if (!(error instanceof JsonDecodeError)) throw error;
        got = error.message;
      }
      assert.deepEqual([text, got], [text, expected]);
    }
});

test("shlex: splits as CPython's posix shlex", () => {
    for (const [text, expected] of oracle.shlex) assert.deepEqual([text, split(text)], [text, expected]);
});

test("pyregex: ASCII classes stay ASCII and dot skips only newline", () => {
    assert.equal(searchPattern("^\\s$", true, " "), false);
    assert.equal(searchPattern("^\\s$", false, " "), true);
    assert.equal(searchPattern("^.$", true, "\r"), true);
    assert.equal(searchPattern("^.$", true, "\n"), false);
    assert.equal(searchPattern("^a{,2}$", true, "aa"), true);
    assert.equal(searchPattern("^[\\s\\S]$", true, "x"), true);
});

test("pyregex: unsupported syntax throws PatternError", () => {
    assert.throws(() => translatePattern("(?P<x>a)", true), PatternError);
});

test("uniqueItems: every manifest the app refuses for a repeated field is refused", () => {
  const schema = loadJson(fs.readFileSync(path.join(HERE, "..", "assets", "plugin.schema.json"), "utf8"));
  const cases = loadJson(fs.readFileSync(path.join(HERE, "fixtures", "plugins", "rejected-manifests.json"), "utf8")) as Value[];
  const twice = cases.find((row) => (row as Map<string, Value>).get("why") === "a password manager naming a field twice") as Map<string, Value>;
  const messages = validate(twice.get("manifest") as Value, schema).map((problem) => problem.message);
  assert.ok(messages.includes("passwordManager.fields has login twice"));
});

test("uniqueItems: a list naming a value twice is refused once per value, at its second appearance", () => {
  const schema = loadJson('{"type": "object", "properties": {"fields": {"type": "array", "uniqueItems": true}}}');
  const messages = validate(loadJson('{"fields": ["login", "code", "login", 1, 1.0, "login"]}'), schema).map((problem) => problem.message);
  assert.deepEqual(messages, ["fields has login twice", "fields has 1.0 twice"]);
  assert.deepEqual(validate(loadJson('{"fields": ["login", "code"]}'), schema), []);
});
