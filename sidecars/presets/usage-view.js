// 苍蓝罗盘 · 每轮 Token 与 5H / 周额度百分比统计视图
(function () {
  let usageReport = null;
  let manualConversationId = ""; // 为空表示自动跟随宿主当前对话
  let sortDesc = true;
  let loadingUsage = false;
  let _refreshTimer = null;

  function esc(s) {
    if (typeof window.escapeHtml === "function") return window.escapeHtml(s);
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function fmtTok(n) {
    const num = Number(n || 0);
    if (!Number.isFinite(num) || num <= 0) return "0";
    if (num >= 1000000) return `${(num / 1000000).toFixed(2)}M`;
    if (num >= 10000) return `${(num / 1000).toFixed(1)}k`;
    if (num >= 1000) return `${(num / 1000).toFixed(2)}k`;
    return String(Math.round(num));
  }

  function fmtPct(v, digits = 2) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return "--";
    const num = Number(v);
    return `${num.toFixed(digits)}%`;
  }

  function fmtDeltaPct(v) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return null;
    const num = Number(v);
    if (num <= 0.0005) return "0%";
    if (num < 0.01) return `-${num.toFixed(3)}%`;
    if (num < 1) return `-${num.toFixed(2)}%`;
    return `-${num.toFixed(2)}%`;
  }

  function fmtShortTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const p = (x) => String(x).padStart(2, "0");
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function fmtDuration(ms) {
    if (!ms || !Number.isFinite(ms) || ms <= 0) return "";
    const s = Math.round(ms / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    return `${m}m${s % 60}s`;
  }

  function remainingLevelClass(remainingPct) {
    if (remainingPct === null || remainingPct === undefined) return "";
    if (remainingPct <= 15) return "is-low";
    if (remainingPct <= 35) return "is-warn";
    return "";
  }

  function pickPrimaryQuotaGroup(quota, preferredModel = "") {
    if (!quota || !quota.ok || !Array.isArray(quota.groups) || quota.groups.length === 0) return null;
    const m = String(preferredModel || "").toLowerCase();
    if (/claude|opus|sonnet|haiku|gpt|openai|codex/i.test(m)) {
      return quota.groups.find((g) => g.key === "claude_gpt") || quota.groups[0];
    }
    return quota.groups.find((g) => g.key === "gemini") || quota.groups[0];
  }

  function updateTabBadge(quota, preferredModel = "") {
    const pill = document.getElementById("usageTabBadge");
    if (!pill) return;
    const g = pickPrimaryQuotaGroup(quota, preferredModel);
    if (!g) {
      pill.textContent = "--";
      pill.className = "tab-pill";
      return;
    }
    const h5 = g.h5?.remainingPct;
    const wk = g.weekly?.remainingPct;
    const parts = [];
    if (h5 !== null && h5 !== undefined) parts.push(`5H ${Math.round(h5)}%`);
    if (wk !== null && wk !== undefined) parts.push(`周 ${Math.round(wk)}%`);
    pill.textContent = parts.length > 0 ? parts.join(" · ") : "--";
    const minRem = Math.min(
      h5 !== null && h5 !== undefined ? h5 : 100,
      wk !== null && wk !== undefined ? wk : 100
    );
    pill.className = "tab-pill" + (minRem <= 15 ? " q-low" : minRem <= 35 ? " q-warn" : "");
  }

  function renderHomeQuotaBar(quota, preferredModel = "") {
    const el = document.getElementById("homeQuotaStrip");
    if (!el) return;
    updateTabBadge(quota, preferredModel);
    if (!quota || !quota.ok || !Array.isArray(quota.groups) || quota.groups.length === 0) {
      el.innerHTML = `
        <div class="home-quota-items">
          <span style="color:var(--muted);">实时 5H / 周额度：暂未连上本机 Antigravity 服务</span>
        </div>
        <span class="home-quota-link">查看每轮统计 →</span>
      `;
      return;
    }

    const chips = [];
    for (const g of quota.groups) {
      const shortName = g.key === "gemini" ? "Gemini" : g.key === "claude_gpt" ? "Claude/GPT" : g.label;
      if (g.h5 && g.h5.remainingPct !== null) {
        const cls = remainingLevelClass(g.h5.remainingPct);
        chips.push(
          `<span class="home-quota-chip ${cls}" title="${esc(g.label)} · 5H 剩余 ${fmtPct(g.h5.remainingPct)}（已用 ${fmtPct(g.h5.usedPct)}，${esc(g.h5.resetInText || "")}）">` +
          `<span class="hq-dot"></span><span>${esc(shortName)} 5H</span><strong>余 ${g.h5.remainingPct.toFixed(1)}%</strong></span>`
        );
      }
      if (g.weekly && g.weekly.remainingPct !== null) {
        const cls = remainingLevelClass(g.weekly.remainingPct);
        chips.push(
          `<span class="home-quota-chip ${cls}" title="${esc(g.label)} · 周额度剩余 ${fmtPct(g.weekly.remainingPct)}（已用 ${fmtPct(g.weekly.usedPct)}，${esc(g.weekly.resetInText || "")}）">` +
          `<span class="hq-dot"></span><span>周</span><strong>余 ${g.weekly.remainingPct.toFixed(1)}%</strong></span>`
        );
      }
    }
    el.innerHTML = `
      <div class="home-quota-items">${chips.join("")}</div>
      <span class="home-quota-link">每轮明细与消耗 →</span>
    `;
  }

  function renderBucketBlock(title, bucket) {
    if (!bucket) {
      return `
        <div class="quota-bucket-row">
          <div class="quota-bucket-top">
            <span class="quota-bucket-label">${esc(title)}</span>
            <span class="quota-bucket-nums"><span class="q-muted">暂无数据</span></span>
          </div>
        </div>
      `;
    }
    const rem = bucket.remainingPct;
    const used = bucket.usedPct;
    const lvl = remainingLevelClass(rem);
    const widthPct = rem !== null ? Math.min(100, Math.max(0, rem)) : 0;
    const resetLocal = bucket.resetTime ? fmtShortTime(bucket.resetTime) : "";
    return `
      <div class="quota-bucket-row">
        <div class="quota-bucket-top">
          <span class="quota-bucket-label">${esc(title)}</span>
          <span class="quota-bucket-nums">
            余 <strong>${fmtPct(rem, 2)}</strong>
            <span class="q-muted">已用 ${fmtPct(used, 2)}</span>
          </span>
        </div>
        <div class="quota-bar-track">
          <div class="quota-bar-fill ${lvl}" style="width:${widthPct}%"></div>
        </div>
        <div class="quota-bucket-sub">
          <span>${esc(bucket.resetInText || "刷新时间未知")}</span>
          <span>${resetLocal ? `重置：${esc(resetLocal)}` : ""}</span>
        </div>
      </div>
    `;
  }

  function renderQuotaCards(quota) {
    if (!quota || !quota.ok || !Array.isArray(quota.groups) || quota.groups.length === 0) {
      return `
        <div class="usage-empty" style="margin-bottom:12px;">
          暂未获取到本机 Antigravity 5H / 周额度信息（${esc(quota?.error || "等待本机服务就绪")}），点右上角「刷新额度」重试。
        </div>
      `;
    }
    return `
      <div class="quota-groups-grid">
        ${quota.groups.map((g) => `
          <div class="quota-group-card">
            <div class="quota-group-head">
              <span class="quota-group-name">${esc(g.label)}</span>
              <span class="badge">${g.key === "gemini" ? "原生组" : g.key === "claude_gpt" ? "第三方组" : "模型组"}</span>
            </div>
            ${renderBucketBlock("⏱ 5H 滚动额度", g.h5)}
            ${renderBucketBlock("📅 每周总额度", g.weekly)}
          </div>
        `).join("")}
      </div>
    `;
  }

  function buildMarkdownSummary(report) {
    if (!report) return "";
    const lines = [];
    lines.push(`# 苍蓝罗盘 · 会话每轮 Token 与额度统计`);
    lines.push(`- 会话 ID：\`${report.conversationId || "--"}\``);
    if (report.quota?.ok && Array.isArray(report.quota.groups)) {
      for (const g of report.quota.groups) {
        const h5 = g.h5 ? `5H 余 ${fmtPct(g.h5.remainingPct)}（已用 ${fmtPct(g.h5.usedPct)}）` : "";
        const wk = g.weekly ? `周余 ${fmtPct(g.weekly.remainingPct)}（已用 ${fmtPct(g.weekly.usedPct)}）` : "";
        lines.push(`- ${g.label}：${[h5, wk].filter(Boolean).join(" | ")}`);
      }
    }
    const t = report.totals || {};
    lines.push(`- 会话合计：${t.turnCount || 0} 轮 · ${t.llmCalls || 0} 次调用 · 总 Token ${fmtTok(t.totalTokens)}（新增入 ${fmtTok(t.inputTokens)} / 缓存读 ${fmtTok(t.cacheReadTokens)} / 输出 ${fmtTok(t.outputTokens)}，缓存率 ${t.cacheHitRate ?? "--"}%）`);
    lines.push(`- 已追踪额度累计消耗：5H ${t.totalDelta5hPct ? `-${t.totalDelta5hPct}%` : "0%"} · 周 ${t.totalDeltaWeeklyPct ? `-${t.totalDeltaWeeklyPct}%` : "0%"}（覆盖 ${t.trackedQuotaTurns || 0} 轮）`);
    lines.push("");
    lines.push("| 轮次 | 模型 | 总 Token | 新增入 / 缓存 / 输出 | 缓存率 | 本轮 5H | 本轮周额度 | 摘要 |");
    lines.push("| --- | --- | ---: | --- | ---: | ---: | ---: | --- |");
    for (const r of (report.turns || [])) {
      const d5 = r.h5ResetCrossed ? "跨重置" : (fmtDeltaPct(r.delta5hPct) || "--");
      const dw = r.weeklyResetCrossed ? "跨重置" : (fmtDeltaPct(r.deltaWeeklyPct) || "--");
      const safePrompt = String(r.promptPreview || "").replace(/\|/g, "\\|").slice(0, 42);
      lines.push(`| #${r.turnIndex} | ${r.model || "--"} | ${fmtTok(r.totalTokens)} | ${fmtTok(r.inputTokens)} / ${fmtTok(r.cacheReadTokens)} / ${fmtTok(r.outputTokens)} | ${r.cacheHitRate ?? "--"}% | ${d5} | ${dw} | ${safePrompt} |`);
    }
    return lines.join("\n");
  }

  function renderTurnCard(turn) {
    const total = Math.max(1, turn.totalTokens || 0);
    const inW = Math.round(((turn.inputTokens || 0) / total) * 100);
    const cacheW = Math.round(((turn.cacheReadTokens || 0) / total) * 100);
    const outW = Math.max(0, 100 - inW - cacheW);

    const d5Text = turn.h5ResetCrossed
      ? "跨重置点"
      : (turn.pendingSettle && turn.delta5hPct === 0 ? "等待服务端结算…" : (fmtDeltaPct(turn.delta5hPct) || "未采集"));
    const dwText = turn.weeklyResetCrossed
      ? "跨重置点"
      : (turn.pendingSettle && turn.deltaWeeklyPct === 0 ? "等待服务端结算…" : (fmtDeltaPct(turn.deltaWeeklyPct) || "未采集"));

    const deltaCls = (v, crossed) => {
      if (crossed || v === null || v === undefined || (turn.pendingSettle && v === 0)) return "is-na";
      if (v <= 0.0005) return "is-zero";
      if (v >= 5) return "is-heavy";
      return "is-cost";
    };

    const isExt = turn.quotaGroup === "external";
    const durText = fmtDuration(turn.durationMs);
    const timeText = fmtShortTime(turn.endedAt || turn.startedAt);

    return `
      <div class="turn-card ${turn.afterCheckpoint ? "is-after-cp" : ""}">
        <div class="turn-card-top">
          <div class="turn-id-wrap">
            <span class="turn-no">#${turn.turnIndex}</span>
            <span class="turn-prompt" title="${esc(turn.promptPreview || "")}">${esc(turn.promptPreview || "(无文本)")}</span>
            ${turn.afterCheckpoint ? '<span class="badge" title="该轮紧接在 /compact 压缩之后">压缩后</span>' : ""}
            ${isExt ? '<span class="badge q-ext" title="外接自定义模型，不消耗官方 5H/周额度">外接模型</span>' : ""}
            ${turn.presetName ? `<span class="badge">${esc(turn.presetName)}</span>` : ""}
            ${turn.concurrent ? '<span class="badge q-conc" title="本轮执行期间存在其他并发会话，额度差分可能包含并发消耗">并发</span>' : ""}
          </div>
          <div class="turn-meta-right">
            ${turn.model ? `<span>${esc(turn.model)}</span>` : ""}
            <span>${turn.llmCalls || 0} 步 / ${turn.toolCalls || 0} 工具</span>
            ${durText ? `<span>${esc(durText)}</span>` : ""}
            ${timeText ? `<span>${esc(timeText)}</span>` : ""}
          </div>
        </div>
        <div class="turn-metrics-grid">
          <div class="turn-tok-col">
            <div class="turn-tok-main">
              <span class="turn-tok-total">${fmtTok(turn.totalTokens)} tok</span>
              <span class="turn-tok-breakdown">
                新增入 ${fmtTok(turn.inputTokens)} · 缓存 ${fmtTok(turn.cacheReadTokens)} · 输出 ${fmtTok(turn.outputTokens)}
                ${turn.cacheHitRate !== null ? ` · 命中 ${turn.cacheHitRate}%` : ""}
              </span>
            </div>
            <div class="turn-tok-bar" title="新增输入 ${inW}% / 缓存读取 ${cacheW}% / 输出 ${outW}% · 轮末上下文峰值 ${fmtTok(turn.peakContextTokens)}">
              <div class="turn-tok-seg-in" style="width:${inW}%"></div>
              <div class="turn-tok-seg-cache" style="width:${cacheW}%"></div>
              <div class="turn-tok-seg-out" style="width:${outW}%"></div>
            </div>
          </div>
          <div class="turn-quota-box">
            <div class="turn-quota-label">
              <span>本轮 5H 额度</span>
              <span>${turn.after5hPct !== null ? `余 ${turn.after5hPct.toFixed(1)}%` : ""}</span>
            </div>
            <div class="turn-quota-delta ${deltaCls(turn.delta5hPct, turn.h5ResetCrossed)}">${esc(d5Text)}</div>
          </div>
          <div class="turn-quota-box">
            <div class="turn-quota-label">
              <span>本轮周额度</span>
              <span>${turn.afterWeeklyPct !== null ? `余 ${turn.afterWeeklyPct.toFixed(1)}%` : ""}</span>
            </div>
            <div class="turn-quota-delta ${deltaCls(turn.deltaWeeklyPct, turn.weeklyResetCrossed)}">${esc(dwText)}</div>
          </div>
        </div>
      </div>
    `;
  }

  function renderUsageView() {
    const root = document.getElementById("viewUsage");
    if (!root) return;
    if (!usageReport) {
      root.innerHTML = `<div class="usage-empty">正在加载实时额度与每轮 Token 统计...</div>`;
      return;
    }

    const r = usageReport;
    const t = r.totals || {};
    const fetchedTime = r.quota?.fetchedAt ? fmtShortTime(r.quota.fetchedAt) : "--";
    const turns = Array.isArray(r.turns) ? [...r.turns] : [];
    if (sortDesc) turns.reverse();

    const activeHostCid = typeof window.getActiveConversationId === "function" ? window.getActiveConversationId() : "";
    const recent = Array.isArray(r.recentConversations) ? r.recentConversations : [];
    const curSelectedVal = manualConversationId ? manualConversationId : "__auto__";

    const optionsHtml = [
      `<option value="__auto__" ${curSelectedVal === "__auto__" ? "selected" : ""}>🔄 自动跟随当前对话${activeHostCid && activeHostCid !== "__empty__" ? `（${esc(activeHostCid.slice(0, 8))}）` : ""}</option>`,
      ...recent.map((c) => {
        const label = `[${fmtShortTime(c.updatedAt)}] ${c.title}`;
        return `<option value="${esc(c.id)}" ${curSelectedVal === c.id ? "selected" : ""}>${esc(label)}</option>`;
      })
    ].join("");

    root.innerHTML = `
      <div class="usage-head-bar">
        <div class="usage-head-title">
          <strong>📊 实时 5H / 周额度与每轮消耗账单</strong>
          <span class="badge">${r.turnInProgress ? "本轮进行中 · 结束后自动记账" : `更新于 ${esc(fetchedTime)}`}</span>
        </div>
        <div class="usage-head-actions">
          <button type="button" id="btnUsageRefresh" ${loadingUsage ? "disabled" : ""}>${loadingUsage ? "刷新中..." : "↻ 刷新额度"}</button>
          <button type="button" id="btnUsageCopyMd">📋 复制 Markdown 报告</button>
          <button type="button" id="btnUsageClear">清空本会话差分</button>
        </div>
      </div>

      ${renderQuotaCards(r.quota)}

      <div class="usage-session-bar">
        <div class="usage-session-pick">
          <label for="usageSessionSelect">统计会话</label>
          <select id="usageSessionSelect" class="usage-session-select">${optionsHtml}</select>
        </div>
        <div class="usage-session-actions">
          ${manualConversationId ? `<button type="button" id="btnUsageFollow">回到当前对话</button>` : ""}
          <button type="button" id="btnUsageSort">${sortDesc ? "⬇ 最新轮次在前" : "⬆ 按轮次正序"}</button>
        </div>
      </div>

      <div class="usage-kpi-grid">
        <div class="usage-kpi-card">
          <div class="usage-kpi-label">会话总轮次</div>
          <div class="usage-kpi-val">${t.turnCount || 0} 轮</div>
          <div class="usage-kpi-sub">${t.llmCalls || 0} 次模型调用 · ${t.toolCalls || 0} 次工具</div>
        </div>
        <div class="usage-kpi-card">
          <div class="usage-kpi-label">累计消耗 Token</div>
          <div class="usage-kpi-val">${fmtTok(t.totalTokens)}</div>
          <div class="usage-kpi-sub">新增入 ${fmtTok(t.inputTokens)} · 输出 ${fmtTok(t.outputTokens)} · 缓存 ${t.cacheHitRate ?? "--"}%</div>
        </div>
        <div class="usage-kpi-card">
          <div class="usage-kpi-label">本会话累计 5H 额度</div>
          <div class="usage-kpi-val">${t.trackedQuotaTurns > 0 ? `-${Number(t.totalDelta5hPct || 0).toFixed(2)}%` : "--"}</div>
          <div class="usage-kpi-sub">已追踪 ${t.trackedQuotaTurns || 0} / ${t.turnCount || 0} 轮</div>
        </div>
        <div class="usage-kpi-card">
          <div class="usage-kpi-label">本会话累计周额度</div>
          <div class="usage-kpi-val">${t.trackedQuotaTurns > 0 ? `-${Number(t.totalDeltaWeeklyPct || 0).toFixed(2)}%` : "--"}</div>
          <div class="usage-kpi-sub">${t.lastModel ? `最近模型：${esc(t.lastModel)}` : "等待对话记录"}</div>
        </div>
      </div>

      <div class="turn-section-head">
        <div class="left">
          <span>每一轮消耗明细</span>
          <span class="badge">${turns.length} 轮</span>
        </div>
        <span style="font-size:11px;color:var(--muted);">每轮 Token 来自 API 实测；5H / 周% 由回合前后自动差分</span>
      </div>

      ${turns.length === 0
        ? `<div class="usage-empty">${r.emptyNewSession ? "当前为新建空白对话，发送第一条消息后这里会自动记录每轮 Token 与 5H / 周额度消耗。" : "当前会话暂无已记录的对话轮次。"}</div>`
        : `<div class="turn-list">${turns.map(renderTurnCard).join("")}</div>`
      }

      <div class="turn-legend">
        <span><i class="turn-legend-dot" style="background:#60a5fa;"></i>新增输入 Token</span>
        <span><i class="turn-legend-dot" style="background:#34d399;"></i>KV-Cache 缓存读取</span>
        <span><i class="turn-legend-dot" style="background:#c084fc;"></i>模型输出 Token</span>
        <span>· 历史旧轮次支持立即查看精确 Token；升级后的每一轮都会自动记录 5H 与周额度百分比差分。</span>
      </div>
    `;

    // 绑定事件
    const sel = document.getElementById("usageSessionSelect");
    if (sel) {
      sel.onchange = () => {
        manualConversationId = sel.value === "__auto__" ? "" : sel.value;
        loadUsage({ force: false });
      };
    }
    const btnRef = document.getElementById("btnUsageRefresh");
    if (btnRef) btnRef.onclick = () => loadUsage({ force: true, toast: true });

    const btnSort = document.getElementById("btnUsageSort");
    if (btnSort) {
      btnSort.onclick = () => {
        sortDesc = !sortDesc;
        renderUsageView();
      };
    }
    const btnFollow = document.getElementById("btnUsageFollow");
    if (btnFollow) {
      btnFollow.onclick = () => {
        manualConversationId = "";
        loadUsage({ force: false });
      };
    }
    const btnCopy = document.getElementById("btnUsageCopyMd");
    if (btnCopy) {
      btnCopy.onclick = async () => {
        const md = buildMarkdownSummary(usageReport);
        if (!md) return;
        let ok = false;
        if (typeof window.copyTextReliable === "function") ok = await window.copyTextReliable(md);
        else {
          try { await navigator.clipboard.writeText(md); ok = true; } catch {}
        }
        window.showToast?.(ok ? "已复制 Markdown 格式统计报告" : "复制受限，请手动重试");
      };
    }
    const btnClear = document.getElementById("btnUsageClear");
    if (btnClear) {
      let armed = false;
      let armTimer = null;
      btnClear.onclick = async () => {
        if (!usageReport?.conversationId) {
          window.showToast?.("当前无选中会话");
          return;
        }
        if (!armed) {
          armed = true;
          btnClear.textContent = "确认清空差分？";
          btnClear.classList.add("danger-btn");
          clearTimeout(armTimer);
          armTimer = setTimeout(() => {
            armed = false;
            btnClear.textContent = "清空本会话差分";
            btnClear.classList.remove("danger-btn");
          }, 3200);
          return;
        }
        armed = false;
        clearTimeout(armTimer);
        btnClear.disabled = true;
        try {
          await window.api("/api/usage/clear", {
            method: "POST",
            body: JSON.stringify({ conversationId: usageReport.conversationId })
          });
          await loadUsage({ force: true });
          window.showToast?.("已清空本会话的额度差分记录");
        } catch (e) {
          window.showToast?.("清空失败：" + e.message);
        } finally {
          btnClear.disabled = false;
          btnClear.textContent = "清空本会话差分";
          btnClear.classList.remove("danger-btn");
        }
      };
    }
  }

  async function loadUsage({ force = false, toast = false } = {}) {
    if (loadingUsage && !force) return;
    loadingUsage = true;
    const targetCid = manualConversationId || (typeof window.getActiveConversationId === "function" ? window.getActiveConversationId() : "");
    try {
      const qs = new URLSearchParams();
      if (targetCid) qs.set("conversationId", targetCid);
      if (force) qs.set("force", "1");
      usageReport = await window.api("/api/usage" + (qs.toString() ? `?${qs.toString()}` : ""));
      renderHomeQuotaBar(usageReport.quota, usageReport.totals?.lastModel || "");
      renderUsageView();
      if (toast) window.showToast?.("已刷新最新 5H / 周额度与轮次明细");
    } catch (e) {
      const root = document.getElementById("viewUsage");
      if (root) {
        const isOld = /not found/i.test(String(e?.message || ""));
        root.innerHTML = `<div class="usage-empty">${
          isOld
            ? "旧版 Sidecar 进程尚未重启，请按 Ctrl+R 重载窗口以启用「额度与轮次统计」接口。"
            : `加载统计失败：${esc(e?.message || e)}`
        }</div>`;
      }
      if (toast) window.showToast?.("刷新失败：" + (e?.message || e));
    } finally {
      loadingUsage = false;
      const btnRef = document.getElementById("btnUsageRefresh");
      if (btnRef) {
        btnRef.disabled = false;
        btnRef.textContent = "↻ 刷新额度";
      }
    }
  }

  function onConversationFollow() {
    if (manualConversationId) return;
    if (window.activeViewTab === "usage") {
      loadUsage({ force: false });
    }
  }

  function startAutoPoll() {
    clearInterval(_refreshTimer);
    _refreshTimer = setInterval(() => {
      if (document.hidden) return;
      if (window.activeViewTab === "usage") {
        loadUsage({ force: false });
      }
    }, 6000);
  }

  window.AzureUsageView = {
    loadUsage,
    renderHomeQuotaBar,
    updateTabBadge,
    onConversationFollow,
    renderUsageView
  };

  if (window.state?.quotaSummary) {
    renderHomeQuotaBar(window.state.quotaSummary, window.state.session?.model || "");
  }
  if (window.activeViewTab === "usage") {
    loadUsage({ force: false });
  }
  startAutoPoll();
})();
