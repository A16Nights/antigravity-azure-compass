#!/usr/bin/env node
// agent-presets · Stop Hook（上下文监测执行端）
// 职责：
//  1) 结算上一轮 /compact：pendingAt 满 SETTLE_MS 后校验 transcript 是否出现新 CHECKPOINT，成功清理状态，失败累加熔断计数
//  2) 增量沉淀：需要压缩时把新增对话提炼写入蓝汐（runCompactPipeline）
//  3) 自动派发 /compact：严格满足 needCompact && 无 pending && 未熔断 && 冷却已过 时才派发，防止重复触发
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { evaluateAutoResume, extractPreCompactContext } from "../lib/auto-resume.mjs";
import {
  PresetStore,
  BRAIN_DIR,
  loadConversationSignal,
  loadSentinelSignal,
  patchSentinelSignal,
  switchSentinelConversation,
  resolveSafeTranscriptPath
} from "../lib/store.mjs";
import { runCompactPipeline } from "../lib/compactor.mjs";
import { dispatchSlashCommand, dispatchUserMessage } from "../lib/ls-client.mjs";
import { recordTurnEnd } from "../lib/quota-telemetry.mjs";
import { extractWorkspacePaths, resolveEffectiveSentinel } from "../lib/workspace-sentinel.mjs";

export const SETTLE_MS = 90000;

export async function spawnResumeWatcher(watchParams) {
  try {
    const watcherScriptPath = fileURLToPath(new URL("../lib/compact-resume-watcher.mjs", import.meta.url));
    const child = spawn(process.execPath, [watcherScriptPath], {
      detached: true, stdio: "ignore", windowsHide: true,
      env: { ...process.env, AZURE_COMPASS_WATCH_PAYLOAD: JSON.stringify(watchParams) }
    });
    await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("spawn", resolve);
    });
    child.unref();
    return { ok: true, pid: child.pid };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

function resolveTranscriptPath(conversationId, options = {}) {
  return resolveSafeTranscriptPath(conversationId, options.brainDir || BRAIN_DIR);
}

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (data += chunk));
    process.stdin.on("end", () => resolve(data.trim()));
    process.stdin.on("error", () => resolve(""));
  });
}

/**
 * Stop Hook 主逻辑（导出以便单测）
 * payload: { conversationId, continuationActive, terminationReason }
 * options: { dataDir, store, settleMs, now, transcriptPath, dispatch, runPipeline, daemonDir }
 */
export const STOP_HOOK_BUDGET_MS = 21000;

