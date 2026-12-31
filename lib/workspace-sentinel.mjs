// 苍蓝罗盘 · 按工作区单独设置自动压缩与提醒（零第三方依赖 ESM 纯模块）
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 规范化工作区路径：清理空白/引号，解码 file:/// URI，path.resolve，去除末尾多余斜杠（根目录保留）。
 * 返回 { displayPath, key }；key 在 win32 下转小写用于精确匹配与去重。
 */
export function normalizeWorkspacePath(rawPath) {
  let s = String(rawPath ?? "").trim();
  if (!s) return { displayPath: "", key: "" };
  s = s.replace(/^["']+|["']+$/g, "").trim();
  if (!s) return { displayPath: "", key: "" };
  if (/^file:\/\//i.test(s)) {
    try {
      s = decodeURIComponent(s.replace(/^file:\/\//i, ""));
      if (/^\/[A-Za-z]:/.test(s)) s = s.slice(1);
    } catch {
      s = s.replace(/^file:\/\//i, "");
    }
  }
  let resolved = path.resolve(s);
  if (process.platform === "win32" && /^[a-z]:/.test(resolved)) {
    resolved = resolved[0].toUpperCase() + resolved.slice(1);
  }
  const root = path.parse(resolved).root || "";
  if (root && resolved.length > root.length) {
    resolved = resolved.replace(/[\\/]+$/, "") || root;
  }
  const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  return { displayPath: resolved, key };
}

/** 规范化工作区匹配键（win32 小写），空输入返回空串。 */
export function normalizeWorkspaceKey(rawPath) {
  return normalizeWorkspacePath(rawPath).key;
}

/**
 * 从 Hook 输入对象中提取工作区候选路径（已规范化、去重，保留顺序）。
 */
export function extractWorkspacePaths(input = {}) {
  const src = input && typeof input === "object" ? input : {};
  const raws = [];
  if (Array.isArray(src.workspacePaths)) {
    for (const p of src.workspacePaths) {
      if (typeof p === "string" || typeof p === "number") raws.push(p);
    }
  }
  for (const field of ["workspacePath", "workspace", "cwd"]) {
    if (src[field] !== undefined && src[field] !== null && typeof src[field] !== "object") {
      raws.push(src[field]);
    }
  }
  const seen = new Set();
  const out = [];
  for (const raw of raws) {
    const { displayPath, key } = normalizeWorkspacePath(raw);
    if (!displayPath || !key || seen.has(key)) continue;
    seen.add(key);
    out.push(displayPath);
  }
  return out;
}

function normalizeBoolOrInherit(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "boolean") return value;
  return null;
}

function normalizePercentOrInherit(value, min, max) {
  if (value === undefined || value === null || value === "") return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.max(min, Math.min(max, Math.round(num)));
}

const SAFE_CONV_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function isSafeConversationOverrideId(cid) {
  return SAFE_CONV_ID_RE.test(cid) && !["__proto__", "constructor", "prototype"].includes(cid);
}

export function normalizeConversationOverrideRule(rawRule = {}, rawCid = "") {
  const src = rawRule && typeof rawRule === "object" ? rawRule : {};
  return {
    label: String(src.label ?? "").trim() || String(rawCid || "").slice(0, 8),
    enabled: src.enabled != null && src.enabled !== "" ? Boolean(src.enabled) : true,
    remindersEnabled: normalizeBoolOrInherit(src.remindersEnabled),
    autoCompactEnabled: normalizeBoolOrInherit(src.autoCompactEnabled),
    autoResumeAfterCompact: normalizeBoolOrInherit(src.autoResumeAfterCompact),
    warnPercent: normalizePercentOrInherit(src.warnPercent, 10, 90),
    criticalPercent: normalizePercentOrInherit(src.criticalPercent, 15, 95)
  };
}

export function normalizeConversationOverrides(rawMap = {}) {
  const out = {};
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return out;
  for (const [cid, rule] of Object.entries(rawMap)) {
    if (isSafeConversationOverrideId(cid)) out[cid] = normalizeConversationOverrideRule(rule, cid);
  }
  return out;
}

/**
 * 校验并规范化单条工作区覆盖规则。undefined/null/"" 一律归一化为 null（继承全局）。
 */
export function normalizeWorkspaceOverrideRule(rawRule = {}, rawPath = "") {
  const src = rawRule && typeof rawRule === "object" ? rawRule : {};
  const { displayPath } = normalizeWorkspacePath(rawPath);
  const defaultLabel = displayPath ? path.basename(displayPath) || displayPath : "";
  const label = String(src.label ?? "").trim() || defaultLabel;
  return {
    label,
    enabled: src.enabled !== undefined && src.enabled !== null && src.enabled !== "" ? Boolean(src.enabled) : true,
    sentinelEnabled: normalizeBoolOrInherit(src.sentinelEnabled),
    remindersEnabled: normalizeBoolOrInherit(src.remindersEnabled),
    autoCompactEnabled: normalizeBoolOrInherit(src.autoCompactEnabled),
    warnPercent: normalizePercentOrInherit(src.warnPercent, 10, 90),
    criticalPercent: normalizePercentOrInherit(src.criticalPercent, 15, 95),
    autoExtractToLanxi: normalizeBoolOrInherit(src.autoExtractToLanxi),
    autoRehydrateAfterCompact: normalizeBoolOrInherit(src.autoRehydrateAfterCompact),
    autoResumeAfterCompact: normalizeBoolOrInherit(src.autoResumeAfterCompact),
    conversationOverrides: normalizeConversationOverrides(src.conversationOverrides)
  };
}

/**
 * 规范化 { [workspacePath]: rule } 覆盖表，按规范化路径去重，键使用 displayPath。
 */
export function normalizeWorkspaceOverrides(rawOverrides = {}) {
  const src = rawOverrides && typeof rawOverrides === "object" && !Array.isArray(rawOverrides) ? rawOverrides : {};
  const seen = new Map(); // key -> displayPath
  const out = {};
  for (const [rawPath, rawRule] of Object.entries(src)) {
    if (rawPath === "__proto__" || rawPath === "constructor" || rawPath === "prototype") continue; // P1-8
    const { displayPath, key } = normalizeWorkspacePath(rawPath);
    if (!displayPath || !key) continue;
    const rule = normalizeWorkspaceOverrideRule(rawRule, displayPath);
    if (seen.has(key)) {
      // 同一工作区重复配置：后出现者覆盖前者（保持键为首个 displayPath 以稳定输出）
      out[seen.get(key)] = rule;
      continue;
    }
    seen.set(key, displayPath);
    out[displayPath] = rule;
  }
  return out;
}

/**
 * 精确匹配或目录前缀匹配（边界必须是路径分隔符），多条命中取最长前缀优先。
 * 返回 { workspacePath, rule } 或 null。
 */
export function matchWorkspaceOverride(overrides, workspacePaths = []) {
  const table = overrides && typeof overrides === "object" ? overrides : {};
  const paths = Array.isArray(workspacePaths) ? workspacePaths : [];
  if (!paths.length) return null;
  const keys = [...new Set(paths.map((p) => normalizeWorkspaceKey(p)).filter(Boolean))];
  if (!keys.length) return null;
  const sep = process.platform === "win32" ? "\\" : "/";
  let best = null;
  let bestLen = -1;
  for (const [wsPath, rule] of Object.entries(table)) {
    if (!rule || rule.enabled === false) continue;
    const { displayPath, key } = normalizeWorkspacePath(wsPath);
    if (!key) continue;
    const prefix = key.endsWith(sep) ? key : key + sep;
    for (const candidate of keys) {
      const hit = candidate === key || candidate.startsWith(prefix);
      if (!hit) continue;
      if (key.length > bestLen) {
        bestLen = key.length;
        best = { workspacePath: displayPath, rule };
      }
      break;
    }
  }
  return best;
}

function clampThresholds(cfg) {
  let critical = Number(cfg.criticalPercent);
  let warn = Number(cfg.warnPercent);
  if (!Number.isFinite(critical)) critical = 72;
  if (!Number.isFinite(warn)) warn = 55;
  critical = Math.max(15, critical);
  if (warn >= critical) {
    warn = Math.max(10, critical - 5);
  }
  cfg.criticalPercent = critical;
  cfg.warnPercent = warn;
}

/**
 * 合并全局 sentinel 与命中的工作区覆盖规则，返回生效配置（含元信息字段）。
 */
export function resolveEffectiveSentinel(baseSentinel = {}, workspacePaths = [], conversationId = "") {
  const base = baseSentinel && typeof baseSentinel === "object" ? baseSentinel : {};
  const eff = {
    ...base,
    remindersEnabled: base.remindersEnabled !== false,
    autoResumeAfterCompact: base.autoResumeAfterCompact !== false,
    autoResumePrompt: String(base.autoResumePrompt || "继续").trim() || "继续",
    autoResumeMaxStreak: Math.max(1, Math.min(10, Math.round(Number(base.autoResumeMaxStreak) || 3)))
  };
  const overrides = base.workspaceOverrides && typeof base.workspaceOverrides === "object" ? base.workspaceOverrides : {};
  let matched = matchWorkspaceOverride(overrides, workspacePaths);
  const cid = String(conversationId || "").trim();
  let matchedConv = null;
  if (isSafeConversationOverrideId(cid)) {
    // 路径已命中时只查该工作区，避免其他工作区的同名会话串用策略。
    const candidates = matched ? [[matched.workspacePath, matched.rule]] : Object.entries(overrides);
    for (const [workspacePath, parent] of candidates) {
      if (!parent || parent.enabled === false || !Object.hasOwn(parent.conversationOverrides || {}, cid)) continue;
      const rule = parent.conversationOverrides[cid];
      if (!rule || rule.enabled === false) continue;
      matched ??= { workspacePath: normalizeWorkspacePath(workspacePath).displayPath, rule: parent };
      matchedConv = { id: cid, rule };
      break;
    }
  }
  const parent = matched?.rule;
  if (typeof parent?.sentinelEnabled === "boolean") eff.enabled = parent.sentinelEnabled;
  if (typeof parent?.autoExtractToLanxi === "boolean") eff.autoExtractToLanxi = parent.autoExtractToLanxi;
  if (typeof parent?.autoRehydrateAfterCompact === "boolean") eff.autoRehydrateAfterCompact = parent.autoRehydrateAfterCompact;
  for (const rule of [parent, matchedConv?.rule]) {
    if (!rule) continue;
    for (const key of ["remindersEnabled", "autoCompactEnabled", "autoResumeAfterCompact"]) {
      if (typeof rule[key] === "boolean") eff[key] = rule[key];
    }
    if (eff.remindersEnabled !== false && Number.isFinite(rule.warnPercent)) {
      eff.warnPercent = rule.warnPercent;
    }
    // 自动压缩选「继承上级(null)」时严禁子级 criticalPercent 覆盖上级红线；
    // 仅当本层显式开启自动压缩，或显式关闭自动压缩且开启提醒（仅作红线强提醒）时生效
    const allowCritical =
      rule.autoCompactEnabled === true ||
      (rule.autoCompactEnabled === false && eff.remindersEnabled !== false);
    if (allowCritical && Number.isFinite(rule.criticalPercent)) {
      eff.criticalPercent = rule.criticalPercent;
    }
  }
  clampThresholds(eff);
  eff.matchedWorkspace = matched?.workspacePath || "";
  eff.matchedLabel = String(parent?.label || "");
  eff.hasWorkspaceOverride = Boolean(matched);
  eff.matchedConversationId = matchedConv?.id || "";
  eff.matchedConversationLabel = String(matchedConv?.rule.label || "");
  eff.hasConversationOverride = Boolean(matchedConv);
  return eff;
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function discoverWorkspaceProjects(projectsDir) {
  const projects = new Map();
  const dir = projectsDir || path.join(process.env.USERPROFILE || os.homedir(), ".gemini", "config", "projects");
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return projects; }
  for (const entry of entries) {
    if (!entry.isFile() || !/\.json$/i.test(entry.name)) continue;
    try {
      const project = readJsonSafe(path.join(dir, entry.name));
      if (!project || project.sidecar === true) continue;
      const id = String(project.id || "").trim();
      const uri = project.folderUri || project.projectResources?.resources?.[0]?.folderUri;
      if (!id || typeof uri !== "string") continue;
      const { displayPath: workspacePath, key: workspaceKey } = normalizeWorkspacePath(uri);
      if (!workspaceKey) continue;
      const name = String(project.name || "").trim() || path.basename(workspacePath);
      projects.set(id, { id, name, workspacePath, workspaceKey });
    } catch { /* 跳过损坏的项目记录 */ }
  }
  return projects;
}

/**
 * 零依赖、fail-open 聚合本机已知工作区路径列表，按 normalizeWorkspaceKey 去重。
 * 返回 Array<{ path, label, source, hasOverride }>。
 */
export function discoverKnownWorkspaces({ signal, overrides, soulConfigPath, extraDirs, projects } = {}) {
  const results = [];
  const seen = new Set();

  const overrideKeys = new Set();
  const ovTable = overrides && typeof overrides === "object" ? overrides : {};
  for (const key of Object.keys(ovTable)) {
    const k = normalizeWorkspaceKey(key);
    if (k) overrideKeys.add(k);
  }

  const push = (rawPath, { label = "", source = "", hasOverride = false } = {}) => {
    const { displayPath, key } = normalizeWorkspacePath(rawPath);
    if (!displayPath || !key || seen.has(key)) return;
    seen.add(key);
    results.push({
      path: displayPath,
      label: String(label || path.basename(displayPath) || displayPath),
      source,
      hasOverride: hasOverride || overrideKeys.has(key)
    });
  };

  // 1) 已配置的覆盖规则
  for (const [wsPath, rule] of Object.entries(ovTable)) {
    push(wsPath, { label: rule?.label, source: "override", hasOverride: true });
  }

  // 2) 近期会话信号中出现的工作区
  try {
    const sig = signal && typeof signal === "object" ? signal : {};
    if (Array.isArray(sig.workspacePaths)) {
      for (const p of sig.workspacePaths) push(p, { source: "recent" });
    }
    if (sig.conversations && typeof sig.conversations === "object") {
      for (const slot of Object.values(sig.conversations)) {
        if (slot && Array.isArray(slot.workspacePaths)) {
          for (const p of slot.workspacePaths) push(p, { source: "recent" });
        }
      }
    }
  } catch {}

  // 3) soul-md 配置中的 workspaceCards
  try {
    const soulCfgPath =
      soulConfigPath ||
      path.join(process.env.USERPROFILE || os.homedir(), ".gemini", "soul-md", "config.json");
    const soulCfg = readJsonSafe(soulCfgPath);
    const cards = soulCfg?.workspaceCards;
    if (cards && typeof cards === "object") {
      for (const wsPath of Object.keys(cards)) push(wsPath, { source: "soul-md" });
    }
  } catch {}

  for (const project of (projects || discoverWorkspaceProjects()).values()) {
    push(project.workspacePath, { label: project.name, source: "project" });
  }

  // 4) 工作区根目录的一层直接子目录
  try {
    const roots = [];
    const envRoots = String(process.env.ANTIGRAVITY_WORKSPACE_ROOTS || "").split(/[;,]/).map((s) => s.trim()).filter(Boolean);
    roots.push(...envRoots);
    if (Array.isArray(extraDirs)) {
      for (const d of extraDirs) {
        if (typeof d === "string" && d.trim()) roots.push(d);
      }
    }
    for (const root of roots) {
      let entries;
      try {
        entries = fs.readdirSync(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith(".")) continue;
        push(path.join(root, entry.name), { source: "workspace-root" });
      }
    }
  } catch {}

  return results;
}
