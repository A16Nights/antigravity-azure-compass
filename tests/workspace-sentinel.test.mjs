import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  normalizeWorkspacePath,
  normalizeWorkspaceKey,
  normalizeWorkspaceOverrides,
  matchWorkspaceOverride,
  resolveEffectiveSentinel,
  discoverKnownWorkspaces
} from "../lib/workspace-sentinel.mjs";
import {
  patchSentinelSignal,
  switchSentinelConversation,
  loadSentinelSignal,
  PresetStore
} from "../lib/store.mjs";

const IS_WIN = process.platform === "win32";
const WORKSPACE_ROOT = IS_WIN
  ? "D:\\Gemini Work"
  : path.join(os.tmpdir(), "compass-workspaces", "Gemini Work");
const QQ_DIR = path.join(WORKSPACE_ROOT, "QQ聊天");

function runIsolatedNode(script, homeDir, extraEnv = {}) {
  return execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: {
      ...process.env,
      USERPROFILE: homeDir,
      HOME: homeDir,
      ...extraEnv
    },
    maxBuffer: 4 * 1024 * 1024
  });
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function sentinelConfig(workspaceOverrides = {}) {
  return {
    activeId: "standard",
    perTurnReinforce: false,
    sessionPinningEnabled: false,
    sentinel: {
      enabled: true,
      warnPercent: 55,
      criticalPercent: 72,
      contextWindowTokens: 786432,
      autoWindow: true,
      autoCompactEnabled: true,
      remindersEnabled: true,
      autoExtractToLanxi: false,
      autoRehydrateAfterCompact: false,
      maxRetries: 3,
      cooldownMs: 300000,
      commandName: "compact",
      workspaceOverrides,
      mediaGuard: { enabled: false }
    }
  };
}

async function runHookScenario({ workspacePath, workspaceOverrides }) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "compass-workspace-sentinel-"));
  try {
    const dataDir = path.join(homeDir, ".gemini", "agent-presets");
    const brainDir = path.join(homeDir, ".gemini", "antigravity", "brain");
    const conversationId = "workspace-sentinel-e2e";
    const transcriptPath = path.join(
      brainDir,
      conversationId,
      ".system_generated",
      "logs",
      "transcript.jsonl"
    );
    writeJson(path.join(dataDir, "config.json"), sentinelConfig(workspaceOverrides));
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-medium",
        input_tokens: 353894,
        cache_read_tokens: 0,
        output_tokens: 0
      }) + "\n",
      "utf8"
    );

    const storeUrl = pathToFileURL(path.resolve("lib/store.mjs")).href;
    const preUrl = pathToFileURL(path.resolve("hooks/pre-invocation.mjs")).href;
    const stopUrl = pathToFileURL(path.resolve("hooks/stop.mjs")).href;
    const script = `
      import path from "node:path";
      import { PresetStore } from ${JSON.stringify(storeUrl)};
      import { handlePreInvocation } from ${JSON.stringify(preUrl)};
      import { handleStopHook } from ${JSON.stringify(stopUrl)};
      const home = process.env.USERPROFILE;
      const dataDir = path.join(home, ".gemini", "agent-presets");
      const brainDir = path.join(home, ".gemini", "antigravity", "brain");
      const conversationId = ${JSON.stringify(conversationId)};
      const store = new PresetStore();
      // Keep the real PresetStore transcript inspection, but never contact a real LS daemon.
      store.inspectLatestSessionLive = (cid, options) => store.inspectLatestSession(cid, options);
      const pre = await handlePreInvocation(
        { conversationId, cwd: ${JSON.stringify(workspacePath)}, model: "gemini-4-neon-medium" },
        { dataDir, brainDir, store, skipQuotaTracking: true }
      );
      const dispatched = [];
      const stop = await handleStopHook(
        { conversationId },
        {
          dataDir,
          brainDir,
          store,
          now: 1800000000000,
          skipQuotaTracking: true,
          dispatch: async (command) => {
            dispatched.push(command);
            return { ok: true, port: 12345 };
          }
        }
      );
      process.stdout.write(JSON.stringify({ pre, stop, dispatched }));
    `;
    const output = JSON.parse(runIsolatedNode(script, homeDir));
    const signal = JSON.parse(
      fs.readFileSync(path.join(dataDir, "sentinel-signal.json"), "utf8")
    );
    return { ...output, signal, dataDir };
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
}

