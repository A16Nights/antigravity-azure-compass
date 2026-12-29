import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleStopHook } from "../hooks/stop.mjs";
import { handlePreInvocation } from "../hooks/pre-invocation.mjs";
import { PresetStore, patchSentinelSignal, loadSentinelSignal, loadConversationSignal, switchSentinelConversation } from "../lib/store.mjs";
import { analyzeTranscriptTelemetry } from "../lib/transcript-telemetry.mjs";
import { buildLocalSummary, resolveLanxiOwnerLabel } from "../lib/compactor.mjs";

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "compass-loop-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return { dataDir, skipQuotaTracking: true, agentsPath: path.join(dataDir, "AGENTS.md"), brainDir: dataDir };
}

const sentinel = { enabled: true, warnPercent: 55, criticalPercent: 72, autoCompactEnabled: true };

test("Telemetry counts all active responses and recognizes only pending /compact", (t) => {
  const file = path.join(fixture(t).dataDir, "transcript.jsonl");
  const append = (rec) => fs.appendFileSync(file, JSON.stringify(rec) + "\n");
  const read = () => analyzeTranscriptTelemetry(file);
  append({ type: "PLANNER_RESPONSE", input_tokens: 148000 });
  append({ type: "CHECKPOINT", step_index: 4 });
  for (let i = 1; i <= 5; i++) append({ type: "PLANNER_RESPONSE", model: `model-${i}`, input_tokens: i * 100 });
  append({ type: "USER_INPUT", content: "<USER_REQUEST>/COMPACT now</USER_REQUEST>" });
  const tele = read();
  assert.equal(tele.plannerTurnsAfterCheckpoint, 5);
  assert.equal(tele.model, "model-5");
  assert.equal(tele.inputTokens, 500);
  assert.equal(tele.pendingSlashCompact, true);
  append({ type: "USER_INPUT", content: "/compaction" });
  assert.equal(read().pendingSlashCompact, false);
  append({ type: "USER_INPUT", content: "/compact" });
  append({ type: "PLANNER_RESPONSE" });
  assert.equal(read().pendingSlashCompact, false);
  assert.equal(read().plannerTurnsAfterCheckpoint, 6);
  append({ type: "USER_INPUT", content: "/compact" });
  append({ type: "CHECKPOINT" });
  assert.equal(read().pendingSlashCompact, false);
});

test("PreInvocation isolates rehydration and warnings across window switches", async (t) => {
  const opts = fixture(t);
  const { dataDir } = opts;
  patchSentinelSignal({ conversationId: "A", workspacePaths: ["A-dir"], lastExtractedBullets: ["A-note"] }, dataDir);
  patchSentinelSignal({ conversationId: "B", workspacePaths: ["B-dir"], lastExtractedBullets: ["B-note"], pendingAt: 123 }, dataDir);
  const status = { found: true, compacted: true, checkpointMarker: "cp1", plannerTurnsAfterCheckpoint: 0,
    level: "critical", percent: 80, estimatedTokens: 160000, pendingSlashCompact: true };
  opts.store = {
    getConfig: () => ({ sentinel }),
    inspectLatestSessionLive: async () => {
      switchSentinelConversation("B", dataDir);
      return status;
    }
  };
  const invoke = async (prompt = "") => JSON.stringify(await handlePreInvocation({ conversationId: "A", initialNumSteps: 8, prompt }, opts));
  assert.doesNotMatch(await invoke(), /自动无损回注|红线预警/);
  status.pendingSlashCompact = false;
  assert.doesNotMatch(await invoke(" /compact"), /自动无损回注|红线预警/);
  assert.equal(loadConversationSignal("A", dataDir).needCompact, false);
  const first = await invoke();
  assert.match(first, /自动无损回注/);
  assert.match(first, /A-note/);
  assert.doesNotMatch(first, /B-note/);
  assert.match(first, /红线预警/);
  assert.doesNotMatch(await invoke(), /自动无损回注|红线预警/);
  const a = loadConversationSignal("A", dataDir);
  assert.equal(a.rehydratedCheckpoint, "cp1");
  assert.deepEqual(a.workspacePaths, ["A-dir"]);
  assert.equal(a.pendingAt, 0);
  assert.equal(loadConversationSignal("B", dataDir).needCompact, false);
  status.checkpointMarker = "cp2";
  status.plannerTurnsAfterCheckpoint = 1;
  assert.doesNotMatch(await invoke(), /自动无损回注/);
  assert.equal(loadConversationSignal("A", dataDir).rehydratedCheckpoint, "cp2");
});

