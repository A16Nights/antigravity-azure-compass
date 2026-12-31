#!/usr/bin/env node
// agent-presets · PreInvocation Hook
// 1) 每轮前置强化：同一用户轮次只注入一次预设锚点（回合级去重，修宿主不传 invocationNum 时反复注入的坑）
// 2) 上下文监测预警：仅在首次达到 warn/critical 或等级升级时注入提示，避免每步刷屏
// 3) 红线自动压缩：达到 critical 且开启 autoCompactEnabled 时写信号，交给 Stop hook 真正派发 /compact
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

function hasConflictingSoulWorkspaceOverride(input, presetSoulCard) {
  if (!presetSoulCard) return false;
  try {
    const home = process.env.USERPROFILE || os.homedir();
    const cfgPath = path.join(home, ".gemini", "soul-md", "config.json");
    if (!fs.existsSync(cfgPath)) return false;
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const bindings = cfg?.workspaceCards;
    if (!bindings || typeof bindings !== "object") return false;
    const norm = (p) => {
      let s = String(p || "").trim().replace(/^["']+|["']+$/g, "");
      if (!s) return "";
      let r = path.resolve(s);
      if (process.platform === "win32") r = r.toLowerCase();
      return r.length > 3 ? r.replace(/[\\/]+$/, "") : r;
    };
    const cands = [
      ...(Array.isArray(input.workspacePaths) ? input.workspacePaths : []),
      input.cwd,
      input.workspace,
      input.workspacePath
    ].map(norm).filter(Boolean);
    if (!cands.length) return false;
    const sep = process.platform === "win32" ? "\\" : "/";
    for (const [k, boundCard] of Object.entries(bindings)) {
      if (!boundCard || boundCard === presetSoulCard) continue;
      const bk = norm(k);
      if (!bk) continue;
      const prefix = bk.endsWith(sep) ? bk : bk + sep;
      if (cands.some((c) => c === bk || c.startsWith(prefix))) return true;
    }
  } catch {}
  return false;
}
import {
  PresetStore,
  loadConversationSignal,
  loadSentinelSignal,
  patchSentinelSignal,
  switchSentinelConversation
} from "../lib/store.mjs";
import { evaluateAgentsHotSync } from "../lib/agents-sync.mjs";
import { isExternalModel } from "../lib/external-model-guard.mjs";
import { formatMb, summarizeMediaCounts } from "../lib/media-guard.mjs";
import { buildPostCompactRehydration } from "../lib/transcript-telemetry.mjs";
import { recordTurnStart } from "../lib/quota-telemetry.mjs";
import {
  evaluateSteppedAnchor,
  formatWarmupBlock,
  getSessionPin
} from "../lib/session-pinning.mjs";
import { extractWorkspacePaths, resolveEffectiveSentinel } from "../lib/workspace-sentinel.mjs";

const LEVEL_RANK = { none: 0, ok: 0, warn: 1, critical: 2 };

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (data += chunk));
    process.stdin.on("end", () => resolve(data.trim()));
    process.stdin.on("error", () => resolve(""));
  });
}

function normalizeTurnKey(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean" || typeof value === "object") return null;
  const text = String(value).trim();
  if (!text) return null;
  const num = Number(text);
  return Number.isFinite(num) ? num : text;
}

/**
 * 纯函数：判断本轮是否需要注入监测预警文本。
 * 规则：首次达到 warn/critical 注入；等级升级（none->warn / warn->critical）注入；其余跳过。
 */
export function shouldEmitSentinelWarning(signal, { conversationId, userTurnKey, level }) {
  const rank = LEVEL_RANK[level] ?? 0;
  if (rank <= 0) return { emit: false, reason: "below_warn" };
  const sig = signal && typeof signal === "object" ? signal : {};
  const sameConversation = String(sig.conversationId || "") === String(conversationId || "");
  if (!sameConversation) return { emit: true, reason: "new_conversation" };
  const lastLevel = LEVEL_RANK[sig.warnedLevel] ?? 0;
  if (rank > lastLevel) {
    return { emit: true, reason: lastLevel === 0 ? "first_reach" : "level_upgraded" };
  }
  const sameTurn = normalizeTurnKey(sig.warnedTurnKey ?? null) === userTurnKey && userTurnKey !== null;
  if (!sameTurn) return { emit: true, reason: "new_turn" };
  return { emit: false, reason: "same_turn_already_warned" };
}

