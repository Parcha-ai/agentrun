import assert from "node:assert/strict";
import test from "node:test";
import {
  buildWrappedSharePayload,
  deriveWrappedSummary,
  validateWrappedSummary,
} from "../dist/index.js";

const months = (sessions = 0, requests = 0, activeDays = 0) => Array.from({ length: 12 }, (_, index) => ({
  month: `2026-${String(index + 1).padStart(2, "0")}`,
  qualifying_sessions: index === 0 ? sessions : 0,
  requests: index === 0 ? requests : 0,
  active_days: index === 0 ? activeDays : 0,
}));

const counts = (overrides = {}) => ({
  surface: "local",
  year: 2026,
  timezone: "America/Los_Angeles",
  cutoff: "2026-12-17T20:00:00.000Z",
  session_unit: "sessions",
  qualifying_sessions: 0,
  requests: 0,
  tokens: null,
  days: [],
  months: months(),
  harnesses: [],
  sources: [],
  ...overrides,
});

test("empty and low-activity summaries stay valid and do not assign a work style", () => {
  const empty = deriveWrappedSummary(counts());
  assert.deepEqual(validateWrappedSummary(empty), []);
  assert.equal(empty.observed_window, null);
  assert.equal(empty.metrics.tokens.value, null, "unknown tokens are not zero");
  assert.deepEqual(empty.metrics.harness_mix, [{ harness: "unknown", value: 0, unit: "sessions", denominator: 0 }]);
  assert.deepEqual(empty.work_style, {
    id: null,
    rule_version: "work-style/1",
    reason: "not_enough_activity",
    basis: {
      qualifying_sessions: 0,
      active_days: 0,
      qualifying_harnesses: 0,
      busiest_fifth_days: 0,
      busiest_fifth_requests: 0,
      busiest_fifth_share: 0,
      calendar_weeks: 0,
      active_weeks: 0,
      active_week_share: 0,
    },
    window: null,
  });
  assert.equal(buildWrappedSharePayload(empty, { variant: "type_led" }), null);

  const low = deriveWrappedSummary(counts({
    qualifying_sessions: 9,
    requests: 5,
    days: [{ day: "2026-01-01", requests: 5 }],
    months: months(9, 5, 1),
    harnesses: [{ harness: "codex", qualifying_sessions: 9 }],
  }));
  assert.equal(low.work_style.id, null);
  assert.equal(low.cards.work_style.reason, "not_enough_activity");
});

test("work styles use deterministic first-match precedence and named thresholds", () => {
  const days = Array.from({ length: 10 }, (_, index) => ({ day: `2026-01-${String(index + 1).padStart(2, "0")}`, requests: index < 2 ? 10 : 1 }));
  const switchHitter = deriveWrappedSummary(counts({
    qualifying_sessions: 20,
    requests: 28,
    days,
    months: months(20, 28, 10),
    harnesses: [{ harness: "codex", qualifying_sessions: 10 }, { harness: "claude-code", qualifying_sessions: 10 }],
  }));
  assert.equal(switchHitter.work_style.id, "switch_hitter", "the first match wins over sprinter");

  const sprinter = deriveWrappedSummary(counts({
    qualifying_sessions: 10,
    requests: 28,
    days,
    months: months(10, 28, 10),
    harnesses: [{ harness: "codex", qualifying_sessions: 10 }],
  }));
  assert.equal(sprinter.work_style.id, "sprinter");
  assert.equal(sprinter.work_style.basis.busiest_fifth_share, 20 / 28);

  const regularDays = ["2026-01-05", "2026-01-12", "2026-01-19", "2026-01-26", "2026-02-02", "2026-02-09", "2026-02-16", "2026-02-23"].map((day) => ({ day, requests: 1 }));
  const regular = deriveWrappedSummary(counts({
    qualifying_sessions: 10,
    requests: 8,
    days: regularDays,
    months: months(10, 8, 8),
    harnesses: [{ harness: "codex", qualifying_sessions: 10 }],
  }));
  assert.equal(regular.work_style.id, "regular");

  const allRounder = deriveWrappedSummary(counts({
    qualifying_sessions: 10,
    requests: 5,
    days: Array.from({ length: 5 }, (_, index) => ({ day: `2026-01-${String(index + 1).padStart(2, "0")}`, requests: 1 })),
    months: months(10, 5, 5),
    harnesses: [{ harness: "codex", qualifying_sessions: 10 }],
  }));
  assert.equal(allRounder.work_style.id, "all_rounder");
});

test("the share payload is constructed from the public allowlist", () => {
  const summary = deriveWrappedSummary(counts({
    qualifying_sessions: 20,
    requests: 20,
    tokens: 1234,
    days: Array.from({ length: 5 }, (_, index) => ({ day: `2026-01-${String(index + 1).padStart(2, "0")}`, requests: 4 })),
    months: months(20, 20, 5),
    harnesses: [{ harness: "codex", qualifying_sessions: 10 }, { harness: "claude-code", qualifying_sessions: 10 }],
    sources: [{ source: "codex", harness: "codex", status: "read", qualifying_sessions: 10, requests: 10, unread_files: 0, first_day: "2026-01-01", last_day: "2026-01-05" }],
    path: "/private/home",
    prompt: "private prompt",
    title: "private title",
    project: "private project",
    identifier: "private id",
    cost_usd: 99,
  }));
  const payload = buildWrappedSharePayload(summary, { variant: "stats_led", include_active_days: true, include_sessions: true, include_harness_mix: true });
  assert.deepEqual(payload, {
    schema: "wrapped-share/1",
    year: 2026,
    variant: "stats_led",
    work_style: { id: "switch_hitter", basis: { kind: "balanced_harnesses", harnesses: 2 } },
    stats: {
      active_days: 5,
      qualifying_sessions: 20,
      harness_mix: [
        { harness: "claude-code", qualifying_sessions: 10, denominator: 20 },
        { harness: "codex", qualifying_sessions: 10, denominator: 20 },
        { harness: "unknown", qualifying_sessions: 0, denominator: 20 },
      ],
    },
  });
  const text = JSON.stringify({ summary, payload });
  for (const secret of ["/private/home", "private prompt", "private title", "private project", "private id", "cost_usd"]) {
    assert.equal(text.includes(secret), false, secret);
  }
});
