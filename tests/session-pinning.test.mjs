import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  pinSessionPreset,
  getSessionPin,
  clearSessionPin,
  evaluateSteppedAnchor,
  formatWarmupBlock,
  MAX_WARMUP_CHARS
} from "../lib/session-pinning.mjs";
import { registerAgentsSessionStart } from "../lib/agents-sync.mjs";
import { handlePreInvocation } from "../hooks/pre-invocation.mjs";

function makeTmpDir(prefix = "compass-pin-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("session-pinning: locks initial preset snapshot for active session while new sessions pick up latest preset", () => {
  const tmp = makeTmpDir();
  try {
    const presetA = {
      id: "alpha",
      name: "Alpha Mode",
      soulCard: "",
      anchor: "[Anchor Alpha]",
      warmupExamples: "Example Alpha"
    };
    const presetB = {
      id: "beta",
      name: "Beta Mode",
      soulCard: "",
      anchor: "[Anchor Beta]",
      warmupExamples: "Example Beta"
    };

    // Session 1 pins Alpha
    pinSessionPreset("conv-1", presetA, { dataDir: tmp, sessionStartInjected: true });

    // Even if disk switches to Beta, Session 1 stays pinned to Alpha
    const dec1 = evaluateSteppedAnchor(
      {
        conversationId: "conv-1",
        userTurnKey: 1,
        anchorInterval: 1,
        preset: presetB,
        sessionPinningEnabled: true
      },
      { dataDir: tmp }
    );
    assert.equal(dec1.effectivePreset.id, "alpha");
    assert.equal(dec1.effectivePreset.anchor, "[Anchor Alpha]");
    assert.equal(dec1.pinned, true);

    // Brand new Session 2 immediately gets Beta
    const dec2 = evaluateSteppedAnchor(
      {
        conversationId: "conv-2",
        userTurnKey: 1,
        anchorInterval: 1,
        preset: presetB,
        sessionPinningEnabled: true
      },
      { dataDir: tmp }
    );
    assert.equal(dec2.effectivePreset.id, "beta");
    assert.equal(dec2.effectivePreset.anchor, "[Anchor Beta]");

    // Clearing Session 1 pin allows picking up Beta
    clearSessionPin("conv-1", { dataDir: tmp });
    assert.equal(getSessionPin("conv-1", { dataDir: tmp }), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("session-pinning: stepped relay respects anchorInterval, deduplicates same turn, and reanchors on /compact without double-counting", () => {
  const tmp = makeTmpDir();
  try {
    const preset = {
      id: "custom-step",
      name: "Stepped Mode",
      soulCard: "",
      anchor: "[Stepped Anchor]",
      warmupExamples: "Q: test\nA: direct result"
    };

    // SessionStart injected with interval=4 -> Turn 1 covered_by_session_start (skip=true, lastAnchored=1)
    pinSessionPreset("conv-step", preset, { dataDir: tmp, sessionStartInjected: true });

    const t1 = evaluateSteppedAnchor(
      { conversationId: "conv-step", userTurnKey: 1, invocationNum: 1, anchorInterval: 4, preset },
      { dataDir: tmp }
    );
    assert.equal(t1.skip, true);
    assert.equal(t1.reason, "covered_by_session_start");
    assert.equal(t1.turnCount, 1);

    // Same turn tool followup -> skip
    const t1Follow = evaluateSteppedAnchor(
      { conversationId: "conv-step", userTurnKey: 1, invocationNum: 2, anchorInterval: 4, preset },
      { dataDir: tmp }
    );
    assert.equal(t1Follow.skip, true);
    assert.equal(t1Follow.reason, "same_turn_followup");

    // Turns 2, 3, 4 within step interval (diff < 4) -> skip
    for (const k of [2, 3, 4]) {
      const tk = evaluateSteppedAnchor(
        { conversationId: "conv-step", userTurnKey: k, invocationNum: 1, anchorInterval: 4, preset },
        { dataDir: tmp }
      );
      assert.equal(tk.skip, true, `turn ${k} should skip within interval 4`);
      assert.equal(tk.reason, "within_step_interval");
      assert.equal(tk.turnCount, k);
    }

    // Turn 5 (5 - 1 >= 4) -> stepped_relay triggers!
    const t5 = evaluateSteppedAnchor(
      { conversationId: "conv-step", userTurnKey: 5, invocationNum: 1, anchorInterval: 4, preset },
      { dataDir: tmp }
    );
    assert.equal(t5.skip, false);
    assert.equal(t5.reason, "stepped_relay");
    assert.equal(t5.turnCount, 5);

    // Turn 6 normal skips, then same-turn /compact triggers immediate reanchor without incrementing turnCount twice
    const t6Normal = evaluateSteppedAnchor(
      { conversationId: "conv-step", userTurnKey: 6, invocationNum: 1, anchorInterval: 4, preset },
      { dataDir: tmp }
    );
    assert.equal(t6Normal.skip, true);
    assert.equal(t6Normal.turnCount, 6);

    const t6Compact = evaluateSteppedAnchor(
      {
        conversationId: "conv-step",
        userTurnKey: 6,
        invocationNum: 1,
        anchorInterval: 4,
        checkpointMarker: "cp-100",
        preset
      },
      { dataDir: tmp }
    );
    assert.equal(t6Compact.skip, false);
    assert.equal(t6Compact.reason, "post_compact_reanchor");
    assert.equal(t6Compact.includeWarmup, true);
    assert.equal(t6Compact.turnCount, 6, "same-turn compact reanchor must not double-count turnCount");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("session-pinning: formats Warmup safely and protects pinned sessions from mid-session AGENTS.md cache bust", async () => {
  const tmp = makeTmpDir();
  try {
    assert.equal(formatWarmupBlock("   "), "");
    const longWarmup = formatWarmupBlock("X".repeat(MAX_WARMUP_CHARS + 500));
    assert.equal(longWarmup.startsWith("[行为范例 · Warmup]\n"), true);
    assert.equal(longWarmup.length <= "[行为范例 · Warmup]\n".length + MAX_WARMUP_CHARS, true);

    // Prepare fake AGENTS.md and register session start
    const agentsPath = path.join(tmp, "AGENTS.md");
    fs.writeFileSync(agentsPath, "# Initial Rules\nRule 1\n", "utf8");
    registerAgentsSessionStart("conv-pin-cache", { agentsPath, dataDir: tmp });
    pinSessionPreset(
      "conv-pin-cache",
      { id: "standard", name: "标准模式", soulCard: "", anchor: "[Anchor]" },
      { dataDir: tmp, sessionStartInjected: true }
    );

    // Modify AGENTS.md mid-session
    fs.writeFileSync(agentsPath, "# Initial Rules\nRule 1\nRule 2 Added Mid-Session\n", "utf8");

    const mockStore = {
      getConfig: () => ({
        activeId: "standard",
        perTurnReinforce: false,
        anchorInterval: 12,
        sessionPinningEnabled: true,
        agentsHotSyncInPinnedSession: false,
        sentinel: { enabled: false }
      }),
      getActivePreset: () => ({ id: "standard", name: "标准模式", soulCard: "", anchor: "[Anchor]" })
    };

    const resPinned = await handlePreInvocation(
      { conversationId: "conv-pin-cache", initialNumSteps: 2 },
      { store: mockStore, dataDir: tmp, agentsPath, skipQuotaTracking: true }
    );
    assert.deepEqual(resPinned, {}, "pinned session should skip mid-session AGENTS.md hot push to preserve prefix cache");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
