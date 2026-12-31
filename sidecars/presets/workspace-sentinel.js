// 苍蓝罗盘 · 工作区与会话独立策略（原生 DOM + 事件委托）
(function () {
  "use strict";
  let boxExpanded = null;
  const expandedExtraByPath = new Set();
  const conversationOpen = new Map();
  const drafts = new Map();
  let latestCtx, boundRoot, pendingRender = false;
  let writes = Promise.resolve();
  const base = "/api/sentinel/workspaces";
  const EXTRA_SELECTS = [
    ["autoExtractToLanxi", "压缩前入蓝汐"], ["autoRehydrateAfterCompact", "压缩后回注"],
    ["autoResumeAfterCompact", "未完自动续跑"], ["sentinelEnabled", "监测总开关"]
  ];

  function esc(v) {
    return String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function workspaceKey(path) {
    const key = String(path || "").trim().replace(/\\/g, "/").replace(/(.+)\/+$/, "$1");
    return /^(?:[a-z]:|\/\/)/i.test(key) ? key.toLowerCase() : key;
  }

  function triSelectHTML(key, label, value, onText, offText, child = false) {
    const inherit = child ? "继承工作区" : "继承全局";
    const inherited = typeof value !== "boolean";
    return `<div class="ws-field${inherited ? " is-inherited" : ""}" data-ws-field="${key}">
      <label>${label}</label>
      <select data-ws-tri="${key}" aria-label="${label}" title="${label}：${inherit} / ${onText} / ${offText}">
        <option value="inherit"${inherited ? " selected" : ""}>${inherit}</option>
        <option value="on"${value === true ? " selected" : ""}>${onText}</option>
        <option value="off"${value === false ? " selected" : ""}>${offText}</option>
      </select>
    </div>`;
  }

  function thresholdHTML(key, label, value, inheritedVal) {
    const [min, max] = key === "warnPercent" ? [10, 90] : [15, 95];
    const has = Number.isFinite(value);
    const preview = Math.max(min, Math.min(max, Math.round((has ? value : inheritedVal) / 5) * 5));
    return `<div class="ws-field${has ? "" : " is-inherited"}" data-ws-field="${key}">
      <div class="ws-slider-head"><label>${label}</label><output>${has ? `${value}%` : `继承 (${esc(inheritedVal)}%)`}</output></div>
      <div class="ws-slider-row">
        <input type="range" data-ws-range="${key}" min="${min}" max="${max}" step="5" value="${preview}" aria-label="${label}" />
        <button type="button" class="ws-clear-btn" data-ws-clear="${key}" title="清空，恢复继承"${has ? "" : " hidden"}>✕</button>
      </div>
    </div>`;
  }

  function effective(r, parent) {
    const flag = key => typeof r[key] === "boolean" ? r[key] : parent[key];
    const remindersEnabled = flag("remindersEnabled");
    const autoCompactEnabled = flag("autoCompactEnabled");
    const allowCritical = r.autoCompactEnabled === true || (r.autoCompactEnabled === false && remindersEnabled);
    return {
      remindersEnabled, autoCompactEnabled,
      warnPercent: remindersEnabled && Number.isFinite(r.warnPercent) ? r.warnPercent : parent.warnPercent,
      criticalPercent: allowCritical && Number.isFinite(r.criticalPercent) ? r.criticalPercent : parent.criticalPercent
    };
  }

  function fieldsHTML(r, parent, child = false) {
    const { remindersEnabled: rem } = effective(r, parent);
    const ownAutoCompact = r.autoCompactEnabled === true;
    const redOnlyReminder = r.autoCompactEnabled === false && rem;
    const showCritical = ownAutoCompact || redOnlyReminder;
    const redLabel = ownAutoCompact ? (rem ? "红线提醒 / 自动压缩 (%)" : "红线自动压缩 (%)") : "红线强提醒 (%)";
    const reminders = triSelectHTML("remindersEnabled", "压缩提醒", r.remindersEnabled, "开启", "静默不提醒", child);
    const compact = triSelectHTML("autoCompactEnabled", "自动 /compact", r.autoCompactEnabled, "开启", "关闭", child);
    return (child ? reminders + compact : compact + reminders)
      + (rem ? thresholdHTML("warnPercent", "阶段预警线 (%)", r.warnPercent, parent.warnPercent) : "")
      + (showCritical ? thresholdHTML("criticalPercent", redLabel, r.criticalPercent, parent.criticalPercent) : "");
  }

  function headerHTML(name, enabled, active, path, cid = "") {
    const child = !!cid;
    return `<div class="ws-rule-top">
      <span class="ws-rule-name" data-ws-name title="双击编辑${child ? "会话备注" : "规则名"}">${esc(name)}</span>
      ${child ? `<code class="ws-conv-id" title="${esc(cid)}">${esc(cid.slice(0, 8))}</code>` : ""}
      ${active ? `<span class="ws-rule-status">● ${child ? "当前命中" : "当前会话命中"}</span>` : ""}
      <div class="ws-rule-actions">
        <label class="ws-check" title="停用后该规则不参与匹配，但保留配置">
          <input type="checkbox" data-ws-enabled${enabled ? " checked" : ""} /><span>${enabled ? "启用" : "停用"}</span>
        </label>
        ${child ? "" : `<button type="button" class="ws-btn ws-btn-ghost ws-btn-compact" data-ws-extra>${expandedExtraByPath.has(path) ? "▲ 收起" : "▼ 更多"}</button>`}
        <button type="button" class="ws-btn ws-btn-danger ws-btn-compact" data-ws-delete title="删除该${child ? "会话" : "工作区"}规则">删除</button>
      </div>
      ${child ? "" : `<div class="ws-rule-path" title="${esc(path)}">${esc(path)}</div>`}
    </div>`;
  }

  function conversationHTML(ctx, path, r, parent, active) {
    const key = workspaceKey(path);
    const activeCid = ctx.getActiveConversationId?.() || "";
    const entries = Object.entries(r.conversationOverrides || {});
    const configured = new Set(entries.map(([id]) => id));
    const open = conversationOpen.get(key) ?? (entries.length > 0);
    const known = new Map();
    const allKnownTitles = new Map();
    for (const item of ctx.state.knownConversations || []) {
      const id = item.conversationId || item.id;
      if (!id) continue;
      const realTitle = String(item.title || item.label || item.name || "").trim();
      if (realTitle && realTitle !== id.slice(0, 8)) allKnownTitles.set(id, realTitle);
      if (workspaceKey(item.workspaceKey || item.workspacePath) === key) {
        known.set(id, realTitle || id.slice(0, 8));
      }
    }
    const quick = activeCid && (active || known.has(activeCid)) && !configured.has(activeCid);
    const options = Array.from(known, ([id, label]) => `<option value="${esc(id)}" title="${esc(id)}"${configured.has(id) ? " disabled" : ""}>${id === activeCid ? "● 当前 · " : ""}${esc(label)}${configured.has(id) ? "（已配置）" : ""}</option>`).join("");
    const cards = entries.map(([id, rule]) => {
      const enabled = rule.enabled !== false;
      const hit = enabled && active && id === activeCid;
      const customLabel = String(rule.label || "").trim();
      const displayName = (customLabel && customLabel !== id.slice(0, 8))
        ? customLabel
        : (allKnownTitles.get(id) || known.get(id) || customLabel || "未命名会话");
      return `<div class="ws-conv-card${enabled ? "" : " is-off"}${hit ? " is-active" : ""}" data-ws-conv="${esc(id)}">
        ${headerHTML(displayName, enabled, hit, path, id)}
        <div class="ws-grid">${fieldsHTML(rule, parent, true)}</div>
      </div>`;
    }).join("");
    return `<section class="ws-conv-section">
      <button type="button" class="ws-conv-head" data-ws-conv-head aria-expanded="${open}">
        <span>${open ? "▾" : "▸"}</span>按会话独立提醒
        <span class="ws-sentinel-count${entries.length ? " has-rules" : ""}">${entries.length} 个会话</span>
      </button>
      <div class="ws-conv-body"${open ? "" : " hidden"}>
        <div class="ws-add-row">
          <select data-ws-known-select aria-label="选择工作区内的会话"><option value="">— 选择已知会话 —</option>${options}</select>
          <input type="text" data-ws-path-input placeholder="或粘贴会话 ID…" value="${esc(drafts.get(key))}" />
          <button type="button" class="ws-btn ws-btn-primary" data-ws-add>添加会话规则</button>
          ${quick ? '<button type="button" class="ws-chip" data-ws-add-quiet>当前会话静默提醒</button>' : ""}
        </div>
        <div class="ws-conv-list">${cards}</div>
      </div>
    </section>`;
  }

  function ruleCardHTML(ctx, path, r) {
    const global = ctx.state.sentinel;
    const parent = {
      remindersEnabled: global.remindersEnabled !== false, autoCompactEnabled: global.autoCompactEnabled === true,
      warnPercent: global.warnPercent ?? 55, criticalPercent: global.criticalPercent ?? 70
    };
    const active = workspaceKey(ctx.state.session?.effectiveSentinel?.matchedWorkspace) === workspaceKey(path);
    const enabled = r.enabled !== false;
    const name = String(r.label || "").trim() || path.split(/[\\/]/).filter(Boolean).pop() || path;
    return `<div class="ws-rule-card${enabled ? "" : " is-off"}${active ? " is-active" : ""}" data-ws-card="${esc(path)}">
      ${headerHTML(name, enabled, active, path)}
      <div class="ws-grid">
        ${fieldsHTML(r, parent)}
        ${global.enabled === false && r.sentinelEnabled !== true ? '<div class="ws-inherit-tip" style="grid-column:1/-1;font-size:11px;opacity:.75;">当前继承全局监测关闭，可在『更多』中单独开启</div>' : ""}
      </div>
      ${expandedExtraByPath.has(path) ? `<div class="ws-rule-extra">${EXTRA_SELECTS.map(([key, label]) => triSelectHTML(key, label, r[key], "开", "关")).join("")}</div>` : ""}
      ${conversationHTML(ctx, path, r, effective(r, parent), active)}
    </div>`;
  }

  function applyResToState(ctx, res) {
    if (res && res.sentinel) ctx.state.sentinel = res.sentinel;
    if (res && res.session) ctx.state.session = res.session;
    if (res && res.knownWorkspaces) ctx.state.knownWorkspaces = res.knownWorkspaces;
    if (res && res.knownConversations) ctx.state.knownConversations = res.knownConversations;
    ctx.onStateUpdated?.(res);
  }

  function getRuleTable(ctx) {
    return ctx.state.sentinel?.workspaceOverrides || {};
  }

  // 串行提交，执行时再合并最新规则，避免紧邻的父规则编辑覆盖刚写入的会话。
  function save(path, cid, patch, message, adding = false) {
    const conversationId = latestCtx.getActiveConversationId?.() || "";
    writes = writes.then(async () => {
      const ctx = latestCtx;
      const key = workspaceKey(path);
      const table = getRuleTable(ctx);
      const found = Object.keys(table).find(p => workspaceKey(p) === key);
      const hit = { key: found || path, rule: table[found] || {} };
      const children = hit.rule.conversationOverrides || {};
      const exists = cid ? Object.hasOwn(children, cid) : !!found;
      if (adding && cid && exists) throw new Error("此会话已配置");
      if ((!adding && !exists) || (cid && !found)) throw new Error("规则已不存在，请刷新");
      const payload = { workspacePath: hit.key, conversationId };
      if (cid) payload.targetConversationId = cid;
      if (patch) payload.rule = cid ? { ...(exists ? children[cid] : {}), ...patch } : { ...hit.rule, ...patch };
      const endpoint = cid ? "/api/sentinel/workspaces/conversations" : base;
      const res = await ctx.api(endpoint + (patch ? "" : "/delete"), { method: "POST", body: JSON.stringify(payload) });
      if (adding) {
        const draftKey = cid ? key : "";
        if (drafts.get(draftKey)?.trim() === (cid || path)) drafts.delete(draftKey);
        if (cid) conversationOpen.set(key, true);
      }
      if (!patch && !cid) { conversationOpen.delete(key); drafts.delete(key); }
      applyResToState(latestCtx, res);
      if (!latestCtx.onStateUpdated) render(latestCtx);
      ctx.showToast?.(message);
    }).catch(e => {
      latestCtx.showToast?.(e.message || String(e));
      render(latestCtx);
    });
  }

  function onEvent(ev) {
    const ctx = latestCtx;
    const t = ev.target;
    if (!(t instanceof Element)) return;
    const card = t.closest("[data-ws-card]");
    const path = card?.dataset.wsCard || "";
    const key = workspaceKey(path);
    const cid = t.closest("[data-ws-conv]")?.dataset.wsConv || "";
    if (ev.type === "focusout" && pendingRender) {
      setTimeout(() => { if (pendingRender) render(latestCtx); }, 0);
    }
    if (t.matches("[data-ws-name]") && ev.type === "dblclick") {
      const input = document.createElement("input");
      input.type = "text";
      input.className = "ws-rule-name-input";
      input.value = t.textContent;
      t.replaceWith(input);
      let done = false;
      function finish(commit) {
        if (done) return;
        done = true;
        const label = input.value.trim();
        if (commit && label !== t.textContent) {
          save(path, cid, { label }, "规则名已更新");
          if (label) t.textContent = label;
        }
        input.replaceWith(t);
        if (pendingRender) setTimeout(() => render(latestCtx), 0);
      }
      input.addEventListener("keydown", e => {
        if (e.isComposing || !["Enter", "Escape"].includes(e.key)) return;
        e.preventDefault();
        finish(e.key === "Enter");
      });
      input.addEventListener("focusout", () => finish(true), { once: true });
      input.focus();
      input.select();
      return;
    }
    if (ev.type === "input") {
      if (t.matches("[data-ws-path-input]")) drafts.set(key, t.value);
      if (t.matches("[data-ws-range]")) {
        const field = t.closest(".ws-field");
        field.classList.remove("is-inherited");
        field.querySelector("output").textContent = t.value + "%";
        field.querySelector("[data-ws-clear]").hidden = false;
      }
      return;
    }
    if (ev.type === "change") {
      if (t.matches("[data-ws-known-select]")) {
        t.closest(".ws-add-row").querySelector("[data-ws-path-input]").value = t.value;
        drafts.set(key, t.value);
      } else if (t.matches("[data-ws-enabled]")) {
        save(path, cid, { enabled: t.checked }, t.checked ? "规则已启用" : "规则已停用");
      } else if (t.dataset.wsTri) {
        const nextVal = t.value === "inherit" ? null : t.value === "on";
        const patch = { [t.dataset.wsTri]: nextVal };
        if (t.dataset.wsTri === "autoCompactEnabled" && nextVal === null) patch.criticalPercent = null;
        if (t.dataset.wsTri === "remindersEnabled" && nextVal === false) patch.warnPercent = null;
        save(path, cid, patch, "已保存");
      } else if (t.dataset.wsRange) {
        save(path, cid, { [t.dataset.wsRange]: Number(t.value) }, "阈值已保存");
      }
      return;
    }
    if (ev.type !== "click") return;
    if (t.closest("[data-ws-head]")) {
      boxExpanded = !boxExpanded;
      t.closest(".ws-sentinel-box").classList.toggle("is-open", boxExpanded);
    } else if (t.closest("[data-ws-conv-head]")) {
      conversationOpen.set(key, t.closest("[data-ws-conv-head]").getAttribute("aria-expanded") !== "true");
      render(ctx);
    } else if (t.matches("[data-ws-extra]")) {
      if (expandedExtraByPath.has(path)) expandedExtraByPath.delete(path);
      else expandedExtraByPath.add(path);
      render(ctx);
    } else if (t.matches("[data-ws-delete]")) {
      save(path, cid, null, cid ? "已删除会话规则" : "已删除工作区规则");
    } else if (t.dataset.wsClear) {
      save(path, cid, { [t.dataset.wsClear]: null }, cid ? "已恢复继承工作区" : "已恢复继承全局");
    } else if (t.matches("[data-ws-add], [data-ws-add-quiet]")) {
      const quiet = t.matches("[data-ws-add-quiet]");
      const raw = (card || boundRoot).querySelector("[data-ws-path-input]").value.trim();
      if (card) {
        const target = quiet ? ctx.getActiveConversationId?.() : raw;
        if (!target) return ctx.showToast?.("请先选择或输入会话 ID");
        save(path, target, { remindersEnabled: quiet ? false : null }, quiet ? "当前会话已静默提醒" : "已添加会话规则", true);
      } else {
        if (!raw) return ctx.showToast?.("请先选择或输入工作区路径");
        const rule = quiet ? { enabled: true, autoCompactEnabled: true, remindersEnabled: false, autoResumeAfterCompact: false, warnPercent: 25, criticalPercent: 40 } : { label: "" };
        if (quiet && ctx.state.sentinel?.enabled === false) rule.sentinelEnabled = true;
        save(raw, "", rule, quiet ? "已添加「静默早压」规则：红线 40% · 预警 25% · 静默提醒 · 关续跑" : "已添加工作区规则并立即生效", true);
      }
    }
  }

  function render(ctx) {
    const root = document.getElementById("workspaceSentinelRoot");
    if (!root || !ctx?.state) return;
    latestCtx = ctx;
    if (boundRoot !== root) {
      boundRoot = root;
      for (const type of ["click", "change", "input", "dblclick", "focusout"]) root.addEventListener(type, onEvent);
    }
    // 编辑文本或按住滑块时，异步响应不得替换当前 DOM。
    const focus = document.activeElement;
    const inside = root.contains(focus);
    pendingRender = inside && focus.matches('input[type="text"], input[type="range"]:active');
    if (pendingRender) return;
    const entries = Object.entries(getRuleTable(ctx));
    const ruleCount = entries.length;
    if (boxExpanded === null) boxExpanded = ruleCount > 0;
    const known = Array.isArray(ctx.state.knownWorkspaces) ? ctx.state.knownWorkspaces : [];
    const configured = new Set(entries.map(([p]) => workspaceKey(p)));
    const options = [false, true].map(used => known.filter(w => configured.has(workspaceKey(w.path)) === used)
      .map(w => `<option value="${esc(w.path)}" title="${esc(w.path)}"${used ? " disabled" : ""}>${esc(w.label || w.path)}${used ? "（已配置）" : w.source ? ` · ${esc(w.source)}` : ""}</option>`).join("")).join("");
    const cardsHTML = ruleCount
      ? `<div class="ws-rule-list">${entries.map(([p, r]) => ruleCardHTML(ctx, p, r || {})).join("")}</div>`
      : `<div class="ws-empty">暂无工作区规则。从上方选择或输入目录路径添加，或使用「静默早压」快捷添加。</div>`;
    const html = `<div class="ws-sentinel-box${boxExpanded ? " is-open" : ""}">
      <div class="ws-sentinel-head" data-ws-head="1">
        <span class="ws-sentinel-caret">▶</span>
        <span class="ws-sentinel-title">按工作区独立策略</span>
        <span class="ws-sentinel-count${ruleCount ? " has-rules" : ""}">${ruleCount} 条规则</span>
      </div>
      <div class="ws-sentinel-body">
        <div class="ws-add-row">
          <select data-ws-known-select title="从本机已知工作区中选择"><option value="">— 选择已知工作区 —</option>${options}</select>
          <input type="text" data-ws-path-input value="${esc(drafts.get(""))}" placeholder="或粘贴任意目录路径…" title="可直接输入或粘贴工作区目录路径" />
          <button type="button" class="ws-btn ws-btn-primary" data-ws-add>添加工作区规则</button>
        </div>
        <div class="ws-chip-row">
          <span class="ws-chip-label">快捷：</span>
          <button type="button" class="ws-chip" data-ws-add-quiet title="为当前选择/输入的工作区一键添加：红线 40%、预警 25%、自动压缩开、提醒关、续跑关（适合 QQ 聊天等轻量场景）">静默早压添加（红线 40% · 静默提醒）</button>
        </div>
        ${cardsHTML}
      </div>
    </div>`;
    const controlKey = el => JSON.stringify([el.closest("[data-ws-card]")?.dataset.wsCard, el.closest("[data-ws-conv]")?.dataset.wsConv, el.dataset]);
    const restore = inside ? controlKey(focus) : null;
    root.innerHTML = html;
    if (restore) Array.from(root.querySelectorAll("input, select, button")).find(el => controlKey(el) === restore)?.focus({ preventScroll: true });
  }

  window.WorkspaceSentinelUI = { render };
})();
