import { expect, test } from "bun:test";
import { BrowseError, OutcomeUnknown, Usage } from "../src/browse/daemon-errors.ts";
import { ControlRefused, MethodUnknown, NotConnected } from "../src/browse/state/apptabs.ts";
import { cloneParams, cloneRefusal, cloneSession, cmdTab, directAppTab, TAB_FLAGS } from "../src/browse/commands/tabs.ts";
import { COMMAND_FLAGS } from "../src/browse/tables.ts";
import { cleanup, rig } from "./m3/capture-helpers.ts";

test("tab clone asks for a background copy that keeps the page's state unless told otherwise", () => {
  expect(cloneParams({}, "cli-k")).toEqual({ background: true, preserveState: true, session: "cli-k" });
  expect(cloneParams({ tab: "tab-7", foreground: true, fresh: true }, "cli-k")).toEqual({ background: false, preserveState: false, session: "cli-k", tab: "tab-7" });
  expect(cloneParams({ tab: "" }, "cli-k")["tab"]).toBeUndefined();
});

test("the clone's owner is a session name the control socket accepts", () => {
  expect(cloneSession("0123456789abcdef01234567")).toBe("cli-0123456789abcdef01234567");
  expect(cloneSession("my session/1")).toMatch(/^[A-Za-z0-9._-]{1,64}$/u);
  expect(cloneSession("x".repeat(200)).length).toBe(64);
});

test("socket refusals become browse errors an agent can branch on", () => {
  expect((cloneRefusal(new MethodUnknown("tabs.clone")) as BrowseError).code).toBe("tab_clone_unsupported");
  expect((cloneRefusal(new ControlRefused("no_window", "There's no tab tab-9 the ardia command can use.")) as BrowseError).code).toBe("tab_gone");
  expect((cloneRefusal(new ControlRefused("refused", "Tab tab-1 wasn't cloned")) as BrowseError).code).toBe("tab_clone_refused");
  expect(cloneRefusal(new Error("other"))).toBeNull();
});

test("a request that may have reached Ardia is an unknown outcome, never a refusal", () => {
  for (const code of ["timeout", "too_long", "bad_reply", "unreachable"]) {
    const mapped = cloneRefusal(new ControlRefused(code, "the control socket didn't answer tabs.clone in time"));
    expect(mapped).toBeInstanceOf(OutcomeUnknown);
    expect((mapped as BrowseError).code).toBe("outcome_unknown");
  }
  expect(cloneRefusal(new NotConnected("the control socket isn't there"))).toBeNull();
});

test("a label shaped like an app tab id names the labelled tab, not an app tab", () => {
  expect(directAppTab(undefined, new Map())).toBe(true);
  expect(directAppTab("tab-12", new Map())).toBe(true);
  expect(directAppTab("tab-work", new Map([["tab-work", "T-1"]]))).toBe(false);
  expect(directAppTab("t2", new Map())).toBe(false);
});

test("clone flags are known to the client and refused on every other tab action before connecting", async () => {
  for (const name of ["--tab", "--foreground", "--fresh"]) {
    expect(COMMAND_FLAGS["tab"]).toContain(name);
    expect(Object.keys(TAB_FLAGS)).toContain(name);
  }
  const { ctx } = rig(() => ({}));
  let connected = false;
  ctx.state.connect = async () => {
    connected = true;
  };
  await expect(cmdTab(ctx, ["list", "--fresh"])).rejects.toBeInstanceOf(Usage);
  await expect(cmdTab(ctx, ["new", "--tab", "tab-1"])).rejects.toThrow("only apply to `tab clone`");
  expect(connected).toBe(false);
  cleanup();
});