function preText(result) {
  const steps = Array.isArray(result.pre?.injectSteps) ? result.pre.injectSteps : [];
  return steps.map((s) => s?.systemMessage?.systemMessage || "").join("\n");
}

test("normalizeWorkspacePath decodes file:// Windows paths and removes trailing separators", { skip: !IS_WIN }, () => {
  const normalized = normalizeWorkspacePath(
    "file:///d%3A/Gemini%20Work/QQ%E8%81%8A%E5%A4%A9/"
  );
  assert.equal(normalized.displayPath, path.resolve("D:\\Gemini Work\\QQ聊天"));
  assert.equal(normalized.key, normalized.displayPath.toLowerCase());
  assert.equal(normalizedWorkspacePathRootEndsCleanly(), true);
});

function normalizedWorkspacePathRootEndsCleanly() {
  const value = normalizeWorkspacePath("file:///d%3A/Gemini%20Work/QQ%E8%81%8A%E5%A4%A9/");
  return !/[\\/]$/.test(value.displayPath);
}

test("matchWorkspaceOverride respects path separators instead of raw string prefixes", () => {
  const overrides = { [QQ_DIR]: { enabled: true, criticalPercent: 40 } };
  assert.equal(matchWorkspaceOverride(overrides, [QQ_DIR])?.rule.criticalPercent, 40);
  assert.equal(matchWorkspaceOverride(overrides, [path.join(WORKSPACE_ROOT, "QQ聊天")])?.rule.criticalPercent, 40);
  assert.equal(matchWorkspaceOverride(overrides, [`${QQ_DIR}聊天`]), null);
  assert.equal(matchWorkspaceOverride(overrides, [`${QQ_DIR}-other`]), null);
});

test("matchWorkspaceOverride chooses the longest matching workspace prefix", () => {
  const childDir = path.join(QQ_DIR, "sub");
  const overrides = {
    [WORKSPACE_ROOT]: { enabled: true, label: "parent", criticalPercent: 70 },
    [QQ_DIR]: { enabled: true, label: "child", criticalPercent: 40 }
  };
  const matched = matchWorkspaceOverride(overrides, [childDir]);
  assert.equal(matched?.rule.label, "child");
  assert.equal(matched?.rule.criticalPercent, 40);
  assert.equal(normalizeWorkspaceKey(matched?.workspacePath), normalizeWorkspaceKey(QQ_DIR));
});

test("disabled workspace rules are skipped and fall back to parent or global config", () => {
  const childDir = path.join(QQ_DIR, "sub");
  const parentRule = { enabled: true, autoCompactEnabled: true, criticalPercent: 70, warnPercent: 60 };
  const disabledChild = { enabled: false, autoCompactEnabled: true, criticalPercent: 40, warnPercent: 25 };
  const withParent = {
    [WORKSPACE_ROOT]: parentRule,
    [QQ_DIR]: disabledChild
  };
  assert.equal(matchWorkspaceOverride(withParent, [childDir])?.rule, parentRule);
  assert.equal(
    resolveEffectiveSentinel(
      {
        criticalPercent: 72,
        warnPercent: 55,
        workspaceOverrides: withParent
      },
      [childDir]
    ).criticalPercent,
    70
  );
  assert.equal(matchWorkspaceOverride({ [QQ_DIR]: disabledChild }, [childDir]), null);
  assert.equal(
    resolveEffectiveSentinel(
      { criticalPercent: 72, warnPercent: 55, workspaceOverrides: { [QQ_DIR]: disabledChild } },
      [childDir]
    ).criticalPercent,
    72
  );
});

