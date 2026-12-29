// 苍蓝罗盘 · 按工作区独立策略组件（纯原生 DOM + 事件委托，无外部框架）
(function () {
  "use strict";

  // 模块级折叠/展开状态（重绘间不丢失；null = 尚未交互，有规则时默认展开）
  let boxExpanded = null;
  const expandedExtraByPath = new Set(); // 记录各规则卡片的「附加行」展开状态
  let editingNamePath = ""; // 正在双击编辑规则名的工作区路径
  let latestCtx = null; // P1-7：委托回调统一读取最新 ctx，不锁死首次绑定

  const TRI_SELECTS = [
    { key: "autoCompactEnabled", label: "自动 /compact", onText: "开启", offText: "关闭" },
    { key: "remindersEnabled", label: "压缩提醒", onText: "开启", offText: "静默不提醒" }
  ];
  const EXTRA_SELECTS = [
    { key: "autoExtractToLanxi", label: "压缩前入蓝汐", onText: "开", offText: "关" },
    { key: "autoRehydrateAfterCompact", label: "压缩后回注", onText: "开", offText: "关" },
    { key: "autoResumeAfterCompact", label: "未完自动续跑", onText: "开", offText: "关" },
    { key: "sentinelEnabled", label: "监测总开关", onText: "开", offText: "关" }
  ];

  function esc(v) {
    return String(v ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function triSelectHTML(key, label, value, onText, offText) {
    const v = typeof value === "boolean" ? (value ? "on" : "off") : "inherit";
    const inherited = v === "inherit";
    return `<div class="ws-field${inherited ? " is-inherited" : ""}" data-ws-field="${key}">
      <label>${esc(label)}</label>
      <select data-ws-tri="${key}" title="${esc(label)}：继承全局 / 开启 / 关闭">
        <option value="inherit"${v === "inherit" ? " selected" : ""}>继承全局</option>
        <option value="on"${v === "on" ? " selected" : ""}>${esc(onText)}</option>
        <option value="off"${v === "off" ? " selected" : ""}>${esc(offText)}</option>
      </select>
    </div>`;
  }

  function thresholdHTML(key, label, value, min, max) {
    const has = typeof value === "number" && Number.isFinite(value);
    return `<div class="ws-field${has ? "" : " is-inherited"}" data-ws-field="${key}">
      <label>${esc(label)}${has ? "" : "（继承全局）"}</label>
      <div class="ws-thresh-row">
        <input type="number" data-ws-num="${key}" min="${min}" max="${max}" step="1" value="${has ? value : ""}" placeholder="继承" title="${esc(label)}：留空表示继承全局（${min}~${max}）" />
        ${has ? `<button type="button" class="ws-clear-btn" data-ws-clear="${key}" title="清空，恢复继承全局">✕</button>` : ""}
      </div>
    </div>`;
  }

  function ruleCardHTML(wsPath, rule, activeWorkspace, globalEnabled) {
    const r = rule || {};
    const isActive = activeWorkspace && String(activeWorkspace).toLowerCase() === String(wsPath).toLowerCase();
    const name = String(r.label || "").trim() || String(wsPath).split(/[\\/]/).filter(Boolean).pop() || wsPath;
    const isEditing = editingNamePath === wsPath;
    const nameHTML = isEditing
      ? `<input type="text" class="ws-rule-name-input" data-ws-name-input="${esc(wsPath)}" value="${esc(name)}" style="flex:0 1 auto;padding:2px 6px;border-radius:6px;border:1px solid var(--accent);background:var(--bg);color:var(--text);font-size:12px;" />`
      : `<span class="ws-rule-name" data-ws-name="${esc(wsPath)}" title="双击编辑规则名">${esc(name)}</span>`;
    const enabled = r.enabled !== false;
    // P1-6：全局监测关闭且该规则未显式开启监测时，给出轻量提示
    const inheritOffTip = globalEnabled === false && r.sentinelEnabled !== true
      ? `<div class="ws-inherit-tip" style="grid-column:1/-1;font-size:11px;opacity:.75;">当前继承全局监测关闭，可在『更多』中单独开启</div>`
      : "";
    return `<div class="ws-rule-card${enabled ? "" : " is-off"}${isActive ? " is-active" : ""}" data-ws-card="${esc(wsPath)}">
      <div class="ws-rule-top">
        ${nameHTML}
        ${isActive ? '<span class="ws-rule-status">● 当前会话命中</span>' : ""}
        <div class="ws-rule-actions">
          <label class="ws-check" title="停用后该规则不参与匹配，但保留配置">
            <input type="checkbox" data-ws-enabled="${esc(wsPath)}"${enabled ? " checked" : ""} />
            <span>${enabled ? "启用" : "停用"}</span>
          </label>
          <button type="button" class="ws-btn ws-btn-ghost ws-btn-compact" data-ws-extra="${esc(wsPath)}">${expandedExtraByPath.has(wsPath) ? "▲ 收起" : "▼ 更多"}</button>
          <button type="button" class="ws-btn ws-btn-danger ws-btn-compact" data-ws-delete="${esc(wsPath)}" title="删除该工作区规则">删除</button>
        </div>
        <div class="ws-rule-path" title="${esc(wsPath)}">${esc(wsPath)}</div>
      </div>
      <div class="ws-grid">
        ${triSelectHTML("autoCompactEnabled", "自动 /compact", r.autoCompactEnabled, "开启", "关闭")}
        ${triSelectHTML("remindersEnabled", "压缩提醒", r.remindersEnabled, "开启", "静默不提醒")}
        ${thresholdHTML("criticalPercent", "红线自动压缩 (%)", r.criticalPercent, 15, 95)}
        ${thresholdHTML("warnPercent", "阶段预警线 (%)", r.warnPercent, 10, 90)}
        ${inheritOffTip}
      </div>
      ${expandedExtraByPath.has(wsPath) ? `<div class="ws-rule-extra">${EXTRA_SELECTS.map((s) => triSelectHTML(s.key, s.label, r[s.key], s.onText, s.offText)).join("")}</div>` : ""}
    </div>`;
  }

  function applyResToState(ctx, res) {
    if (res && res.sentinel) ctx.state.sentinel = res.sentinel;
    if (res && res.session) ctx.state.session = res.session;
    if (res && res.knownWorkspaces) ctx.state.knownWorkspaces = res.knownWorkspaces;
    if (typeof ctx.onStateUpdated === "function") ctx.onStateUpdated(res);
  }

  function currentCtx() {
    return latestCtx;
  }

  // P1-1：保存失败时回滚 UI 到磁盘真实状态
  function saveFailed(ctx, e) {
    if (ctx && typeof ctx.showToast === "function") ctx.showToast(e?.message || String(e));
    if (latestCtx) render(latestCtx);
  }

  async function postAndRefresh(ctx, path, payload, okMsg) {
    const res = await ctx.api(path, { method: "POST", body: JSON.stringify(payload) });
    applyResToState(ctx, res);
    if (okMsg && typeof ctx.showToast === "function") ctx.showToast(okMsg);
    render(ctx);
    return res;
  }

  function getRuleTable(ctx) {
    const ov = ctx.state?.sentinel?.workspaceOverrides;
    return ov && typeof ov === "object" ? ov : {};
  }

  function currentRule(wsPath, table) {
    const found = Object.entries(table).find(([k]) => k.toLowerCase() === String(wsPath).toLowerCase());
    return found ? { key: found[0], rule: found[1] || {} } : null;
  }

  function onEvent(ctxIn, ev) {
    const ctx = currentCtx() || ctxIn;
    const t = ev.target;
    if (!(t instanceof Element)) return;
    const root = t.closest("#workspaceSentinelRoot");
    if (!root) return;

    const head = t.closest("[data-ws-head]");
    if (head && !t.closest("button, input, select")) {
      boxExpanded = !root.querySelector(".ws-sentinel-box").classList.contains("is-open");
      render(ctx);
      return;
    }

    const sel = t.closest("[data-ws-known-select]");
    if (sel && ev.type === "change") {
      const input = root.querySelector("[data-ws-path-input]");
      if (input && sel.value) input.value = sel.value;
      return;
    }

    const addBtn = t.closest("[data-ws-add]");
    if (addBtn && ev.type === "click") {
      const input = root.querySelector("[data-ws-path-input]");
      const wsPath = String(input?.value || "").trim();
      if (!wsPath) {
        ctx.showToast?.("请先选择或输入工作区路径");
        return;
      }
      postAndRefresh(ctx, "/api/sentinel/workspaces", {
        workspacePath: wsPath,
        rule: { label: "" },
        conversationId: ctx.getActiveConversationId?.() || ""
      }, "已添加工作区规则并立即生效").catch((e) => saveFailed(ctx, e));
      return;
    }

    const quietBtn = t.closest("[data-ws-add-quiet]");
    if (quietBtn && ev.type === "click") {
      const input = root.querySelector("[data-ws-path-input]");
      const wsPath = String(input?.value || "").trim();
      if (!wsPath) {
        ctx.showToast?.("请先选择或输入工作区路径（如 QQ 聊天工作区）");
        return;
      }
      const rule = { enabled: true, autoCompactEnabled: true, remindersEnabled: false, autoResumeAfterCompact: false, warnPercent: 25, criticalPercent: 40 };
      // P1-6：全局监测关闭时，快捷按钮自动附带独立开启监测
      if (ctx.state?.sentinel?.enabled === false) rule.sentinelEnabled = true;
      postAndRefresh(ctx, "/api/sentinel/workspaces", {
        workspacePath: wsPath,
        rule,
        conversationId: ctx.getActiveConversationId?.() || ""
      }, "已添加「静默早压」规则：红线 40% · 预警 25% · 静默提醒 · 关续跑").catch((e) => saveFailed(ctx, e));
      return;
    }

    const delBtn = t.closest("[data-ws-delete]");
    if (delBtn && ev.type === "click") {
      const wsPath = delBtn.getAttribute("data-ws-delete");
      postAndRefresh(ctx, "/api/sentinel/workspaces/delete", {
        workspacePath: wsPath,
        conversationId: ctx.getActiveConversationId?.() || ""
      }, "已删除工作区规则").catch((e) => saveFailed(ctx, e));
      return;
    }

    const extraBtn = t.closest("[data-ws-extra]");
    if (extraBtn && ev.type === "click") {
      const wsPath = extraBtn.getAttribute("data-ws-extra");
      if (expandedExtraByPath.has(wsPath)) expandedExtraByPath.delete(wsPath);
      else expandedExtraByPath.add(wsPath);
      render(ctx);
      return;
    }

    const nameEl = t.closest("[data-ws-name]");
    if (nameEl && ev.type === "dblclick") {
      editingNamePath = nameEl.getAttribute("data-ws-name");
      render(ctx);
      const input = root.querySelector("[data-ws-name-input]");
      if (input) {
        input.focus();
        input.select();
      }
      return;
    }

    const nameInput = t.closest("[data-ws-name-input]");
    if (nameInput && (ev.type === "keydown" || ev.type === "focusout")) {
      // P0-3：blur 改为 focusout；Enter 先 preventDefault；防重入保证只提交一次
      if (ev.type === "keydown" && ev.key !== "Enter" && ev.key !== "Escape") return;
      const wsPath = nameInput.getAttribute("data-ws-name-input");
      if (ev.type === "keydown" && ev.key === "Escape") {
        ev.preventDefault();
        if (editingNamePath !== wsPath) return;
        editingNamePath = "";
        render(ctx);
        return;
      }
      if (editingNamePath !== wsPath) return;
      if (ev.type === "keydown") ev.preventDefault();
      const newLabel = String(nameInput.value || "").trim();
      editingNamePath = ""; // 先清编辑态，防 Enter + focusout 双提交
      const hit = currentRule(wsPath, getRuleTable(ctx));
      if (!hit) { render(ctx); return; }
      postAndRefresh(ctx, "/api/sentinel/workspaces", {
        workspacePath: hit.key,
        rule: { ...hit.rule, label: newLabel },
        conversationId: ctx.getActiveConversationId?.() || ""
      }, "规则名已更新").catch((e) => saveFailed(ctx, e));
      return;
    }

    const enabledChk = t.closest("[data-ws-enabled]");
    if (enabledChk && ev.type === "change") {
      const wsPath = enabledChk.getAttribute("data-ws-enabled");
      const hit = currentRule(wsPath, getRuleTable(ctx));
      if (!hit) return;
      postAndRefresh(ctx, "/api/sentinel/workspaces", {
        workspacePath: hit.key,
        rule: { ...hit.rule, enabled: enabledChk.checked },
        conversationId: ctx.getActiveConversationId?.() || ""
      }, enabledChk.checked ? "规则已启用" : "规则已停用").catch((e) => saveFailed(ctx, e));
      return;
    }

    const tri = t.closest("[data-ws-tri]");
    if (tri && ev.type === "change") {
      const card = tri.closest("[data-ws-card]");
      const key = tri.getAttribute("data-ws-tri");
      const hit = currentRule(card.getAttribute("data-ws-card"), getRuleTable(ctx));
      if (!hit) return;
      const v = tri.value;
      const patch = { ...hit.rule };
      if (v === "inherit") patch[key] = null;
      else patch[key] = v === "on";
      postAndRefresh(ctx, "/api/sentinel/workspaces", {
        workspacePath: hit.key,
        rule: patch,
        conversationId: ctx.getActiveConversationId?.() || ""
      }, "已保存").catch((e) => saveFailed(ctx, e));
      return;
    }

    const num = t.closest("[data-ws-num]");
    if (num && ev.type === "change") {
      const card = num.closest("[data-ws-card]");
      const key = num.getAttribute("data-ws-num");
      const hit = currentRule(card.getAttribute("data-ws-card"), getRuleTable(ctx));
      if (!hit) return;
      const raw = String(num.value || "").trim();
      const patch = { ...hit.rule };
      if (raw === "") patch[key] = null;
      else {
        const n = Math.round(Number(raw));
        if (!Number.isFinite(n)) { ctx.showToast?.("请输入有效数字"); render(ctx); return; }
        patch[key] = n;
      }
      postAndRefresh(ctx, "/api/sentinel/workspaces", {
        workspacePath: hit.key,
        rule: patch,
        conversationId: ctx.getActiveConversationId?.() || ""
      }, raw === "" ? "已恢复继承全局" : "阈值已保存").catch((e) => saveFailed(ctx, e));
      return;
    }

    const clearBtn = t.closest("[data-ws-clear]");
    if (clearBtn && ev.type === "click") {
      const card = clearBtn.closest("[data-ws-card]");
      const key = clearBtn.getAttribute("data-ws-clear");
      const hit = currentRule(card.getAttribute("data-ws-card"), getRuleTable(ctx));
      if (!hit) return;
      postAndRefresh(ctx, "/api/sentinel/workspaces", {
        workspacePath: hit.key,
        rule: { ...hit.rule, [key]: null },
        conversationId: ctx.getActiveConversationId?.() || ""
      }, "已清空，恢复继承全局").catch((e) => saveFailed(ctx, e));
      return;
    }
  }

  const HANDLED_EVENTS = ["click", "change", "dblclick", "keydown"];
  let bound = false;

  function bindDelegation(ctx) {
    if (bound) return;
    bound = true;
    const root = document.getElementById("workspaceSentinelRoot");
    if (!root) { bound = false; return; }
    for (const type of HANDLED_EVENTS) {
      root.addEventListener(type, (ev) => {
        try { onEvent(ctx, ev); } catch (e) { (currentCtx() || ctx)?.showToast?.(e.message || String(e)); }
      });
    }
    root.addEventListener("focusout", (ev) => {
      try { onEvent(ctx, ev); } catch (e) { (currentCtx() || ctx)?.showToast?.(e.message || String(e)); }
    });
  }

  function render(ctx) {
    const root = document.getElementById("workspaceSentinelRoot");
    if (!root || !ctx || !ctx.state) return;
    latestCtx = ctx; // P1-7
    bindDelegation(ctx);

    const table = getRuleTable(ctx);
    const entries = Object.entries(table);
    const ruleCount = entries.length;
    if (boxExpanded === null) boxExpanded = ruleCount > 0;

    const known = Array.isArray(ctx.state.knownWorkspaces) ? ctx.state.knownWorkspaces : [];
    const configuredKeys = new Set(entries.map(([k]) => k.toLowerCase()));
    const unconfigured = known.filter((w) => !configuredKeys.has(String(w.path || "").toLowerCase()));

    const options = ['<option value="">— 选择已知工作区 —</option>']
      .concat(unconfigured.map((w) => `<option value="${esc(w.path)}" title="${esc(w.path)}">${esc(w.label || w.path)}${w.source ? ` · ${esc(w.source)}` : ""}</option>`))
      .concat(known.filter((w) => configuredKeys.has(String(w.path || "").toLowerCase()))
        .map((w) => `<option value="${esc(w.path)}" disabled>${esc(w.label || w.path)}（已配置）</option>`))
      .join("");

    const activeWs = ctx.state.session?.effectiveSentinel?.matchedWorkspace || "";
    const globalEnabled = ctx.state?.sentinel?.enabled !== false;

    const cardsHTML = ruleCount
      ? `<div class="ws-rule-list">${entries.map(([p, r]) => ruleCardHTML(p, r, activeWs, globalEnabled)).join("")}</div>`
      : `<div class="ws-empty">暂无工作区规则。从上方选择或输入目录路径添加，或使用「静默早压」快捷添加。</div>`;

    root.innerHTML = `<div class="ws-sentinel-box${boxExpanded ? " is-open" : ""}">
      <div class="ws-sentinel-head" data-ws-head="1">
        <span class="ws-sentinel-caret">▶</span>
        <span class="ws-sentinel-title">按工作区独立策略</span>
        <span class="ws-sentinel-count${ruleCount ? " has-rules" : ""}">${ruleCount} 条规则</span>
      </div>
      <div class="ws-sentinel-body">
        <div class="ws-add-row">
          <select data-ws-known-select="1" title="从本机已知工作区中选择">${options}</select>
          <input type="text" data-ws-path-input="1" placeholder="或粘贴任意目录路径…" title="可直接输入或粘贴工作区目录路径" />
          <button type="button" class="ws-btn ws-btn-primary" data-ws-add="1">添加工作区规则</button>
        </div>
        <div class="ws-chip-row">
          <span class="ws-chip-label">快捷：</span>
          <button type="button" class="ws-chip" data-ws-add-quiet="1" title="为当前选择/输入的工作区一键添加：红线 40%、预警 25%、自动压缩开、提醒关、续跑关（适合 QQ 聊天等轻量场景）">静默早压添加（红线 40% · 静默提醒）</button>
        </div>
        ${cardsHTML}
      </div>
    </div>`;
  }

  window.WorkspaceSentinelUI = { render };
})();
