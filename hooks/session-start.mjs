#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PresetStore } from "../lib/store.mjs";
import { registerAgentsSessionStart } from "../lib/agents-sync.mjs";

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
  if (conversationId) {
    registerAgentsSessionStart(conversationId);
  }

  const store = new PresetStore();
  const active = store.getActivePreset();
  if (!active || !active.anchor) {
    process.stdout.write("{}\n");
    return;
  }
  // 若当前工作区在苍蓝魂匣中配置了不同的专属人设卡（或禁用人设），自动礼让不注入冲突的全局人设锚点
  if (hasConflictingSoulWorkspaceOverride(input, active.soulCard)) {
    process.stdout.write("{}\n");
    return;
  }
  const output = {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: `[Agent 预设已加载：${active.name} (${active.id})]\n${active.anchor}`
        }
      }
    ]
  };
  process.stdout.write(JSON.stringify(output) + "\n");
}

main().catch(() => {
  process.stdout.write("{}\n");
});
