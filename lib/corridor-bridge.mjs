// 苍蓝罗盘 → 苍蓝回廊 · 红线抢救一键交接桥（Wave 3）
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export function defaultHandoffPath() {
  if (process.env.AZURE_CORRIDOR_HANDOFF_PATH) {
    return path.resolve(process.env.AZURE_CORRIDOR_HANDOFF_PATH);
  }
  return path.join(os.homedir(), ".gemini", "azure-corridor-handoff.json");
}

export function resolveCorridorRuntimeUrl(runtimePath = path.join(os.homedir(), ".gemini", "azure-sidecar-runtime.json")) {
  try {
    if (!fs.existsSync(runtimePath)) return "";
    const data = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
    return String(data?.["azure-corridor"]?.url || "").trim();
  } catch {
    return "";
  }
}

export function writeCorridorRescueHandoff(
  { conversationId, reason = "context_redline", percent = 0, mediaBytes = 0 } = {},
  { handoffPath = defaultHandoffPath(), runtimePath } = {}
) {
  const cid = String(conversationId || "").trim();
  if (!cid) throw new Error("缺少 conversationId，无法创建回廊抢救交接");
  const payload = {
    version: 1,
    source: "azure-compass",
    conversationId: cid,
    reason: String(reason || "context_redline"),
    percent: Number(percent) || 0,
    mediaBytes: Number(mediaBytes) || 0,
    createdAt: Date.now(),
    createdAtIso: new Date().toISOString()
  };
  const dir = path.dirname(handoffPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${handoffPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, handoffPath);

  const corridorUrl = resolveCorridorRuntimeUrl(runtimePath);
  return {
    ok: true,
    handoff: payload,
    handoffPath,
    corridorUrl,
    rescueApiUrl: corridorUrl
      ? `${corridorUrl.split("?")[0].replace(/\/$/, "")}/api/session/rescue?id=${encodeURIComponent(cid)}`
      : ""
  };
}
