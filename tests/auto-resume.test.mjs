import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { evaluateAutoResume, extractPreCompactContext } from "../lib/auto-resume.mjs";
import { watchAndResumeCompact } from "../lib/compact-resume-watcher.mjs";
import { buildPostCompactRehydration } from "../lib/transcript-telemetry.mjs";
import { getTranscriptLineCount, hasCheckpointAfterLine, loadConversationSignal, patchSentinelSignal } from "../lib/store.mjs";
import { handleStopHook, spawnResumeWatcher } from "../hooks/stop.mjs";
import { handlePreInvocation } from "../hooks/pre-invocation.mjs";

const conversationId = "resume-test";
const user = content => ({ type: "USER_INPUT", content });
const planner = (content, ...tool_calls) => ({ type: "PLANNER_RESPONSE", content, tool_calls });
const plan = (...statuses) => planner("", {
  name: "update_steps", args: { steps: statuses.map((status, i) => ({ status, title: `步骤${i}` })) }
});
const checkpoint = (next = "", created_at = new Date().toISOString()) => ({
  type: "CHECKPOINT", step_index: 7, created_at, content: `## 6. Next Steps\n${next}`
});
const offline = (ctx, opts) => evaluateAutoResume(ctx, { ...opts, useExternalJudge: false });
const unfinished = { completed: false, waitingForUser: false, nextHint: "补齐测试" };
const idle = { ok: true, runState: "RUN_STATE_IDLE", isIdle: true, isRunning: false };
const running = { ok: true, runState: "RUN_STATE_RUNNING", isIdle: false, isRunning: true };

function fixture(t, ...rows) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "compass-resume-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const transcriptPath = path.join(dataDir, "transcript.jsonl");
  const append = (...records) => fs.appendFileSync(transcriptPath, records.map(r => JSON.stringify(r) + "\n").join(""));
  append(user("实现功能并验证"), ...rows);
  const ctx = () => extractPreCompactContext(transcriptPath);
  const patch = fields => patchSentinelSignal({ conversationId, ...fields }, dataDir);
  const load = () => loadConversationSignal(conversationId, dataDir);
  const sentinel = { enabled: true, autoCompactEnabled: true, autoExtractToLanxi: false, autoResumeAfterCompact: true };
  const store = {
    getConfig: () => ({ sentinel }), getTranscriptLineCount, hasCheckpointAfterLine,
    inspectLatestSession: () => ({ found: true, compacted: ctx().checkpointFound, checkpointMarker: ctx().checkpointMarker, transcriptPath })
  };
  const sent = [], spawned = [];
  const dispatchMessage = msg => { sent.push(msg); return { ok: true }; };
  const opts = {
    store, dataDir, transcriptPath, daemonDir: dataDir, brainDir: dataDir, skipQuotaTracking: true,
    agentsPath: path.join(dataDir, "AGENTS.md"), customModelsPath: path.join(dataDir, "models.json"),
    dispatch: () => ({ ok: true, port: 3141 }), dispatchMessage, evaluateAutoResume: offline,
    spawnWatcher: p => { spawned.push(p); return { ok: true, pid: 123 }; }
  };
  const stop = overrides => handleStopHook({ conversationId, workspacePaths: [dataDir] }, { ...opts, ...overrides });
  const pre = userPrompt => handlePreInvocation({ conversationId, userPrompt }, opts);
  let time = Date.now();
  const params = { conversationId, dataDir, transcriptPath, pendingLineCount: 2, pollIntervalMs: 10, maxWaitMs: 50 };
  const watch = deps => watchAndResumeCompact(params, {
    store, dispatchMessage, evaluate: offline, getState: () => idle,
    now: () => time, sleep: ms => { time += ms; }, ...deps
  });
  return { ctx, load, patch, append, sentinel, sent, spawned, stop, pre, watch, params };
}

test("未完步骤：离线与外部裁判均可续跑", async t => {
  const { ctx } = fixture(t, plan("done", "in_progress", "pending"), checkpoint());
  const local = await offline(ctx());
  assert.equal(local.shouldResume, true);
  assert.equal(local.nextHint, "步骤1 → 步骤2");
  const remote = await evaluateAutoResume(ctx(), { judgeLlm: () => unfinished });
  assert.equal(remote.shouldResume, true);
  assert.equal(remote.source, "llm");
});