test("Stop writes extraction and dispatch results to A even when B becomes active during both awaits", async (t) => {
  const opts = fixture(t);
  const { dataDir } = opts;
  patchSentinelSignal({ conversationId: "A", needCompact: true }, dataDir);
  patchSentinelSignal({ conversationId: "B", lastExtractedBullets: ["B-note"], dispatchPort: 9000 }, dataDir);
  const result = await handleStopHook({ conversationId: "A" }, {
    ...opts,
    store: { getConfig: () => ({ sentinel }), getTranscriptLineCount: () => 14 },
    runPipeline: async () => {
      switchSentinelConversation("B", dataDir);
      return { ok: true, lastExtractedLine: 14, lastExtractedAt: new Date().toISOString(), bullets: ["A-note"] };
    },
    dispatch: async () => {
      switchSentinelConversation("B", dataDir);
      return { ok: true, port: 8000 };
    }
  });
  assert.equal(result.action, "compacted_dispatch");
  const a = loadConversationSignal("A", dataDir);
  const b = loadConversationSignal("B", dataDir);
  assert.deepEqual(a.lastExtractedBullets, ["A-note"]);
  assert.equal(a.lastExtractedLine, 14);
  assert.equal(a.dispatchPort, 8000);
  assert.deepEqual(b.lastExtractedBullets, ["B-note"]);
  assert.equal(b.dispatchPort, 9000);
  assert.equal(b.pendingAt, 0);
  assert.equal(b.needCompact, false);
});

function postCompactStore(live, turns = 1) {
  const store = Object.create(PresetStore.prototype);
  store.getConfig = () => ({ sentinel });
  store.inspectLatestSession = () => ({
    found: true, conversationId: "A", compacted: true, checkpointMarker: "cp2",
    plannerTurnsAfterCheckpoint: turns, tokenSource: "estimate", estimatedTokens: 5000,
    contextWindowTokens: 200000, effectiveSentinel: sentinel
  });
  store.inspectLatestSessionLive = (cid, options) => PresetStore.prototype.inspectLatestSessionLive.call(store, cid, {
    ...options, fetchMetadata: async () => ({ ok: true, ...live })
  });
  return store;
}

test("First estimate-only step after CHECKPOINT rejects stale LS inputTokens", async () => {
  const status = await postCompactStore({ inputTokens: 158000 }).inspectLatestSessionLive("A");
  assert.equal(status.tokenSource, "estimate");
  assert.equal(status.estimatedTokens, 5000);
  assert.equal(status.level, "ok");
});

test("Second estimate-only step after CHECKPOINT rejects stale LS estimatedTokensUsed", async () => {
  const status = await postCompactStore({ estimatedTokensUsed: 158000 }, 2).inspectLatestSessionLive("A");
  assert.equal(status.tokenSource, "estimate");
  assert.equal(status.estimatedTokens, 5000);
  assert.equal(status.level, "ok");
});

test("Manual /compact resets the signal immediately and avoids a warning next turn", async (t) => {
  const opts = fixture(t);
  patchSentinelSignal({
    conversationId: "A", lastCheckpointMarker: "cp1", rehydratedCheckpoint: "cp1",
    warnedLevel: "critical", warnedTurnKey: 7, needCompact: true, lastPercent: 79,
    lastTokens: 158000, failCount: 3, lastError: "failed", lastAttemptAt: 123
  }, opts.dataDir);
  opts.store = postCompactStore({ inputTokens: 158000 }, 0);
  await handlePreInvocation({ conversationId: "A", prompt: "/compact" }, opts);
  const sig = loadConversationSignal("A", opts.dataDir);
  assert.equal(sig.lastCheckpointMarker, "cp2");
  assert.equal(sig.rehydratedCheckpoint, "cp1");
  assert.equal(sig.needCompact, false);
  assert.equal(sig.warnedLevel, "none");
  assert.equal(sig.warnedTurnKey, null);
  assert.equal(sig.failCount, 0);
  assert.equal(sig.lastError, "");
  assert.equal(sig.lastAttemptAt, 0);
  assert.equal(sig.lastPercent, 2.5);
  assert.equal(sig.lastTokens, 5000);
  opts.store = postCompactStore({ inputTokens: 158000 });
  const result = await handlePreInvocation({ conversationId: "A", initialNumSteps: 8 }, opts);
  assert.doesNotMatch(JSON.stringify(result), /上下文监测.*预警/);
  assert.equal(loadConversationSignal("A", opts.dataDir).needCompact, false);
});

