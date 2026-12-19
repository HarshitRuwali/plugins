import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PROGRAM } from "./daemon-helpers.ts";

setDefaultTimeout(60_000);

const CHROME = process.env["ARDIA_M3_CHROME"];
const PORT = Number(process.env["ARDIA_M3_PORT_BASE"] ?? "9400") + 23;
const PAGE = `<!doctype html><title>Cards</title><main><h1>Cards</h1>
<my-paragraph><ul slot="my-text"><li>In a list</li></ul></my-paragraph>
<x-card><span slot="title">Filled title</span></x-card>
<x-card></x-card>
<x-card><span slot="nowhere">Unassigned light</span></x-card>
<x-card><span slot="title" hidden>Hidden title</span></x-card>
<x-box>Default filled</x-box>
<x-box></x-box>
<x-box>   </x-box>
<x-label><b>Value</b></x-label>
<x-outer><span slot="outer">Forwarded</span></x-outer>
<x-outer></x-outer>
<x-closed><span slot="c">Closed filled</span></x-closed>
<ul><x-item>Slotted item</x-item></ul>
<x-heading>Slotted heading <em hidden>Hidden part</em></x-heading>
<x-code>line one
line two</x-code>
<x-veiled></x-veiled>
<x-nest><span slot="b">Nest filled</span></x-nest>
<x-declared><template shadowrootmode="open"><p>Declared: <slot>Declared fallback</slot></p></template><b>Declared filled</b></x-declared>
</main><script>
const define = (name, html, mode = "open") => customElements.define(name, class extends HTMLElement {
  constructor() { super(); this.attachShadow({ mode }).innerHTML = html; }
});
define("my-paragraph", '<p><slot name="my-text">My default text</slot></p>');
define("x-card", '<div><slot name="title">Title fallback</slot></div>');
define("x-box", "<p><slot>Box fallback</slot></p>");
define("x-label", "<p>Label: <slot>Label fallback</slot> after</p>");
define("x-inner", '<div><slot name="inner">Inner fallback</slot></div>');
define("x-outer", '<x-inner><slot name="outer" slot="inner">Outer fallback</slot></x-inner>');
define("x-closed", '<div><slot name="c">Closed fallback</slot></div>', "closed");
define("x-item", "<li><slot>Item fallback</slot></li>");
define("x-heading", "<h2>Heading: <slot>Heading fallback</slot></h2>");
define("x-code", "<pre><slot>Code fallback</slot></pre>");
define("x-nest", '<p><slot name="a">Nest outer <slot name="b">Nest inner</slot></slot></p>');
define("x-veiled", '<div><slot><span hidden>Hidden fallback</span><span style="display:none">None fallback</span>Shown fallback</slot></div>');
</script>`;

let root = "";
let chrome: ChildProcess | null = null;
let opened = "";

function answers(): Promise<boolean> {
  return new Promise((resolve) => {
    const request = http.get({ host: "127.0.0.1", port: PORT, path: "/json/version", timeout: 500, agent: false }, (response) => {
      response.resume();
      resolve(response.statusCode === 200);
    });
    request.on("error", () => resolve(false));
    request.on("timeout", () => request.destroy());
  });
}

function browse(...args: string[]): { status: number | null; out: string; err: string } {
  const env = { ...process.env, HOME: path.join(root, "home"), ARDIA_DATA_DIR: path.join(root, "data"), ARDIA_TELEMETRY: "off" };
  const done = spawnSync(PROGRAM, ["browse", "--port", String(PORT), "--session", "slots", ...args], { env, cwd: root, encoding: "utf8", timeout: 45_000 });
  return { status: done.status, out: done.stdout, err: done.stderr };
}

function count(text: string, part: string): number {
  return text.split(part).length - 1;
}

describe.skipIf(!CHROME)("read and open on a page whose custom elements fill their slots, against headless Chrome", () => {
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-slots-"));
    fs.mkdirSync(path.join(root, "home"));
    fs.mkdirSync(path.join(root, "data"), { mode: 0o700 });
    chrome = spawn(CHROME as string, ["--headless", "--no-first-run", `--remote-debugging-port=${PORT}`, `--user-data-dir=${path.join(root, "profile")}`, "about:blank"], {
      stdio: "ignore",
      detached: true,
    });
    const deadline = performance.now() + 30_000;
    while (performance.now() < deadline && !(await answers())) await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await answers()).toBe(true);
    const open = browse("open", `data:text/html,${encodeURIComponent(PAGE)}`);
    expect(open.status).toBe(0);
    opened = open.out;
  }, 60_000);

  afterAll(() => {
    if (root) browse("close");
    if (chrome?.pid) {
      try {
        process.kill(-chrome.pid, "SIGKILL");
      } catch {}
    }
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  test("read prints what fills a slot, its fallback only when nothing is assigned, in rendered order", () => {
    const read = browse("read");
    expect(read.status).toBe(0);
    expect(read.out).toContain("- In a list\n");
    expect(read.out).not.toContain("My default text");
    expect(read.out).toContain("Filled title\n");
    expect(count(read.out, "Title fallback")).toBe(2);
    expect(read.out).not.toContain("Unassigned light");
    expect(read.out).not.toContain("Hidden title");
    expect(read.out).toContain("Default filled\n");
    expect(count(read.out, "Box fallback")).toBe(1);
    expect(read.out).toContain("Label: Value after\n");
    expect(read.out).not.toContain("Label fallback");
    expect(read.out).toContain("Forwarded\n");
    expect(count(read.out, "Outer fallback")).toBe(1);
    expect(read.out).not.toContain("Inner fallback");
    expect(read.out).toContain("Closed filled\n");
    expect(read.out).toContain("- Slotted item\n");
    expect(read.out).not.toContain("Item fallback");
    expect(read.out).toContain("## Heading: Slotted heading\n");
    expect(read.out).not.toContain("Hidden part");
    expect(read.out).not.toContain("Heading fallback");
    expect(read.out).toContain("```\nline one\nline two\n```");
    expect(read.out).not.toContain("Code fallback");
    expect(read.out).toContain("Shown fallback\n");
    expect(read.out).not.toContain("Hidden fallback");
    expect(read.out).not.toContain("None fallback");
    expect(read.out).toContain("Nest outer Nest filled\n");
    expect(read.out).not.toContain("Nest inner");
    expect(read.out).toContain("Declared: Declared filled\n");
    expect(read.out).not.toContain("Declared fallback");
  });

  test("read -s on a host reads its rendered slot content", () => {
    const read = browse("read", "-s", "my-paragraph");
    expect(read.status).toBe(0);
    expect(read.out).toContain("- In a list\n");
    expect(read.out).not.toContain("My default text");
  });

  test("open's text follows the same slots", () => {
    expect(opened).toContain("text:\n");
    expect(opened).not.toContain("My default text");
    expect(opened).toContain("Filled title\n");
    expect(count(opened, "Title fallback")).toBe(2);
    expect(opened).not.toContain("Unassigned light");
    expect(count(opened, "Box fallback")).toBe(1);
    expect(opened).toContain("Label: Value after\n");
    expect(opened).not.toContain("Inner fallback");
    expect(opened).toContain("- In a list\n");
    expect(opened).toContain("Slotted item\n");
    expect(opened).not.toContain("Item fallback");
    expect(opened).toContain("## Heading: Slotted heading");
    expect(opened).not.toContain("Heading fallback");
    expect(opened).not.toContain("Hidden fallback");
    expect(opened).toContain("Nest outer Nest filled\n");
    expect(opened).toContain("Declared: Declared filled\n");
    expect(opened).not.toContain("Declared fallback");
  });
});
