// agent-presets · 每轮 Token 统计与 5H / 周额度百分比追踪模块
// 零第三方依赖、纯本地原生 RPC（daemon/hub_*.json）与 transcript.jsonl 轮次解析，所有异常 fail-open 绝不阻塞宿主。
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import https from "node:https";
import { listHubs } from "./ls-client.mjs";
import { redactSecrets } from "./transcript-telemetry.mjs";

const HOME = process.env.USERPROFILE || process.env.HOME || os.homedir();
const DEFAULT_DATA_DIR = path.join(HOME, ".gemini", "agent-presets");
const DEFAULT_BRAIN_DIR = path.join(HOME, ".gemini", "antigravity", "brain");

export const LEDGER_FILENAME = "turn-usage-ledger.json";
const MAX_LEDGER_CONVERSATIONS = 60;
const MAX_LEDGER_TURNS_PER_CONV = 200;
const MAX_TRANSCRIPT_SCAN_BYTES = 24 * 1024 * 1024;
const PENDING_STALE_MS = 90 * 60 * 1000;
const PENDING_SETTLE_WINDOW_MS = 5 * 60 * 1000;
const STOP_QUOTA_RETRY_DELAY_MS = 2500;

const QUOTA_CACHE = { at: 0, value: null };
const QUOTA_CACHE_TTL_MS = 4000;

const GROUP_RULES = [
  { key: "gemini", label: "Gemini 模型组", re: /gemini|google|neon|carbon|argon|hydrogen|orchestrator/i },
  { key: "claude_gpt", label: "Claude / GPT 模型组", re: /claude|anthropic|gpt|openai|codex|3p|opus|sonnet|haiku/i }
];

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function resolveLedgerPath(dataDir) {
  return path.join(dataDir || DEFAULT_DATA_DIR, LEDGER_FILENAME);
}

function emptyLedger() {
  return { version: 1, pending: {}, conversations: {} };
}

export function loadUsageLedger(dataDir) {
  const filePath = resolveLedgerPath(dataDir);
  try {
    if (!fs.existsSync(filePath)) return emptyLedger();
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return {
      version: 1,
      pending: raw?.pending && typeof raw.pending === "object" ? raw.pending : {},
      conversations: raw?.conversations && typeof raw.conversations === "object" ? raw.conversations : {}
    };
  } catch {
    return emptyLedger();
  }
}

export function saveUsageLedger(ledger, dataDir) {
  const dir = dataDir || DEFAULT_DATA_DIR;
  ensureDir(dir);
  const filePath = resolveLedgerPath(dir);
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, filePath);
  } catch {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
}

function postJsonLocal({ protocol, host, port, pathname, csrfToken, body, timeoutMs }) {
  return new Promise((resolve) => {
    const mod = protocol === "https:" ? https : http;
    const payload = JSON.stringify(body || {});
    const headers = {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(payload),
      "Connect-Protocol-Version": "1"
    };
    if (csrfToken) headers["x-codeium-csrf-token"] = String(csrfToken);
    const req = mod.request(
      {
        hostname: host || "127.0.0.1",
        port,
        path: pathname,
        method: "POST",
        headers,
        rejectUnauthorized: false,
        timeout: Math.max(300, Number(timeoutMs) || 1500)
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => { data += c; });
        res.on("end", () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try {
              resolve({ ok: true, status: res.statusCode, data: JSON.parse(data) });
            } catch {
              resolve({ ok: false, status: res.statusCode, error: "invalid_json" });
            }
          } else {
            resolve({ ok: false, status: res.statusCode, error: `http_${res.statusCode}` });
          }
        });
      }
    );
    req.on("error", (err) => resolve({ ok: false, error: String(err?.message || err) }));
    req.on("timeout", () => {
      req.destroy();
      resolve({ ok: false, error: "timeout" });
    });
    req.write(payload);
    req.end();
  });
}