export async function handleStopHook(payload = {}, options = {}) {
  const hookStartedAt = Date.now();
  const budgetMs = Number.isFinite(options.budgetMs) ? Number(options.budgetMs) : STOP_HOOK_BUDGET_MS;
  const remainingBudgetMs = () => Math.max(0, budgetMs - (Date.now() - hookStartedAt));
  const store = options.store || new PresetStore();
  const dataDir = options.dataDir;
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
  const settleMs = Number.isFinite(options.settleMs) ? Number(options.settleMs) : SETTLE_MS;

  // 用户主动中止 / 会话仍在继续时不触发自动压缩；但单轮结束（含中途取消）均结算本轮 5H / 周额度差分
  if (payload.continuationActive) return { skipped: "continuation_active" };

  const cfg = store.getConfig();
  const conversationId = String(payload.conversationId || payload.conversation_id || "").trim();
  const activeConvId = conversationId || loadSentinelSignal(dataDir).conversationId || "";
  const transcriptPath = options.transcriptPath || resolveTranscriptPath(activeConvId, options);

  // ---------- 0) 结算本轮 5H / 周额度差分（独立于上下文监测开关，fail-open） ----------
  if (conversationId && options.skipQuotaTracking !== true) {
    try {
      const activePreset = store.getActivePreset();
      await recordTurnEnd({
        conversationId,
        transcriptPath,
        presetId: activePreset?.id || "",
        presetName: activePreset?.name || "",
        dataDir,
        daemonDir: options.daemonDir,
        brainDir: options.brainDir,
        timeoutMs: 1200,
        nowMs: now
      });
    } catch {
      // 额度结算异常绝不阻塞后续压缩逻辑
    }
  }

  if (String(payload.terminationReason || "") === "USER_CANCELED") return { skipped: "user_canceled" };

  const payloadWs = extractWorkspacePaths(payload);
  let signal = conversationId ? switchSentinelConversation(conversationId, dataDir) : loadConversationSignal(activeConvId, dataDir);

  // 合并工作区路径（优先 payload，回退信号槽位已记录值），并解析工作区级生效配置
  const effectiveWsPaths = payloadWs.length ? payloadWs : (Array.isArray(signal.workspacePaths) ? signal.workspacePaths.filter(Boolean) : []);
  const sentinelCfg = resolveEffectiveSentinel(cfg.sentinel || {}, effectiveWsPaths, activeConvId);
  if (!sentinelCfg.enabled) return { skipped: "sentinel_disabled" };
  
  // 补写 payloadWs：payload 带工作区而当前槽位为空时顺手记录，保证后续轮次可命中工作区策略
  if (payloadWs.length > 0 && !(Array.isArray(signal.workspacePaths) && signal.workspacePaths.length) && activeConvId) {
    try {
      signal = patchSentinelSignal({ conversationId: activeConvId, workspacePaths: payloadWs }, dataDir);
    } catch {}
  }

  const maxRetries = Math.max(1, Number(sentinelCfg.maxRetries) || 3);
  const cooldownMs = Math.max(10000, Number(sentinelCfg.cooldownMs) || 300000);
  const commandName = String(sentinelCfg.commandName || "compact").replace(/^\/+/, "") || "compact";
  const result = { action: "none" };

  // ---------- 1) 结算上一轮 pending ----------
  if (signal.pendingAt) {
    const elapsed = now - Number(signal.pendingAt);
    const compacted = store.hasCheckpointAfterLine(transcriptPath, signal.pendingLineCount || 0);
    if (!compacted && elapsed < settleMs) {
      return { skipped: "settling", pendingAt: signal.pendingAt, elapsed };
    }
    if (compacted) {
      signal = patchSentinelSignal(
        {
          conversationId: activeConvId,
          needCompact: false,
          pendingAt: 0,
          pendingLineCount: 0,
          failCount: 0,
          lastError: "",
          lastPercent: 0,
          lastTokens: 0,
          warnedLevel: "none",
          lastCheckpointMarker: extractPreCompactContext(transcriptPath).checkpointMarker || signal.lastCheckpointMarker,
          compactedAt: new Date(now).toISOString()
        },
        dataDir
      );
      result.action = "compacted";
    } else {
      const failCount = Math.max(0, Number(signal.failCount) || 0) + 1;
      signal = patchSentinelSignal(
        {
          conversationId: activeConvId,
          pendingAt: 0,
          pendingLineCount: 0,
          failCount,
          lastError: "checkpoint_not_found"
        },
        dataDir
      );
      result.action = "settle_failed";
      result.failCount = failCount;
    }
  }

  const levelCritical = Number(signal.lastPercent) >= Number(sentinelCfg.criticalPercent ?? 72);
  const needCompact = Boolean(signal.needCompact) || levelCritical;

  // ---------- 2) 增量沉淀入蓝汐 ----------
  if (needCompact && sentinelCfg.autoExtractToLanxi !== false) {
    try {
      const pipeline = options.runPipeline || runCompactPipeline;
      const extractBudget = Math.min(8000, Math.max(2000, remainingBudgetMs() - 6000));
      const extracted = await pipeline(
        {
          conversationId: activeConvId,
          transcriptPath,
          lastExtractedLine: Number(signal.lastExtractedLine) || 0
        },
        { dataDir, store, llmTimeoutMs: extractBudget }
      );
      if (extracted && extracted.ok && extracted.lastExtractedAt) {
        signal = patchSentinelSignal(
          {
            conversationId: activeConvId,
            lastExtractedLine: extracted.lastExtractedLine || 0,
            lastExtractedAt: extracted.lastExtractedAt,
            lastExtractedBullets: Array.isArray(extracted.bullets) ? extracted.bullets.slice(0, 5) : []
          },
          dataDir
        );
      }
      result.extract = extracted
        ? { ok: extracted.ok, skipped: extracted.skipped || "", source: extracted.summarySource || "" }
        : { ok: false };
    } catch (err) {
      result.extract = { ok: false, error: String(err?.message || err) };
    }
  }

  // 沉淀期间同一会话可能已完成压缩或进入结算期。
  if (activeConvId) signal = loadConversationSignal(activeConvId, dataDir);
  // ---------- 3) 自动派发 /compact ----------
  const failCount = Math.max(0, Number(signal.failCount) || 0);
  const breakerOpen = failCount >= maxRetries;
  const lastAttemptMs = Number(signal.lastAttemptAt) || 0;
  const cooldownPassed = !lastAttemptMs || now - lastAttemptMs >= cooldownMs;

  if (
    sentinelCfg.autoCompactEnabled &&
    needCompact &&
    (signal.needCompact || Number(signal.lastPercent) >= Number(sentinelCfg.criticalPercent ?? 72)) &&
    !signal.pendingAt &&
    !breakerOpen &&
    cooldownPassed &&
    activeConvId
  ) {
    const lineCount = store.getTranscriptLineCount(transcriptPath);
    signal = patchSentinelSignal(
      {
        conversationId: activeConvId,
        pendingAt: now,
        lastAttemptAt: now,
        pendingLineCount: lineCount
      },
      dataDir
    );
    const dispatch = options.dispatch || dispatchSlashCommand;
    let dispatchRes;
    try {
      dispatchRes = await dispatch({
        cascadeId: activeConvId,
        commandName,
        daemonDir: options.daemonDir,
        preferredPort: Number(signal.dispatchPort) || 0,
        timeoutMs: Math.max(3000, Math.min(10000, remainingBudgetMs()))
      });
    } catch (err) {
      dispatchRes = { ok: false, error: String(err?.message || err) };
    }
    if (dispatchRes && dispatchRes.ok) {
      signal = patchSentinelSignal(
        { conversationId: activeConvId, dispatchPort: Number(dispatchRes.port) || Number(signal.dispatchPort) || 0, lastError: "" },
        dataDir
      );
      result.action = "compacted_dispatch";
      result.port = dispatchRes.port;
      if (sentinelCfg.autoResumeAfterCompact !== false) {
        if (Number(signal.autoResumeStreak || 0) >= sentinelCfg.autoResumeMaxStreak) {
          patchSentinelSignal({ conversationId: activeConvId, lastResumeAction: "skipped", lastResumeReason: "max_streak_reached" }, dataDir);
        } else {
          const spawner = options.spawnWatcher || spawnResumeWatcher;
          try {
            result.resumeWatcher = await spawner({
              conversationId: activeConvId, transcriptPath, pendingLineCount: lineCount,
              dataDir, daemonDir: options.daemonDir, preferredPort: signal.dispatchPort
            });
          } catch (err) {
            result.resumeWatcher = { ok: false, error: String(err?.message || err) };
          }
        }
      }
    } else {
      const nextFail = failCount + 1;
      signal = patchSentinelSignal(
        {
          conversationId: activeConvId,
          pendingAt: 0,
          pendingLineCount: 0,
          failCount: nextFail,
          lastError: String(dispatchRes?.error || "dispatch_failed").slice(0, 200)
        },
        dataDir
      );
      result.action = "dispatch_failed";
      result.failCount = nextFail;
      result.error = dispatchRes?.error || "dispatch_failed";
    }
  } else if (signal.needCompact && breakerOpen) {
    result.breakerOpen = true;
    result.failCount = failCount;
  }

  // 4) 本轮未派发且没有待结算命令时，才接管新鲜的原生压缩。
  if (result.action === "none" && activeConvId && !signal.pendingAt &&
      sentinelCfg.autoResumeAfterCompact !== false && remainingBudgetMs() > 3000) {
    const prompt = sentinelCfg.autoResumePrompt || "继续";
    const readContext = () => extractPreCompactContext(transcriptPath, { autoResumePrompt: prompt });
    const ctx = readContext();
    const marker = ctx.checkpointMarker;
    if (!ctx.checkpointFound || ctx.hasActivityAfterCheckpoint || ctx.precededBySlashCompact ||
        !marker || marker === signal.resumedCheckpointMarker || ctx.checkpointAgeMs === null ||
        ctx.checkpointAgeMs < -5000 || ctx.checkpointAgeMs > 90000 || remainingBudgetMs() <= 3000) return result;

    const maxStreak = sentinelCfg.autoResumeMaxStreak;
    const evaluate = options.evaluateAutoResume || evaluateAutoResume;
    const decision = await evaluate(ctx, {
      maxStreak, autoResumeStreak: signal.autoResumeStreak, resumedCheckpointMarker: signal.resumedCheckpointMarker,
      llmTimeoutMs: Math.min(12000, remainingBudgetMs() - 3000)
    });
    // 裁判期间用户可能已发言，或另一个进程已接管该检查点。
    const latest = readContext();
    signal = loadConversationSignal(activeConvId, dataDir);
    if (latest.checkpointMarker !== marker || latest.hasActivityAfterCheckpoint || latest.precededBySlashCompact ||
        signal.pendingAt || signal.resumedCheckpointMarker === marker) return result;
    const streak = Number(signal.autoResumeStreak || 0);
    const record = {
      conversationId: activeConvId, resumedCheckpointMarker: marker,
      lastResumeAt: new Date(now).toISOString(), lastResumeReason: decision.reason
    };
    if (!decision.shouldResume || streak >= maxStreak) {
      if (streak >= maxStreak) record.lastResumeReason = "max_streak_reached";
      patchSentinelSignal({ ...record, lastResumeAction: "skipped" }, dataDir);
      return result;
    }
    patchSentinelSignal({
      ...record, autoResumeStreak: streak + 1, pendingResumeHint: decision.nextHint || "",
      lastAutoResumePrompt: prompt, lastResumeAction: "resumed", lastResumeError: ""
    }, dataDir);
    if (loadConversationSignal(activeConvId, dataDir).resumedCheckpointMarker !== marker) return result;
    const send = options.dispatchMessage || dispatchUserMessage;
    let sent;
    try {
      sent = await send({
        cascadeId: activeConvId, text: prompt, daemonDir: options.daemonDir,
        preferredPort: Number(signal.dispatchPort) || 0, timeoutMs: Math.max(1, Math.min(8000, remainingBudgetMs()))
      });
    } catch (err) {
      sent = { ok: false, error: String(err?.message || err) };
    }
    result.action = sent?.ok ? "resumed" : "resume_failed";
    if (!sent?.ok) {
      const current = loadConversationSignal(activeConvId, dataDir);
      if (current.resumedCheckpointMarker === marker && current.autoResumeStreak === streak + 1) {
        patchSentinelSignal({
          conversationId: activeConvId, autoResumeStreak: streak, pendingResumeHint: "",
          lastResumeAction: "failed", lastResumeError: String(sent?.error || "dispatch_failed").slice(0, 200)
        }, dataDir);
      }
    }
  }
  return result;
}

async function main() {
  const raw = await readStdin();
  let payload = {};
  if (raw) {
    try {
      payload = JSON.parse(raw);
    } catch {
      // ignore
    }
  }
  try {
    await handleStopHook(payload);
  } catch {
    // 任何异常都不阻塞宿主，静默输出空对象
  }
  process.stdout.write("{}\n");
}

const isDirectRun = (() => {
  try {
    if (!process.argv[1]) return false;
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  main().catch(() => {
    process.stdout.write("{}\n");
  });
}
