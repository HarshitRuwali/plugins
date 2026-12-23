import { isatty } from "node:tty";
import { alignLeft, codePointCount } from "./util/codepoints.ts";
import { isWhitespace, strip } from "./util/space.ts";

const DESCRIPTION =
  "Control a running Ardia from the terminal. Use `ardia browse script` or `ardia browse` for the browser (ardia browse --help), `ardia computer` for native Mac apps (ardia computer --help), and `ardia --skill` for the agent skill.";

const EPILOG = `Shared options go before or after the command (a flag wins over its env var):
  --port N        plain DevTools server on 127.0.0.1:N ($ARDIA_PORT)
  --ws URL        browser WebSocket URL ($ARDIA_WS)
  --data-dir DIR  Ardia data dir ($ARDIA_DATA_DIR, else the installed app's)
  --timeout S     how long to wait, like 500ms, 30s or 2m. A plain number up to 600 after --timeout now means
                  seconds, not milliseconds; for browse commands a larger one is milliseconds. browse record,
                  wait and read always take it as milliseconds, browse read-urls as seconds
  --json          machine-readable output

Examples:
  ardia browse script --close -e "return await withTab('https://example.com', p => p.title())"
  ardia browse here
  ardia tabs --json
  ardia call run -p command=newTab
`;

const CORE_COMMANDS: [string, string][] = [
  ["browse", "drive the browser (ardia browse --help; script for multi-step JS)"],
  ["computer", "operate native Mac apps through the bundled cua-driver (ardia computer --help)"],
  ["tabs", "list and organize tabs"],
  ["notes", "read and write per-site notes (ardia notes --help)"],
  ["config", "read, write and check config.json"],
  ["mcp", "run or install the Ardia MCP server (ardia mcp --help)"],
  ["skills", "print or install the ardia agent skill"],
  ["call", "send any method to Ardia's control socket (ardia methods lists them)"],
];

const MORE_COMMANDS: [string, string][] = [
  ["repl", "persistent Playwright-syntax JS REPL (shortcut for ardia browse repl)"],
  ["windows", "list Ardia's windows and their tabs"],
  ["groups", "list and organize tab groups"],
  ["apply", "apply several tab and group operations at once (JSON)"],
  ["pinned", "list favorites and pinned tabs"],
  ["history", "list recent history"],
  ["run", "run one of Ardia's commands"],
  ["commands", "list the commands ardia run can run"],
  ["methods", "list the methods ardia call can send"],
  ["events", "print events as they happen"],
  ["on", "run a program for each event"],
  ["hooks", "run hooks from hooks.json, at login if you like"],
  ["scripts", "write, test and install userscripts"],
  ["theme", "make, pick, edit and check themes"],
  ["plugins", "install, list and manage plugins"],
  ["guide", "print a bundled reference guide (ardia guide script)"],
  ["feedback", "report a problem or idea to Ardia's developer (agents welcome)"],
  ["star", "star the Ardia repo on GitHub, only after the user says yes"],
];

const OPTIONS: [string, string][] = [
  ["-h, --help", "show this help message and exit"],
  ["--help-all", "show all commands with descriptions and exit"],
  ["--version", "show program's version number and exit"],
  ["--skill", "print the agent skill that ships with this ardia (SKILL.md) and exit; same as ardia skills get"],
];

const I64_MAX = (1n << 63n) - 1n;
const U64_MAX = (1n << 64n) - 1n;
const USAGE = "ardia [-h] [--version] [--skill] <command> ...";

function isLetter(ch: string | undefined): boolean {
  return ch !== undefined && /^[\p{Alphabetic}\p{N}_]$/u.test(ch) && !/^\p{N}$/u.test(ch);
}

function chunks(text: string): string[] | undefined {
  const out: string[] = [];
  const words = text.split(" ");
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] ?? "";
    if (index > 0) out.push(" ");
    if (word.includes("--") && !word.startsWith("--")) return undefined;
    const chars = [...word];
    let start = 0;
    for (let at = 1; at < chars.length; at += 1) {
      if (chars[at] !== "-" || at < 2 || at - start < 1) continue;
      const before = isLetter(chars[at - 1]) && isLetter(chars[at - 2]);
      const alternate = at >= 3 && isLetter(chars[at - 1]) && chars[at - 2] === "-" && isLetter(chars[at - 3]);
      const next = isLetter(chars[at + 1]) && (isLetter(chars[at + 2]) || (chars[at + 2] === "-" && isLetter(chars[at + 3])));
      if ((before || alternate) && next) {
        out.push(chars.slice(start, at + 1).join(""));
        start = at + 1;
      }
    }
    out.push(chars.slice(start).join(""));
  }
  return out.filter((chunk) => chunk !== "");
}

const blank = (chunk: string | undefined) => chunk !== undefined && strip(chunk, isWhitespace) === "";