test("resolveEffectiveSentinel prevents warn/critical inversion after a partial override", () => {
  const effective = resolveEffectiveSentinel(
    {
      warnPercent: 55,
      criticalPercent: 72,
      workspaceOverrides: { [QQ_DIR]: { enabled: true, autoCompactEnabled: true, criticalPercent: 40 } }
    },
    [QQ_DIR]
  );
  assert.equal(effective.criticalPercent, 40);
  assert.equal(effective.warnPercent, 35);
  assert.ok(effective.warnPercent <= effective.criticalPercent - 5);
  assert.equal(effective.hasWorkspaceOverride, true);
  assert.equal(normalizeWorkspaceKey(effective.matchedWorkspace), normalizeWorkspaceKey(QQ_DIR));
});

test("resolveEffectiveSentinel keeps reminder and auto-compact switches independent and inherits omitted fields", () => {
  const effective = resolveEffectiveSentinel(
    {
      remindersEnabled: true,
      autoCompactEnabled: false,
      autoExtractToLanxi: true,
      autoRehydrateAfterCompact: false,
      warnPercent: 55,
      criticalPercent: 72,
      workspaceOverrides: {
        [QQ_DIR]: {
          enabled: true,
          remindersEnabled: false,
          autoCompactEnabled: true,
          criticalPercent: 40,
          warnPercent: 25
        }
      }
    },
    [QQ_DIR]
  );
  assert.equal(effective.remindersEnabled, false);
  assert.equal(effective.autoCompactEnabled, true);
  assert.equal(effective.autoExtractToLanxi, true);
  assert.equal(effective.autoRehydrateAfterCompact, false);
});

test("PreInvocation + Stop: QQ workspace silently compacts early and Stop restores workspace from the signal slot", async () => {
  const result = await runHookScenario({
    workspacePath: QQ_DIR,
    workspaceOverrides: {
      [QQ_DIR]: {
        enabled: true,
        criticalPercent: 40,
        warnPercent: 25,
        autoCompactEnabled: true,
        remindersEnabled: false
      }
    }
  });
  assert.equal(preText(result).includes("[上下文监测 · 红线预警]"), false);
  assert.equal(preText(result).includes("[上下文监测 · 预警]"), false);
  assert.equal(result.signal.needCompact, true);
  assert.ok(result.signal.workspacePaths.includes(normalizeWorkspacePath(QQ_DIR).displayPath));
  assert.equal(result.stop.action, "compacted_dispatch");
  assert.equal(result.dispatched.length, 1);
  assert.equal(result.dispatched[0].commandName, "compact");
});

test("PreInvocation + Stop: an unconfigured workspace keeps global thresholds and does not compact at 45%", async () => {
  const otherDir = path.join(WORKSPACE_ROOT, "其他项目");
  const result = await runHookScenario({
    workspacePath: otherDir,
    workspaceOverrides: {
      [QQ_DIR]: {
        enabled: true,
        criticalPercent: 40,
        warnPercent: 25,
        autoCompactEnabled: true,
        remindersEnabled: false
      }
    }
  });
  assert.equal(preText(result).includes("[上下文监测 · 红线预警]"), false);
  assert.equal(preText(result).includes("[上下文监测 · 预警]"), false);
  assert.equal(result.signal.needCompact, false);
  assert.equal(result.stop.action, "none");
  assert.deepEqual(result.dispatched, []);
});

test("PreInvocation + Stop: disabling auto-compact per workspace preserves the critical reminder", async () => {
  const reminderOnlyDir = path.join(WORKSPACE_ROOT, "仅提醒");
  const result = await runHookScenario({
    workspacePath: reminderOnlyDir,
    workspaceOverrides: {
      [reminderOnlyDir]: {
        enabled: true,
        autoCompactEnabled: false,
        remindersEnabled: true,
        warnPercent: 30,
        criticalPercent: 40
      }
    }
  });
  assert.equal(preText(result).includes("[上下文监测 · 红线预警]"), true);
  assert.equal(result.signal.needCompact, false);
  assert.equal(result.stop.action, "none");
  assert.deepEqual(result.dispatched, []);
});

