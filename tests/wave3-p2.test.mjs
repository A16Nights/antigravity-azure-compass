import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeCorridorRescueHandoff } from "../lib/corridor-bridge.mjs";

test("Wave3: compass writes corridor rescue handoff and resolves live corridor URL", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "comp-bridge-"));
  const hp = path.join(tmp, "handoff.json");
  const rp = path.join(tmp, "runtime.json");
  try {
    fs.writeFileSync(rp, JSON.stringify({ "azure-corridor": { url: "http://127.0.0.1:19999/?token=abc" } }), "utf8");
    const out = writeCorridorRescueHandoff({ conversationId: "conv-red-1", reason: "media_redline", percent: 82 }, { handoffPath: hp, runtimePath: rp });
    assert.equal(out.ok, true);
    assert.equal(out.handoff.conversationId, "conv-red-1");
    assert.ok(out.rescueApiUrl.includes("/api/session/rescue?id=conv-red-1"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
