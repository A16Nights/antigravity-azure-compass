import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_MEDIA_GUARD,
  normalizeMediaGuardConfig,
  inspectSessionMedia
} from "./media-guard.mjs";
import { analyzeTranscriptTelemetry } from "./transcript-telemetry.mjs";
import { fetchLiveContextMetadata } from "./ls-client.mjs";
import { clampAnchorInterval, sanitizeWarmupExamples } from "./session-pinning.mjs";
import {
  isSafeConversationOverrideId,
  normalizeConversationOverrideRule,
  normalizeWorkspaceOverrides,
  normalizeWorkspaceOverrideRule,
  normalizeWorkspaceKey,
  normalizeWorkspacePath,
  resolveEffectiveSentinel
} from "./workspace-sentinel.mjs";

const HOME = process.env.USERPROFILE || os.homedir();
export const DATA_DIR = path.join(HOME, ".gemini", "agent-presets");
export const CONFIG_PATH = path.join(DATA_DIR, "config.json");
export const BRAIN_DIR = path.join(HOME, ".gemini", "antigravity", "brain");
export const SOUL_STORE_PATH = path.join(HOME, ".gemini", "config", "plugins", "soul-md", "lib", "store.mjs");

export const SENTINEL_SIGNAL_PATH = path.join(DATA_DIR, "sentinel-signal.json");
export const HOOK_STATE_PATH = path.join(DATA_DIR, "hook-state.json");
export const MAX_DEDUP_CONVERSATIONS = 64;

const SAFE_CID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * 严格校验 conversationId，防止路径穿越（如 ../../etc/passwd）。
 */
export function sanitizeConversationId(raw) {
  const s = String(raw || "").trim();
  if (!s || !SAFE_CID_RE.test(s)) return "";
  return s;
}

/**
 * 在 BRAIN_DIR 边界内安全解析 transcript.jsonl 路径，非法或越界返回空串。
 */
export function resolveSafeTranscriptPath(conversationId, brainDir = BRAIN_DIR) {
  const cid = sanitizeConversationId(conversationId);
  if (!cid) return "";
  const root = path.resolve(brainDir || BRAIN_DIR);
  const candidate = path.resolve(root, cid, ".system_generated", "logs", "transcript.jsonl");
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (!candidate.startsWith(prefix)) return "";
  return candidate;
}

export const DEFAULT_SENTINEL = {
  enabled: true,
  remindersEnabled: true,
  warnPercent: 55,
  criticalPercent: 72,
  contextWindowTokens: 200000,
  autoWindow: true,
  autoCompactEnabled: false,
  autoExtractToLanxi: true,
  autoRehydrateAfterCompact: true,
  autoResumeAfterCompact: true,
  autoResumePrompt: "继续",
  autoResumeMaxStreak: 3,
  maxRetries: 3,
  cooldownMs: 300000,
  commandName: "compact",
  workspaceOverrides: {},
  mediaGuard: { ...DEFAULT_MEDIA_GUARD }
};

export const BUILTIN_PRESETS = [
  {
    id: "standard",
    name: "标准模式",
    group: "builtin",
    badge: "内置",
    description: "处理代码、文件和资料，适合大多数任务。Agent 会按需使用检索、编辑和终端等工具。",
    soulCard: "",
    anchor: "[Agent 预设：标准模式]\n按需调用工具解决问题，先想清楚再动手，只改该改的内容，完成后验证结果。"
  },
  {
    id: "orchestrator",
    name: "协奏台省流模式",
    group: "builtin",
    badge: "内置",
    description: "适合批量读文件、写代码与长日志分析。强制优先派单给苍蓝协奏台（external-orchestrator）外部模型执行，主脑只做规划与验收。",
    soulCard: "",
    anchor: "[Agent 预设：协奏台省流模式 · 强约束]\n凡涉及阅读长文件/多文件、编写 >15 行代码、跑长日志或批量文本生成，必须优先调用 external-orchestrator（worker_execute / worker_generate）派单执行，主脑仅负责规划与轻量抽查验收。"
  },
  {
    id: "minimal",
    name: "极简模式",
    group: "builtin",
    badge: "内置",
    description: "最少工具调用、最短直接回复，不展开多余分析与流程，适合快速问答、测试和对比基础表现。",
    soulCard: "",
    anchor: "[Agent 预设：极简模式]\n保持极简：非必要不调工具，直接给结论或最短可执行方案，不写冗长背景说明。"
  },
  {
    id: "review",
    name: "只读审查模式",
    group: "builtin",
    badge: "内置",
    description: "专注读代码、排错定位与方案评审。强约束禁止修改或写入任何文件，防止模型手痒误改，只输出分析与建议。",
    soulCard: "",
    anchor: "[Agent 预设：只读审查模式 · 硬约束]\n严禁调用任何写入、编辑、删除文件或产生副作用的命令！仅允许只读检索与分析，给出精准的根因定位、风险点与修改建议，等待用户确认后再动手。"
  }
];