test("PresetStore persists workspace overrides through a real reload in an isolated home", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "compass-workspace-store-"));
  try {
    writeJson(path.join(homeDir, ".gemini", "agent-presets", "config.json"), sentinelConfig());
    const storeUrl = pathToFileURL(path.resolve("lib/store.mjs")).href;
    const script = `
      import { PresetStore } from ${JSON.stringify(storeUrl)};
      const store = new PresetStore();
      store.upsertWorkspaceSentinelOverride(process.env.TEST_WORKSPACE, {
        enabled: true,
        criticalPercent: 40,
        remindersEnabled: false,
        autoCompactEnabled: true
      });
      const reloaded = new PresetStore().getConfig();
      process.stdout.write(JSON.stringify(reloaded.sentinel.workspaceOverrides));
    `;
    const overrides = JSON.parse(
      runIsolatedNode(script, homeDir, { TEST_WORKSPACE: QQ_DIR })
    );
    const entries = Object.entries(overrides);
    assert.equal(entries.length, 1);
    assert.equal(normalizeWorkspaceKey(entries[0][0]), normalizeWorkspaceKey(QQ_DIR));
    assert.equal(entries[0][1].criticalPercent, 40);
    assert.equal(entries[0][1].remindersEnabled, false);
    assert.equal(entries[0][1].autoCompactEnabled, true);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("discoverKnownWorkspaces deduplicates overrides, signal conversations, soul cards, and extra directories", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "compass-workspace-discovery-"));
  try {
    const otherDir = path.join(WORKSPACE_ROOT, "其他项目");
    const soulDir = path.join(WORKSPACE_ROOT, "蓝汐");
    const extraRoot = path.join(tmpDir, "workspace-root");
    const extraDir = path.join(extraRoot, "额外项目");
    fs.mkdirSync(extraDir, { recursive: true });
    fs.mkdirSync(path.join(extraRoot, ".hidden"), { recursive: true });
    fs.writeFileSync(path.join(extraRoot, "not-a-directory.txt"), "x", "utf8");
    const soulConfigPath = path.join(tmpDir, "soul-md", "config.json");
    writeJson(soulConfigPath, {
      workspaceCards: {
        [QQ_DIR]: {},
        [soulDir]: {}
      }
    });

    const results = discoverKnownWorkspaces({
      overrides: { [QQ_DIR]: { label: "QQ聊天" } },
      signal: {
        conversations: {
          "conv-1": {
            workspacePaths: [`${QQ_DIR}${path.sep}`, otherDir]
          }
        }
      },
      soulConfigPath,
      extraDirs: [extraRoot]
    });
    const byKey = new Map(results.map((item) => [normalizeWorkspaceKey(item.path), item]));
    assert.equal(byKey.size, results.length);
    assert.equal(byKey.get(normalizeWorkspaceKey(QQ_DIR))?.source, "override");
    assert.equal(byKey.get(normalizeWorkspaceKey(QQ_DIR))?.hasOverride, true);
    assert.equal(byKey.get(normalizeWorkspaceKey(otherDir))?.source, "recent");
    assert.equal(byKey.get(normalizeWorkspaceKey(otherDir))?.hasOverride, false);
    assert.equal(byKey.get(normalizeWorkspaceKey(soulDir))?.source, "soul-md");
    assert.equal(byKey.get(normalizeWorkspaceKey(extraDir))?.source, "workspace-root");
    assert.equal(byKey.has(normalizeWorkspaceKey(path.join(extraRoot, ".hidden"))), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ================= 本次审查修复回归测试 =================

function tmpDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ws-sentinel-regress-"));
}

test("P0-2 切换到全新会话时不继承旧会话 workspacePaths", () => {
  const dir = tmpDataDir();
  const wsA = path.join(dir, "wsA");
  patchSentinelSignal({ conversationId: "convA", workspacePaths: [wsA] }, dir);
  assert.deepStrictEqual(loadSentinelSignal(dir).workspacePaths, [wsA]);
  switchSentinelConversation("convB", dir);
  const sig = loadSentinelSignal(dir);
  assert.strictEqual(sig.conversationId, "convB");
  assert.deepStrictEqual(sig.workspacePaths, []);
  // 旧会话槽位保留，未被污染或丢失
  assert.deepStrictEqual(sig.conversations.convA.workspacePaths, [wsA]);
});

test("P0-2 显式切换到 workspacePaths 为空的会话时不抄入旧值", () => {
  const dir = tmpDataDir();
  patchSentinelSignal({ conversationId: "convA", workspacePaths: [path.join(dir, "wsA")] }, dir);
  patchSentinelSignal({ conversationId: "convB", workspacePaths: [] }, dir);
  const sig = loadSentinelSignal(dir);
  assert.strictEqual(sig.conversationId, "convB");
  assert.deepStrictEqual(sig.workspacePaths, []);
  patchSentinelSignal({ conversationId: "convC" }, dir);
  assert.deepStrictEqual(loadSentinelSignal(dir).workspacePaths, []);
});

test("同一会话内未传 workspacePaths 时保留原值", () => {
  const dir = tmpDataDir();
  const wsA = path.join(dir, "wsA");
  patchSentinelSignal({ conversationId: "convA", workspacePaths: [wsA] }, dir);
  patchSentinelSignal({ conversationId: "convA", lastPercent: 42 }, dir);
  assert.deepStrictEqual(loadSentinelSignal(dir).workspacePaths, [wsA]);
});

test("P1-4 upsert 拒绝相对路径与文件系统根目录", () => {
  const store = new PresetStore();
  assert.throws(() => store.upsertWorkspaceSentinelOverride("qq", {}), /绝对路径/);
  assert.throws(() => store.upsertWorkspaceSentinelOverride(path.parse(process.cwd()).root, {}), /根目录/);
});

test("P1-4 规范化带引号与 file:/// 的工作区路径", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-sentinel-path-"));
  const a = normalizeWorkspacePath(`  "${dir}"  `);
  const b = normalizeWorkspacePath(`file:///${dir.replace(/\\/g, "/")}`);
  assert.strictEqual(a.displayPath, dir.replace(/[\\/]+$/, "") || a.displayPath);
  assert.strictEqual(a.key, normalizeWorkspacePath(dir).key);
  assert.strictEqual(b.key, normalizeWorkspacePath(dir).key);
});

