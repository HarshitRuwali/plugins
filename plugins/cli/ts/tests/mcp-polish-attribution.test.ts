import { describe, expect, test } from "bun:test";
import "./libc-loaded.ts";
import { canonicalAgent, clearCallerOverride, currentCaller, callerWire, setCallerOverride } from "../src/caller.ts";
import { parseCaller, sameCaller, wire } from "../src/browse/daemon/announce.ts";
import { lifecycleLog, mcpArgv } from "../src/mcp/index.ts";
import { McpServer } from "../src/mcp/server.ts";
import { type Daemon, type DaemonAnswer, type DaemonRequest, type ProfileSummary, READ_ONLY_TOOLS, readCall, TOOLS } from "../src/mcp/tools.ts";
import { pairByTarget } from "../src/browse/state/apptabs.ts";
import { TARGETS } from "../src/skills.ts";

class StubDaemon implements Daemon {
  readonly requests: DaemonRequest[] = [];
  profiles: ProfileSummary[] = [
    { id: "p-default", name: "Personal", default: true, containers: [{ id: "c-bank", name: "Banking" }] },
    { id: "p-work", name: "Work" },
  ];

  async run(request: DaemonRequest): Promise<DaemonAnswer> {
    this.requests.push(request);
    return { exit: 0, out: `ok:${request.argv.join(" ")}`, err: "", code: null };
  }

  async listProfiles(): Promise<ProfileSummary[]> {
    return this.profiles;
  }
}