function collectRpcEndpoints(daemonDir) {
  const endpoints = [];
  const seen = new Set();
  const pushEp = (protocol, host, port, csrfToken) => {
    const p = Number(port);
    if (!Number.isFinite(p) || p <= 0) return;
    const key = `${protocol}//${host}:${p}`;
    if (seen.has(key)) return;
    seen.add(key);
    endpoints.push({ protocol, host: host || "127.0.0.1", port: p, csrfToken: csrfToken || "" });
  };

  const envAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const envCsrf = String(process.env.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  if (envAddr) {
    try {
      const u = new URL(/^https?:\/\//i.test(envAddr) ? envAddr : `http://${envAddr}`);
      pushEp(u.protocol, u.hostname, u.port || (u.protocol === "https:" ? 443 : 80), envCsrf);
    } catch {}
  }

  for (const hub of listHubs(daemonDir)) {
    if (hub.httpPort) pushEp("http:", "127.0.0.1", hub.httpPort, hub.csrfToken);
    if (hub.httpsPort) pushEp("https:", "127.0.0.1", hub.httpsPort, hub.csrfToken);
  }
  return endpoints;
}

function classifyWindowKind(windowText, bucketId, displayName) {
  const raw = `${windowText || ""} ${bucketId || ""} ${displayName || ""}`.toLowerCase();
  if (/\bweekly\b|week|7\s*d|168\s*h|-weekly\b/.test(raw)) return "weekly";
  if (/\b5h\b|5\s*-?\s*h(our|r)?|five[\s_-]*hour|-5h\b/.test(raw)) return "5h";
  if (/\bdaily\b|24\s*h/.test(raw)) return "daily";
  return "other";
}

function classifyGroupKey(displayName, description, bucketIds = []) {
  const text = [displayName, description, ...bucketIds].filter(Boolean).join(" ");
  if (/3p-|claude|anthropic|gpt|openai/i.test(text) && !/^gemini\s+models$/i.test(String(displayName || "").trim())) {
    return { key: "claude_gpt", label: "Claude / GPT 模型组" };
  }
  if (/gemini|google|neon|carbon|argon|hydrogen/i.test(text)) {
    return { key: "gemini", label: "Gemini 模型组" };
  }
  const slug = String(displayName || "general").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "general";
  return { key: slug, label: String(displayName || "通用模型组") };
}

export function formatResetCountdown(resetMs, nowMs = Date.now()) {
  if (!resetMs || !Number.isFinite(resetMs)) return "";
  const diff = resetMs - nowMs;
  if (diff <= 0) return "即将刷新";
  const totalMin = Math.floor(diff / 60000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}天 ${hours}小时后刷新`;
  if (hours > 0) return `${hours}小时 ${mins}分后刷新`;
  return `${Math.max(1, mins)}分钟后刷新`;
}

function normalizeBucket(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== "object") return null;
  const hasFrac = raw.remainingFraction !== undefined && raw.remainingFraction !== null && Number.isFinite(Number(raw.remainingFraction));
  const frac = hasFrac ? Math.min(1, Math.max(0, Number(raw.remainingFraction))) : (raw.resetTime ? 0 : null);
  if (frac === null && !raw.disabled) return null;
  const remainingPctExact = frac === null ? null : frac * 100;
  const remainingPct = remainingPctExact === null ? null : Number(remainingPctExact.toFixed(2));
  const usedPct = remainingPctExact === null ? null : Number((100 - remainingPctExact).toFixed(2));
  const resetTime = typeof raw.resetTime === "string" ? raw.resetTime : "";
  const resetMs = resetTime ? (Date.parse(resetTime) || 0) : 0;
  const windowKind = classifyWindowKind(raw.window, raw.bucketId, raw.displayName);
  return {
    bucketId: String(raw.bucketId || ""),
    displayName: String(raw.displayName || ""),
    description: String(raw.description || ""),
    windowKind,
    remainingFraction: frac,
    remainingPct,
    usedPct,
    resetTime,
    resetMs,
    resetInText: formatResetCountdown(resetMs, nowMs),
    disabled: Boolean(raw.disabled)
  };
}

export function parseQuotaSummaryResponse(rawRes, nowMs = Date.now()) {
  if (!rawRes || typeof rawRes !== "object") return null;
  const root = rawRes.response && typeof rawRes.response === "object" ? rawRes.response : rawRes;
  const rawGroups = Array.isArray(root.groups) ? root.groups : [];
  const groups = [];

  for (const g of rawGroups) {
    if (!g || typeof g !== "object") continue;
    const rawBuckets = Array.isArray(g.buckets) ? g.buckets : [];
    const buckets = rawBuckets.map((b) => normalizeBucket(b, nowMs)).filter(Boolean);
    if (buckets.length === 0) continue;
    const info = classifyGroupKey(g.displayName, g.description, buckets.map((b) => b.bucketId));
    const h5 = buckets.find((b) => b.windowKind === "5h") || null;
    const weekly = buckets.find((b) => b.windowKind === "weekly") || null;
    groups.push({
      key: info.key,
      label: info.label,
      rawDisplayName: String(g.displayName || ""),
      description: String(g.description || ""),
      h5,
      weekly,
      buckets
    });
  }

  if (groups.length === 0) return null;
  groups.sort((a, b) => {
    const rank = (k) => (k === "gemini" ? 0 : k === "claude_gpt" ? 1 : 9);
    return rank(a.key) - rank(b.key);
  });
  return {
    ok: true,
    source: "quota_summary",
    fetchedAt: new Date(nowMs).toISOString(),
    fetchedAtMs: nowMs,
    description: String(root.description || ""),
    groups
  };
}

function parseUserStatusFallback(rawRes, nowMs = Date.now()) {
  const cfgs = rawRes?.userStatus?.cascadeModelConfigData?.clientModelConfigs;
  if (!Array.isArray(cfgs) || cfgs.length === 0) return null;
  const byGroup = new Map();
  for (const c of cfgs) {
    const qi = c?.quotaInfo;
    if (!qi || typeof qi !== "object" || (qi.remainingFraction === undefined && !qi.resetTime)) continue;
    const label = String(c.label || "");
    const info = classifyGroupKey(label, c.provider || "", [c.modelId || ""]);
    const frac = qi.remainingFraction !== undefined ? Number(qi.remainingFraction) : 0;
    const prev = byGroup.get(info.key);
    if (prev && prev.remainingFraction <= frac) continue;
    byGroup.set(info.key, {
      info,
      bucket: normalizeBucket({
        bucketId: `${info.key}-5h`,
        displayName: label,
        window: "5h",
        remainingFraction: frac,
        resetTime: qi.resetTime || ""
      }, nowMs)
    });
  }
  const groups = [];
  for (const { info, bucket } of byGroup.values()) {
    if (!bucket) continue;
    groups.push({
      key: info.key,
      label: info.label,
      rawDisplayName: info.label,
      description: "",
      h5: bucket,
      weekly: null,
      buckets: [bucket]
    });
  }
  if (groups.length === 0) return null;
  return {
    ok: true,
    source: "user_status_fallback",
    fetchedAt: new Date(nowMs).toISOString(),
    fetchedAtMs: nowMs,
    description: "",
    groups
  };
}

export async function fetchLiveQuotaSummary({ daemonDir, timeoutMs = 1500, force = false } = {}) {
  const nowMs = Date.now();
  if (!force && QUOTA_CACHE.value && nowMs - QUOTA_CACHE.at < QUOTA_CACHE_TTL_MS) {
    return QUOTA_CACHE.value;
  }

  const endpoints = collectRpcEndpoints(daemonDir);
  if (endpoints.length === 0) {
    return { ok: false, error: "no_alive_hub", groups: [] };
  }

  for (const ep of endpoints) {
    const res = await postJsonLocal({
      ...ep,
      pathname: "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary",
      body: {},
      timeoutMs
    });
    if (res.ok) {
      const parsed = parseQuotaSummaryResponse(res.data, nowMs);
      if (parsed) {
        QUOTA_CACHE.at = nowMs;
        QUOTA_CACHE.value = parsed;
        return parsed;
      }
    }
    const fb = await postJsonLocal({
      ...ep,
      pathname: "/exa.language_server_pb.LanguageServerService/GetUserStatus",
      body: { metadata: { ideName: "antigravity", extensionName: "antigravity", locale: "en" } },
      timeoutMs
    });
    if (fb.ok) {
      const parsedFb = parseUserStatusFallback(fb.data, nowMs);
      if (parsedFb) {
        QUOTA_CACHE.at = nowMs;
        QUOTA_CACHE.value = parsedFb;
        return parsedFb;
      }
    }
  }

  return { ok: false, error: "quota_unavailable", groups: [] };
}

export function classifyModelQuotaGroup(modelName = "") {
  const m = String(modelName || "").trim().toLowerCase();
  if (!m) return "gemini";
  if (/deepseek|qwen|glm|kimi|minimax|mistral|llama|doubao|step-|yi-|ernie|custom|ollama|local/i.test(m)) {
    return "external";
  }
  for (const rule of GROUP_RULES) {
    if (rule.re.test(m)) return rule.key;
  }
  return "external";
}

function extractCompactQuotaSnapshot(quota) {
  if (!quota || !quota.ok || !Array.isArray(quota.groups)) return null;
  const groups = {};
  for (const g of quota.groups) {
    groups[g.key] = {
      h5: g.h5 && g.h5.remainingFraction !== null ? g.h5.remainingFraction : null,
      h5ResetMs: g.h5 ? g.h5.resetMs : 0,
      weekly: g.weekly && g.weekly.remainingFraction !== null ? g.weekly.remainingFraction : null,
      weeklyResetMs: g.weekly ? g.weekly.resetMs : 0
    };
  }
  return {
    at: quota.fetchedAt || new Date().toISOString(),
    atMs: quota.fetchedAtMs || Date.now(),
    groups
  };
}

function cleanUserPromptPreview(raw) {
  let text = "";
  if (typeof raw === "string") text = raw;
  else if (raw && typeof raw === "object") {
    if (typeof raw.text === "string") text = raw.text;
    else if (Array.isArray(raw.parts)) text = raw.parts.map((p) => p?.text || "").join(" ");
  }
  const cleaned = redactSecrets(
    text
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
      .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/g, "")
      .replace(/<\/?USER_REQUEST>/g, "")
      .replace(/\s+/g, " ")
      .trim()
  );
  return cleaned.length > 68 ? cleaned.slice(0, 67) + "…" : cleaned;
}

function readTranscriptTextBounded(filePath, maxBytes = MAX_TRANSCRIPT_SCAN_BYTES) {
  const stat = fs.statSync(filePath);
  if (stat.size <= maxBytes) {
    return { text: fs.readFileSync(filePath, "utf8"), truncated: false, size: stat.size, mtimeMs: stat.mtimeMs };
  }
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const readLen = fs.readSync(fd, buf, 0, maxBytes, stat.size - maxBytes);
    return {
      text: buf.subarray(0, readLen).toString("utf8"),
      truncated: true,
      size: stat.size,
      mtimeMs: stat.mtimeMs
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 解析 transcript.jsonl，按 USER_INPUT 拆分为每一轮（Turn）的精确 Token 账单。
 */
export function analyzeConversationTurns(transcriptPath, { maxTurns = 200 } = {}) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return {
      found: false,
      turns: [],
      totals: {
        turnCount: 0,
        llmCalls: 0,
        toolCalls: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        billedTokens: 0,
        cacheHitRate: null,
        lastModel: ""
      }
    };
  }

  let rawInfo;
  try {
    rawInfo = readTranscriptTextBounded(transcriptPath);
  } catch {
    return { found: false, turns: [], totals: { turnCount: 0, llmCalls: 0, toolCalls: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, billedTokens: 0, cacheHitRate: null, lastModel: "" } };
  }

  const lines = rawInfo.text.split(/\r?\n/);
  const startIdx = rawInfo.truncated ? 1 : 0;
  const turns = [];
  let cur = null;
  let lastCompactSeen = false;

  const finalizeTurn = (t) => {
    if (!t) return;
    const totalIn = t.inputTokens + t.cacheReadTokens;
    t.totalTokens = totalIn + t.outputTokens;
    t.billedTokens = t.inputTokens + t.outputTokens;
    t.cacheHitRate = totalIn > 0 ? Number(((t.cacheReadTokens / totalIn) * 100).toFixed(1)) : null;
    t.quotaGroup = classifyModelQuotaGroup(t.model);
    if (t.startedAt && t.endedAt) {
      const d = Date.parse(t.endedAt) - Date.parse(t.startedAt);
      t.durationMs = Number.isFinite(d) && d >= 0 ? d : null;
    }
    turns.push(t);
  };

  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || line[0] !== "{") continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    const type = String(rec?.type || "");
    const step = Number.isFinite(Number(rec?.step_index)) ? Number(rec.step_index) : i;
    const createdAt = typeof rec?.created_at === "string" ? rec.created_at : "";

    if (type === "CHECKPOINT") {
      lastCompactSeen = true;
      continue;
    }

    if (type === "USER_INPUT") {
      if (cur) finalizeTurn(cur);
      const preview = cleanUserPromptPreview(rec.content ?? rec.text ?? "");
      const isCompactCmd = /^\/compact(\s|$)/i.test(preview);
      cur = {
        turnIndex: turns.length + 1,
        stepStart: step,
        stepEnd: step,
        startedAt: createdAt,
        endedAt: createdAt,
        durationMs: null,
        promptPreview: preview || "(空输入 / 附件)",
        isCompactCmd,
        afterCheckpoint: lastCompactSeen,
        model: "",
        quotaGroup: "gemini",
        llmCalls: 0,
        toolCalls: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        billedTokens: 0,
        cacheHitRate: null,
        peakContextTokens: 0
      };
      lastCompactSeen = false;
      continue;
    }

    if (type === "PLANNER_RESPONSE") {
      if (!cur) {
        // 日志被截断或从中断恢复：自动补一个起始轮次
        cur = {
          turnIndex: turns.length + 1,
          stepStart: step,
          stepEnd: step,
          startedAt: createdAt,
          endedAt: createdAt,
          durationMs: null,
          promptPreview: "(续接轮次)",
          isCompactCmd: false,
          afterCheckpoint: lastCompactSeen,
          model: "",
          quotaGroup: "gemini",
          llmCalls: 0,
          toolCalls: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          billedTokens: 0,
          cacheHitRate: null,
          peakContextTokens: 0
        };
        lastCompactSeen = false;
      }
      cur.stepEnd = step;
      if (createdAt) cur.endedAt = createdAt;
      if (typeof rec.model === "string" && rec.model.trim()) {
        cur.model = rec.model.trim();
      }
      cur.llmCalls += 1;
      if (Array.isArray(rec.tool_calls)) {
        cur.toolCalls += rec.tool_calls.length;
      }
      const inp = Number(rec.input_tokens);
      const cache = Number(rec.cache_read_tokens);
      const out = Number(rec.output_tokens);
      const validIn = Number.isFinite(inp) && inp > 0 ? inp : 0;
      const validCache = Number.isFinite(cache) && cache > 0 ? cache : 0;
      const validOut = Number.isFinite(out) && out > 0 ? out : 0;
      cur.inputTokens += validIn;
      cur.cacheReadTokens += validCache;
      cur.outputTokens += validOut;
      if (validIn + validCache > 0) {
        cur.peakContextTokens = validIn + validCache;
      }
    }
  }
  if (cur) finalizeTurn(cur);

  // 过滤无实质调用的纯 /compact 命令（但保留真实对话轮）
  const meaningful = turns.filter((t) => !(t.isCompactCmd && t.llmCalls === 0));
  meaningful.forEach((t, idx) => { t.turnIndex = idx + 1; });

  const totals = {
    turnCount: meaningful.length,
    llmCalls: 0,
    toolCalls: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    billedTokens: 0,
    cacheHitRate: null,
    lastModel: ""
  };
  for (const t of meaningful) {
    totals.llmCalls += t.llmCalls;
    totals.toolCalls += t.toolCalls;
    totals.inputTokens += t.inputTokens;
    totals.cacheReadTokens += t.cacheReadTokens;
    totals.outputTokens += t.outputTokens;
    totals.totalTokens += t.totalTokens;
    totals.billedTokens += t.billedTokens;
    if (t.model) totals.lastModel = t.model;
  }
  const totalPromptAll = totals.inputTokens + totals.cacheReadTokens;
  totals.cacheHitRate = totalPromptAll > 0 ? Number(((totals.cacheReadTokens / totalPromptAll) * 100).toFixed(1)) : null;

  const sliced = meaningful.length > maxTurns ? meaningful.slice(-maxTurns) : meaningful;
  return {
    found: true,
    truncated: rawInfo.truncated,
    totalTurnCount: meaningful.length,
    mtimeMs: rawInfo.mtimeMs,
    turns: sliced,
    totals
  };
}

function computeBucketDelta(beforeVal, beforeResetMs, afterVal, afterResetMs) {
  if (beforeVal === null || beforeVal === undefined || afterVal === null || afterVal === undefined) {
    return { deltaPct: null, resetCrossed: false };
  }
  const resetChanged =
    beforeResetMs > 0 &&
    afterResetMs > 0 &&
    Math.abs(afterResetMs - beforeResetMs) > 60000;
  const rawDiff = (Number(beforeVal) - Number(afterVal)) * 100;
  if (resetChanged && rawDiff < 0) {
    return { deltaPct: null, resetCrossed: true };
  }
  if (rawDiff < -0.5) {
    return { deltaPct: null, resetCrossed: true };
  }
  const clamped = rawDiff < 0 ? 0 : rawDiff;
  return { deltaPct: Number(clamped.toFixed(3)), resetCrossed: false };
}

function pruneLedger(ledger, nowMs = Date.now()) {
  // 清理过期 pending
  for (const [cid, p] of Object.entries(ledger.pending || {})) {
    const startedMs = Number(p?.startedAtMs) || 0;
    if (!startedMs || nowMs - startedMs > PENDING_STALE_MS * 3) {
      delete ledger.pending[cid];
    }
  }
  // 限制保留的会话数
  const entries = Object.entries(ledger.conversations || {});
  if (entries.length > MAX_LEDGER_CONVERSATIONS) {
    entries.sort((a, b) => (Number(b[1]?.updatedAtMs) || 0) - (Number(a[1]?.updatedAtMs) || 0));
    const next = {};
    for (const [cid, val] of entries.slice(0, MAX_LEDGER_CONVERSATIONS)) {
      next[cid] = val;
    }
    ledger.conversations = next;
  }
}

function readLastUserInputStep(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return "";
  try {
    const stat = fs.statSync(transcriptPath);
    const maxBytes = 512 * 1024;
    let text = "";
    let truncated = false;
    if (stat.size <= maxBytes) {
      text = fs.readFileSync(transcriptPath, "utf8");
    } else {
      const fd = fs.openSync(transcriptPath, "r");
      try {
        const buf = Buffer.allocUnsafe(maxBytes);
        const n = fs.readSync(fd, buf, 0, maxBytes, stat.size - maxBytes);
        text = buf.subarray(0, n).toString("utf8");
        truncated = true;
      } finally {
        fs.closeSync(fd);
      }
    }
    const lines = text.split(/\r?\n/);
    const startIdx = truncated ? 1 : 0;
    for (let i = lines.length - 1; i >= startIdx; i -= 1) {
      const line = lines[i];
      if (!line || !line.includes('"USER_INPUT"')) continue;
      try {
        const rec = JSON.parse(line);
        if (rec?.type === "USER_INPUT") {
          const step = Number.isFinite(Number(rec.step_index)) ? Number(rec.step_index) : i;
          return `step:${step}`;
        }
      } catch {}
    }
  } catch {}
  return "";
}

function pickGroupSnap(groupsObj, key) {
  if (!groupsObj) return null;
  if (groupsObj[key]) return groupsObj[key];
  const keys = Object.keys(groupsObj);
  return keys.length === 1 ? groupsObj[keys[0]] : null;
}

/**
 * 尝试用最新实时额度回填最近一条因服务端延迟扣费而标为 pendingSettle 的轮次记录。
 */
function settlePendingTurnIfReady(ledger, cid, latestQuotaSnap, nowMs = Date.now()) {
  if (!latestQuotaSnap?.groups) return false;
  const conv = ledger.conversations?.[cid];
  if (!conv || !Array.isArray(conv.turns) || conv.turns.length === 0) return false;
  const last = conv.turns[conv.turns.length - 1];
  if (!last || !last.pendingSettle || last.quotaGroup === "external") return false;
  if (nowMs - (Number(last.recordedAtMs) || 0) > PENDING_SETTLE_WINDOW_MS) {
    last.pendingSettle = false;
    return true;
  }
  const aSnap = pickGroupSnap(latestQuotaSnap.groups, last.quotaGroup);
  if (!aSnap) return false;
  const d5 = computeBucketDelta(last.before5hFrac, last.beforeH5ResetMs || 0, aSnap.h5, aSnap.h5ResetMs);
  const dw = computeBucketDelta(last.beforeWeeklyFrac, last.beforeWeeklyResetMs || 0, aSnap.weekly, aSnap.weeklyResetMs);
  if ((d5.deltaPct && d5.deltaPct > 0) || (dw.deltaPct && dw.deltaPct > 0) || d5.resetCrossed || dw.resetCrossed) {
    last.delta5hPct = d5.deltaPct;
    last.h5ResetCrossed = d5.resetCrossed;
    last.deltaWeeklyPct = dw.deltaPct;
    last.weeklyResetCrossed = dw.resetCrossed;
    last.after5hPct = aSnap.h5 !== null ? Number((aSnap.h5 * 100).toFixed(2)) : last.after5hPct;
    last.afterWeeklyPct = aSnap.weekly !== null ? Number((aSnap.weekly * 100).toFixed(2)) : last.afterWeeklyPct;
    last.pendingSettle = false;
    delete last.before5hFrac;
    delete last.beforeWeeklyFrac;
    delete last.beforeH5ResetMs;
    delete last.beforeWeeklyResetMs;
    return true;
  }
  return false;
}

/**
 * PreInvocation Hook 调用：每轮首次调用前拍下 5H / 周额度快照。
 * 关键防覆盖策略：以 transcript.jsonl 最新 USER_INPUT 的 step_index 作为不可变轮次主键
 * （一轮内无论调多少步工具、initialNumSteps 如何递增、耗时多久，均绝不覆盖起点快照）。
 */
export async function recordTurnStart({
  conversationId,
  userTurnKey = null,
  transcriptPath = "",
  presetId = "",
  presetName = "",
  dataDir,
  daemonDir,
  brainDir,
  timeoutMs = 650,
  nowMs = Date.now()
} = {}) {
  const cid = String(conversationId || "").trim();
  if (!cid || cid === "__empty__") return { skipped: "no_conversation_id" };

  const tPath =
    transcriptPath ||
    path.join(brainDir || DEFAULT_BRAIN_DIR, cid, ".system_generated", "logs", "transcript.jsonl");

  const ledger = loadUsageLedger(dataDir);
  const existing = ledger.pending[cid];
  const turnStepKey = readLastUserInputStep(tPath);
  const turnKeyStr = userTurnKey !== null && userTurnKey !== undefined ? String(userTurnKey) : "";

  if (existing && existing.beforeQuota) {
    const age = nowMs - (Number(existing.startedAtMs) || 0);
    // 1) 若 transcript 最后一条 USER_INPUT 步号未变，说明仍处于同一用户轮次的多步工具调用中，绝对不覆盖起点快照
    if (turnStepKey && existing.turnStepKey && existing.turnStepKey === turnStepKey && age < PENDING_STALE_MS) {
      return { skipped: "same_turn_already_captured" };
    }
    // 2) 若尚未落盘 USER_INPUT 或无法读取，但 pending 尚未被 Stop 结算且未超时，同样不覆盖起点快照
    if ((!turnStepKey || !existing.turnStepKey) && age < PENDING_STALE_MS) {
      return { skipped: "same_turn_already_captured" };
    }
    // 3) 兼容旧测试传固定 userTurnKey
    if (turnKeyStr && existing.userTurnKey === turnKeyStr && age < PENDING_STALE_MS) {
      return { skipped: "same_turn_already_captured" };
    }
  }

  const quota = await fetchLiveQuotaSummary({ daemonDir, timeoutMs, force: true });
  const beforeQuota = extractCompactQuotaSnapshot(quota);

  // 若上一轮因服务端延迟扣费标了 pendingSettle，趁本轮开始前的最新快照顺手回填上一轮差分
  if (beforeQuota) {
    settlePendingTurnIfReady(ledger, cid, beforeQuota, nowMs);
  }

  // 检查同时是否有其他活跃会话正在执行
  let concurrentOthers = 0;
  for (const [otherCid, p] of Object.entries(ledger.pending || {})) {
    if (otherCid === cid) continue;
    if (nowMs - (Number(p?.startedAtMs) || 0) < 15 * 60 * 1000) {
      concurrentOthers += 1;
    }
  }

  ledger.pending[cid] = {
    conversationId: cid,
    turnStepKey,
    userTurnKey: turnKeyStr,
    startedAt: new Date(nowMs).toISOString(),
    startedAtMs: nowMs,
    presetId: String(presetId || ""),
    presetName: String(presetName || ""),
    concurrentAtStart: concurrentOthers > 0,
    beforeQuota
  };
  pruneLedger(ledger, nowMs);
  saveUsageLedger(ledger, dataDir);
  return { ok: true, capturedQuota: Boolean(beforeQuota), turnStepKey, concurrent: concurrentOthers > 0 };
}

/**
 * Stop Hook 调用：本轮结束后拍下结束额度快照，计算本轮 5H / 周额度差分并落盘。
 * 若首查差分恰为 0% 且本轮有真实官方模型消耗，自动延迟复查一次对抗服务端记账延迟。
 */
export async function recordTurnEnd({
  conversationId,
  transcriptPath = "",
  presetId = "",
  presetName = "",
  dataDir,
  daemonDir,
  brainDir,
  timeoutMs = 1200,
  retryDelayMs = STOP_QUOTA_RETRY_DELAY_MS,
  nowMs = Date.now()
} = {}) {
  const cid = String(conversationId || "").trim();
  if (!cid || cid === "__empty__") return { skipped: "no_conversation_id" };

  const tPath =
    transcriptPath ||
    path.join(brainDir || DEFAULT_BRAIN_DIR, cid, ".system_generated", "logs", "transcript.jsonl");

  const ledger = loadUsageLedger(dataDir);
  const pending = ledger.pending[cid] || null;
  let quota = await fetchLiveQuotaSummary({ daemonDir, timeoutMs, force: true });
  let afterQuota = extractCompactQuotaSnapshot(quota);

  // 检查结束瞬间是否仍有其他并发活跃会话
  let concurrentOthers = 0;
  for (const [otherCid, p] of Object.entries(ledger.pending || {})) {
    if (otherCid === cid) continue;
    if (nowMs - (Number(p?.startedAtMs) || 0) < 15 * 60 * 1000) {
      concurrentOthers += 1;
    }
  }

  const parsed = analyzeConversationTurns(tPath, { maxTurns: 200 });
  const latestTurn = parsed.found && parsed.turns.length > 0 ? parsed.turns[parsed.turns.length - 1] : null;
  const model = latestTurn?.model || "";
  const quotaGroup = latestTurn ? latestTurn.quotaGroup : classifyModelQuotaGroup(model);

  const beforeGroups = pending?.beforeQuota?.groups || null;

  const evalDelta = (afterGroupsObj) => {
    let d5h = null;
    let dWk = null;
    let h5Cross = false;
    let wkCross = false;
    let a5hPct = null;
    let aWkPct = null;
    let bSnap = null;
    let aSnap = null;
    if (quotaGroup === "external") {
      d5h = 0;
      dWk = 0;
    } else {
      bSnap = pickGroupSnap(beforeGroups, quotaGroup);
      aSnap = pickGroupSnap(afterGroupsObj, quotaGroup);
      if (aSnap) {
        a5hPct = aSnap.h5 !== null ? Number((aSnap.h5 * 100).toFixed(2)) : null;
        aWkPct = aSnap.weekly !== null ? Number((aSnap.weekly * 100).toFixed(2)) : null;
      }
      if (bSnap && aSnap) {
        const d5 = computeBucketDelta(bSnap.h5, bSnap.h5ResetMs, aSnap.h5, aSnap.h5ResetMs);
        const dw = computeBucketDelta(bSnap.weekly, bSnap.weeklyResetMs, aSnap.weekly, aSnap.weeklyResetMs);
        d5h = d5.deltaPct;
        h5Cross = d5.resetCrossed;
        dWk = dw.deltaPct;
        wkCross = dw.resetCrossed;
      }
    }
    return { d5h, dWk, h5Cross, wkCross, a5hPct, aWkPct, bSnap, aSnap };
  };

  let res = evalDelta(afterQuota?.groups || null);

  // 抗服务端延迟扣费：若官方模型本轮有真实 Token 消耗，但 Stop 瞬间读到 0% 差分，等待 retryDelayMs 后复查一次
  const shouldRetryQuota =
    quotaGroup !== "external" &&
    (latestTurn?.totalTokens || 0) > 0 &&
    res.bSnap &&
    res.aSnap &&
    res.d5h === 0 &&
    res.dWk === 0 &&
    !res.h5Cross &&
    !res.wkCross &&
    Number(retryDelayMs) > 0;

  if (shouldRetryQuota) {
    await new Promise((r) => setTimeout(r, Math.min(5000, Number(retryDelayMs))));
    const quota2 = await fetchLiveQuotaSummary({ daemonDir, timeoutMs, force: true });
    const afterQuota2 = extractCompactQuotaSnapshot(quota2);
    if (afterQuota2) {
      afterQuota = afterQuota2;
      res = evalDelta(afterQuota2.groups);
    }
  }

  const stillPendingSettle =
    quotaGroup !== "external" &&
    (latestTurn?.totalTokens || 0) > 0 &&
    Boolean(res.bSnap) &&
    res.d5h === 0 &&
    res.dWk === 0 &&
    !res.h5Cross &&
    !res.wkCross;

  if (!ledger.conversations[cid]) {
    ledger.conversations[cid] = { updatedAtMs: nowMs, turns: [] };
  }
  const convEntry = ledger.conversations[cid];
  convEntry.updatedAtMs = nowMs;
  if (!Array.isArray(convEntry.turns)) convEntry.turns = [];

  const record = {
    turnIndex: latestTurn ? latestTurn.turnIndex : convEntry.turns.length + 1,
    stepStart: latestTurn ? latestTurn.stepStart : null,
    stepEnd: latestTurn ? latestTurn.stepEnd : null,
    recordedAt: new Date(nowMs).toISOString(),
    recordedAtMs: nowMs,
    model,
    quotaGroup,
    presetId: String(pending?.presetId || presetId || ""),
    presetName: String(pending?.presetName || presetName || ""),
    delta5hPct: res.d5h,
    deltaWeeklyPct: res.dWk,
    h5ResetCrossed: res.h5Cross,
    weeklyResetCrossed: res.wkCross,
    after5hPct: res.a5hPct,
    afterWeeklyPct: res.aWkPct,
    pendingSettle: stillPendingSettle,
    ...(stillPendingSettle && res.bSnap
      ? {
          before5hFrac: res.bSnap.h5,
          beforeWeeklyFrac: res.bSnap.weekly,
          beforeH5ResetMs: res.bSnap.h5ResetMs || 0,
          beforeWeeklyResetMs: res.bSnap.weeklyResetMs || 0
        }
      : {}),
    concurrent: Boolean(pending?.concurrentAtStart || concurrentOthers > 0),
    inputTokens: latestTurn ? latestTurn.inputTokens : 0,
    cacheReadTokens: latestTurn ? latestTurn.cacheReadTokens : 0,
    outputTokens: latestTurn ? latestTurn.outputTokens : 0,
    totalTokens: latestTurn ? latestTurn.totalTokens : 0
  };

  // 按 stepStart（优先）或 turnIndex 去重更新
  const existIdx = convEntry.turns.findIndex((it) => {
    if (record.stepStart !== null && it.stepStart !== null) {
      return it.stepStart === record.stepStart;
    }
    return it.turnIndex === record.turnIndex;
  });
  if (existIdx >= 0) {
    // 若同轮再次结算，保留原 delta（或当新值更完整时累加/替换）
    const prev = convEntry.turns[existIdx];
    const mergedDelta5h =
      prev.delta5hPct !== null && record.delta5hPct !== null && pending
        ? Number((prev.delta5hPct + record.delta5hPct).toFixed(3))
        : (record.delta5hPct ?? prev.delta5hPct);
    const mergedDeltaWeekly =
      prev.deltaWeeklyPct !== null && record.deltaWeeklyPct !== null && pending
        ? Number((prev.deltaWeeklyPct + record.deltaWeeklyPct).toFixed(3))
        : (record.deltaWeeklyPct ?? prev.deltaWeeklyPct);
    convEntry.turns[existIdx] = {
      ...prev,
      ...record,
      delta5hPct: mergedDelta5h,
      deltaWeeklyPct: mergedDeltaWeekly
    };
  } else {
    convEntry.turns.push(record);
    if (convEntry.turns.length > MAX_LEDGER_TURNS_PER_CONV) {
      convEntry.turns = convEntry.turns.slice(-MAX_LEDGER_TURNS_PER_CONV);
    }
  }

  delete ledger.pending[cid];
  pruneLedger(ledger, nowMs);
  saveUsageLedger(ledger, dataDir);

  return {
    ok: true,
    turnIndex: record.turnIndex,
    delta5hPct: record.delta5hPct,
    deltaWeeklyPct: record.deltaWeeklyPct,
    quotaGroup
  };
}

function readConversationFirstPrompt(transcriptPath) {
  try {
    const fd = fs.openSync(transcriptPath, "r");
    try {
      const buf = Buffer.allocUnsafe(64 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const lines = buf.subarray(0, n).toString("utf8").split(/\r?\n/);
      for (const line of lines) {
        if (!line || !line.includes('"USER_INPUT"')) continue;
        try {
          const rec = JSON.parse(line);
          if (rec?.type === "USER_INPUT") {
            const p = cleanUserPromptPreview(rec.content ?? rec.text ?? "");
            if (p && !/^\/compact(\s|$)/i.test(p)) return p;
          }
        } catch {}
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {}
  return "";
}

export function listRecentConversations({ brainDir, limit = 25 } = {}) {
  const root = brainDir || DEFAULT_BRAIN_DIR;
  if (!fs.existsSync(root)) return [];
  const items = [];
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const cid = e.name;
    if (!/^[0-9a-f-]{16,}$/i.test(cid)) continue;
    const tp = path.join(root, cid, ".system_generated", "logs", "transcript.jsonl");
    try {
      const st = fs.statSync(tp);
      if (st.size <= 0) continue;
      items.push({ id: cid, transcriptPath: tp, mtimeMs: st.mtimeMs, size: st.size });
    } catch {}
  }
  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return items.slice(0, limit).map((it) => ({
    id: it.id,
    shortId: it.id.slice(0, 8),
    title: readConversationFirstPrompt(it.transcriptPath) || `会话 ${it.id.slice(0, 8)}`,
    updatedAt: new Date(it.mtimeMs).toISOString(),
    mtimeMs: it.mtimeMs
  }));
}

export function clearUsageLedger({ conversationId = "", dataDir } = {}) {
  const ledger = loadUsageLedger(dataDir);
  const cid = String(conversationId || "").trim();
  if (cid) {
    delete ledger.conversations[cid];
    delete ledger.pending[cid];
  } else {
    ledger.conversations = {};
    ledger.pending = {};
  }
  saveUsageLedger(ledger, dataDir);
  return { ok: true, cleared: cid || "all" };
}

/**
 * 面向 Sidecar UI 的综合报告：实时 5H / 周额度 + 当前（或指定）会话每轮 Token 与额度差分账单 + 最近会话列表。
 */
export async function getUsageReport({
  conversationId = "",
  dataDir,
  brainDir,
  daemonDir,
  forceQuota = false,
  fetchQuota = null
} = {}) {
  const root = brainDir || DEFAULT_BRAIN_DIR;
  const recentConversations = listRecentConversations({ brainDir: root, limit: 25 });
  const rawCid = String(conversationId || "").trim();
  const safeCid = rawCid && /^[A-Za-z0-9_-]{1,128}$/.test(rawCid) ? rawCid : "";
  let targetCid = safeCid;
  let emptyNewSession = false;

  if (rawCid === "__empty__") {
    emptyNewSession = true;
    targetCid = "";
  } else if (!rawCid && recentConversations.length > 0) {
    targetCid = recentConversations[0].id;
  }

  const quota =
    typeof fetchQuota === "function"
      ? await fetchQuota({ daemonDir, timeoutMs: 1500, force: forceQuota })
      : await fetchLiveQuotaSummary({ daemonDir, timeoutMs: 1500, force: forceQuota });
  const ledger = loadUsageLedger(dataDir);

  // 打开/刷新面板时，如果本会话最新一轮处于延迟结算等待且没有新一轮正在进行，自动尝试回填延迟扣费差分
  if (targetCid && quota?.ok && !ledger.pending?.[targetCid]) {
    const snap = extractCompactQuotaSnapshot(quota);
    if (snap && settlePendingTurnIfReady(ledger, targetCid, snap, Date.now())) {
      saveUsageLedger(ledger, dataDir);
    }
  }

  if (!targetCid) {
    return {
      ok: true,
      conversationId: "",
      emptyNewSession,
      quota,
      recentConversations,
      totals: {
        turnCount: 0,
        llmCalls: 0,
        toolCalls: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        billedTokens: 0,
        cacheHitRate: null,
        totalDelta5hPct: 0,
        totalDeltaWeeklyPct: 0,
        trackedQuotaTurns: 0,
        lastModel: ""
      },
      turns: []
    };
  }

  const transcriptPath = path.join(root, targetCid, ".system_generated", "logs", "transcript.jsonl");
  const parsed = analyzeConversationTurns(transcriptPath, { maxTurns: 200 });
  const ledgerTurns = Array.isArray(ledger.conversations?.[targetCid]?.turns)
    ? ledger.conversations[targetCid].turns
    : [];

  const byStep = new Map();
  const byTurnIdx = new Map();
  for (const lt of ledgerTurns) {
    if (lt.stepStart !== null && lt.stepStart !== undefined) byStep.set(lt.stepStart, lt);
    if (lt.turnIndex) byTurnIdx.set(lt.turnIndex, lt);
  }

  let totalDelta5h = 0;
  let totalDeltaWeekly = 0;
  let trackedQuotaTurns = 0;

  const mergedTurns = parsed.turns.map((t) => {
    const matched = byStep.get(t.stepStart) || byTurnIdx.get(t.turnIndex) || null;
    const isExt = t.quotaGroup === "external";
    const delta5hPct = matched ? matched.delta5hPct : (isExt ? 0 : null);
    const deltaWeeklyPct = matched ? matched.deltaWeeklyPct : (isExt ? 0 : null);
    if (matched && typeof delta5hPct === "number" && Number.isFinite(delta5hPct)) {
      totalDelta5h += delta5hPct;
      trackedQuotaTurns += 1;
    }
    if (matched && typeof deltaWeeklyPct === "number" && Number.isFinite(deltaWeeklyPct)) {
      totalDeltaWeekly += deltaWeeklyPct;
    }
    return {
      ...t,
      presetId: matched?.presetId || "",
      presetName: matched?.presetName || "",
      delta5hPct,
      deltaWeeklyPct,
      h5ResetCrossed: Boolean(matched?.h5ResetCrossed),
      weeklyResetCrossed: Boolean(matched?.weeklyResetCrossed),
      after5hPct: matched?.after5hPct ?? null,
      afterWeeklyPct: matched?.afterWeeklyPct ?? null,
      pendingSettle: Boolean(matched?.pendingSettle),
      concurrent: Boolean(matched?.concurrent)
    };
  });

  const activePending = Boolean(ledger.pending?.[targetCid]);
  let remaining5hPct = quota?.h5?.remainingPct ?? quota?.fiveHour?.remainingPct ?? null;
  if (remaining5hPct === null && Array.isArray(quota?.groups) && quota.groups.length > 0) {
    // 优先匹配当前会话最近一轮使用的 quotaGroup，否则取剩余比例最低的有效 5H 桶
    const lastNonExtTurn = [...mergedTurns].reverse().find((t) => t?.quotaGroup && t.quotaGroup !== "external");
    const preferredGroup = lastNonExtTurn
      ? quota.groups.find((g) => g?.key === lastNonExtTurn.quotaGroup && typeof g?.h5?.remainingPct === "number")
      : null;
    if (preferredGroup) {
      remaining5hPct = preferredGroup.h5.remainingPct;
    } else {
      const validPcts = quota.groups
        .map((g) => g?.h5?.remainingPct)
        .filter((v) => typeof v === "number" && Number.isFinite(v));
      if (validPcts.length > 0) {
        remaining5hPct = Math.min(...validPcts);
      }
    }
  }
  const burnRateSummary = computeBurnRateAndSummary(ledger, { remaining5hPct });

  return {
    ok: true,
    conversationId: targetCid,
    emptyNewSession: !parsed.found && Boolean(targetCid),
    turnInProgress: activePending,
    quota,
    burnRateSummary,
    recentConversations,
    totals: {
      ...parsed.totals,
      totalDelta5hPct: Number(totalDelta5h.toFixed(3)),
      totalDeltaWeeklyPct: Number(totalDeltaWeekly.toFixed(3)),
      trackedQuotaTurns
    },
    turns: mergedTurns
  };
}

/**
 * 跨会话日/周汇总与 5H 滚动窗口燃烧速率预测（Wave 2 P1 · 借鉴 ccusage）
 */
export function computeBurnRateAndSummary(ledger, { nowMs = Date.now(), windowMinutes = 30, remaining5hPct = null } = {}) {
  const convs = ledger?.conversations && typeof ledger.conversations === "object" ? Object.values(ledger.conversations) : [];
  const startOfDay = new Date(nowMs);
  startOfDay.setHours(0, 0, 0, 0);
  const dayStartMs = startOfDay.getTime();
  const weekStartMs = nowMs - 7 * 24 * 3600 * 1000;
  const burnWindowMs = Math.max(5, Number(windowMinutes) || 30) * 60 * 1000;
  const burnStartMs = nowMs - burnWindowMs;

  const today = { turns: 0, inputTokens: 0, outputTokens: 0, delta5hPct: 0 };
  const thisWeek = { turns: 0, inputTokens: 0, outputTokens: 0, deltaWeeklyPct: 0 };
  let recent5hDelta = 0;
  let recentTurns = 0;

  for (const c of convs) {
    const turns = Array.isArray(c?.turns) ? c.turns : [];
    for (const t of turns) {
      const ts = Number(t.endedAtMs || t.startedAtMs || Date.parse(t.endedAt || t.startedAt || "") || 0);
      if (!ts) continue;
      const inTok = Math.max(0, Number(t.inputTokens || 0));
      const outTok = Math.max(0, Number(t.outputTokens || 0));
      const d5 = Math.max(0, Number(t.delta5hPct || 0));
      const dw = Math.max(0, Number(t.deltaWeeklyPct || 0));

      if (ts >= weekStartMs) {
        thisWeek.turns += 1;
        thisWeek.inputTokens += inTok;
        thisWeek.outputTokens += outTok;
        thisWeek.deltaWeeklyPct += dw;
      }
      if (ts >= dayStartMs) {
        today.turns += 1;
        today.inputTokens += inTok;
        today.outputTokens += outTok;
        today.delta5hPct += d5;
      }
      if (ts >= burnStartMs && ts <= nowMs) {
        recent5hDelta += d5;
        recentTurns += 1;
      }
    }
  }

  const windowHours = burnWindowMs / 3600000;
  const pctPerHour = windowHours > 0 ? Number((recent5hDelta / windowHours).toFixed(2)) : 0;
  const rem = Number.isFinite(Number(remaining5hPct)) ? Math.max(0, Number(remaining5hPct)) : null;
  const estimatedMinutesRemaining =
    rem !== null && pctPerHour > 0 ? Math.round((rem / pctPerHour) * 60) : null;

  return {
    today: { ...today, delta5hPct: Number(today.delta5hPct.toFixed(2)) },
    thisWeek: { ...thisWeek, deltaWeeklyPct: Number(thisWeek.deltaWeeklyPct.toFixed(2)) },
    burnRate5h: {
      windowMinutes: Math.round(burnWindowMs / 60000),
      recentTurns,
      recentDelta5hPct: Number(recent5hDelta.toFixed(2)),
      pctPerHour,
      estimatedMinutesRemaining
    }
  };
}