test("P1-8 危险原型键被跳过", () => {
  const evil = JSON.parse('{"__proto__":{"enabled":false,"label":"x"},"constructor":{"label":"y"},"prototype":{"label":"z"}}');
  const out = normalizeWorkspaceOverrides(evil);
  assert.deepStrictEqual(Object.keys(out), []);
  assert.strictEqual({}.enabled, undefined);
});

// ================= 单会话子规则回归测试 =================

test("resolveEffectiveSentinel 遵循 单会话子规则 > 工作区规则 > 全局设置", () => {
  const base = {
    enabled: true,
    remindersEnabled: true,
    autoCompactEnabled: false,
    warnPercent: 55,
    criticalPercent: 70,
    workspaceOverrides: {
      [QQ_DIR]: {
        label: "QQ聊天",
        enabled: true,
        remindersEnabled: true,
        autoCompactEnabled: true,
        warnPercent: 35,
        criticalPercent: 50,
        conversationOverrides: {
          "conv-silent-1": {
            label: "静音群",
            enabled: true,
            remindersEnabled: false,
            autoCompactEnabled: true,
            warnPercent: 25,
            criticalPercent: 40
          },
          "conv-disabled-2": {
            label: "停用会话",
            enabled: false,
            remindersEnabled: false
          }
        }
      }
    }
  };
  const hit = resolveEffectiveSentinel(base, [QQ_DIR], "conv-silent-1");
  assert.equal(hit.hasWorkspaceOverride, true);
  assert.equal(hit.hasConversationOverride, true);
  assert.equal(hit.matchedConversationId, "conv-silent-1");
  assert.equal(hit.matchedConversationLabel, "静音群");
  assert.equal(hit.remindersEnabled, false);
  assert.equal(hit.autoCompactEnabled, true);
  assert.equal(hit.criticalPercent, 40);

  // 停用的会话子规则应回退到父工作区规则
  const fallback = resolveEffectiveSentinel(base, [QQ_DIR], "conv-disabled-2");
  assert.equal(fallback.hasWorkspaceOverride, true);
  assert.equal(fallback.hasConversationOverride, false);
  assert.equal(fallback.remindersEnabled, true);
  assert.equal(fallback.criticalPercent, 50);
});