for (const [reason, rows] of [
  ["all_steps_completed", [plan("done", "skipped"), checkpoint()]],
  ["checkpoint_marked_done", [planner("处理完毕"), checkpoint("已全部完成 / 等待用户下一步")]],
  ["waiting_user_question", [planner("", { name: "ask_question" }), checkpoint()]],
  ["waiting_for_user_confirmation", [planner("请确认选择方案 A 还是 B？"), checkpoint()]],
  ["already_active_after_checkpoint", [plan("pending"), checkpoint(), user("换个任务")]]
]) {
  test(`watcher 硬拦截：${reason}`, async t => {
    const f = fixture(t, ...rows);
    let calls = 0;
    const result = await f.watch({ evaluate: (ctx, opts) => evaluateAutoResume(ctx, {
      ...opts, judgeLlm: () => { calls++; return unfinished; }
    }) });
    assert.equal(result.decision.shouldResume, false);
    assert.equal(result.decision.reason, reason);
    assert.equal(calls, 0);
    assert.equal(f.sent.length, 0);
  });
}

test("裁判返回未完、完工、待用户；异常与超时保守降级", async t => {
  const { ctx } = fixture(t, planner("检查记录"), checkpoint());
  const judge = judgeLlm => evaluateAutoResume(ctx(), { judgeLlm, llmTimeoutMs: 10 });
  const yes = await judge(() => JSON.stringify(unfinished));
  assert.equal(yes.shouldResume, true);
  assert.equal(yes.nextHint, unfinished.nextHint);
  for (const flag of ["completed", "waitingForUser"]) {
    const no = await judge(() => ({ ...unfinished, [flag]: true }));
    assert.equal(no.shouldResume, false);
    assert.equal(no.source, "llm");
  }
  for (const fail of [() => { throw Error("offline"); }, () => new Promise(() => {})]) {
    const fallback = await judge(fail);
    assert.equal(fallback.shouldResume, false);
    assert.equal(fallback.reason, "uncertain_assume_done");
  }
});

test("watcher 等新水位、等待空闲、先结算再发送，同标记只续一次", async t => {
  const f = fixture(t, plan("pending"), user("/compact"));
  f.params.pendingLineCount = 3;
  f.patch({ pendingAt: Date.now(), pendingLineCount: 3, needCompact: true, failCount: 1 });
  let checks = 0;
  const result = await f.watch({
    sleep: () => { if (!checks) f.append(checkpoint()); },
    getState: () => ++checks === 1 ? running : idle,
    dispatchMessage: msg => { f.sent.push({ msg, signal: f.load() }); return { ok: true }; }
  });
  assert.equal(result.action, "resumed");
  assert.ok(checks >= 3);
  const { msg, signal } = f.sent[0];
  assert.equal(msg.text, "继续");
  assert.equal(msg.cascadeId, conversationId);
  assert.equal(signal.pendingAt, 0);
  assert.equal(signal.pendingLineCount, 0);
  assert.equal(signal.needCompact, false);
  assert.equal(signal.failCount, 0);
  assert.equal(signal.lastCheckpointMarker, f.ctx().checkpointMarker);
  assert.equal(signal.autoResumeStreak, 1);
  assert.equal(signal.pendingResumeHint, "步骤0");
  assert.equal((await f.watch()).decision.reason, "already_resumed_checkpoint");
  assert.equal(f.sent.length, 1);
});

test("持续 RUNNING 超时不发；裁判期间用户插话也不发", async t => {
  const f = fixture(t, plan("pending"), checkpoint());
  assert.equal((await f.watch({ getState: () => running })).action, "timeout");
  const result = await f.watch({ evaluate: ctx => { f.append(user("停一下")); return offline(ctx); } });
  assert.equal(result.reason, "transcript_changed");
  assert.equal(f.sent.length, 0);
});

test("达到上限熔断；/compact 与空输入保留计数，新任务清零", async t => {
  const f = fixture(t, plan("pending"), checkpoint());
  f.sentinel.autoResumeMaxStreak = 2;
  f.patch({ autoResumeStreak: 2, pendingResumeHint: "旧焦点" });
  assert.equal((await f.watch()).decision.reason, "max_streak_reached");
  assert.equal(f.sent.length, 0);
  f.sentinel.autoRehydrateAfterCompact = false;
  await f.pre("/compact");
  await f.pre("");
  assert.equal(f.load().autoResumeStreak, 2);
  await f.pre("先写文档");
  assert.equal(f.load().autoResumeStreak, 0);
  assert.equal(f.load().pendingResumeHint, "");
});

test("自动文案保留计数，一次性消费焦点；45 秒后同文案也视为新指令", async t => {
  const f = fixture(t, plan("pending"), user("/compact"), checkpoint());
  await f.watch();
  const output = await f.pre(" 继续 ");
  assert.match(output.injectSteps[0].systemMessage.systemMessage, /未完续跑焦点：步骤0/);
  assert.equal(f.load().pendingResumeHint, "");
  assert.equal(f.load().autoResumeStreak, 1);
  assert.deepEqual(await f.pre("继续"), {});
  f.patch({ lastResumeAt: new Date(Date.now() - 46000).toISOString() });
  await f.pre("继续");
  assert.equal(f.load().autoResumeStreak, 0);
});

