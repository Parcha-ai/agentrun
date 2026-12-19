import assert from "node:assert/strict";
import test from "node:test";
import {
  buildWrappedSharePayload,
  deriveWrappedSummary,
  validateWrappedSummary,
  validateWrappedWorkStyleCopy,
  WRAPPED_TOOL_DISPLAY_NAMES,
  wrappedToolDisplayName,
  wrappedWorkStyleName,
} from "../dist/index.js";

const months = (sessions = 0, requests = 0, activeDays = 0) => Array.from({ length: 12 }, (_, index) => ({
  month: `2026-${String(index + 1).padStart(2, "0")}`,
  qualifying_sessions: index === 0 ? sessions : 0,
  requests: index === 0 ? requests : 0,
  active_days: index === 0 ? activeDays : 0,
}));
const hours = (...entries) => Object.assign(new Array(24).fill(0), Object.fromEntries(entries));
const weekdays = (...entries) => Object.assign(new Array(7).fill(0), Object.fromEntries(entries));
const promptBuckets = (overrides = {}) => ({ zero: 0, one: 0, two: 0, three: 0, four: 0, five: 0, six: 0, seven_plus: 0, ...overrides });
const minuteBuckets = (overrides = {}) => ({ under_15: 0, from_15_to_59: 0, from_60_to_239: 0, from_240: 0, ...overrides });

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
  requests_by_local_hour: hours(),
  requests_by_local_weekday: weekdays(),
  untimed_requests: 0,
  total_prompts: 0,
  total_requests: 0,
  session_prompt_buckets: promptBuckets(),
  session_active_minute_buckets: minuteBuckets(),
  ...overrides,
});

const activeDays = (requests = [1, 1, 1, 1, 1]) => requests.map((value, index) => ({
  day: `2026-01-${String(index + 1).padStart(2, "0")}`,
  requests: value,
}));

const eligible = (overrides = {}) => counts({
  qualifying_sessions: 10,
  requests: 10,
  days: activeDays([2, 2, 2, 2, 2]),
  months: months(10, 10, 5),
  harnesses: [{ harness: "codex", qualifying_sessions: 8 }, { harness: "pi", qualifying_sessions: 2 }],
  requests_by_local_hour: hours([12, 10]),
  requests_by_local_weekday: weekdays([1, 2], [2, 2], [3, 2], [4, 2], [5, 2]),
  total_prompts: 20,
  total_requests: 10,
  session_prompt_buckets: promptBuckets({ four: 10 }),
  session_active_minute_buckets: minuteBuckets({ under_15: 10 }),
  ...overrides,
});

test("empty and low-activity summaries keep both persona halves null", () => {
  const empty = deriveWrappedSummary(counts());
  assert.deepEqual(validateWrappedSummary(empty), []);
  assert.equal(empty.observed_window, null);
  assert.equal(empty.metrics.tokens.value, null, "unknown tokens are not zero");
  assert.deepEqual(empty.metrics.harness_mix, [{ harness: "unknown", value: 0, unit: "sessions", denominator: 0 }]);
  assert.equal(empty.work_style.rule_version, "work-style/2");
  assert.deepEqual([empty.work_style.shift.id, empty.work_style.shift.reason], [null, "not_enough_activity"]);
  assert.deepEqual([empty.work_style.role.id, empty.work_style.role.reason], [null, "not_enough_activity"]);
  assert.equal(buildWrappedSharePayload(empty, { variant: "type_led" }), null);

  const low = deriveWrappedSummary(counts({
    qualifying_sessions: 9,
    requests: 5,
    days: [{ day: "2026-01-01", requests: 5 }],
    months: months(9, 5, 1),
  }));
  assert.deepEqual([low.work_style.shift.id, low.work_style.role.id], [null, null]);
  assert.equal(low.cards.work_style.reason, "not_enough_activity");
});

test("shift rules use their settled first-match order and reject half-untimed data", async (t) => {
  const tenDays = activeDays([10, 10, 1, 1, 1, 1, 1, 1, 1, 1]);
  const weeklyDays = ["2026-01-05", "2026-01-12", "2026-01-19", "2026-01-26", "2026-02-02", "2026-02-09", "2026-02-16", "2026-02-23"].map((day) => ({ day, requests: 1 }));
  const cases = [
    ["night wins before early", { requests_by_local_hour: hours([23, 4], [6, 4], [12, 2]), requests_by_local_weekday: weekdays([1, 10]) }, "night"],
    ["early", { requests_by_local_hour: hours([6, 4], [12, 6]), requests_by_local_weekday: weekdays([1, 10]) }, "early"],
    ["weekend", { requests_by_local_hour: hours([12, 10]), requests_by_local_weekday: weekdays([0, 4], [1, 6]) }, "weekend"],
    ["weekend when hourly data is unavailable", { requests_by_local_hour: null, requests_by_local_weekday: weekdays([0, 4], [1, 6]) }, "weekend"],
    ["burst", { requests: 28, days: tenDays, months: months(10, 28, 10), requests_by_local_hour: hours([12, 28]), requests_by_local_weekday: weekdays([1, 28]) }, "burst"],
    ["steady", { requests: 8, days: weeklyDays, months: months(10, 8, 8), requests_by_local_hour: hours([12, 8]), requests_by_local_weekday: weekdays([1, 8]) }, "steady"],
    ["day fallback", {}, "day"],
  ];
  for (const [name, overrides, expected] of cases) await t.test(name, () => {
    assert.equal(deriveWrappedSummary(eligible(overrides)).work_style.shift.id, expected);
  });

  const unknown = deriveWrappedSummary(eligible({
    untimed_requests: 5,
    requests_by_local_hour: hours([12, 5]),
    requests_by_local_weekday: weekdays([1, 5]),
  }));
  assert.deepEqual([unknown.work_style.shift.id, unknown.work_style.shift.reason], [null, "time_unknown"]);
  assert.equal(unknown.cards.share.reason, "time_unknown");
});

