#!/usr/bin/env node
// agent-presets · PreToolUse Hook（媒体载荷防装死守卫）
// 仅在 read_file / view_file / Read 读取二进制媒体文件（图片/视频/音频/PDF）时介入，
// 对所有代码、文本、日志与命令工具 0 开销秒放行。
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PresetStore, BRAIN_DIR, resolveSafeTranscriptPath } from "../lib/store.mjs";
import { evaluateMediaRead, isMediaExtension } from "../lib/media-guard.mjs";
import { evaluateToolPolicy } from "../lib/tool-policy.mjs";
import { getSessionPin } from "../lib/session-pinning.mjs";
import { extractWorkspacePaths, resolveEffectiveSentinel } from "../lib/workspace-sentinel.mjs";

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (data += chunk));
    process.stdin.on("end", () => resolve(data.trim()));
    process.stdin.on("error", () => resolve(""));
  });
}

function resolveTranscriptPath(conversationId, brainDir = BRAIN_DIR) {
  const candidate = resolveSafeTranscriptPath(conversationId, brainDir);
  if (candidate && fs.existsSync(candidate)) return candidate;
  return "";
}

function extractToolInfo(payload = {}) {
  let isClaudeFormat = false;
  let toolName = "";
  let args = {};

  if (payload.toolCall && typeof payload.toolCall === "object") {
    toolName = String(payload.toolCall.name || "");
    args = payload.toolCall.args && typeof payload.toolCall.args === "object" ? payload.toolCall.args : {};
  } else if (payload.hook_event_name === "PreToolUse" || typeof payload.tool_name === "string") {
    isClaudeFormat = true;
    toolName = String(payload.tool_name || "");
    args = payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {};
  }

  const filePath =
    args.Path ||
    args.path ||
    args.filePath ||
    args.file_path ||
    args.AbsolutePath ||
    args.absolutePath ||
    "";

  const conversationId = String(
    payload.conversationId ||
      payload.conversation_id ||
      payload.common?.conversationId ||
      payload.common?.conversation_id ||
      payload.sessionId ||
      payload.session_id ||
      ""
  ).trim();

  return {
    isClaudeFormat,
    toolName,
    args,
    filePath: String(filePath || "").trim(),
    conversationId,
    cwd: String(payload.cwd || process.cwd())
  };
}

export function formatVerdict(verdict, isClaudeFormat = false) {
  if (isClaudeFormat) {
    if (verdict.decision === "deny") {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: verdict.reason || "Blocked by Azure Compass media guard."
        }
      };
    }
    return {};
  }
  if (verdict.decision === "deny") {
    return { decision: "deny", reason: verdict.reason || "Blocked by Azure Compass media guard." };
  }
  return { decision: "allow" };
}

export function handlePreToolUse(payload = {}, options = {}) {
  const info = extractToolInfo(payload);
  const isReadTool = info.toolName === "read_file" || info.toolName === "view_file" || info.toolName === "Read";

  const store = options.store || new PresetStore();
  const cfg = store.getConfig();

  // 1) 预设硬性工具权限围栏（遵循会话级快照锁定：若本会话锁定在 review，全局切走也不失效）
  const sessionPinningEnabled = cfg.sessionPinningEnabled !== false;
  const pinnedRec =
    sessionPinningEnabled && info.conversationId
      ? getSessionPin(info.conversationId, { dataDir: options.dataDir })
      : null;
  const livePreset = typeof store.getActivePreset === "function" ? store.getActivePreset() : null;
  const activePreset = pinnedRec?.preset?.id ? pinnedRec.preset : livePreset;
  const policyVerdict = evaluateToolPolicy({
    toolName: info.toolName,
    args: info.args,
    preset: activePreset,
    cfg
  });
  if (policyVerdict.decision === "deny") {
    return formatVerdict(policyVerdict, info.isClaudeFormat);
  }

  // 2) 二进制媒体载荷防装死守卫
  if (!isReadTool || !info.filePath || !isMediaExtension(info.filePath)) {
    return formatVerdict({ decision: "allow" }, info.isClaudeFormat);
  }
  // P1-6：接入工作区策略，与 PreInvocation/Stop 保持一致
  const effSentinel = resolveEffectiveSentinel(
    cfg.sentinel || {},
    extractWorkspacePaths(payload || {}),
    info.conversationId
  );
  const sentinelEnabled = effSentinel.enabled !== false;
  if (!sentinelEnabled) {
    return formatVerdict({ decision: "allow" }, info.isClaudeFormat);
  }

  const transcriptPath =
    options.transcriptPath || resolveTranscriptPath(info.conversationId, options.brainDir || BRAIN_DIR);

  const verdict = evaluateMediaRead({
    filePath: info.filePath,
    cwd: info.cwd,
    transcriptPath,
    mediaGuardConfig: cfg.sentinel?.mediaGuard
  });
  return formatVerdict(verdict, info.isClaudeFormat);
}

async function main() {
  const raw = await readStdin();
  if (!raw) {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }
  let payload = {};
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
    return;
  }
  const output = handlePreToolUse(payload);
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
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
  });
}
