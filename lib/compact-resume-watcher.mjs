import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { DATA_DIR, PresetStore, sanitizeConversationId, loadConversationSignal, patchSentinelSignal } from "./store.mjs";
import { resolveEffectiveSentinel } from "./workspace-sentinel.mjs";
import { getConversationState, dispatchUserMessage, isPidAlive } from "./ls-client.mjs";
import { evaluateAutoResume, extractPreCompactContext } from "./auto-resume.mjs";

function readLock(file) {
  try { return fs.readFileSync(file, "utf8"); } catch { return null; }
}

function acquire(file, startedAt, ttl) {
  const owner = JSON.stringify({ pid: process.pid, startedAt });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // 先完整写好再独占发布，避免另一个进程把刚创建的空文件当作死锁接管。
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, owner);
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.linkSync(tmp, file);
        return () => readLock(file) === owner;
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
      }
      const raw = readLock(file);
      if (raw === null) continue;
      let lock;
      try { lock = JSON.parse(raw); } catch {}
      if (isPidAlive(lock?.pid) && startedAt - Number(lock.startedAt) <= ttl) return null;
      if (readLock(file) === raw) {
        try { fs.unlinkSync(file); } catch (err) { if (err.code !== "ENOENT") throw err; }
      }
    }
    return null;
  } finally { fs.rmSync(tmp, { force: true }); }
}

