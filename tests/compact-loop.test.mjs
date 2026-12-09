import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleStopHook } from "../hooks/stop.mjs";
import { handlePreInvocation } from "../hooks/pre-invocation.mjs";
import { patchSentinelSignal, loadSentinelSignal } from "../lib/store.mjs";

test("Stop hook: settling a completed /compact clears stale lastPercent and does not re-dispatch", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "compass-compact-loop-"));
  try {
    const now = 1_800_000_000_000;
    patchSentinelSignal(
      {
        conversationId: "conv-loop",
        needCompact: false,
        lastPercent: 79,
        lastTokens: 404268,
        warnedLevel: "critical",
        pendingAt: now - 400_000,
        lastAttemptAt: now - 400_000,
        pendingLineCount: 100
      },
      tmpDir
    );

    let dispatched = 0;
    const fakeStore = {
      getConfig: () => ({
        sentinel: {
          enabled: true,
          autoCompactEnabled: true,
          autoExtractToLanxi: false,
          criticalPercent: 72,
          cooldownMs: 300_000,
          maxRetries: 3
        }
      }),
      getActivePreset: () => null,
      hasCheckpointAfterLine: () => true,
      getTranscriptLineCount: () => 120
    };

    const res = await handleStopHook(
      { conversationId: "conv-loop" },
      {
        dataDir: tmpDir,
        store: fakeStore,
        now,
        skipQuotaTracking: true,
        dispatch: async () => {
          dispatched += 1;
          return { ok: true, port: 12345 };
        }
      }
    );

    const after = loadSentinelSignal(tmpDir);
    assert.equal(res.action, "compacted");
    assert.equal(dispatched, 0);
    assert.equal(after.pendingAt, 0);
    assert.equal(after.needCompact, false);
    assert.equal(after.lastPercent, 0);
    assert.equal(after.lastTokens, 0);
    assert.equal(after.warnedLevel, "none");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PreInvocation hook: refreshes stale high lastPercent during settling window when live level is ok", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "compass-preinv-settle-"));
  try {
    const pendingAt = 1_800_000_000_000;
    patchSentinelSignal(
      {
        conversationId: "conv-settle",
        needCompact: false,
        lastPercent: 79,
        lastTokens: 404268,
        warnedLevel: "critical",
        pendingAt,
        lastAttemptAt: pendingAt,
        pendingLineCount: 100
      },
      tmpDir
    );

    const fakeStore = {
      getConfig: () => ({
        perTurnReinforce: false,
        sentinel: {
          enabled: true,
          warnPercent: 55,
          criticalPercent: 72,
          autoCompactEnabled: true,
          autoRehydrateAfterCompact: false
        }
      }),
      getActivePreset: () => null,
      inspectLatestSessionLive: async () => ({
        found: true,
        conversationId: "conv-settle",
        compacted: true,
        checkpointMarker: "110:2026-12-09T02:38:49Z",
        plannerTurnsAfterCheckpoint: 2,
        estimatedTokens: 67849,
        contextWindowTokens: 786432,
        percent: 8.6,
        level: "ok"
      })
    };

    await handlePreInvocation(
      { conversationId: "conv-settle", model: "gemini-4-neon-medium" },
      { dataDir: tmpDir, store: fakeStore }
    );

    const after = loadSentinelSignal(tmpDir);
    assert.equal(after.pendingAt, pendingAt);
    assert.equal(after.lastPercent, 8.6);
    assert.equal(after.lastTokens, 67849);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
