import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  PresetStore,
  sanitizeConversationId,
  resolveSafeTranscriptPath,
  patchSentinelSignal,
  loadSentinelSignal,
  switchSentinelConversation
} from "../lib/store.mjs";
import { pinSessionPreset, evaluateSteppedAnchor } from "../lib/session-pinning.mjs";
import { handlePreToolUse } from "../hooks/pre-tool-use.mjs";
import { handlePreInvocation } from "../hooks/pre-invocation.mjs";
import { evaluateToolPolicy } from "../lib/tool-policy.mjs";
import { getUsageReport, saveUsageLedger } from "../lib/quota-telemetry.mjs";
import { redactSecrets } from "../lib/transcript-telemetry.mjs";
import { BUILTIN_AZURE_REPOS } from "../lib/plugin-updater.mjs";

function makeTmpDir(prefix = "compass-sec-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("P0-1: conversationId path traversal is strictly blocked", () => {
  assert.equal(sanitizeConversationId("../../etc/passwd"), "");
  assert.equal(sanitizeConversationId("..\\config"), "");
  assert.equal(sanitizeConversationId("conv/../../secret"), "");
  assert.equal(sanitizeConversationId("valid-conv_12345"), "valid-conv_12345");

  const tmp = makeTmpDir();
  try {
    assert.equal(resolveSafeTranscriptPath("../../etc/passwd", tmp), "");
    assert.equal(resolveSafeTranscriptPath("..\\config", tmp), "");
    const okPath = resolveSafeTranscriptPath("valid-conv_12345", tmp);
    assert.equal(okPath.startsWith(path.resolve(tmp) + path.sep), true);

    const store = new PresetStore();
    const res1 = store.inspectLatestSession("../../etc/passwd");
    assert.equal(res1.found, false);
    assert.equal(res1.conversationId, "");
    const res2 = store.inspectLatestSession("..\\config");
    assert.equal(res2.found, false);
    assert.equal(res2.conversationId, "");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("P0-3: PreToolUse enforces pinned readonly preset, expanded shell write blocks, and safe glob normalization", () => {
  const tmp = makeTmpDir();
  try {
    // 会话 A 锁定在 review 只读预设，即使全局已切到 standard 也不失效
    const reviewPreset = {
      id: "review",
      name: "只读审查模式",
      soulCard: "",
      anchor: "[Review]",
      toolPolicy: { mode: "readonly", allowWriteGlobs: ["docs/**"] }
    };
    pinSessionPreset("conv-locked-review", reviewPreset, { dataDir: tmp, sessionStartInjected: true });

    const mockStore = {
      getConfig: () => ({
        activeId: "standard",
        sessionPinningEnabled: true,
        toolPolicyGuard: { enabled: true },
        sentinel: { enabled: false }
      }),
      getActivePreset: () => ({ id: "standard", name: "标准模式", anchor: "[Standard]" })
    };

    // 1) write_file / MultiEdit 在锁定 review 的会话 A 上必须被拦截
    const vWrite = handlePreToolUse(
      { conversationId: "conv-locked-review", toolCall: { name: "write_file", args: { Path: "src/app.js" } } },
      { store: mockStore, dataDir: tmp }
    );
    assert.equal(vWrite.decision, "deny");

    const vMulti = handlePreToolUse(
      { conversationId: "conv-locked-review", toolCall: { name: "MultiEdit", args: { path: "src/app.js" } } },
      { store: mockStore, dataDir: tmp }
    );
    assert.equal(vMulti.decision, "deny");

    // 2) Glob 路径穿越 docs/../.env 必须被拒绝，而合法 docs/guide.md 允许
    const vTraversal = handlePreToolUse(
      { conversationId: "conv-locked-review", toolCall: { name: "write_file", args: { Path: "docs/../.env" } } },
      { store: mockStore, dataDir: tmp }
    );
    assert.equal(vTraversal.decision, "deny");

    const vAllowedDoc = handlePreToolUse(
      { conversationId: "conv-locked-review", toolCall: { name: "write_file", args: { Path: "docs/guide.md" } } },
      { store: mockStore, dataDir: tmp }
    );
    assert.equal(vAllowedDoc.decision, "allow");

    // 3) 只读模式拦截真实写/破坏命令，但绝不误杀 =>、->、算术 > 及引号内搜索词
    for (const cmd of [
      "rm -r -f dist",
      "rm a.txt",
      'rm "secret.txt"',
      "rm 'secret.txt'",
      "echo hack > a.js",
      "sed -i 's/a/b/' x.txt",
      "git commit -m x",
      "node -e \"require('fs').writeFileSync('a.txt','1')\""
    ]) {
      const v = evaluateToolPolicy({
        toolName: "run_command",
        args: { CommandLine: cmd },
        preset: reviewPreset,
        cfg: { toolPolicyGuard: { enabled: true } }
      });
      assert.equal(v.decision, "deny", `readonly must block shell command: ${cmd}`);
    }
    for (const safeCmd of [
      "git status -s",
      'node -e "console.log([1,2,3].map(x => x * 2))"',
      'git log -n 5 --format="%h -> %s"',
      'python3 -c "print(5 > 3)"',
      'grep -n "foo => bar" src/index.js',
      'rg "rm -rf" tests/'
    ]) {
      const v = evaluateToolPolicy({
        toolName: "run_command",
        args: { CommandLine: safeCmd },
        preset: reviewPreset,
        cfg: { toolPolicyGuard: { enabled: true } }
      });
      assert.equal(v.decision, "allow", `readonly must NOT false-positive on safe command: ${safeCmd}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("P0-4: getUsageReport extracts remaining5hPct from quota.groups for burnRate5h ETA", async () => {
  const tmp = makeTmpDir();
  try {
    const now = Date.now();
    // 写入一条 5 分钟内消耗了 10% 5H 额度的账本记录
    saveUsageLedger(
      {
        conversations: {
          "conv-eta": {
            turns: [
              {
                endedAtMs: now - 5 * 60 * 1000,
                delta5hPct: 10,
                deltaWeeklyPct: 2,
                totalTokens: 12000,
                quotaGroup: "gemini"
              }
            ]
          }
        },
        pending: {}
      },
      tmp
    );

    const report = await getUsageReport({
      conversationId: "conv-eta",
      dataDir: tmp,
      brainDir: tmp,
      fetchQuota: async () => ({
        ok: true,
        groups: [
          { key: "gemini", label: "Gemini", h5: { remainingPct: 40 }, weekly: { remainingPct: 80 } }
        ]
      })
    });
    assert.equal(report.ok, true);
    const eta = report.burnRateSummary?.burnRate5h?.estimatedMinutesRemaining;
    assert.equal(typeof eta, "number", "ETA should be a positive number when quota.groups provides h5.remainingPct");
    assert.equal(eta > 0, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("P1-1 & P1-3: PreInvocation preserves sentinel slots across session switches and pinned session survives empty live anchor", async () => {
  const tmp = makeTmpDir();
  try {
    // 1) 多会话切换不丢槽位
    patchSentinelSignal({ conversationId: "conv-A", needCompact: true, lastExtractedLine: 50 }, tmp);
    switchSentinelConversation("conv-B", tmp);
    const sigB = loadSentinelSignal(tmp);
    assert.equal(sigB.conversationId, "conv-B");
    assert.equal(sigB.needCompact, false);

    // 通过 handlePreInvocation 切回 conv-A，必须完整恢复 needCompact 与 lastExtractedLine
    const mockStore = {
      getConfig: () => ({
        activeId: "standard",
        perTurnReinforce: false,
        sessionPinningEnabled: true,
        sentinel: { enabled: true, autoRehydrateAfterCompact: false }
      }),
      getActivePreset: () => ({ id: "standard", name: "标准模式", anchor: "[Std]" }),
      inspectLatestSessionLive: async () => ({ found: false })
    };
    await handlePreInvocation(
      { conversationId: "conv-A", initialNumSteps: 3 },
      { store: mockStore, dataDir: tmp, skipQuotaTracking: true }
    );
    const restoredA = loadSentinelSignal(tmp);
    assert.equal(restoredA.conversationId, "conv-A");
    assert.equal(restoredA.needCompact, true);
    assert.equal(restoredA.lastExtractedLine, 50);

    // 2) 已锁定会话在全局切到空锚点自定义预设时，仍返回原锁定锚点
    pinSessionPreset(
      "conv-pinned-empty-live",
      { id: "pinned-pro", name: "Pinned", soulCard: "", anchor: "[Pinned Anchor]" },
      { dataDir: tmp }
    );
    const dec = evaluateSteppedAnchor(
      {
        conversationId: "conv-pinned-empty-live",
        userTurnKey: 1,
        anchorInterval: 1,
        preset: { id: "empty-custom", name: "Empty", soulCard: "", anchor: "" },
        sessionPinningEnabled: true
      },
      { dataDir: tmp }
    );
    assert.equal(dec.skip, false);
    assert.equal(dec.effectivePreset.anchor, "[Pinned Anchor]");

    // 3) userTurnKey 缺省为 null 时，短时间窗内递增 invocationNum 视为同轮去重，超过时间窗后正常推进新一轮不永久锁死（使用固定历史时间戳验证 nowMs 一致性）
    const baseNow = 1700000000000;
    const pNull = { id: "std", name: "Std", soulCard: "", anchor: "[Std Anchor]" };
    const n1 = evaluateSteppedAnchor(
      { conversationId: "conv-null-turn", userTurnKey: null, invocationNum: 1, anchorInterval: 1, preset: pNull, nowMs: baseNow },
      { dataDir: tmp }
    );
    assert.equal(n1.skip, false);
    assert.equal(n1.turnCount, 1);

    const n2SameTurn = evaluateSteppedAnchor(
      { conversationId: "conv-null-turn", userTurnKey: null, invocationNum: 2, anchorInterval: 1, preset: pNull, nowMs: baseNow + 3000 },
      { dataDir: tmp }
    );
    assert.equal(n2SameTurn.skip, true);
    assert.equal(n2SameTurn.turnCount, 1);

    const n3NewTurn = evaluateSteppedAnchor(
      { conversationId: "conv-null-turn", userTurnKey: null, invocationNum: 3, anchorInterval: 1, preset: pNull, nowMs: baseNow + 30000 },
      { dataDir: tmp }
    );
    assert.equal(n3NewTurn.skip, false);
    assert.equal(n3NewTurn.turnCount, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("P0-5 & P1-4: redactSecrets strips credentials and BUILTIN_AZURE_REPOS includes azure-lens and azure-drop", () => {
  const sample = "token ghp_1234567890abcdef123456 and sk-abcdefghijklmno12345 and Bearer eyJhbGciOiJIUzI1NiJ9.payload";
  const safe = redactSecrets(sample);
  assert.equal(safe.includes("ghp_1234567890"), false);
  assert.equal(safe.includes("sk-abcdefghijklmno"), false);
  assert.equal(safe.includes("eyJhbGciOiJIUzI1NiJ9"), false);

  assert.equal(BUILTIN_AZURE_REPOS["azure-lens"], "A16Nights/antigravity-azure-lens");
  assert.equal(BUILTIN_AZURE_REPOS["azure-drop"], "A16Nights/antigravity-azure-drop");
});