test("role rules use their settled first-match order and skip unavailable aggregates", async (t) => {
  const cases = [
    ["multi harness wins first", {
      qualifying_sessions: 20,
      harnesses: [{ harness: "codex", qualifying_sessions: 10 }, { harness: "claude-agent", qualifying_sessions: 10 }],
      total_prompts: 10,
      requests: 20,
      requests_by_local_hour: hours([12, 20]),
      requests_by_local_weekday: weekdays([1, 20]),
      months: months(20, 20, 5),
    }, "multi_harness"],
    ["delegator", { requests: 15, total_prompts: 10, total_requests: 15, requests_by_local_hour: hours([12, 15]), requests_by_local_weekday: weekdays([1, 15]) }, "delegator"],
    ["long session", { total_prompts: 20, session_active_minute_buckets: minuteBuckets({ under_15: 7, from_60_to_239: 3 }) }, "long_session"],
    ["short session", { total_prompts: 20, session_prompt_buckets: promptBuckets({ two: 5, four: 5 }) }, "short_session"],
    ["single harness", { harnesses: [{ harness: "codex", qualifying_sessions: 9 }, { harness: "pi", qualifying_sessions: 1 }] }, "single_harness"],
    ["general fallback with unknown prompt and duration inputs", { total_prompts: null, total_requests: null, session_prompt_buckets: null, session_active_minute_buckets: null }, "general"],
  ];
  for (const [name, overrides, expected] of cases) await t.test(name, () => {
    assert.equal(deriveWrappedSummary(eligible(overrides)).work_style.role.id, expected);
  });

  const openEndedMedian = deriveWrappedSummary(eligible({
    total_prompts: 200,
    session_prompt_buckets: promptBuckets({ seven_plus: 10 }),
  }));
  assert.equal(openEndedMedian.work_style.role.basis.median_prompts_per_session, null);
  assert.equal(openEndedMedian.work_style.role.id, "general");
});

test("copy passes card limits and the share payload contains only both ids and allowlisted counts", () => {
  assert.deepEqual(validateWrappedWorkStyleCopy(), []);
  assert.equal(wrappedWorkStyleName("night", "multi_harness"), "The Midnight Double Agent");

  const summary = deriveWrappedSummary(eligible({
    qualifying_sessions: 20,
    requests: 20,
    tokens: 1234,
    harnesses: [{ harness: "codex", qualifying_sessions: 10 }, { harness: "claude-agent", qualifying_sessions: 10 }],
    requests_by_local_hour: hours([23, 8], [12, 12]),
    requests_by_local_weekday: weekdays([1, 20]),
    total_prompts: 10,
    months: months(20, 20, 5),
    path: "/private/home",
    prompt: "private prompt",
    title: "private title",
    project: "private project",
    identifier: "private id",
    cost_usd: 99,
  }));
  const payload = buildWrappedSharePayload(summary, { variant: "stats_led", include_active_days: true, include_sessions: true });
  assert.deepEqual(payload, {
    schema: "wrapped-share/1",
    year: 2026,
    variant: "stats_led",
    work_style: {
      shift: { id: "night", basis: { kind: "hour_band_share", requests: 8, denominator: 20 } },
      role: { id: "multi_harness", basis: { kind: "balanced_harnesses", harnesses: 2, qualifying_sessions: 20 } },
    },
    stats: { active_days: 5, qualifying_sessions: 20 },
  });
  const short = deriveWrappedSummary(eligible({
    harnesses: [{ harness: "codex", qualifying_sessions: 8 }, { harness: "pi", qualifying_sessions: 2 }],
    session_prompt_buckets: promptBuckets({ two: 5, four: 5 }),
  }));
  assert.deepEqual(buildWrappedSharePayload(short, { variant: "type_led" })?.work_style.role, {
    id: "short_session",
    basis: { kind: "median_prompts", prompts: 3, sessions: 10 },
  });
  const text = JSON.stringify({ summary, payload });
  for (const secret of ["/private/home", "private prompt", "private title", "private project", "private id", "cost_usd"]) {
    assert.equal(text.includes(secret), false, secret);
  }

  const malformed = structuredClone(summary);
  delete malformed.work_style.shift.basis;
  assert.ok(validateWrappedSummary(malformed).includes("summary.work_style.shift.basis"));
  assert.equal(buildWrappedSharePayload(malformed, { variant: "type_led" }), null, "an invalid boundary value cannot crash sharing");
});

test("tool ids have one shared display name, with unknown future tools left readable", () => {
  assert.deepEqual(WRAPPED_TOOL_DISPLAY_NAMES, {
    "claude-code": "Claude Code",
    codex: "Codex",
    pi: "pi",
    opencode: "OpenCode",
    copilot: "Copilot CLI",
    cursor: "Cursor CLI",
  });
  assert.equal(wrappedToolDisplayName("future-cli"), "future-cli");
});