export async function handlePreInvocation(input = {}, options = {}) {
  const store = options.store || new PresetStore();
  const dataDir = options.dataDir;
  const cfg = store.getConfig();
  const parts = [];

  const conversationId = String(input.conversationId || input.conversation_id || "").trim();
  const readConvSignal = () => conversationId ? loadConversationSignal(conversationId, dataDir) : loadSentinelSignal(dataDir);
  const userTurnKey = normalizeTurnKey(input.initialNumSteps ?? input.initial_num_steps ?? null);
  const invocationNum = normalizeTurnKey(input.invocationNum ?? input.invocation_num ?? null);
  const workspacePaths = extractWorkspacePaths(input);
  const effSentinel = resolveEffectiveSentinel(cfg.sentinel || {}, workspacePaths, conversationId);

  // ---------- -1) 回合前 5H / 周额度快照（同轮多步严格去重，<=650ms fail-open） ----------
  if (conversationId && options.skipQuotaTracking !== true) {
    try {
      const activePreset = store.getActivePreset();
      await recordTurnStart({
        conversationId,
        userTurnKey,
        transcriptPath: String(input.transcriptPath || input.transcript_path || "").trim(),
        presetId: activePreset?.id || "",
        presetName: activePreset?.name || "",
        dataDir,
        daemonDir: options.daemonDir,
        brainDir: options.brainDir,
        timeoutMs: 650
      });
    } catch {
      // 额度快照异常绝不阻塞对话
    }
  }

  // ---------- 0) 全局 AGENTS.md 热更新（若开启会话快照锁定且未允许老窗热推，则跳过已锁定老会话以保前缀缓存） ----------
  const sessionPinningEnabled = cfg.sessionPinningEnabled !== false;
  const hasExistingPin = Boolean(conversationId && getSessionPin(conversationId, { dataDir }));
  const allowAgentsHotSync = !sessionPinningEnabled || Boolean(cfg.agentsHotSyncInPinnedSession) || !hasExistingPin;
  if (conversationId && allowAgentsHotSync) {
    const agentsSync = evaluateAgentsHotSync(conversationId, {
      agentsPath: options.agentsPath,
      dataDir,
      brainDir: options.brainDir
    });
    if (agentsSync.shouldPush && agentsSync.message) {
      parts.push(agentsSync.message);
    }
  }

  // ---------- 0.5) 先切好上下文监测槽位并探查 /compact 状态（避免切换窗口抹除旧槽位，且把常规/压缩补锚合并为单次决策） ----------
  let status = { found: false };
  const rawPrompt = String(input.prompt || input.userPrompt || "").trim();
  let isSlashCompact = /^\/compact\b/i.test(rawPrompt);
  let freshCompactMarker = "";
  let shouldRunCompactRehydration = false;
  let curSigForRehydration = null;
  if (conversationId) {
    switchSentinelConversation(conversationId, dataDir);
    if (workspacePaths.length > 0) {
      try {
        patchSentinelSignal({ conversationId, workspacePaths }, dataDir);
      } catch {}
    }
  }
  if (effSentinel.enabled) {
    status =
      typeof store.inspectLatestSessionLive === "function"
        ? await store.inspectLatestSessionLive(conversationId, { timeoutMs: 900, workspacePaths, dataDir })
        : store.inspectLatestSession(conversationId, { workspacePaths, dataDir });

    isSlashCompact ||= Boolean(status.pendingSlashCompact);
  }
  if (!isSlashCompact && rawPrompt && conversationId) {
    const curSig = readConvSignal();
    if (Number(curSig.autoResumeStreak) > 0) {
      const age = Date.now() - Date.parse(curSig.lastResumeAt);
      const autoPrompt = rawPrompt === String(curSig.lastAutoResumePrompt || "").trim() && age >= 0 && age <= 45000;
      if (!autoPrompt) {
        patchSentinelSignal({ conversationId, autoResumeStreak: 0, pendingResumeHint: "" }, dataDir);
      }
    }
  }
  if (effSentinel.enabled) {
    if (status.found && status.compacted && status.checkpointMarker && conversationId) {
      const curSig = readConvSignal();
      if (String(curSig.lastCheckpointMarker || "") !== String(status.checkpointMarker)) {
        patchSentinelSignal({
          conversationId,
          lastCheckpointMarker: status.checkpointMarker,
          needCompact: false,
          warnedLevel: "none",
          warnedTurnKey: null,
          failCount: 0,
          lastError: "",
          lastPercent: status.percent,
          lastTokens: status.estimatedTokens,
          ...(!curSig.pendingAt ? { lastAttemptAt: 0 } : {})
        }, dataDir);
      }
    }
    if (
      !isSlashCompact &&
      status.found &&
      status.compacted &&
      status.checkpointMarker &&
      effSentinel.autoRehydrateAfterCompact !== false &&
      conversationId
    ) {
      curSigForRehydration = readConvSignal();
      const alreadyRehydrated = String(curSigForRehydration.rehydratedCheckpoint || "") === String(status.checkpointMarker);
      const isFreshAfterCompact = Number(status.plannerTurnsAfterCheckpoint || 0) === 0;
      if (!alreadyRehydrated && isFreshAfterCompact) {
        shouldRunCompactRehydration = true;
        freshCompactMarker = String(status.checkpointMarker);
      } else if (!alreadyRehydrated) {
        patchSentinelSignal(
          {
            conversationId,
            rehydratedCheckpoint: status.checkpointMarker
          },
          dataDir
        );
      }
    }
  }

  // ---------- 1) 预设锚点（外接模型生效 + 会话快照锁定 + 阶梯定锚接力 + /compact 单次合并补锚） ----------
  const externalModel = isExternalModel(input, { customModelsPath: options.customModelsPath });
  if (cfg.perTurnReinforce && externalModel) {
    const active = store.getActivePreset();
    const pinnedRec = sessionPinningEnabled && conversationId ? getSessionPin(conversationId, { dataDir }) : null;
    const candidatePreset = pinnedRec?.preset?.anchor ? pinnedRec.preset : active;
    if (candidatePreset && candidatePreset.anchor && !hasConflictingSoulWorkspaceOverride(input, candidatePreset.soulCard)) {
      const anchorDecision = evaluateSteppedAnchor(
        {
          conversationId,
          userTurnKey,
          invocationNum,
          anchorInterval: cfg.anchorInterval ?? 1,
          checkpointMarker: freshCompactMarker,
          preset: active,
          sessionPinningEnabled
        },
        { dataDir }
      );
      const eff = anchorDecision.effectivePreset || candidatePreset;
      if (!anchorDecision.skip && eff?.anchor && !hasConflictingSoulWorkspaceOverride(input, eff.soulCard)) {
        parts.push(eff.anchor);
        if (anchorDecision.includeWarmup) {
          const warmupBlock = formatWarmupBlock(eff.warmupExamples);
          if (warmupBlock) parts.push(warmupBlock);
        }
      }
    }
  }

  // ---------- 2) 上下文监测 ----------
  if (effSentinel.enabled && !isSlashCompact) {
    // ---------- 2.1) /compact 后自动无损回注（仅压缩后第一轮触发一次，不重复污染前缀） ----------
    if (shouldRunCompactRehydration && curSigForRehydration) {
      const rehydrationText = buildPostCompactRehydration(status.transcriptPath, {
        resumeHint: curSigForRehydration.pendingResumeHint || "",
        lastBullets: curSigForRehydration.lastExtractedBullets || [],
        lastExtractedAt: curSigForRehydration.lastExtractedAt || ""
      });
      if (rehydrationText) {
        parts.push(rehydrationText);
      }
      patchSentinelSignal(
        {
          conversationId,
          pendingResumeHint: "",
          rehydratedCheckpoint: status.checkpointMarker
        },
        dataDir
      );
    }

    if (status.found && (status.level === "critical" || status.level === "warn")) {
      const remindersOn = effSentinel.remindersEnabled !== false;
      if (remindersOn) {
        const signal = readConvSignal();
        const gate = shouldEmitSentinelWarning(signal, {
          conversationId,
          userTurnKey,
          level: status.level
        });

        if (gate.emit) {
          const k = Math.round(status.estimatedTokens / 1000);
          const winK = Math.round((status.contextWindowTokens || 200000) / 1000);
          const srcTag = status.tokenSource === "api" ? "实测" : "估算约";
          const cacheTag =
            typeof status.cacheHitRate === "number" ? `，缓存命中 ${status.cacheHitRate}%` : "";
          if (status.level === "critical") {
            parts.push(
              `[上下文监测 · 红线预警] 当前会话${srcTag} ${k}k / ${winK}k tokens（${status.percent}%${cacheTag}），已逼近原生自动压缩红线。请在回复末尾主动提醒用户：现在适合立刻执行 /compact 安全压缩，或将关键进度存入蓝汐后新开会话，避免触发原生黑盒压缩导致失忆。`
            );
          } else {
            parts.push(
              `[上下文监测 · 预警] 当前会话${srcTag} ${k}k / ${winK}k tokens（${status.percent}%${cacheTag}）。若本轮刚好完成一个独立阶段，请在回复末尾顺带提醒用户可以执行 /compact 做一次主动压缩。`
            );
          }
          patchSentinelSignal(
            {
              conversationId,
              warnedLevel: status.level,
              warnedTurnKey: userTurnKey,
              lastPercent: status.percent,
              lastTokens: status.estimatedTokens
            },
            dataDir
          );
        }
      } else {
        // 静默模式（remindersEnabled=false）：完全不注入预警/红线提醒文案，但仍同步刷新水位
        patchSentinelSignal(
          {
            conversationId,
            lastPercent: status.percent,
            lastTokens: status.estimatedTokens
          },
          dataDir
        );
      }

      // ---------- 3) 红线自动压缩标记（静默模式下照常生效） ----------
      if (status.level === "critical") {
        const cur = readConvSignal();
        if (
          effSentinel.autoCompactEnabled &&
          !cur.needCompact &&
          (!cur.conversationId || cur.conversationId === conversationId)
        ) {
          patchSentinelSignal(
            {
              conversationId,
              needCompact: true,
              lastPercent: status.percent,
              lastTokens: status.estimatedTokens
            },
            dataDir
          );
        }
      }
    } else if (status.found && conversationId) {
      // 水位已回落到 warn 以下（如手动 /compact 生效）且非结算期：清理待压缩标记与历史失败熔断
      const cur = readConvSignal();
      const sameConv = !cur.conversationId || cur.conversationId === conversationId;
      const warnThreshold = Number(effSentinel.warnPercent || 55);
      const needsReset =
        Boolean(cur.needCompact) ||
        Number(cur.failCount) > 0 ||
        Boolean(cur.lastError) ||
        Boolean(cur.warnedLevel && cur.warnedLevel !== "none") ||
        Number(cur.lastPercent) >= warnThreshold;
      if (sameConv && !cur.pendingAt && needsReset) {
        patchSentinelSignal(
          {
            conversationId,
            needCompact: false,
            warnedLevel: "none",
            failCount: 0,
            lastError: "",
            lastAttemptAt: 0,
            lastPercent: status.percent,
            lastTokens: status.estimatedTokens
          },
          dataDir
        );
      } else if (sameConv && cur.pendingAt && Number(cur.lastPercent) >= warnThreshold) {
        // 结算期内若实测水位已明显回落，仍同步刷新最新水位，避免 stop.mjs 结算后被残留旧 lastPercent 误判再次触发 /compact
        patchSentinelSignal(
          {
            conversationId,
            lastPercent: status.percent,
            lastTokens: status.estimatedTokens
          },
          dataDir
        );
      }
    }

    // ---------- 2.5) 媒体载荷水位监测（防大媒体每轮全量重传装死） ----------
    const mediaStatus = status.found ? status.media : null;
    if ((cfg.sentinel.mediaGuard ?? effSentinel.mediaGuard)?.enabled === true && mediaStatus && mediaStatus.found) {
      const mLevel = mediaStatus.level || "ok";
      const curSig = readConvSignal();
      if (mLevel === "critical" || mLevel === "warn") {
        if (effSentinel.remindersEnabled !== false) {
          const mediaGate = shouldEmitSentinelWarning(
            {
              conversationId: curSig.conversationId,
              warnedLevel: curSig.mediaWarnedLevel || "none",
              warnedTurnKey: curSig.mediaWarnedTurnKey ?? null
            },
            { conversationId, userTurnKey, level: mLevel }
          );
          if (mediaGate.emit) {
            const mbText = formatMb(mediaStatus.totalBytes);
            const breakdown = summarizeMediaCounts(mediaStatus.counts);
            const detail = breakdown ? `（${breakdown}）` : "";
            if (mLevel === "critical") {
              parts.push(
                `[上下文监测 · 媒体载荷红灯] 当前会话自上次 CHECKPOINT 以来已累计二进制媒体 ${mbText} MB（${mediaStatus.fileCount} 个文件${detail}），已达到防装死红线 ${mediaStatus.blockMb} MB！请在回复末尾立即提醒用户：切勿在当前老对话中途切换模型（会触发冷重传），请立刻执行 /compact 清理历史媒体或新开会话；后续读图/视频请改派独立子代理隔离。`
              );
            } else {
              parts.push(
                `[上下文监测 · 媒体载荷黄灯] 当前会话自上次 CHECKPOINT 以来已累计二进制媒体 ${mbText} MB（${mediaStatus.fileCount} 个文件${detail}），接近防装死红线 ${mediaStatus.blockMb} MB。后续看图/看视频请优先派独立子代理（invoke_subagent）只返回文字结论，并提醒用户避免带大量媒体中途切换模型。`
              );
            }
            patchSentinelSignal(
              {
                conversationId,
                mediaWarnedLevel: mLevel,
                mediaWarnedTurnKey: userTurnKey
              },
              dataDir
            );
          }
        }
      } else if (
        conversationId &&
        (!curSig.conversationId || curSig.conversationId === conversationId) &&
        curSig.mediaWarnedLevel &&
        curSig.mediaWarnedLevel !== "none"
      ) {
        patchSentinelSignal(
          {
            conversationId,
            mediaWarnedLevel: "none",
            mediaWarnedTurnKey: null
          },
          dataDir
        );
      }
    }
  }

  if (parts.length === 0) {
    return {};
  }

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: parts.join("\n\n")
        }
      }
    ]
  };
}

async function main() {
  const raw = await readStdin();
  let input = {};
  if (raw) {
    try {
      input = JSON.parse(raw);
    } catch {
      // ignore
    }
  }
  const output = await handlePreInvocation(input);
  process.stdout.write(JSON.stringify(output) + "\n");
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
