#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PresetStore, patchSentinelSignal, switchSentinelConversation } from "../lib/store.mjs";
import { extractWorkspacePaths } from "../lib/workspace-sentinel.mjs";
import { registerAgentsSessionStart } from "../lib/agents-sync.mjs";
import { pinSessionPreset, formatWarmupBlock, getSessionPin } from "../lib/session-pinning.mjs";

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

function readStdin(timeoutMs = 500) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve("");
    let data = "";
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(data.trim());
    };
    const timer = setTimeout(done, timeoutMs);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (data += chunk));
    process.stdin.on("end", done);
    process.stdin.on("error", done);
  });
}

async function main() {
  const raw = await readStdin();
  let input = {};
  if (raw) {
    try {
      input = JSON.parse(raw);
    } catch {}
  }
  const conversationId = String(input.conversationId || input.conversation_id || "").trim();
  const initSteps = Number(input.initialNumSteps ?? input.initial_num_steps ?? 0);
  const isResumedSession = Number.isFinite(initSteps) && initSteps > 0;

  if (conversationId) {
    registerAgentsSessionStart(conversationId);
  }

  // 顺手把工作区路径记录到 sentinel 信号槽位（fail-open，不影响原有逻辑）
  if (conversationId) {
    try {
      const wsPaths = extractWorkspacePaths(input);
      if (wsPaths.length) {
        switchSentinelConversation(conversationId);
        patchSentinelSignal({ conversationId, workspacePaths: wsPaths });
      }
    } catch {}
  }

  const store = new PresetStore();
  const cfg = store.getConfig();
  const existingPin = conversationId ? getSessionPin(conversationId) : null;
  // 重启恢复进行中老会话时，不重复注入整段开场锚点与 Warmup，避免破坏前缀缓存
  if (isResumedSession && existingPin?.sessionStartInjected) {
    process.stdout.write("{}\n");
    return;
  }

  const active =
    cfg.sessionPinningEnabled !== false && existingPin?.preset?.anchor
      ? existingPin.preset
      : store.getActivePreset();
  if (!active || !active.anchor) {
    process.stdout.write("{}\n");
    return;
  }
  // 若当前工作区在苍蓝魂匣中配置了不同的专属人设卡（或禁用人设），自动礼让不注入冲突的全局人设锚点
  if (hasConflictingSoulWorkspaceOverride(input, active.soulCard)) {
    process.stdout.write("{}\n");
    return;
  }

  if (conversationId && cfg.sessionPinningEnabled !== false) {
    pinSessionPreset(conversationId, active, { sessionStartInjected: true });
  }

  const warmupBlock = formatWarmupBlock(active.warmupExamples);
  const msgParts = [`[Agent 预设已加载：${active.name} (${active.id})]\n${active.anchor}`];
  if (warmupBlock) {
    msgParts.push(warmupBlock);
  }

  const output = {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: msgParts.join("\n\n")
        }
      }
    ]
  };
  process.stdout.write(JSON.stringify(output) + "\n");
}

main().catch(() => {
  process.stdout.write("{}\n");
});
