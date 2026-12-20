import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "bun:test";
import "./libc-loaded.ts";
import { confirmFeedbackSlot, locked, releaseFeedbackSlot, takeFeedbackSlot } from "../src/usage-store.ts";

const LIMIT = 20;
const WINDOW_S = 24 * 60 * 60;
const SENDING_S = 60;

function reports(home: string): Map<string, unknown>[] {
  return (locked(home, (state) => state.get("feedback")) ?? []) as Map<string, unknown>[];
}

test("a sender whose slot timed out can't release or keep the retry's slot", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ardia-slot-"));
  try {
    assert.equal(takeFeedbackSlot(home, "d1", LIMIT, WINDOW_S, 1000, SENDING_S, "first"), "ok");
    assert.equal(takeFeedbackSlot(home, "d1", LIMIT, WINDOW_S, 1010, SENDING_S, "second"), "sending");
    assert.equal(takeFeedbackSlot(home, "d1", LIMIT, WINDOW_S, 1000 + SENDING_S, SENDING_S, "second"), "ok");
    releaseFeedbackSlot(home, "d1", "first");
    assert.deepEqual(reports(home).map((entry) => entry.get("owner")), ["second"]);
    assert.equal(confirmFeedbackSlot(home, "d1", "first", 1100), true);
    assert.equal(reports(home).length, 2);
    assert.equal(reports(home).filter((entry) => entry.has("sending")).length, 1);
    assert.equal(confirmFeedbackSlot(home, "d1", "second", 1101), true);
    assert.equal(reports(home).some((entry) => entry.has("sending") || entry.has("owner")), false);
    assert.equal(takeFeedbackSlot(home, "d1", LIMIT, WINDOW_S, 1200, SENDING_S, "third"), "duplicate");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
