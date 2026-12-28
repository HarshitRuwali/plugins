export const TAG = "cli-v0.11.0";
export const SECONDS_NOW = "a bare number up to 600 is seconds since 0.12.0 (#353); 0.11.0 read it as milliseconds";
export const UNITS_NOW = "500ms, 30s and 2m work wherever a time is taken since 0.12.1; 0.11.0 refused them here";
export const REDIRECT_FIELDS = "open and tab new --json also name the address asked for and that it redirected (#355)";

export type Call = {
  id: string;
  argv: string[];
  stdin?: string;
  top?: boolean;
  note?: string;
  accepted?: { why: string; sameAs: string };
  addedJson?: { why: string; keys: string[] };
};
export type Group = { name: string; calls: Call[] };

const TIMES = ["60", "600", "601", "1500", "60000", "600000", "600001", "1500ms", "30s"];
const UNDER_THE_LIMIT = TIMES.filter((value) => value !== "600001");
const SLOW = "new Promise((resolve) => setTimeout(() => resolve('done'), 700))";
const NEVER = "new Promise(() => {})";
const RUNS_OUT = new Set(["601", "1500", "1500ms"]);
const pageAnswer = (value: string): string => (RUNS_OUT.has(value) ? NEVER : SLOW);

function noteOf(value: string): string | undefined {
  if (!/^\d+$/u.test(value)) return undefined;
  const number = Number(value);
  if (number <= 600) return `read as ${value}s; write ${value}s or ${value}ms`;
  return `read as ${value}ms; write ${number % 1000 === 0 ? `${number / 1000}s` : `${value}ms`}`;
}

type Reading = { finishes?: boolean; noted?: boolean; unitsAre?: string; times?: string[] };

function timed(name: string, argvOf: (value: string) => string[], reading: Reading = {}): Call[] {
  return (reading.times ?? TIMES).map((value) => {
    const note = reading.noted === true && value !== "600001" ? noteOf(value) : undefined;
    const accepted =
      reading.finishes === true && (value === "60" || value === "600")
        ? { why: SECONDS_NOW, sameAs: `${name} 60000` }
        : reading.unitsAre !== undefined && /[a-z]$/u.test(value)
          ? { why: UNITS_NOW, sameAs: `${name} ${reading.unitsAre}` }
          : undefined;
    return { id: `${name} ${value}`, argv: argvOf(value), ...(note !== undefined ? { note } : {}), ...(accepted !== undefined ? { accepted } : {}) };
  });
}

function twice(id: string, argv: string[]): Call[] {
  return [
    { id: `${id}, first`, argv },
    { id: `${id}, again`, argv },
  ];
}