test("自动压缩选继承全局或关闭时，子级残留 criticalPercent 不覆盖上级红线", () => {
  const base = {
    enabled: true,
    remindersEnabled: true,
    autoCompactEnabled: true,
    warnPercent: 55,
    criticalPercent: 75,
    workspaceOverrides: {
      [QQ_DIR]: {
        label: "QQ聊天",
        enabled: true,
        autoCompactEnabled: null,
        remindersEnabled: false,
        criticalPercent: 40,
        conversationOverrides: {
          "conv-inherit": {
            label: "继承会话",
            enabled: true,
            autoCompactEnabled: null,
            criticalPercent: 30
          }
        }
      }
    }
  };
  const wsEff = resolveEffectiveSentinel(base, [QQ_DIR]);
  assert.equal(wsEff.autoCompactEnabled, true);
  assert.equal(wsEff.criticalPercent, 75);
  const convEff = resolveEffectiveSentinel(base, [QQ_DIR], "conv-inherit");
  assert.equal(convEff.autoCompactEnabled, true);
  assert.equal(convEff.criticalPercent, 75);
});

test("resolveEffectiveSentinel 在未传 workspacePaths 时可按 conversationId 反查命中父工作区与会话子规则", () => {
  const base = {
    enabled: true,
    remindersEnabled: true,
    autoCompactEnabled: false,
    warnPercent: 55,
    criticalPercent: 70,
    workspaceOverrides: {
      [QQ_DIR]: {
        label: "QQ聊天",
        enabled: true,
        autoCompactEnabled: true,
        criticalPercent: 45,
        conversationOverrides: {
          "conv-reverse-9": {
            label: "单独静音",
            enabled: true,
            remindersEnabled: false
          }
        }
      }
    }
  };
  const hit = resolveEffectiveSentinel(base, [], "conv-reverse-9");
  assert.equal(hit.hasWorkspaceOverride, true);
  assert.equal(hit.hasConversationOverride, true);
  assert.equal(hit.matchedConversationId, "conv-reverse-9");
  assert.equal(hit.autoCompactEnabled, true);
  assert.equal(hit.remindersEnabled, false);
  assert.equal(hit.criticalPercent, 45);
});

test("PresetStore 会话子规则持久化、编辑父工作区不丢失子规则、删除与非法 ID 拦截", () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-conv-store-"));
  const storeUrl = pathToFileURL(path.resolve("lib/store.mjs")).href;
  const script = `
    import assert from "node:assert/strict";
    import { PresetStore } from ${JSON.stringify(storeUrl)};
    const store = new PresetStore();
    const ws = process.env.TEST_WORKSPACE;
    store.upsertWorkspaceSentinelOverride(ws, { label: "工作区A", remindersEnabled: true, criticalPercent: 60 });
    store.upsertConversationSentinelOverride(ws, "conv-sub-1", { label: "重点会话", remindersEnabled: false, criticalPercent: 40 });
    // 编辑父工作区规则（不传 conversationOverrides）不能清空子规则
    store.upsertWorkspaceSentinelOverride(ws, { label: "工作区A改名", criticalPercent: 55 });
    const store2 = new PresetStore();
    const ov = store2.getConfig().sentinel.workspaceOverrides;
    const key = Object.keys(ov)[0];
    assert.equal(ov[key].label, "工作区A改名");
    assert.equal(ov[key].conversationOverrides["conv-sub-1"].remindersEnabled, false);
    assert.equal(ov[key].conversationOverrides["conv-sub-1"].criticalPercent, 40);
    // 非法会话 ID 应拒绝
    assert.throws(() => store2.upsertConversationSentinelOverride(ws, "../evil", { remindersEnabled: false }));
    // 删除会话子规则
    store2.deleteConversationSentinelOverride(ws, "conv-sub-1");
    const after = store2.getConfig().sentinel.workspaceOverrides[key].conversationOverrides;
    assert.equal(after["conv-sub-1"], undefined);
  `;
  try {
    runIsolatedNode(script, homeDir, { TEST_WORKSPACE: QQ_DIR });
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