test("单独焦点也能回注，脱敏、单行、限长", () => {
  const text = buildPostCompactRehydration("", { resumeHint: "验证\npassword=abcdefghi " + "长".repeat(300) });
  assert.match(text, /未完续跑焦点：验证 password=\[REDACTED\]/);
  assert.doesNotMatch(text, /abcdefghi/);
  assert.ok(text.split("\n")[1].length <= 167);
  assert.equal(buildPostCompactRehydration("", { resumeHint: "  " }), "");
});

test("Stop 成功派发后启动 watcher，传递水位和端口", async t => {
  const f = fixture(t, plan("pending"));
  f.patch({ needCompact: true });
  const res = await f.stop();
  assert.equal(res.action, "compacted_dispatch");
  assert.deepEqual(res.resumeWatcher, { ok: true, pid: 123 });
  const { dataDir, transcriptPath } = f.params;
  assert.deepEqual(f.spawned, [{ conversationId, transcriptPath, dataDir, daemonDir: dataDir, pendingLineCount: 2, preferredPort: 3141 }]);
  assert.equal((await spawnResumeWatcher({ invalid: 1n })).ok, false);
});

test("工作区关闭续跑或达到上限仍可压缩，但不启动 watcher", async t => {
  for (const disabled of [true, false]) {
    const f = fixture(t);
    if (disabled) f.sentinel.workspaceOverrides = { [f.params.dataDir]: { autoResumeAfterCompact: false } };
    f.patch({ needCompact: true, autoResumeStreak: disabled ? 0 : 3 });
    assert.equal((await f.stop()).action, "compacted_dispatch");
    assert.equal(f.spawned.length, 0);
    if (!disabled) assert.equal(f.load().lastResumeReason, "max_streak_reached");
  }
});

test("未满结算期：无新检查点等待，有则立即清水位", async t => {
  const f = fixture(t, user("/compact"));
  f.patch({ pendingAt: Date.now(), pendingLineCount: 2, needCompact: true, failCount: 1, lastPercent: 89, lastTokens: 123 });
  assert.equal((await f.stop()).skipped, "settling");
  f.append(checkpoint());
  assert.equal((await f.stop()).action, "compacted");
  const sig = f.load();
  for (const key of ["pendingAt", "pendingLineCount", "failCount", "lastPercent", "lastTokens"]) assert.equal(sig[key], 0);
  assert.equal(sig.needCompact, false);
  assert.equal(sig.lastCheckpointMarker, f.ctx().checkpointMarker);
  assert.ok(sig.compactedAt);
  assert.equal(f.spawned.length, 0);
});

test("原生压缩续跑：派发前写入焦点与标记，同标记去重", async t => {
  const f = fixture(t, plan("pending"), checkpoint());
  let snapshot;
  const result = await f.stop({ dispatchMessage: msg => { snapshot = f.load(); f.sent.push(msg); return { ok: true }; } });
  assert.equal(result.action, "resumed");
  assert.equal(snapshot.lastResumeAction, "resumed");
  assert.equal(snapshot.autoResumeStreak, 1);
  assert.equal(snapshot.pendingResumeHint, "步骤0");
  assert.equal(snapshot.resumedCheckpointMarker, f.ctx().checkpointMarker);
  await f.stop();
  assert.deepEqual(f.sent.map(m => m.text), ["继续"]);
});

test("手动 /compact、旧时间、无时间、新用户活动或预算不足，均不进入原生裁判", async t => {
  for (const rows of [[user("/compact"), checkpoint()], [checkpoint("", new Date(Date.now() - 100000).toISOString())],
    [checkpoint("", "")], [checkpoint(), user("新任务")], [checkpoint()]]) {
    const f = fixture(t, plan("pending"), ...rows);
    const lowBudget = rows.length === 1 && f.ctx().checkpointAgeMs !== null && f.ctx().checkpointAgeMs < 90000;
    await f.stop({ budgetMs: lowBudget ? 3000 : 21000, evaluateAutoResume: () => assert.fail("不得进入裁判") });
    assert.equal(f.sent.length, 0);
  }
});

test("原生裁判拒绝记标记；发送异常回滚计数和焦点", async t => {
  const done = fixture(t, plan("done"), checkpoint());
  await done.stop();
  assert.equal(done.load().lastResumeAction, "skipped");
  assert.equal(done.load().lastResumeReason, "all_steps_completed");
  assert.equal(done.load().resumedCheckpointMarker, done.ctx().checkpointMarker);
  const f = fixture(t, plan("pending"), checkpoint());
  f.patch({ autoResumeStreak: 1 });
  await f.stop({ dispatchMessage: () => { throw Error("offline"); } });
  assert.equal(f.load().lastResumeAction, "failed");
  assert.equal(f.load().autoResumeStreak, 1);
  assert.equal(f.load().pendingResumeHint, "");
});
