import test from "node:test";
import assert from "node:assert/strict";
import { evaluateToolPolicy } from "../lib/tool-policy.mjs";
import { computeBurnRateAndSummary } from "../lib/quota-telemetry.mjs";

test("Wave2 P1: review preset hard-blocks write_file and destructive shell commands", () => {
  const reviewPreset = { id: "review", name: "只读审查" };
  assert.equal(evaluateToolPolicy({ toolName: "write_file", args: { Path: "src/a.js" }, preset: reviewPreset }).decision, "deny");
  assert.equal(evaluateToolPolicy({ toolName: "read_file", args: { Path: "src/a.js" }, preset: reviewPreset }).decision, "allow");
  assert.equal(evaluateToolPolicy({ toolName: "run_command", args: { command: "rm -rf /tmp/x" }, preset: reviewPreset }).decision, "deny");
  assert.equal(evaluateToolPolicy({ toolName: "run_command", args: { command: "git status" }, preset: reviewPreset }).decision, "allow");
});

test("Wave2 P1: computeBurnRateAndSummary aggregates today/week and 5H ETA", () => {
  const now = Date.now();
  const ledger = {
    conversations: {
      c1: {
        turns: [
          { endedAtMs: now - 10 * 60 * 1000, inputTokens: 2000, outputTokens: 500, delta5hPct: 5, deltaWeeklyPct: 1 },
          { endedAtMs: now - 5 * 60 * 1000, inputTokens: 3000, outputTokens: 800, delta5hPct: 5, deltaWeeklyPct: 1 }
        ]
      }
    }
  };
  const summary = computeBurnRateAndSummary(ledger, { nowMs: now, windowMinutes: 30, remaining5hPct: 40 });
  assert.equal(summary.today.turns, 2);
  assert.equal(summary.today.delta5hPct, 10);
  assert.equal(summary.burnRate5h.pctPerHour, 20);
  assert.equal(summary.burnRate5h.estimatedMinutesRemaining, 120);
});