export async function watchAndResumeCompact(params = {}, deps = {}) {
  const {
    transcriptPath, pendingLineCount = 0, dataDir = DATA_DIR, daemonDir, preferredPort = 0,
    pollIntervalMs = 1500, maxWaitMs = 180000, idleFallbackMs = 2500
  } = params;
  const conversationId = sanitizeConversationId(params.conversationId);
  if (!conversationId || !transcriptPath) return { skipped: "invalid_params" };
  const {
    getState = getConversationState, dispatchMessage = dispatchUserMessage, evaluate = evaluateAutoResume,
    extract = extractPreCompactContext, sleep = delay, now = Date.now
  } = deps;
  const startedAt = now();
  const wait = Math.max(0, Number(maxWaitMs) || 0);
  const file = path.join(dataDir, `resume-watch-${conversationId}.lock`);
  const ownLock = acquire(file, startedAt, wait + 30000);
  if (!ownLock) return { skipped: "watcher_already_running" };
  try {
    const store = deps.store || new PresetStore();
    const load = () => store.loadConversationSignal ? store.loadConversationSignal(conversationId, dataDir) : loadConversationSignal(conversationId, dataDir);
    const patch = fields => {
      const update = { conversationId, ...fields };
      return store.patchSentinelSignal ? store.patchSentinelSignal(update, dataDir) : patchSentinelSignal(update, dataDir);
    };
    const effective = signal => resolveEffectiveSentinel(store.getConfig().sentinel || {}, signal.workspacePaths || [], conversationId);
    const timestamp = () => new Date(now()).toISOString();
    const state = async () => {
      try { return await getState(conversationId, { daemonDir, preferredPort }); }
      catch { return { ok: false }; }
    };
    let stableSince, stableSize, ctx;
    while (now() - startedAt < wait) {
      if (await store.hasCheckpointAfterLine(transcriptPath, pendingLineCount)) {
        const ls = await state();
        let idle = ls?.ok && ls.isIdle && !ls.isRunning;
        if (!ls?.ok) {
          try {
            const size = fs.statSync(transcriptPath).size;
            if (stableSince === undefined || size !== stableSize) {
              stableSize = size;
              stableSince = now();
            }
            idle = now() - stableSince >= idleFallbackMs;
          } catch { stableSince = undefined; }
        } else stableSince = undefined;
        if (idle) {
          // store 可能看到尚未写完的 JSON 行，必须确认解析出的确实是新水位。
          const curPrompt = effective(load()).autoResumePrompt;
          const candidate = await extract(transcriptPath, { afterLineCount: pendingLineCount, autoResumePrompt: curPrompt });
          if (candidate?.checkpointMarker && candidate.checkpointAfterLine !== false) {
            ctx = candidate;
            break;
          }
        }
      } else stableSince = undefined;
      const remaining = wait - (now() - startedAt);
      if (remaining > 0) await sleep(Math.min(remaining, Math.max(1, Number(pollIntervalMs) || 1)));
    }
    if (!ctx) return { action: "timeout" };
    if (!ownLock()) return { skipped: "lock_lost" };
    const marker = ctx.checkpointMarker;
    patch({
      needCompact: false, pendingAt: 0, pendingLineCount: 0, failCount: 0, lastError: "",
      lastPercent: 0, lastTokens: 0, warnedLevel: "none", lastCheckpointMarker: marker, compactedAt: timestamp()
    });
    let signal = load();
    let sentinel = effective(signal);
    if (!sentinel.autoResumeAfterCompact) return { action: "skipped", reason: "auto_resume_disabled" };
    const decision = await evaluate(ctx, {
      resumedCheckpointMarker: signal.resumedCheckpointMarker, autoResumeStreak: signal.autoResumeStreak,
      maxStreak: sentinel.autoResumeMaxStreak ?? 3
    });
    if (!ownLock()) return { skipped: "lock_lost" };
    if (!decision.shouldResume) {
      patch({ resumedCheckpointMarker: marker, lastResumeAction: "skipped", lastResumeReason: decision.reason, lastResumeAt: timestamp() });
      return { action: "skipped", decision };
    }

    // 先等待可能较慢的 LS，再读日志和信号，缩短用户插队窗口。
    const ls = await state();
    if (ls?.ok && (!ls.isIdle || ls.isRunning)) return { action: "skipped", reason: "not_idle" };
    const latest = await extract(transcriptPath, { autoResumePrompt: sentinel.autoResumePrompt });
    if (latest?.checkpointMarker !== marker || latest.hasActivityAfterCheckpoint !== false) {
      return { action: "skipped", reason: "transcript_changed" };
    }
    signal = load();
    if (signal.resumedCheckpointMarker === marker) return { action: "skipped", reason: "already_resumed_checkpoint" };
    sentinel = effective(signal);
    if (!sentinel.autoResumeAfterCompact) return { action: "skipped", reason: "auto_resume_disabled" };
    const streak = Number(signal.autoResumeStreak || 0);
    if (streak >= Math.max(1, Number(sentinel.autoResumeMaxStreak || 3))) return { action: "skipped", reason: "max_streak_reached" };
    if (!ownLock()) return { skipped: "lock_lost" };
    const prompt = String(sentinel.autoResumePrompt || "继续").trim() || "继续";
    patch({
      resumedCheckpointMarker: marker, autoResumeStreak: streak + 1, pendingResumeHint: decision.nextHint || "",
      lastAutoResumePrompt: prompt, lastResumeAction: "resumed", lastResumeReason: decision.reason,
      lastResumeAt: timestamp(), lastResumeError: ""
    });
    // store 的写入错误默认被吞掉，标记没落盘时不可派发。
    if (load().resumedCheckpointMarker !== marker) return { action: "failed", error: "signal_write_failed" };
    let sendRes;
    try {
      sendRes = await dispatchMessage({ cascadeId: conversationId, text: prompt, daemonDir, preferredPort: Number(signal.dispatchPort) || preferredPort });
    } catch (err) { sendRes = { error: String(err?.message || err) }; }
    if (!sendRes?.ok) {
      if (ownLock() && load().resumedCheckpointMarker === marker) {
        patch({ autoResumeStreak: streak, pendingResumeHint: "", lastResumeAction: "failed", lastResumeError: String(sendRes?.error || "dispatch_failed").slice(0, 200) });
      }
      return { action: "failed", error: sendRes?.error };
    }
    return { action: "resumed", prompt, streak: streak + 1, decision, port: sendRes.port };
  } finally {
    try { if (ownLock()) fs.unlinkSync(file); } catch {}
  }
}

const isDirectRun = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isDirectRun) {
  try {
    await watchAndResumeCompact(JSON.parse(process.argv[2] || process.env.AZURE_COMPASS_WATCH_PAYLOAD || "{}"));
  } catch { /* detached watcher 不打扰宿主 */ }
}