export const DEFAULT_CUSTOM_PRESETS = [
  {
    id: "engineer",
    name: "冷静工程模式",
    group: "custom",
    badge: "自定义",
    description: "纯工程严谨输出，自动联动 soul-md 切到「冷静工程助手」人设卡，适合代码评审与排错。",
    soulCard: "冷静工程助手",
    anchor: "[Agent 预设：冷静工程模式]\n保持冷静、克制、专业的工程沟通风格：直接给结论、代码、命令与验证结果，不寒暄、不卖萌。"
  }
];

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function isStalePostCompactPeak(base, candidateTokens) {
  if (!base.compacted) return false;
  const turns = Number(base.plannerTurnsAfterCheckpoint || 0);
  if (turns === 0) return true;
  if (base.tokenSource === "api" && base.estimatedTokens > 0) {
    return candidateTokens > base.estimatedTokens * 1.6 + 25000;
  }
  if (base.tokenSource !== "api" && turns <= 2) {
    return candidateTokens > Math.max((base.estimatedTokens || 0) * 3 + 40000, 80000);
  }
  return false;
}

function workspaceEntry(cfg, workspacePath) {
  // P1-4：清理后的原始输入必须是绝对路径
  let rawInput = String(workspacePath ?? "").trim().replace(/^["']+|["']+$/g, "").trim();
  if (/^file:\/\//i.test(rawInput)) {
    try {
      rawInput = decodeURIComponent(rawInput.replace(/^file:\/\//i, ""));
      if (/^\/[A-Za-z]:/.test(rawInput)) rawInput = rawInput.slice(1);
    } catch {
      rawInput = rawInput.replace(/^file:\/\//i, "");
    }
  }
  if (!rawInput) throw new Error("工作区路径不能为空");
  if (!path.isAbsolute(rawInput)) throw new Error(`请输入绝对路径：${rawInput}`);
  const { displayPath: normalizedDisplay, key } = normalizeWorkspacePath(rawInput);
  if (!key) throw new Error("工作区路径不能为空");
  if (normalizedDisplay === path.parse(normalizedDisplay).root) {
    throw new Error("不能将磁盘根目录设为工作区规则");
  }
  const overrides = normalizeWorkspaceOverrides(cfg.sentinel?.workspaceOverrides);
  const existingEntry = Object.entries(overrides).find(([k]) => normalizeWorkspaceKey(k) === key);
  const displayPath = existingEntry ? existingEntry[0] : normalizedDisplay;
  const existing = existingEntry ? existingEntry[1] : {};
  return { overrides, displayPath, existing };
}

function checkedOverrideId(conversationId) {
  const cid = sanitizeConversationId(conversationId);
  if (!isSafeConversationOverrideId(cid)) throw new Error("Invalid conversationId");
  return cid;
}

export class PresetStore {
  constructor() {
    this.ensureInitialized();
  }

  ensureInitialized() {
    ensureDir(DATA_DIR);
    if (!fs.existsSync(CONFIG_PATH)) {
      this.saveConfig({
        activeId: "standard",
        perTurnReinforce: true,
        anchorInterval: 1,
        sessionPinningEnabled: true,
        agentsHotSyncInPinnedSession: false,
        sentinel: { ...DEFAULT_SENTINEL, mediaGuard: { ...DEFAULT_MEDIA_GUARD } },
        customPresets: structuredClone(DEFAULT_CUSTOM_PRESETS)
      });
    }
  }

  getConfig() {
    try {
      const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
      return {
        activeId: raw.activeId || "standard",
        perTurnReinforce: raw.perTurnReinforce !== false,
        anchorInterval: clampAnchorInterval(raw.anchorInterval, 1),
        sessionPinningEnabled: raw.sessionPinningEnabled !== false,
        agentsHotSyncInPinnedSession: Boolean(raw.agentsHotSyncInPinnedSession),
        toolPolicyGuard:
          raw.toolPolicyGuard && typeof raw.toolPolicyGuard === "object"
            ? { enabled: raw.toolPolicyGuard.enabled !== false }
            : { enabled: true },
        sentinel: {
          ...DEFAULT_SENTINEL,
          ...(raw.sentinel && typeof raw.sentinel === "object" ? raw.sentinel : {}),
          remindersEnabled: raw.sentinel?.remindersEnabled !== false,
          autoResumeAfterCompact: raw.sentinel?.autoResumeAfterCompact !== false,
          autoResumePrompt: String(raw.sentinel?.autoResumePrompt || "继续").trim() || "继续",
          autoResumeMaxStreak: Math.max(1, Math.min(10, Math.round(Number(raw.sentinel?.autoResumeMaxStreak) || 3))),
          workspaceOverrides: normalizeWorkspaceOverrides(raw.sentinel?.workspaceOverrides),
          mediaGuard: normalizeMediaGuardConfig(raw.sentinel?.mediaGuard)
        },
        customPresets: Array.isArray(raw.customPresets) ? raw.customPresets : structuredClone(DEFAULT_CUSTOM_PRESETS)
      };
    } catch {
      return {
        activeId: "standard",
        perTurnReinforce: true,
        anchorInterval: 1,
        sessionPinningEnabled: true,
        agentsHotSyncInPinnedSession: false,
        toolPolicyGuard: { enabled: true },
        sentinel: { ...DEFAULT_SENTINEL, mediaGuard: { ...DEFAULT_MEDIA_GUARD } },
        customPresets: structuredClone(DEFAULT_CUSTOM_PRESETS)
      };
    }
  }

  saveConfig(cfg) {
    ensureDir(DATA_DIR);
    const tmp = `${CONFIG_PATH}.${process.pid}.${Date.now()}.${crypto.randomBytes(2).toString("hex")}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", "utf8");
      fs.renameSync(tmp, CONFIG_PATH);
    } catch (err) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
      throw err;
    }
  }

  getAllPresets() {
    const cfg = this.getConfig();
    return [...BUILTIN_PRESETS, ...cfg.customPresets];
  }

  getActivePreset() {
    const cfg = this.getConfig();
    const all = this.getAllPresets();
    return all.find((p) => p.id === cfg.activeId) || all[0];
  }

  async syncSoulCard(cardName) {
    if (!cardName || !fs.existsSync(SOUL_STORE_PATH)) return { synced: false };
    try {
      const mod = await import(pathToFileURL(SOUL_STORE_PATH).href);
      const soulStore = new mod.SoulStore();
      if (typeof soulStore.switchDefaultCard === "function") {
        soulStore.switchDefaultCard(cardName);
        return { synced: true, card: cardName };
      }
      // Fallback: update soul-md config directly if method name differs
      const soulCfg = soulStore.getConfig();
      soulCfg.defaultCard = cardName;
      soulStore.saveConfig(soulCfg);
      if (typeof soulStore.syncGlobalRule === "function") {
        soulStore.syncGlobalRule();
      }
      return { synced: true, card: cardName };
    } catch (err) {
      return { synced: false, error: String(err?.message || err) };
    }
  }

  async activate(id) {
    const cfg = this.getConfig();
    const all = this.getAllPresets();
    const target = all.find((p) => p.id === id);
    if (!target) {
      throw new Error(`未找到预设：${id}`);
    }
    cfg.activeId = target.id;
    this.saveConfig(cfg);
    const soulSync = await this.syncSoulCard(target.soulCard);
    return { active: target, soulSync };
  }

  setPerTurnReinforce(enabled) {
    const cfg = this.getConfig();
    cfg.perTurnReinforce = Boolean(enabled);
    this.saveConfig(cfg);
    return cfg;
  }

  updateAnchorPolicy(patch = {}) {
    const cfg = this.getConfig();
    if (typeof patch.perTurnReinforce === "boolean") {
      cfg.perTurnReinforce = patch.perTurnReinforce;
    }
    if (patch.anchorInterval !== undefined) {
      cfg.anchorInterval = clampAnchorInterval(patch.anchorInterval, cfg.anchorInterval || 1);
    }
    if (typeof patch.sessionPinningEnabled === "boolean") {
      cfg.sessionPinningEnabled = patch.sessionPinningEnabled;
    }
    if (typeof patch.agentsHotSyncInPinnedSession === "boolean") {
      cfg.agentsHotSyncInPinnedSession = patch.agentsHotSyncInPinnedSession;
    }
    this.saveConfig(cfg);
    return cfg;
  }

  updateSentinel(patch = {}) {
    const cfg = this.getConfig();
    const next = { ...cfg.sentinel };
    if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
    if (patch.remindersEnabled !== undefined) next.remindersEnabled = Boolean(patch.remindersEnabled);
    if (patch.workspaceOverrides !== undefined) {
      next.workspaceOverrides = normalizeWorkspaceOverrides(patch.workspaceOverrides);
    }
    if (patch.warnPercent !== undefined) {
      next.warnPercent = Math.max(10, Math.min(90, Number(patch.warnPercent) || 55));
    }
    if (patch.criticalPercent !== undefined) {
      next.criticalPercent = Math.max(next.warnPercent + 5, Math.min(95, Number(patch.criticalPercent) || 72));
    } else if (patch.warnPercent !== undefined && next.warnPercent >= next.criticalPercent) {
      // P2：单侧调整预警线时同步抬高红线，防止阈值倒挂
      next.criticalPercent = Math.min(95, next.warnPercent + 5);
    }
    if (patch.contextWindowTokens !== undefined) {
      next.contextWindowTokens = Math.max(32000, Math.min(2000000, Number(patch.contextWindowTokens) || 200000));
    }
    if (patch.autoWindow !== undefined) next.autoWindow = Boolean(patch.autoWindow);
    if (patch.autoCompactEnabled !== undefined) next.autoCompactEnabled = Boolean(patch.autoCompactEnabled);
    if (patch.autoExtractToLanxi !== undefined) next.autoExtractToLanxi = Boolean(patch.autoExtractToLanxi);
    if (patch.autoRehydrateAfterCompact !== undefined) {
      next.autoRehydrateAfterCompact = Boolean(patch.autoRehydrateAfterCompact);
    }
    if (typeof patch.autoResumeAfterCompact === "boolean") {
      next.autoResumeAfterCompact = patch.autoResumeAfterCompact;
    }
    if (typeof patch.autoResumePrompt === "string") {
      next.autoResumePrompt = patch.autoResumePrompt.trim().slice(0, 200).trimEnd() || "继续";
    }
    if (patch.autoResumeMaxStreak !== undefined) {
      const streak = Number(patch.autoResumeMaxStreak);
      if (Number.isFinite(streak)) next.autoResumeMaxStreak = Math.max(1, Math.min(10, Math.round(streak)));
    }
    if (patch.maxRetries !== undefined) {
      next.maxRetries = Math.max(1, Math.min(10, Number(patch.maxRetries) || 3));
    }
    if (patch.cooldownMs !== undefined) {
      next.cooldownMs = Math.max(10000, Math.min(3600000, Number(patch.cooldownMs) || 300000));
    }
    if (patch.commandName !== undefined) {
      const rawName = String(patch.commandName || "").trim().replace(/^\/+/, "");
      next.commandName = rawName || "compact";
    }
    if (patch.mediaGuard && typeof patch.mediaGuard === "object") {
      next.mediaGuard = normalizeMediaGuardConfig({
        ...(next.mediaGuard || DEFAULT_MEDIA_GUARD),
        ...patch.mediaGuard
      });
    } else if (!next.mediaGuard) {
      next.mediaGuard = { ...DEFAULT_MEDIA_GUARD };
    }
    cfg.sentinel = next;
    this.saveConfig(cfg);
    return next;
  }

  /** 解析生效 sentinel：结合 options.workspacePaths 与信号槽位记录的工作区，返回 { effS, wsPaths }。 */
  resolveSentinelForSession(options = {}) {
    const cfg = this.getConfig();
    const s = cfg.sentinel;
    const resolvedCid = String(options.resolvedCid || "").trim();
    let wsPaths = Array.isArray(options.workspacePaths) ? options.workspacePaths.filter(Boolean) : [];
    if (!wsPaths.length) {
      try {
        const sig = loadSentinelSignal(options.dataDir);
        if (resolvedCid && Array.isArray(sig?.conversations?.[resolvedCid]?.workspacePaths)) {
          wsPaths = sig.conversations[resolvedCid].workspacePaths.filter(Boolean);
        } else if (
          resolvedCid &&
          String(sig?.conversationId || "") === resolvedCid &&
          Array.isArray(sig?.workspacePaths)
        ) {
          wsPaths = sig.workspacePaths.filter(Boolean);
        }
      } catch {}
    }
    const effS = resolveEffectiveSentinel(s, wsPaths, resolvedCid);
    return { effS, wsPaths };
  }

  buildEffectiveSentinelInfo(effS) {
    return {
      enabled: Boolean(effS.enabled),
      remindersEnabled: effS.remindersEnabled !== false,
      autoCompactEnabled: Boolean(effS.autoCompactEnabled),
      warnPercent: effS.warnPercent,
      criticalPercent: effS.criticalPercent,
      autoExtractToLanxi: effS.autoExtractToLanxi !== false,
      autoRehydrateAfterCompact: effS.autoRehydrateAfterCompact !== false,
      autoResumeAfterCompact: effS.autoResumeAfterCompact !== false,
      autoResumePrompt: effS.autoResumePrompt,
      autoResumeMaxStreak: effS.autoResumeMaxStreak,
      matchedWorkspace: effS.matchedWorkspace || "",
      matchedLabel: effS.matchedLabel || "",
      hasWorkspaceOverride: Boolean(effS.hasWorkspaceOverride),
      matchedConversationId: effS.matchedConversationId || "",
      matchedConversationLabel: effS.matchedConversationLabel || "",
      hasConversationOverride: Boolean(effS.hasConversationOverride)
    };
  }

  inspectLatestSession(conversationId = "", options = {}) {
    const cfg = this.getConfig();
    const s = cfg.sentinel;
    const rawCid = String(conversationId || "").trim();
    let eff = this.resolveSentinelForSession({ ...options, resolvedCid: rawCid });
    let effS = eff.effS;
    let wsPaths = eff.wsPaths;
    let effInfo = this.buildEffectiveSentinelInfo(effS);
    const emptyResult = (extra = {}) => ({
      found: false,
      estimatedTokens: 0,
      contextWindowTokens: s.contextWindowTokens,
      tokenSource: "estimate",
      percent: 0,
      level: "ok",
      media: inspectSessionMedia("", s.mediaGuard),
      workspacePaths: wsPaths,
      effectiveSentinel: effInfo,
      ...extra
    });
    if (rawCid === "__empty__") {
      return emptyResult({ emptyNewSession: true, conversationId: "" });
    }
    try {
      let targetFile = "";
      let resolvedCid = "";
      if (rawCid) {
        const safeCid = sanitizeConversationId(rawCid);
        const candidate = safeCid ? resolveSafeTranscriptPath(safeCid, BRAIN_DIR) : "";
        if (candidate && fs.existsSync(candidate)) {
          targetFile = candidate;
          resolvedCid = safeCid;
        } else {
          return emptyResult({ emptyNewSession: Boolean(safeCid), conversationId: safeCid });
        }
      }
      if (!targetFile && fs.existsSync(BRAIN_DIR)) {
        let newestMtime = 0;
        for (const entry of fs.readdirSync(BRAIN_DIR, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const candidate = path.join(BRAIN_DIR, entry.name, ".system_generated", "logs", "transcript.jsonl");
          if (fs.existsSync(candidate)) {
            const st = fs.statSync(candidate);
            if (st.mtimeMs > newestMtime) {
              newestMtime = st.mtimeMs;
              targetFile = candidate;
              resolvedCid = entry.name;
            }
          }
        }
      }
      if (!targetFile) {
        return emptyResult({ conversationId: "" });
      }
      // 最终会话确定后再解析该会话对应的工作区覆盖（P0-1）
      eff = this.resolveSentinelForSession({ ...options, resolvedCid });
      effS = eff.effS;
      wsPaths = eff.wsPaths;
      effInfo = this.buildEffectiveSentinelInfo(effS);
      const tele = analyzeTranscriptTelemetry(targetFile, {
        fallbackWindowTokens: s.contextWindowTokens,
        autoWindow: s.autoWindow !== false
      });
      if (!tele.found) {
        return emptyResult({ conversationId: resolvedCid });
      }
      const winTokens = tele.contextWindowTokens || s.contextWindowTokens;
      const percent = Math.min(100, Math.round((tele.estimatedTokens / winTokens) * 1000) / 10);
      let level = "ok";
      if (percent >= effS.criticalPercent) level = "critical";
      else if (percent >= effS.warnPercent) level = "warn";
      const media = inspectSessionMedia(targetFile, s.mediaGuard);
      return {
        found: true,
        conversationId: resolvedCid,
        transcriptPath: targetFile,
        bytes: tele.bytes,
        totalBytes: tele.totalBytes,
        compacted: tele.compacted,
        checkpointStep: tele.checkpointStep,
        checkpointAt: tele.checkpointAt,
        checkpointMarker: tele.checkpointMarker,
        plannerTurnsAfterCheckpoint: tele.plannerTurnsAfterCheckpoint,
        pendingSlashCompact: Boolean(tele.pendingSlashCompact),
        model: tele.model,
        tokenSource: tele.tokenSource,
        estimatedTokens: tele.estimatedTokens,
        inputTokens: tele.inputTokens,
        cacheReadTokens: tele.cacheReadTokens,
        outputTokens: tele.outputTokens,
        cacheHitRate: tele.cacheHitRate,
        contextWindowTokens: winTokens,
        windowSource: tele.windowSource,
        percent,
        level,
        media,
        workspacePaths: wsPaths,
        effectiveSentinel: effInfo
      };
    } catch {
      return emptyResult({ conversationId: rawCid });
    }
  }

  async inspectLatestSessionLive(conversationId = "", { daemonDir, timeoutMs = 1200, force = false, workspacePaths, dataDir, fetchMetadata = fetchLiveContextMetadata } = {}) {
    const base = this.inspectLatestSession(conversationId, { workspacePaths, dataDir });
    if (!base.found || !base.conversationId) return base;
    const effS = base.effectiveSentinel || {};
    const s = { ...this.getConfig().sentinel, ...effS };
    const live = await fetchMetadata(base.conversationId, { daemonDir, timeoutMs, force });
    if (!live || !live.ok) return base;

    const autoWin = s.autoWindow !== false;
    const nextWindow =
      autoWin && Number(live.maxContextTokens) > 0
        ? Number(live.maxContextTokens)
        : base.contextWindowTokens;
    const windowSource =
      autoWin && Number(live.maxContextTokens) > 0 ? "official-ls" : base.windowSource;

    let nextTokens = base.estimatedTokens;
    let nextInput = base.inputTokens;
    let nextCache = base.cacheReadTokens;
    let nextCacheHitRate = base.cacheHitRate;
    let nextTokenSource = base.tokenSource;

    // CHECKPOINT 后首轮之前，LS 用量仍可能是压缩前或生成摘要时的峰值。
    if (Number.isFinite(live.inputTokens)) {
      const total = live.inputTokens + (live.cacheReadTokens || 0);
      if (total > 0 && !isStalePostCompactPeak(base, total)) {
        nextTokens = total;
        nextInput = live.inputTokens;
        nextCache = live.cacheReadTokens || 0;
        nextCacheHitRate = Math.round((nextCache / total) * 100);
        nextTokenSource = "api";
      }
    } else if (nextTokenSource !== "api" && Number(live.estimatedTokensUsed) > 0) {
      const candidate = Number(live.estimatedTokensUsed);
      if (!isStalePostCompactPeak(base, candidate)) {
        nextTokens = candidate;
        nextTokenSource = "api";
      }
    }

    const percent = Math.min(100, Math.round((nextTokens / nextWindow) * 1000) / 10);
    let level = "ok";
    if (percent >= effS.criticalPercent) level = "critical";
    else if (percent >= effS.warnPercent) level = "warn";

    return {
      ...base,
      tokenSource: nextTokenSource,
      estimatedTokens: nextTokens,
      inputTokens: nextInput,
      cacheReadTokens: nextCache,
      cacheHitRate: nextCacheHitRate,
      contextWindowTokens: nextWindow,
      windowSource,
      percent,
      level
    };
  }

  /** 新增或更新单条工作区覆盖规则并保存，返回最新 cfg.sentinel。 */
  upsertWorkspaceSentinelOverride(workspacePath, rulePatch = {}) {
    const cfg = this.getConfig();
    const { overrides, displayPath, existing } = workspaceEntry(cfg, workspacePath);
    // 先展开已有规则，未显式传入 conversationOverrides 时保留全部子规则。
    overrides[displayPath] = normalizeWorkspaceOverrideRule({ ...existing, ...rulePatch }, displayPath);
    cfg.sentinel.workspaceOverrides = overrides;
    this.saveConfig(cfg);
    return cfg.sentinel;
  }

  upsertConversationSentinelOverride(workspacePath, conversationId, rulePatch = {}) {
    const cid = checkedOverrideId(conversationId);
    const cfg = this.getConfig();
    const { overrides, displayPath } = workspaceEntry(cfg, workspacePath);
    const parent = overrides[displayPath] ??= normalizeWorkspaceOverrideRule({}, displayPath);
    const children = parent.conversationOverrides;
    children[cid] = normalizeConversationOverrideRule({ ...children[cid], ...rulePatch }, cid);
    cfg.sentinel.workspaceOverrides = overrides;
    this.saveConfig(cfg);
    return cfg.sentinel;
  }

  deleteConversationSentinelOverride(workspacePath, conversationId) {
    const cid = checkedOverrideId(conversationId);
    const cfg = this.getConfig();
    const { overrides, displayPath } = workspaceEntry(cfg, workspacePath);
    delete overrides[displayPath]?.conversationOverrides[cid];
    cfg.sentinel.workspaceOverrides = overrides;
    this.saveConfig(cfg);
    return cfg.sentinel;
  }

  /** 按 normalizeWorkspaceKey 匹配删除工作区覆盖规则并保存，返回最新 cfg.sentinel。 */
  deleteWorkspaceSentinelOverride(workspacePath) {
    const cfg = this.getConfig();
    const key = normalizeWorkspaceKey(workspacePath);
    const overrides = normalizeWorkspaceOverrides(cfg.sentinel?.workspaceOverrides);
    const nextOverrides = {};
    for (const [k, v] of Object.entries(overrides)) {
      if (normalizeWorkspaceKey(k) !== key) nextOverrides[k] = v;
    }
    cfg.sentinel = { ...cfg.sentinel, workspaceOverrides: nextOverrides };
    this.saveConfig(cfg);
    return cfg.sentinel;
  }

  upsertCustomPreset(preset) {
    const id = String(preset.id || "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "-");
    if (!id) throw new Error("预设 ID 不能为空（仅支持英文、数字、-、_）");
    if (BUILTIN_PRESETS.some((b) => b.id === id)) {
      throw new Error(`不能覆盖内置预设 ID：${id}`);
    }
    const cfg = this.getConfig();
    const item = {
      id,
      name: String(preset.name || id).trim(),
      group: "custom",
      badge: "自定义",
      description: String(preset.description || "").trim(),
      soulCard: String(preset.soulCard || "").trim(),
      anchor: String(preset.anchor || "").trim(),
      ...(preset.toolPolicy && typeof preset.toolPolicy === "object"
        ? { toolPolicy: structuredClone(preset.toolPolicy) }
        : {}),
      ...(sanitizeWarmupExamples(preset.warmupExamples)
        ? { warmupExamples: sanitizeWarmupExamples(preset.warmupExamples) }
        : {})
    };
    const idx = cfg.customPresets.findIndex((p) => p.id === id);
    if (idx >= 0) {
      cfg.customPresets[idx] = item;
    } else {
      cfg.customPresets.push(item);
    }
    this.saveConfig(cfg);
    return item;
  }

  async deleteCustomPreset(id) {
    const cfg = this.getConfig();
    const before = cfg.customPresets.length;
    cfg.customPresets = cfg.customPresets.filter((p) => p.id !== id);
    if (cfg.customPresets.length === before) {
      throw new Error(`未找到自定义预设：${id}`);
    }
    const wasActive = cfg.activeId === id;
    if (wasActive) {
      cfg.activeId = "standard";
    }
    this.saveConfig(cfg);
    if (wasActive) {
      const std = BUILTIN_PRESETS.find((b) => b.id === "standard");
      await this.syncSoulCard(std?.soulCard || "");
    }
    return cfg;
  }

  // ---------- 监测信号（跨 hook 进程共享的压缩状态） ----------
  loadSentinelSignal(dataDir) {
    return loadSentinelSignal(dataDir);
  }

  loadConversationSignal(conversationId, dataDir) {
    return loadConversationSignal(conversationId, dataDir);
  }

  patchSentinelSignal(patch, dataDir) {
    return patchSentinelSignal(patch, dataDir);
  }

  resetSentinelBreaker(dataDir) {
    return resetSentinelBreaker(dataDir);
  }

  getTranscriptLineCount(transcriptPath) {
    return getTranscriptLineCount(transcriptPath);
  }

  hasCheckpointAfterLine(transcriptPath, afterLine) {
    return hasCheckpointAfterLine(transcriptPath, afterLine);
  }

  evaluateTurnDedup(input, dataDir) {
    return evaluateTurnDedup(input, dataDir);
  }
}

// ================= 监测信号文件 =================
// 结构：{ conversationId, needCompact, lastPercent, lastTokens, pendingAt, pendingLineCount,
//         lastAttemptAt, dispatchPort, failCount, lastError, compactedAt, lastExtractedLine,
//         lastExtractedAt, lastLevel, updatedAt }

export function defaultSentinelSignal() {
  return {
    conversationId: "",
    needCompact: false,
    lastPercent: 0,
    lastTokens: 0,
    pendingAt: 0,
    pendingLineCount: 0,
    lastAttemptAt: 0,
    dispatchPort: 0,
    failCount: 0,
    lastError: "",
    compactedAt: "",
    lastExtractedLine: 0,
    lastExtractedAt: "",
    lastExtractedBullets: [],
    lastCheckpointMarker: "",
    rehydratedCheckpoint: "",
    resumedCheckpointMarker: "",
    autoResumeStreak: 0,
    pendingResumeHint: "",
    lastAutoResumePrompt: "",
    lastResumeAction: "",
    lastResumeReason: "",
    lastResumeAt: "",
    lastResumeError: "",
    warnedLevel: "none",
    warnedTurnKey: null,
    lastLevel: "none",
    mediaWarnedLevel: "none",
    mediaWarnedTurnKey: null,
    workspacePaths: [],
    updatedAt: ""
  };
}

function resolveDataDir(dataDir) {
  return String(dataDir || DATA_DIR);
}

export function sentinelSignalPath(dataDir) {
  return path.join(resolveDataDir(dataDir), "sentinel-signal.json");
}

export function loadSentinelSignal(dataDir) {
  const filePath = sentinelSignalPath(dataDir);
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaultSentinelSignal();
    const base = defaultSentinelSignal();
    for (const [k, v] of Object.entries(raw)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue; // P1-8
      if (v !== undefined) base[k] = v;
    }
    return base;
  } catch {
    return defaultSentinelSignal();
  }
}

function conversationSlot(sig, cid) {
  const slot = sig.conversations && Object.hasOwn(sig.conversations, cid) ? sig.conversations[cid] : null;
  return {
    ...defaultSentinelSignal(),
    ...(slot && typeof slot === "object" ? slot : {}),
    conversationId: cid,
    conversations: sig.conversations || {}
  };
}

export function loadConversationSignal(conversationId, dataDir) {
  const cid = String(conversationId || "").trim();
  const sig = loadSentinelSignal(dataDir);
  return !cid || sig.conversationId === cid ? sig : conversationSlot(sig, cid);
}

// 异步 hook 返回时顶层可能已切窗，只合并目标会话自己的槽位。
export function patchSentinelSignal(patch = {}, dataDir) {
  const cur = loadSentinelSignal(dataDir);
  const targetCid = String(patch?.conversationId || cur.conversationId || "").trim() || cur.conversationId || "";
  const isSwitchingConv = Boolean(targetCid && cur.conversationId && targetCid !== cur.conversationId);
  const slotBase = isSwitchingConv ? conversationSlot(cur, targetCid) : cur;
  const next = {
    ...slotBase,
    ...(patch && typeof patch === "object" ? patch : {}),
    conversationId: targetCid,
    dispatchPort: patch?.dispatchPort ?? slotBase.dispatchPort ?? cur.dispatchPort ?? 0,
    updatedAt: new Date().toISOString()
  };
  if (isSwitchingConv) {
    next.workspacePaths = Array.isArray(patch.workspacePaths) ? patch.workspacePaths : slotBase.workspacePaths || [];
  } else if (patch && typeof patch === "object" && !(Array.isArray(patch.workspacePaths) && patch.workspacePaths.length)) {
    next.workspacePaths = Array.isArray(cur.workspacePaths) ? cur.workspacePaths : [];
  }
  // 多会话并发分槽保存，防止切换标签时抹除另一会话的待压缩/熔断状态
  const slots = cur.conversations && typeof cur.conversations === "object" ? { ...cur.conversations } : {};
  if (next.conversationId) {
    const { conversations: _omit, ...slotSnapshot } = next;
    slots[next.conversationId] = slotSnapshot;
    const keys = Object.keys(slots);
    if (keys.length > 32) {
      keys
        .sort((a, b) => String(slots[a]?.updatedAt || "").localeCompare(String(slots[b]?.updatedAt || "")))
        .slice(0, keys.length - 32)
        .forEach((k) => delete slots[k]);
    }
    next.conversations = slots;
  }
  let tmpPath = "";
  try {
    const filePath = sentinelSignalPath(dataDir);
    ensureDir(path.dirname(filePath));
    tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(2).toString("hex")}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2) + "\n", "utf8");
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      try {
        fs.renameSync(tmpPath, filePath);
        break;
      } catch (err) {
        if (!["EPERM", "EACCES", "EBUSY"].includes(err.code)) throw err;
        if (attempt === 4) {
          fs.copyFileSync(tmpPath, filePath);
          fs.unlinkSync(tmpPath);
        } else if (typeof SharedArrayBuffer !== "undefined") {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
        }
      }
    }
  } catch {
    try { if (tmpPath && fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    // 落盘失败不影响 hook 主流程
  }
  return next;
}

/**
 * 切换活跃会话并优先从 conversations 分槽中恢复旧槽位状态；
 * 仅当目标会话从未出现过时才初始化全新槽位，防止来回切窗口时抹除待压缩/熔断/已提炼进度。
 */
export function switchSentinelConversation(conversationId, dataDir) {
  const cid = String(conversationId || "").trim();
  const sig = loadSentinelSignal(dataDir);
  if (!cid) return sig;
  if (sig.conversationId === cid) return sig;

  // 由 patch 在写入前读取最新槽位，避免用这里的旧快照覆盖并发更新。
  return patchSentinelSignal({ conversationId: cid }, dataDir);
}

// 重置熔断：清 pending / failCount / lastError，保留 conversationId 与提炼进度
export function resetSentinelBreaker(dataDir) {
  return patchSentinelSignal(
    {
      pendingAt: 0,
      pendingLineCount: 0,
      failCount: 0,
      lastError: "",
      autoResumeStreak: 0,
      lastResumeError: "",
      pendingResumeHint: "",
      lastAttemptAt: 0
    },
    dataDir
  );
}

// ================= transcript 工具 =================

export function getTranscriptLineCount(transcriptPath) {
  try {
    if (!transcriptPath || !fs.existsSync(transcriptPath)) return 0;
    const text = fs.readFileSync(transcriptPath, "utf8");
    if (!text) return 0;
    return text.split(/\r?\n/).filter((l, idx, arr) => idx < arr.length - 1 || l.trim().length > 0).length;
  } catch {
    return 0;
  }
}

// 校验 afterLine 之后是否出现了新的 CHECKPOINT（说明 /compact 已真正落地）
export function hasCheckpointAfterLine(transcriptPath, afterLine) {
  try {
    if (!transcriptPath || !fs.existsSync(transcriptPath)) return false;
    const lines = fs.readFileSync(transcriptPath, "utf8").split(/\r?\n/);
    const start = Math.max(0, Number(afterLine) || 0);
    for (let i = start; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line || !line.trim()) continue;
      if (!line.includes("CHECKPOINT")) continue;
      try {
        const rec = JSON.parse(line);
        if (String(rec?.type || "") === "CHECKPOINT") return true;
      } catch {
        if (/"type"\s*:\s*"CHECKPOINT"/.test(line)) return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

// ================= PreInvocation 回合去重 =================

function normalizeTurnKey(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean" || typeof value === "object") return null;
  const text = String(value).trim();
  if (!text) return null;
  const num = Number(text);
  return Number.isFinite(num) ? num : text;
}

export function hookStatePath(dataDir) {
  return path.join(resolveDataDir(dataDir), "hook-state.json");
}

function readHookState(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { seq: 0, conversations: {} };
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const raw =
      parsed && typeof parsed === "object" && parsed.conversations && typeof parsed.conversations === "object"
        ? parsed.conversations
        : {};
    const conversations = {};
    for (const [key, value] of Object.entries(raw)) {
      if (key && value && typeof value === "object") conversations[key] = value;
    }
    return { seq: Number(parsed?.seq) || 0, conversations };
  } catch {
    return { seq: 0, conversations: {} };
  }
}

function writeHookState(filePath, state) {
  try {
    const conversations =
      state?.conversations && typeof state.conversations === "object" ? state.conversations : {};
    const entries = Object.entries(conversations).filter(([, v]) => v && typeof v === "object");
    let kept = Object.fromEntries(entries);
    if (entries.length > MAX_DEDUP_CONVERSATIONS) {
      entries.sort((a, b) => (Number(b[1]?.seq) || 0) - (Number(a[1]?.seq) || 0));
      kept = Object.fromEntries(entries.slice(0, MAX_DEDUP_CONVERSATIONS));
    }
    ensureDir(path.dirname(filePath));
    const tmpPath = path.join(
      path.dirname(filePath),
      `.hook-state.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    );
    fs.writeFileSync(tmpPath, JSON.stringify({ seq: Number(state?.seq) || 0, conversations: kept }, null, 2) + "\n", "utf8");
    fs.renameSync(tmpPath, filePath);
    return true;
  } catch {
    return false;
  }
}

function computeTurnSkip(prev, ctx) {
  const { conversationId, userTurnKey, invocationNum, fingerprint } = ctx;
  if (!conversationId) return { skip: false, reason: "no_conversation" };
  if (userTurnKey === null || userTurnKey === undefined) return { skip: false, reason: "no_turn_key" };
  if (!prev || typeof prev !== "object") return { skip: false, reason: "first_seen" };
  if (String(prev.fingerprint || "") !== String(fingerprint || "")) {
    return { skip: false, reason: "fingerprint_changed" };
  }
  if (normalizeTurnKey(prev.userTurnKey ?? null) !== userTurnKey) {
    return { skip: false, reason: "new_turn" };
  }
  const seenCount = Math.max(0, Number(prev.seenCount) || 0);
  if (seenCount < 1) return { skip: false, reason: "not_injected_yet" };
  const prevInvocation = normalizeTurnKey(prev.invocationNum ?? null);
  if (invocationNum !== null && invocationNum !== prevInvocation) {
    return { skip: true, reason: "same_turn_followup" };
  }
  if (invocationNum === null) {
    return { skip: true, reason: "same_turn_no_invocation_num" };
  }
  return { skip: false, reason: "reinject_same_step" };
}

/**
 * 判定 + 记账一步完成。同一用户轮次内同一 fingerprint 只注入一次。
 * input: { conversationId, userTurnKey, invocationNum, fingerprint, record?: boolean }
 */
export function evaluateTurnDedup(input = {}, dataDir) {
  const src = input && typeof input === "object" ? input : {};
  const conversationId = String(src.conversationId || "").trim();
  const userTurnKey = normalizeTurnKey(src.userTurnKey);
  const invocationNum = normalizeTurnKey(src.invocationNum);
  const fingerprint = String(src.fingerprint || "");
  const shouldRecord = src.record !== false;
  const ctx = { conversationId, userTurnKey, invocationNum, fingerprint };
  try {
    const filePath = hookStatePath(dataDir);
    const state = readHookState(filePath);
    const prev = state.conversations[conversationId] || null;
    const decision = computeTurnSkip(prev, ctx);
    if (!decision.skip && shouldRecord && conversationId && userTurnKey !== null) {
      const seq = (Number(state.seq) || 0) + 1;
      state.seq = seq;
      const sameTurn = Boolean(
        prev &&
          typeof prev === "object" &&
          String(prev.fingerprint || "") === fingerprint &&
          normalizeTurnKey(prev.userTurnKey ?? null) === userTurnKey
      );
      const prevSeen = sameTurn ? Math.max(0, Number(prev.seenCount) || 0) : 0;
      state.conversations[conversationId] = {
        fingerprint,
        userTurnKey,
        invocationNum,
        seenCount: prevSeen + 1,
        seq,
        lastUpdatedAt: new Date().toISOString()
      };
      writeHookState(filePath, state);
    }
    return { ...decision, conversationId, userTurnKey, invocationNum, fingerprint };
  } catch {
    return { skip: false, reason: "state_error", conversationId, userTurnKey, invocationNum, fingerprint };
  }
}