async function rpc(server: McpServer, method: string, params?: unknown, id = 1) {
  const reply = await server.handle({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
  if (!reply) throw new Error("missing reply");
  return reply;
}

describe("MCP read-only mode, profiles, annotations, and idle reset", () => {
  test("default and read-only tools expose full MCP annotations and taskSupport forbidden", () => {
    for (const tool of [...TOOLS, ...READ_ONLY_TOOLS]) {
      expect(tool.execution).toEqual({ taskSupport: "forbidden" });
      expect(typeof tool.annotations.readOnlyHint).toBe("boolean");
      expect(typeof tool.annotations.destructiveHint).toBe("boolean");
      expect(typeof tool.annotations.idempotentHint).toBe("boolean");
      expect(typeof tool.annotations.openWorldHint).toBe("boolean");
    }
    for (const tool of READ_ONLY_TOOLS) {
      expect(tool.annotations.readOnlyHint).toBe(true);
      expect(tool.annotations.destructiveHint).toBe(false);
    }
  });

  test("mcpArgv parses --read-only, --agent, --title, and --idle-timeout", () => {
    const parsed = mcpArgv(["mcp", "--read-only", "--agent", "claude-code", "--title", "Settings QA", "--idle-timeout", "60000"]);
    expect(parsed).toBeDefined();
    if (!parsed || "error" in parsed) throw new Error("unexpected parse error");
    expect(parsed.readOnly).toBe(true);
    expect(parsed.found.value("agent")).toBe("claude-code");
    expect(parsed.found.value("title")).toBe("Settings QA");
    expect(parsed.found.value("idle_timeout")).toBe("60000");
  });

  test("read-only mode exposes only browser_profiles and browser_read and blocks mutations", async () => {
    const daemon = new StubDaemon();
    const server = new McpServer({ daemon, version: "0.12.0", readOnly: true });
    const listed = (await rpc(server, "tools/list"))["result"] as { tools: Array<{ name: string }> };
    expect(listed.tools.map((t) => t.name)).toEqual(["browser_profiles", "browser_read"]);

    const profilesReply = (await rpc(server, "tools/call", { name: "browser_profiles", arguments: {} }))["result"] as {
      content: Array<{ text: string }>;
    };
    const profilesJson = JSON.parse(profilesReply.content[0]!.text) as { profiles: ProfileSummary[] };
    expect(profilesJson.profiles).toHaveLength(2);
    expect(profilesJson.profiles[0]?.containers?.[0]?.id).toBe("c-bank");

    const okRead = (await rpc(server, "tools/call", { name: "browser_read", arguments: { command: "check-layout" } }))["result"] as {
      isError?: boolean;
    };
    expect(okRead.isError).toBeUndefined();

    const blockedClick = (await rpc(server, "tools/call", { name: "browser_read", arguments: { command: "click", args: ["@e1"] } }))["result"] as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(blockedClick.isError).toBe(true);
    expect(blockedClick.content[0]!.text).toContain("not permitted in --read-only mode");

    const blockedFlag = (await rpc(server, "tools/call", { name: "browser_read", arguments: { command: "console", args: ["--clear"] } }))["result"] as {
      isError?: boolean;
    };
    expect(blockedFlag.isError).toBe(true);

    for (const sub of ["route", "unroute", "har"]) {
      const blockedNetwork = (await rpc(server, "tools/call", { name: "browser_read", arguments: { command: "network", args: [sub, "**"] } }))["result"] as {
        isError?: boolean;
      };
      expect(blockedNetwork.isError).toBe(true);
    }
    const okNetwork = (await rpc(server, "tools/call", { name: "browser_read", arguments: { command: "network", args: ["requests"] } }))["result"] as {
      isError?: boolean;
    };
    expect(okNetwork.isError).toBeUndefined();

    const blockedA11yUrl = (await rpc(server, "tools/call", { name: "browser_read", arguments: { command: "a11y", args: ["https://example.com"] } }))["result"] as {
      isError?: boolean;
    };
    expect(blockedA11yUrl.isError).toBe(true);
    const okA11y = (await rpc(server, "tools/call", { name: "browser_read", arguments: { command: "a11y", args: ["--tags", "wcag2aa"] } }))["result"] as {
      isError?: boolean;
    };
    expect(okA11y.isError).toBeUndefined();

    const okShotOpts = (await rpc(server, "tools/call", {
      name: "browser_read",
      arguments: { command: "screenshot", args: ["--screenshot-format", "jpeg", "--scale", "0.5"] },
    }))["result"] as { isError?: boolean };
    expect(okShotOpts.isError).toBeUndefined();
    const blockedShotPath = (await rpc(server, "tools/call", {
      name: "browser_read",
      arguments: { command: "screenshot", args: ["--screenshot-format", "jpeg", "/tmp/leak.jpg"] },
    }))["result"] as { isError?: boolean };
    expect(blockedShotPath.isError).toBe(true);

    const blockedRepl = await rpc(server, "tools/call", { name: "browser_repl", arguments: { code: "1+1" } });
    expect(blockedRepl["error"]).toBeDefined();
  });

  test("browser_repl forwards caller attribution, resets on profile switch and idle timeout", async () => {
    const daemon = new StubDaemon();
    const callers: Array<{ agent?: string | undefined; title?: string | undefined }> = [];
    let clock = 1000;
    const server = new McpServer({
      daemon,
      version: "0.12.0",
      replIdleTimeoutMs: 5000,
      now: () => clock,
      onCaller: (next) => callers.push(next),
    });

    await rpc(server, "tools/call", {
      name: "browser_repl",
      arguments: { code: "return 1;", profile: "p-default", container: "c-bank", agent: "codex", title: "Billing audit" },
    });
    expect(callers).toEqual([{ agent: "codex", title: "Billing audit" }]);
    const first = daemon.requests.find((r) => r.argv[0] === "script")!;
    expect(first.argv).not.toContain("--reset");
    expect(first.stdin).toContain('__ardiaTabDefaults__?.("p-default", "c-bank");');
    expect(first.stdin).not.toMatch(/\bstate\./u);
    expect(first.stdin).toContain("await listTabs()");
    expect(first.stdin).toContain("await openTab(null,");

    clock += 1000;
    await rpc(server, "tools/call", {
      name: "browser_repl",
      arguments: { code: "return 2;", profile: "p-work" },
    });
    const second = daemon.requests.filter((r) => r.argv[0] === "script")[1]!;
    expect(second.argv).toContain("--reset");

    clock += 10_000;
    const expired = (await rpc(server, "tools/call", {
      name: "browser_repl",
      arguments: { code: "return 3;" },
    }))["result"] as { content: Array<{ text: string }> };
    const third = daemon.requests.filter((r) => r.argv[0] === "script")[2]!;
    expect(third.argv).toContain("--reset");
    expect(expired.content[0]!.text).toContain("idle REPL session expired");
    expect(third.stdin).toContain('__ardiaTabDefaults__?.("p-work", "c-bank");');

    const freshDaemon = new StubDaemon();
    const freshServer = new McpServer({ daemon: freshDaemon, version: "0.12.0", now: () => 5000 });
    await rpc(freshServer, "tools/call", { name: "browser_repl", arguments: { code: "const x = 1;" } });
    await rpc(freshServer, "tools/call", { name: "browser_repl", arguments: { code: "const x = 2;", profile: "p-work" } });
    const freshScripts = freshDaemon.requests.filter((r) => r.argv[0] === "script");
    expect(freshScripts[0]!.argv).not.toContain("--reset");
    expect(freshScripts[1]!.argv).toContain("--reset");
  });

  test("without --idle-timeout the REPL keeps its variables however long it waits, and plain code is sent as written", async () => {
    const daemon = new StubDaemon();
    let clock = 0;
    const server = new McpServer({ daemon, version: "0.12.1", now: () => clock });
    await rpc(server, "tools/call", { name: "browser_repl", arguments: { code: "const kept = 1;" } });
    clock += 7 * 24 * 3_600_000;
    await rpc(server, "tools/call", { name: "browser_repl", arguments: { code: "kept" } });
    const scripts = daemon.requests.filter((request) => request.argv[0] === "script");
    expect(scripts.map((request) => request.argv)).toEqual([["script", "--repl", "-"], ["script", "--repl", "-"]]);
    expect(scripts.map((request) => request.stdin)).toEqual(["const kept = 1;", "kept"]);
  });

  test("formats structured lifecycle logs", () => {
    const startup = JSON.parse(lifecycleLog("startup", { readOnly: true })) as Record<string, unknown>;
    expect(startup["event"]).toBe("startup");
    expect(startup["source"]).toBe("ardia-mcp");
    expect(startup["readOnly"]).toBe(true);
    expect(typeof startup["pid"]).toBe("number");
  });
});

describe("caller attribution and broader skills targets", () => {
  test("setCallerOverride normalizes agent aliases and sanitizes title", () => {
    try {
      setCallerOverride({ agent: "claude-code", title: "  Check\u200b  layout\n" });
      const caller = currentCaller();
      expect(caller.name).toBe("Claude Code");
      expect(caller.agent).toBe("claude-code");
      expect(caller.title).toBe("Check layout");
      const wired = callerWire(caller);
      expect(wired.get("name")).toBe("Claude Code");
      expect(wired.get("agent")).toBe("claude-code");
      expect(wired.get("title")).toBe("Check layout");
      expect(canonicalAgent("t3-code")).toBe("T3 Code");
    } finally {
      clearCallerOverride();
    }
  });

  test("daemon announce parser preserves agent and title", () => {
    const a = parseCaller({ name: "Codex", agent: "codex", title: "Checkout QA" });
    const b = parseCaller({ name: "Codex", agent: "codex", title: "Other QA" });
    expect(a).toEqual({ name: "Codex", app: null, agent: "codex", title: "Checkout QA" });
    expect(sameCaller(a, b)).toBe(false);
    expect(wire(a!)).toEqual({ name: "Codex", agent: "codex", title: "Checkout QA" });
  });

  test("readCall rejects browser-backed URL reads while allowing current-page read", () => {
    expect(() => readCall({ command: "read", args: ["https://example.com", "--tabs"] })).toThrow();
    expect(() => readCall({ command: "read", args: ["--tabs"] })).toThrow();
    expect(() => readCall({ command: "read", args: ["--js"] })).toThrow();
    expect(() => readCall({ command: "read", args: ["--links", "a"] })).toThrow();
    expect(() => readCall({ command: "read", args: ["--stdin"] })).toThrow();
    expect(() => readCall({ command: "read", args: [], stdin: "https://example.com" })).toThrow();
    expect(() => readCall({ command: "text", args: ["https://example.com"] })).toThrow();
    expect(() => readCall({ command: "read-urls", args: ["https://example.com"] })).toThrow();
    expect(() => readCall({ command: "vitals", args: ["https://example.com"] })).toThrow();
    expect(readCall({ command: "vitals", args: [] }).command).toBe("vitals");
    expect(readCall({ command: "read", args: ["-s", "main", "--max-chars", "2000"] }).command).toBe("read");
    expect(readCall({ command: "text", args: ["--selector", "article"] }).command).toBe("text");
  });

  test("concurrent MCP calls preserve per-request caller attribution without clobbering globals", async () => {
    const seen: Array<{ argv: string[]; caller: unknown }> = [];
    const server = new McpServer({
      daemon: {
        async run(req) {
          seen.push({ argv: req.argv, caller: req.caller });
          return { exit: 0, out: "ok", err: "", code: null, activeTab: null };
        },
      },
      version: "0.3.0",
    });
    const [r1, r2] = await Promise.all([
      server.handle({
        jsonrpc: "2.0",
        id: 101,
        method: "tools/call",
        params: { name: "browser_act", arguments: { command: "here", agent: "codex", title: "Task A" } },
      }),
      server.handle({
        jsonrpc: "2.0",
        id: 102,
        method: "tools/call",
        params: { name: "browser_repl", arguments: { code: "1+1", agent: "claude-code", title: "Task B" } },
      }),
    ]);
    expect(r1 && "result" in r1).toBe(true);
    expect(r2 && "result" in r2).toBe(true);
    expect(seen).toContainEqual({ argv: ["here"], caller: { agent: "codex", title: "Task A" } });
    expect(seen.find((entry) => entry.caller && (entry.caller as { title?: string }).title === "Task B")?.caller).toEqual({
      agent: "claude-code",
      title: "Task B",
    });
    expect(currentCaller().title).toBeUndefined();
  });

  test("pairByTarget preserves profile and container metadata for tab discovery", () => {
    const targets = new Map<string, Record<string, unknown>>([
      ["target-1", { url: "https://example.com", title: "Example" }],
    ]);
    const paired = pairByTarget(
      [{ id: "tab-1", targetId: "target-1", profile: "p-work", container: "c-bank", pageGeneration: 2 }],
      targets,
    );
    expect(paired.get("target-1")).toEqual({
      app: "tab-1",
      generation: 2,
      profile: "p-work",
      container: "c-bank",
    });
  });

  test("skills TARGETS includes t3-code, hermes, openclaw, herdr, and orca", () => {
    for (const target of ["t3-code", "hermes", "openclaw", "herdr", "orca"]) {
      expect(Object.hasOwn(TARGETS, target)).toBe(true);
    }
  });
});
