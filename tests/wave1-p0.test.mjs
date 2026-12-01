import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VIDEO_EXTENSIONS } from "../lib/media-guard.mjs";
import { patchSentinelSignal, loadSentinelSignal } from "../lib/store.mjs";

test("Wave1 P0: .ts source files are NOT misclassified as video media", () => {
  assert.equal(VIDEO_EXTENSIONS.has(".ts"), false);
  assert.equal(VIDEO_EXTENSIONS.has(".mp4"), true);
});

test("Wave1 P0: patchSentinelSignal persists per-conversation slots atomically", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "compass-p0-"));
  try {
    patchSentinelSignal({ conversationId: "conv-A", needCompact: true, lastPercent: 78 }, tmp);
    patchSentinelSignal({ conversationId: "conv-B", needCompact: false, lastPercent: 25 }, tmp);
    const sig = loadSentinelSignal(tmp);
    assert.equal(sig.conversationId, "conv-B");
    assert.equal(sig.conversations["conv-A"].needCompact, true);
    assert.equal(sig.conversations["conv-B"].lastPercent, 25);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
