import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

const HOME = process.env.USERPROFILE || os.homedir();
const DEFAULT_DATA_DIR = path.join(HOME, ".gemini", "agent-presets");
const MAX_PIN_FILES = 128;
export const MAX_WARMUP_CHARS = 2400;

function resolvePinDir(dataDir) {
  return path.join(dataDir || DEFAULT_DATA_DIR, "session-pins");
}

function pinFilePath(conversationId, dataDir) {
  const hash = crypto
    .createHash("sha256")
    .update(String(conversationId || ""), "utf8")
    .digest("hex")
    .slice(0, 16);
  return path.join(resolvePinDir(dataDir), `${hash}.json`);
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

export function clampAnchorInterval(val, fallback = 1) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.floor(Math.min(48, Math.max(1, n)));
}

export function sanitizeWarmupExamples(raw, maxChars = MAX_WARMUP_CHARS) {
  const text = String(raw ?? "").trim();
  if (!text) return "";
  return text.slice(0, Math.max(100, Number(maxChars) || MAX_WARMUP_CHARS));
}

export function formatWarmupBlock(warmupExamples) {
  const clean = sanitizeWarmupExamples(warmupExamples);
  if (!clean) return "";
  return `[行为范例 · Warmup]\n${clean}`;
}

function readPinRaw(conversationId, dataDir) {
  const cid = String(conversationId || "").trim();
  if (!cid) return null;
  try {
    const fp = pinFilePath(cid, dataDir);
    if (!fs.existsSync(fp)) return null;
    const parsed = JSON.parse(fs.readFileSync(fp, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    // 校验文件归属，防范极低概率哈希碰撞
    if (String(parsed.conversationId || "") !== cid) return null;
    return parsed;
  } catch {
    return null;
  }
}

function pruneOldPins(dirPath) {
  try {
    if (!fs.existsSync(dirPath)) return;
    const files = fs
      .readdirSync(dirPath)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        const full = path.join(dirPath, f);
        try {
          return { full, mtimeMs: fs.statSync(full).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    if (files.length <= MAX_PIN_FILES) return;
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of files.slice(MAX_PIN_FILES)) {
      try {
        fs.unlinkSync(stale.full);
      } catch {}
    }
  } catch {
    // fail-open
  }
}

function writePinRaw(conversationId, data, dataDir) {
  const cid = String(conversationId || "").trim();
  if (!cid) return false;
  let tmp = "";
  try {
    const dir = resolvePinDir(dataDir);
    fs.mkdirSync(dir, { recursive: true });
    const fp = pinFilePath(cid, dataDir);
    tmp = `${fp}.${process.pid}.${Date.now()}.${crypto.randomBytes(2).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, fp);
    pruneOldPins(dir);
    return true;
  } catch {
    try { if (tmp && fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    return false;
  }
}

function snapshotFromPreset(preset) {
  if (!preset || typeof preset !== "object") return null;
  return {
    id: String(preset.id || "").trim(),
    name: String(preset.name || preset.id || "").trim(),
    soulCard: String(preset.soulCard || "").trim(),
    anchor: String(preset.anchor || "").trim(),
    ...(preset.toolPolicy && typeof preset.toolPolicy === "object"
      ? { toolPolicy: structuredClone(preset.toolPolicy) }
      : {}),
    warmupExamples: sanitizeWarmupExamples(preset.warmupExamples)
  };
}

/**
 * 读取指定会话的锁定快照。
 */
export function getSessionPin(conversationId, { dataDir } = {}) {
  return readPinRaw(conversationId, dataDir);
}

/**
 * 清除指定会话的锁定快照（便于手动强制解锁/重置）。
 */
export function clearSessionPin(conversationId, { dataDir } = {}) {
  const cid = String(conversationId || "").trim();
  if (!cid) return false;
  try {
    const fp = pinFilePath(cid, dataDir);
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
    return true;
  } catch {
    return false;
  }
}

/**
 * 在会话开局（SessionStart 或首次 PreInvocation）锁定预设快照。
 * 若该会话已锁定且 overwrite=false，则保留原快照不变，避免中途破前缀缓存。
 */
export function pinSessionPreset(
  conversationId,
  preset,
  { dataDir, overwrite = false, sessionStartInjected = false } = {}
) {
  const cid = String(conversationId || "").trim();
  const snap = snapshotFromPreset(preset);
  if (!cid || !snap) return null;

  const existing = readPinRaw(cid, dataDir);
  if (existing && !overwrite) {
    if (sessionStartInjected && !existing.sessionStartInjected) {
      const next = {
        ...existing,
        sessionStartInjected: true,
        updatedAt: new Date().toISOString()
      };
      writePinRaw(cid, next, dataDir);
      return next;
    }
    return existing;
  }

  const now = new Date().toISOString();
  const record = {
    conversationId: cid,
    preset: snap,
    sessionStartInjected: Boolean(sessionStartInjected),
    turnCount: 0,
    lastTurnKey: null,
    lastInvocationNum: null,
    lastAnchoredTurn: 0,
    lastCompactMarker: "",
    pinnedAt: existing?.pinnedAt || now,
    updatedAt: now
  };
  writePinRaw(cid, record, dataDir);
  return record;
}

/**
 * 阶梯式近身定锚接力 + 会话级快照锁定联合判定器：
 * 1) 开启 sessionPinningEnabled 时，老会话始终沿用首次锁定的预设快照（绝不因磁盘改配置或切换空锚点预设而失效）；
 * 2) 同一用户轮次内严格去重（修复宿主多步工具调用或未传 invocationNum 时重复注入）；
 * 3) 跨轮按 anchorInterval 步频定锚（1=每轮，12/24=阶梯接力保缓存）；
 * 4) 检测到新的 /compact checkpointMarker 时立即触发一次补锚并允许附带 Warmup 范例。
 */
export function evaluateSteppedAnchor(input = {}, { dataDir } = {}) {
  const cid = String(input.conversationId || "").trim();
  const userTurnKey = normalizeTurnKey(input.userTurnKey ?? null);
  const invocationNum = normalizeTurnKey(input.invocationNum ?? null);
  const interval = clampAnchorInterval(input.anchorInterval, 1);
  const checkpointMarker = String(input.checkpointMarker || "").trim();
  const sessionPinningEnabled = input.sessionPinningEnabled !== false;
  const shouldRecord = input.record !== false;
  const liveSnap = snapshotFromPreset(input.preset);

  // 无 conversationId 时退化为单次直通，不写状态
  if (!cid) {
    if (!liveSnap || !liveSnap.anchor) {
      return { skip: true, reason: "no_anchor", effectivePreset: liveSnap, includeWarmup: false };
    }
    return {
      skip: false,
      reason: "no_conversation",
      effectivePreset: liveSnap,
      includeWarmup: false,
      turnCount: 1,
      pinned: false
    };
  }

  // 先读已锁定快照再判空，确保老会话即使在全局切换为空锚点预设后仍遵循锁定快照
  let rec = readPinRaw(cid, dataDir);
  const wasExisting = Boolean(rec);
  const effectivePreset =
    sessionPinningEnabled && rec?.preset?.anchor ? rec.preset : liveSnap;

  if (!effectivePreset || !effectivePreset.anchor) {
    return { skip: true, reason: "no_anchor", effectivePreset, includeWarmup: false };
  }

  if (!rec) {
    rec = {
      conversationId: cid,
      preset: effectivePreset,
      sessionStartInjected: false,
      turnCount: 0,
      lastTurnKey: null,
      lastInvocationNum: null,
      lastAnchoredTurn: 0,
      lastCompactMarker: "",
      pinnedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
  }

  const prevTurnKey = normalizeTurnKey(rec.lastTurnKey ?? null);
  const prevInv = normalizeTurnKey(rec.lastInvocationNum ?? null);
  const nowMs = Number.isFinite(Number(input.nowMs)) ? Number(input.nowMs) : Date.now();
  const prevUpdatedMs = Date.parse(rec.updatedAt || "") || 0;
  const withinShortWindow = prevUpdatedMs > 0 && nowMs >= prevUpdatedMs && nowMs - prevUpdatedMs < 20000;
  const isSameTurn =
    (userTurnKey !== null && prevTurnKey !== null && userTurnKey === prevTurnKey) ||
    (userTurnKey === null &&
      prevTurnKey === null &&
      withinShortWindow &&
      Number(rec.turnCount) > 0 &&
      invocationNum !== null &&
      prevInv !== null &&
      invocationNum > prevInv);

  const hasNewCompact = Boolean(
    checkpointMarker && checkpointMarker !== String(rec.lastCompactMarker || "")
  );

  let nextTurnCount = Number(rec.turnCount) || 0;
  let skip = false;
  let reason = "initial_anchor";
  let includeWarmup = false;

  if (isSameTurn && !hasNewCompact) {
    // 同一用户轮次内的后续调用一律去重跳过
    if (invocationNum !== null && invocationNum === prevInv && nextTurnCount > 0 && rec.lastAnchoredTurn === nextTurnCount) {
      skip = false;
      reason = "reinject_same_step";
    } else {
      skip = true;
      reason = invocationNum !== null ? "same_turn_followup" : "same_turn_dedup";
    }
  } else {
    if (!isSameTurn) {
      nextTurnCount += 1;
    } else if (nextTurnCount === 0) {
      nextTurnCount = 1;
    }
    const lastAnchored = Number(rec.lastAnchoredTurn) || 0;

    if (hasNewCompact) {
      skip = false;
      reason = "post_compact_reanchor";
      includeWarmup = Boolean(effectivePreset.warmupExamples);
    } else if (lastAnchored === 0) {
      if (rec.sessionStartInjected && nextTurnCount === 1 && interval > 1) {
        // SessionStart 刚刚注过完整锚点 + Warmup，在阶梯模式下第 1 轮无需立刻重复塞一次
        skip = true;
        reason = "covered_by_session_start";
      } else {
        skip = false;
        reason = "initial_anchor";
      }
    } else if (nextTurnCount - lastAnchored >= interval) {
      skip = false;
      reason = interval === 1 ? "per_turn_anchor" : "stepped_relay";
    } else {
      skip = true;
      reason = "within_step_interval";
    }
  }

  if (shouldRecord) {
    const updatedLastAnchored =
      !skip
        ? nextTurnCount
        : reason === "covered_by_session_start"
          ? 1
          : Number(rec.lastAnchoredTurn) || 0;
    const nextRec = {
      ...rec,
      preset: sessionPinningEnabled ? effectivePreset : liveSnap,
      turnCount: nextTurnCount,
      lastTurnKey: userTurnKey !== null ? userTurnKey : rec.lastTurnKey,
      lastInvocationNum: invocationNum !== null ? invocationNum : rec.lastInvocationNum,
      lastAnchoredTurn: updatedLastAnchored,
      lastCompactMarker: hasNewCompact ? checkpointMarker : String(rec.lastCompactMarker || ""),
      updatedAt: new Date().toISOString()
    };
    writePinRaw(cid, nextRec, dataDir);
  }

  return {
    skip,
    reason,
    effectivePreset,
    includeWarmup,
    turnCount: nextTurnCount,
    pinned: sessionPinningEnabled && wasExisting
  };
}