test("Live metadata updates window but ignores stale usage after CHECKPOINT", async (t) => {
  const opts = fixture(t);
  const base = { found: true, conversationId: "A", compacted: true, plannerTurnsAfterCheckpoint: 0,
    tokenSource: "estimate", estimatedTokens: 5000, contextWindowTokens: 400000, effectiveSentinel: sentinel };
  const live = { ok: true, inputTokens: 148000, estimatedTokensUsed: 149000, maxContextTokens: 200000 };
  const store = Object.create(PresetStore.prototype);
  store.getConfig = () => ({ sentinel });
  store.inspectLatestSession = () => base;
  store.inspectLatestSessionLive = (cid, options) => PresetStore.prototype.inspectLatestSessionLive.call(store, cid, {
    ...options, fetchMetadata: async () => live
  });
  const inspect = () => store.inspectLatestSessionLive("A");
  const first = await inspect();
  assert.equal(first.contextWindowTokens, 200000);
  assert.equal(first.windowSource, "official-ls");
  assert.equal(first.tokenSource, "estimate");
  assert.equal(first.estimatedTokens, 5000);
  assert.equal(first.level, "ok");
  patchSentinelSignal({ conversationId: "A", needCompact: true, lastPercent: 74 }, opts.dataDir);
  await handlePreInvocation({ conversationId: "A" }, { ...opts, store });
  assert.equal(store.loadConversationSignal("A", opts.dataDir).needCompact, false);
  live.inputTokens = null;
  assert.equal((await inspect()).estimatedTokens, 5000);
  Object.assign(base, { plannerTurnsAfterCheckpoint: 1, tokenSource: "api", estimatedTokens: 10000 });
  Object.assign(live, { inputTokens: 8000, cacheReadTokens: 140000 });
  assert.equal((await inspect()).estimatedTokens, 10000);
  live.cacheReadTokens = 4000;
  assert.equal((await inspect()).estimatedTokens, 12000);
});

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

test("Compactor follows lanxi-memory ownerLabel via storage registry and defaults to 用户", (t) => {
  const root = fixture(t).dataDir;
  const lanxiDir = path.join(root, "lanxi-data");
  const regPath = path.join(root, "azure-storage.json");
  fs.mkdirSync(lanxiDir, { recursive: true });
  fs.writeFileSync(regPath, JSON.stringify({ version: 1, paths: { "lanxi-memory": lanxiDir } }), "utf8");
  fs.writeFileSync(path.join(lanxiDir, "config.json"), JSON.stringify({ ownerLabel: "  妈妈**:\n" }), "utf8");

  const label = resolveLanxiOwnerLabel({ storageRegistryPath: regPath });
  assert.equal(label, "妈妈");

  const inc = {
    segments: [
      { type: "USER_INPUT", text: "上下文快满了我们先停一下做好压缩准备" },
      { type: "PLANNER_RESPONSE", text: "已经停在干净断点啦" }
    ]
  };
  assert.equal(buildLocalSummary(inc, { ownerLabel: label })[0], "妈妈诉求：上下文快满了我们先停一下做好压缩准备");
  assert.equal(buildLocalSummary(inc)[0], "用户诉求：上下文快满了我们先停一下做好压缩准备");

  fs.writeFileSync(path.join(lanxiDir, "config.json"), JSON.stringify({ ownerLabel: "" }), "utf8");
  assert.equal(resolveLanxiOwnerLabel({ storageRegistryPath: regPath }), "用户");
});
