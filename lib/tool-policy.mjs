import path from "node:path";

// 苍蓝罗盘 · 预设硬性工具权限围栏（Wave 2 P1）
// 借鉴 Roo Code Custom Modes，在 PreToolUse 层硬拦截只读模式下的写操作与破坏性命令。

export const DEFAULT_WRITE_TOOLS = new Set([
  "write_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "delete_file",
  "create_file",
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit"
]);

export const DEFAULT_SHELL_TOOLS = new Set([
  "run_command",
  "execute_bash",
  "Bash",
  "shell",
  "terminal"
]);

const DESTRUCTIVE_CMD_RE =
  /(?:\brm\s+(?:-[a-z\s]*|[./\w"'])|\bdel\s+(?:\/[a-z]\s+)*|\b(?:rmdir|rd)\s+|\bRemove-Item\b|\b(?:Set-Content|Add-Content|Out-File|Clear-Content|New-Item|Copy-Item|Move-Item|Rename-Item)\b|\b(?:mv|cp|chmod|chown|truncate|dd|tee)\s+|\bsed\s+-[a-z]*i\b|\bgit\s+(?:reset|push|clean|commit|checkout|revert|merge|rebase|cherry-pick|apply|am|stash\s+(?:drop|clear|pop))\b|(?:\bnode\b|\bpython3?\b|\bperl\b|\bruby\b)\s+.*(?:writeFile|unlink|rmSync|rmdir|open\s*\([^)]*['"][wa])|(?:^|[^0-9])>>?\s*(?!\/dev\/null\b|\$null\b|NUL\b)[^\s&|;]+)/i;

function matchSimpleGlob(filePath, glob) {
  const raw = String(filePath || "").replace(/\\/g, "/").trim();
  if (!raw) return false;
  // 先做 posix 归一化并直接拒绝任何路径穿越（如 docs/../.env）
  const normalized = path.posix.normalize(raw).replace(/^\.\//, "");
  if (normalized === ".." || normalized.startsWith("../") || normalized.includes("/../")) {
    return false;
  }
  const escaped = String(glob || "")
    .replace(/\\/g, "/")
    .replace(/[.+^${}()|[\]?]/g, "\\$&")
    .replace(/\*\*/g, "<<<DOUBLE>>>")
    .replace(/\*/g, "[^/]*")
    .replace(/<<<DOUBLE>>>/g, ".*");
  return new RegExp(`^${escaped}$`, "i").test(normalized);
}

export function evaluateToolPolicy({ toolName, args = {}, preset = null, cfg = {} } = {}) {
  const name = String(toolName || "").trim();
  if (!name) return { decision: "allow" };

  if (cfg.toolPolicyGuard?.enabled === false) {
    return { decision: "allow" };
  }

  const policy = preset?.toolPolicy && typeof preset.toolPolicy === "object"
    ? preset.toolPolicy
    : (preset?.id === "review" ? { mode: "readonly" } : null);

  if (!policy || policy.mode === "open") {
    return { decision: "allow" };
  }

  const denySet = new Set(Array.isArray(policy.denyTools) ? policy.denyTools.map(String) : []);
  if (policy.mode === "readonly") {
    for (const t of DEFAULT_WRITE_TOOLS) denySet.add(t);
  }

  const filePath = String(
    args.TargetFile || args.Path || args.path || args.filePath || args.file_path || args.AbsolutePath || ""
  ).trim();

  if (denySet.has(name)) {
    const allowGlobs = Array.isArray(policy.allowWriteGlobs) ? policy.allowWriteGlobs : [];
    if (filePath && allowGlobs.some((g) => matchSimpleGlob(filePath, g))) {
      return { decision: "allow" };
    }
    return {
      decision: "deny",
      reason: `苍蓝罗盘权限围栏：当前预设「${preset?.name || preset?.id || "只读"}」禁止调用写入工具 ${name}。如需修改代码请先切换至执行类预设。`
    };
  }

  if (DEFAULT_SHELL_TOOLS.has(name)) {
    const cmd = String(args.CommandLine || args.command || args.cmd || "").trim();
    if (policy.mode === "readonly" && cmd && DESTRUCTIVE_CMD_RE.test(cmd)) {
      return {
        decision: "deny",
        reason: `苍蓝罗盘权限围栏：只读预设「${preset?.name || preset?.id || "review"}」拦截了破坏性命令。`
      };
    }
    const extraPatterns = Array.isArray(policy.denyCommandPatterns) ? policy.denyCommandPatterns : [];
    for (const pat of extraPatterns) {
      try {
        if (cmd && new RegExp(String(pat), "i").test(cmd)) {
          return {
            decision: "deny",
            reason: `苍蓝罗盘权限围栏：命令命中当前预设禁止规则 (${pat})。`
          };
        }
      } catch {}
    }
  }

  return { decision: "allow" };
}