function wrap(text: string, width: number): string[] | undefined {
  const pending = chunks(text)?.reverse();
  if (pending === undefined) return undefined;
  const lines: string[] = [];
  while (pending.length > 0) {
    const line: string[] = [];
    let size = 0;
    if (lines.length > 0 && blank(pending[pending.length - 1])) pending.pop();
    for (let chunk = pending[pending.length - 1]; chunk !== undefined; chunk = pending[pending.length - 1]) {
      const length = codePointCount(chunk);
      if (size + length > width) break;
      size += length;
      line.push(chunk);
      pending.pop();
    }
    const last = pending[pending.length - 1];
    if (last !== undefined && codePointCount(last) > width) return undefined;
    if (blank(line[line.length - 1])) line.pop();
    if (line.length > 0) lines.push(line.join(""));
  }
  return lines;
}

function columns(): number | undefined {
  const fromEnv = process.env.COLUMNS === undefined ? undefined : strip(process.env.COLUMNS, isWhitespace);
  const linesText = process.env.LINES === undefined ? undefined : strip(process.env.LINES, isWhitespace);
  const linesSet = linesText !== undefined && /^[+-]?[0-9]+$/.test(linesText) && BigInt(linesText) > 0n && BigInt(linesText) <= I64_MAX;
  let parsed = 0;
  if (fromEnv !== undefined && fromEnv !== "") {
    const digits = fromEnv.startsWith("+") ? fromEnv.slice(1) : fromEnv;
    if (digits === "" || !/^[0-9]+$/.test(digits)) {
      const negative = /^-[0-9]+$/.test(fromEnv);
      if (!negative && /\p{N}/u.test(fromEnv)) return undefined;
    } else {
      const value = BigInt(digits);
      if (value > U64_MAX) return undefined;
      parsed = Number(value);
    }
  }
  if (parsed > 0 && linesSet) return parsed;
  const terminal = isatty(1);
  if (parsed > 0) return parsed;
  const width = terminal ? (process.stdout.columns ?? 0) : 0;
  return terminal && width > 0 ? width : 80;
}

export function render(all = false): string | undefined {
  const width = columns();
  return width === undefined ? undefined : renderAt(width, all);
}

export function renderAt(columnCount: number, all = false): string | undefined {
  if (columnCount < 2) return undefined;
  const width = columnCount - 2;
  const maxHelpPosition = Math.min(24, Math.max(width - 20, 4));
  const shownCommands = all ? [...CORE_COMMANDS, ...MORE_COMMANDS] : CORE_COMMANDS;
  const longest = Math.max(
    ...shownCommands.map(([name]) => codePointCount(name) + 4),
    ...OPTIONS.map(([name]) => codePointCount(name) + 2),
    "<command>".length + 2,
  );
  const helpPosition = Math.min(longest + 2, maxHelpPosition);
  const helpWidth = Math.max(width - helpPosition, 11);
  if ("usage: ".length + USAGE.length > width) return undefined;
  const item = (indent: number, name: string, help: string): string | undefined => {
    const actionWidth = helpPosition - (indent + 2);
    if (actionWidth < 0) return undefined;
    const lines = wrap(help, helpWidth);
    const first = lines?.[0];
    if (lines === undefined || first === undefined) return undefined;
    let out =
      codePointCount(name) <= actionWidth
        ? `${" ".repeat(indent)}${alignLeft(name, actionWidth)}  ${first}\n`
        : `${" ".repeat(indent)}${name}\n${" ".repeat(helpPosition)}${first}\n`;
    for (const line of lines.slice(1)) out += `${" ".repeat(helpPosition)}${line}\n`;
    return out;
  };
  let text = `usage: ${USAGE}\n\n${DESCRIPTION}\n\n\ncore commands:\n`;
  for (const [name, help] of CORE_COMMANDS) {
    const shown = item(2, name, help);
    if (shown === undefined) return undefined;
    text += shown;
  }
  text += "\nmore commands:\n";
  if (all) {
    for (const [name, help] of MORE_COMMANDS) {
      const shown = item(2, name, help);
      if (shown === undefined) return undefined;
      text += shown;
    }
  } else {
    const names = wrap(MORE_COMMANDS.map(([name]) => name).join(", "), Math.max(width - 2, 11));
    if (names === undefined) return undefined;
    for (const line of names) text += `  ${line}\n`;
    text += "  Run ardia --help-all for full descriptions (all commands work identically).\n";
  }
  text += "\n\noptions:\n";
  for (const [name, help] of OPTIONS) {
    const shown = item(2, name, help);
    if (shown === undefined) return undefined;
    text += shown;
  }
  text += `\n${EPILOG}\n\n`;
  while (text.includes("\n\n\n")) text = text.replaceAll("\n\n\n", "\n\n");
  return `${text.replace(/^\n+/, "").replace(/\n+$/, "")}\n`;
}