export function groups(site: string): Group[] {
  const redirected = { note: `→ Redirected from ${site}/moved to ${site}/plain`, addedJson: { why: REDIRECT_FIELDS, keys: ["requestedUrl", "redirected"] } };
  return [
    {
      name: "snapshot",
      calls: [
        { id: "snapshot page", argv: ["open", `${site}/board`] },
        ...twice("snapshot", ["snapshot"]),
        ...twice("snapshot -c", ["snapshot", "-c"]),
        ...twice("snapshot -u", ["snapshot", "-u"]),
        ...twice("snapshot --fold", ["snapshot", "--fold"]),
        ...twice("snapshot -i", ["snapshot", "-i"]),
        ...twice("snapshot -i --fold", ["snapshot", "-i", "--fold"]),
        { id: "snapshot -i before --diff", argv: ["snapshot", "-i"] },
        { id: "snapshot --diff", argv: ["snapshot", "-i", "--diff"] },
        { id: "snapshot -i after --diff", argv: ["snapshot", "-i"] },
        { id: "snapshot --diff-new", argv: ["snapshot", "-i", "--diff-new"] },
        { id: "snapshot -i after --diff-new", argv: ["snapshot", "-i"] },
      ],
    },
    {
      name: "tabs",
      calls: [
        { id: "open", argv: ["open", `${site}/plain`] },
        { id: "open --no-changes", argv: ["open", "--no-changes", `${site}/board`] },
        { id: "open redirect", argv: ["open", `${site}/moved`], ...redirected },
        { id: "open --no-changes redirect", argv: ["open", "--no-changes", `${site}/moved`], ...redirected },
        { id: "open --read redirect", argv: ["open", "--read", `${site}/moved`], ...redirected },
        { id: "tab new", argv: ["tab", "new", `${site}/plain`] },
        { id: "tab new redirect", argv: ["tab", "new", `${site}/moved`], ...redirected },
        { id: "tab new --label focus", argv: ["tab", "new", "--label", "focus", `${site}/board`] },
        { id: "tab t1", argv: ["tab", "t1"] },
        { id: "tab focus is a label", argv: ["tab", "focus"] },
        { id: "tab list", argv: ["tab", "list"] },
        { id: "get title", argv: ["get", "title"] },
        { id: "get url", argv: ["get", "url"] },
        { id: "get text", argv: ["get", "text", "h1"] },
        { id: "get count", argv: ["get", "count", "button"] },
        { id: "read", argv: ["read"] },
        { id: "read a page", argv: ["read", `${site}/plain`] },
        { id: "links", argv: ["links"] },
        { id: "is visible", argv: ["is", "visible", "h1"] },
        { id: "tab close", argv: ["tab", "close"] },
        { id: "unknown command", argv: ["nosuchcommand"] },
        { id: "unknown flag", argv: ["get", "title", "--nosuch"] },
      ],
    },
    {
      name: "form",
      calls: [
        { id: "form page", argv: ["open", `${site}/form`] },
        { id: "form", argv: ["form"] },
        { id: "form --all", argv: ["form", "--all"] },
        { id: "form --all leaves lazy fields alone", argv: ["eval", "document.querySelectorAll('input').length"] },
        { id: "query", argv: ["query", "li"] },
      ],
    },
    {
      name: "script",
      calls: [
        { id: "script page", argv: ["open", `${site}/plain`] },
        { id: "eval", argv: ["eval", "1 + 1"] },
        { id: "eval object", argv: ["eval", "({ title: document.title, list: [1, 2] })"] },
        { id: "eval error", argv: ["eval", "nosuch.name"] },
        { id: "script", argv: ["script", "-e", "return await page.title()"] },
        { id: "script from stdin", argv: ["script"], stdin: "log('one'); return { two: 2 }" },
        { id: "script with its own state.profile", argv: ["script", "--close", "-e", `state.profile = 'https://people.test/me'; state.container = 'box'; const tab = await openTab('${site}/board'); return [await tab.title(), state.profile]`] },
        { id: "script keeps state.profile", argv: ["script", "--close", "-e", `const tab = await openTab('${site}/plain'); return [await tab.title(), state.profile]`] },
        { id: "script with its own const focusTab", argv: ["script", "-e", "const focusTab = 5; function checkLayout() { return 6; } return focusTab + checkLayout()"] },
        { id: "script assigns keepTabs", argv: ["script", "-e", "keepTabs = 7; openOrAttachTab = 8; return keepTabs + openOrAttachTab"] },
        { id: "script closeTabs with an object", argv: ["script", "-e", `await openTab('${site}/board'); return (await closeTabs({})).length`] },
        { id: "repl declares focusTab", argv: ["repl", "-e", "const focusTab = 5; let keepTabs = 6; function checkLayout() { return 7; }"] },
        { id: "repl keeps focusTab", argv: ["repl", "-e", "[focusTab, keepTabs, checkLayout()]"] },
        { id: "repl assigns openOrAttachTab", argv: ["repl", "-e", "openOrAttachTab = 9; openOrAttachTab"] },
        { id: "batch", argv: ["batch", "get title", "get url", "snapshot", "snapshot"] },
        { id: "script sleeps and cdp with a timeout", argv: ["script", "-e", "await sleep(50); return (await page.cdp('Runtime.evaluate', { expression: '1 + 1' }, { timeout: 30000 })).result.value"] },
        { id: "script error", argv: ["script", "-e", "throw new Error('no')"] },
      ],
    },
    {
      name: "pdf",
      calls: [
        { id: "pdf page", argv: ["open", `${site}/plain`] },
        { id: "pdf", argv: ["pdf", "plain.pdf"] },
        { id: "pdf --format a4", argv: ["pdf", "a4.pdf", "--format", "a4"] },
        { id: "pdf --format B5", argv: ["pdf", "b5.pdf", "--format", "B5"], note: "--format B5 ignored; it takes letter, legal, tabloid, ledger, a0, a1, a2, a3, a4, a5, a6" },
        { id: "pdf --landscape", argv: ["pdf", "wide.pdf", "--landscape"] },
      ],
    },
    {
      name: "script-timeout",
      calls: [{ id: "script timeout page", argv: ["open", `${site}/plain`] }, ...timed("script --timeout", (value) => ["script", "--timeout", value, "-e", "await sleep(700); return 'done'"], { finishes: true, noted: true })],
    },
    {
      name: "repl-timeout",
      calls: [{ id: "repl timeout page", argv: ["open", `${site}/plain`] }, ...timed("repl --timeout", (value) => ["repl", "--timeout", value, "-e", RUNS_OUT.has(value) ? `await ${NEVER}; 'done'` : "await sleep(700); 'done'"], { finishes: true, noted: true })],
    },
    {
      name: "eval-timeout",
      calls: [{ id: "eval timeout page", argv: ["open", `${site}/plain`] }, ...timed("eval --timeout", (value) => ["eval", "--timeout", value, pageAnswer(value)], { finishes: true, noted: true })],
    },
    {
      name: "cdp-timeout",
      calls: [
        { id: "cdp timeout page", argv: ["open", `${site}/plain`] },
        { id: "cdp", argv: ["cdp", "Runtime.evaluate", "--param", "expression=1"] },
        ...timed("cdp --timeout", (value) => ["cdp", "Runtime.evaluate", "--params", JSON.stringify({ expression: pageAnswer(value), awaitPromise: true, returnByValue: true }), "--timeout", value], { finishes: true, noted: true }),
        { id: "cdp Page.enable", argv: ["cdp", "Page.enable"] },
        { id: "cdp reload", argv: ["cdp", "Page.navigate", "--param", `url=${site}/quiet`] },
        ...timed("cdp wait --timeout", (value) => ["cdp", "wait", "Page.frameNavigated", "--since", "0", "--timeout", value], { noted: true }),
      ],
    },
    {
      name: "other-timeouts",
      calls: [
        ...timed("perf --duration", (value) => ["perf", "trace", "--duration", value], { times: UNDER_THE_LIMIT }),
        { id: "other timeouts page", argv: ["open", `${site}/plain`] },
        ...timed("tool --timeout", (value) => ["tool", "nosuch", "{}", "--yes", "--timeout", value], { noted: true, times: UNDER_THE_LIMIT }),
        ...timed("read-urls --timeout", (value) => ["read-urls", `${site}/plain`, `${site}/board`, "--timeout", value], { unitsAre: "60000" }),
        ...timed("read --timeout", (value) => ["read", "--timeout", value]),
        ...timed("read a page --timeout", (value) => ["read", `${site}/board`, "--tabs", "--timeout", value], { unitsAre: "60000", times: ["1500", "60000", "600000", "30s"] }),
        ...timed("read --scroll --timeout", (value) => ["read", "--scroll", "--timeout", value], { unitsAre: "60000", times: ["1500", "60000", "600000", "30s"] }),
        { id: "wait 500", argv: ["wait", "500"] },
        { id: "wait 500ms", argv: ["wait", "500ms"], accepted: { why: UNITS_NOW, sameAs: "wait 500" } },
        ...timed("wait --timeout", (value) => ["wait", "h1", "--timeout", value], { unitsAre: "60000" }),
      ],
    },
    {
      name: "record-timeouts",
      calls: [
        ...timed("record --timeout", (value) => ["record", "--here", "--timeout", value], { times: UNDER_THE_LIMIT }),
        ...timed("record --idle", (value) => ["record", "--here", "--idle", value], { times: UNDER_THE_LIMIT }),
        { id: "record page", argv: ["open", `${site}/plain`] },
        { id: "record for 1500", argv: ["record", "--here", "--timeout", "1500"] },
        { id: "record for 500", argv: ["record", "--here", "--timeout", "500"] },
      ],
    },
    {
      name: "flow-timeouts",
      calls: [
        { id: "flow page", argv: ["open", `${site}/items`] },
        { id: "flow save", argv: ["flow", "save", "items"] },
        ...timed("flow run --timeout", (value) => ["flow", "run", "items", "--timeout", value], { noted: true, times: UNDER_THE_LIMIT }),
        { id: "flow run --timeout 0", argv: ["flow", "run", "items", "--timeout", "0"] },
      ],
    },
    {
      name: "app",
      calls: [
        { id: "ardia windows", argv: ["windows"], top: true },
        { id: "ardia tabs", argv: ["tabs"], top: true },
        { id: "ardia call windows", argv: ["call", "windows"], top: true },
        { id: "ardia call with a timeout", argv: ["call", "windows", "--timeout", "60"], top: true },
        { id: "ardia call with a unit", argv: ["call", "windows", "--timeout", "30s"], top: true, accepted: { why: UNITS_NOW, sameAs: "ardia call with a timeout" } },
        { id: "ardia call an unknown method", argv: ["call", "nosuch.method"], top: true },
        { id: "ardia with an unknown command", argv: ["nosuchcommand"], top: true },
        { id: "ardia commands", argv: ["commands"], top: true },
      ],
    },
  ];
}
