import assert from "node:assert/strict";
import test from "node:test";
import {
  adaptWrappedSummaryToStoryCards,
  planWrappedCard,
  validateWrappedPersonaFit,
} from "../dist/wall/index.js";
import { deriveWrappedSummary, WRAPPED_WORK_STYLE_COPY, wrappedWorkStyleName } from "../dist/index.js";

const persona = {
  personaName: "The Graveyard Double Agent.",
  personaTagline: "Sleep is a suggestion.\nLoyal to no harness.",
};

const sharePayload = {
  schema: "wrapped-share/1",
  year: 2026,
  variant: "type_led",
  work_style: {
    shift: { id: "night", basis: { kind: "hour_band_share", requests: 62, denominator: 100 } },
    role: { id: "multi_harness", basis: { kind: "balanced_harnesses", harnesses: 2, qualifying_sessions: 20 } },
  },
  stats: {
    active_days: 17,
    qualifying_sessions: 20,
    harness_mix: [
      { harness: "codex", qualifying_sessions: 12, denominator: 20 },
      { harness: "claude-code", qualifying_sessions: 8, denominator: 20 },
    ],
  },
};

test("the persona card fits four marquee lines and omits the removed credit", () => {
  assert.deepEqual(validateWrappedPersonaFit(persona), {
    fits: true,
    nameLines: ["The", "Graveyard", "Double", "Agent."],
    taglineLines: ["Sleep is a suggestion.", "Loyal to no harness."],
    reasons: [],
  });

  const plan = planWrappedCard({ cardId: "07", format: "portrait", data: persona });
  assert.equal(plan.status, "ready");
  assert.deepEqual([plan.width, plan.height], [1080, 1920]);
  assert.deepEqual(plan.renderedText, [
    "Your persona",
    "The Graveyard Double Agent.",
    "Sleep is a suggestion.",
    "Loyal to no harness.",
  ]);
  assert.equal(plan.renderedText.some((line) => line.includes("Written by")), false);
});

test("the persona validator rejects copy that cannot fit the approved marquee", () => {
  const result = validateWrappedPersonaFit({
    personaName: "The Impossiblylongword Builder Person",
    personaTagline: "This line is longer than thirty four characters and cannot fit.",
  });
  assert.equal(result.fits, false);
  assert.deepEqual(result.reasons, [
    "persona_name_word_too_long",
    "persona_tagline_line_too_long",
  ]);
});

test("the persona validator rejects dashes colons and emoji before drawing", () => {
  const result = validateWrappedPersonaFit({
    personaName: "The Night-Shift Agent.",
    personaTagline: "Ships fast: always. 🚀",
  });
  assert.deepEqual(result.reasons, ["persona_name_invalid_characters", "persona_tagline_invalid_characters"]);
});

test("every contract persona combination fits the approved marquee and two-line tagline", () => {
  for (const [shiftId, shift] of Object.entries(WRAPPED_WORK_STYLE_COPY.shifts)) {
    for (const [roleId, role] of Object.entries(WRAPPED_WORK_STYLE_COPY.roles)) {
      const fit = validateWrappedPersonaFit({
        personaName: `${wrappedWorkStyleName(shiftId, roleId)}.`,
        personaTagline: `${shift.tagline}\n${role.tagline}`,
      });
      assert.equal(fit.fits, true, `${shiftId} ${roleId}: ${fit.reasons.join(", ")}`);
      assert.equal(fit.nameLines.length <= 4, true);
      assert.equal(fit.taglineLines.length, 2);
    }
  }
});

test("all direct story card inputs plan fixed portrait output without turning null into zero", () => {
  const ready = [
    planWrappedCard({ cardId: "01", format: "portrait", data: { year: 2026 } }),
    planWrappedCard({ cardId: "02", format: "portrait", data: { year: 2026, prompts: 18406, weekendActivity: true } }),
    planWrappedCard({ cardId: "05", format: "portrait", data: { peakHour: 23, hourlyHeatmap: Array.from({ length: 24 }, (_, hour) => hour + 1) } }),
    planWrappedCard({ cardId: "07", format: "portrait", data: persona }),
    planWrappedCard({ cardId: "09", format: "portrait", data: { year: 2026, activeDays: ["2026-01-01", "2026-12-17"] } }),
  ];
  assert.deepEqual(ready.map((plan) => plan.status), ["ready", "ready", "ready", "ready", "ready"]);
  assert.deepEqual(ready.map((plan) => [plan.width, plan.height]), Array(5).fill([1080, 1920]));

  const missingWeekend = planWrappedCard({ cardId: "02", format: "portrait", data: { year: 2026, prompts: 18406, weekendActivity: null } });
  assert.deepEqual(missingWeekend, {
    status: "skipped",
    cardId: "02",
    format: "portrait",
    reason: "missing_fields",
    details: ["timeline.dailyActivity"],
  });
});

test("the prompts card reports a sub-daily yearly average without rounding it up", () => {
  const plan = planWrappedCard({ cardId: "02", format: "portrait", data: { year: 2026, prompts: 2, weekendActivity: false } });
  assert.equal(plan.status, "ready");
  assert.deepEqual(plan.renderedText, ["Prompts sent", "Less than one a day."]);
});

test("the summary adapter names data that the current private contract does not expose", () => {
  const summary = deriveWrappedSummary({
    surface: "local",
    year: 2026,
    timezone: "UTC",
    cutoff: "2026-12-17T00:00:00.000Z",
    session_unit: "sessions",
    qualifying_sessions: 20,
    requests: 80,
    tokens: null,
    days: [
      { day: "2026-01-03", requests: 16 },
      { day: "2026-01-04", requests: 16 },
      { day: "2026-01-05", requests: 16 },
      { day: "2026-01-06", requests: 16 },
      { day: "2026-01-07", requests: 16 },
    ],
    months: [],
    harnesses: [
      { harness: "codex", qualifying_sessions: 10 },
      { harness: "claude-code", qualifying_sessions: 10 },
    ],
    sources: [],
    requests_by_local_hour: Array.from({ length: 24 }, (_, hour) => hour === 23 ? 80 : 0),
    requests_by_local_weekday: [40, 40, 0, 0, 0, 0, 0],
    untimed_requests: 0,
    total_prompts: 20,
    session_prompt_buckets: null,
    session_active_minute_buckets: null,
  });
  const cards = adaptWrappedSummaryToStoryCards(summary);
  assert.equal(cards["01"].status, "ready");
  assert.deepEqual(cards["02"], {
    status: "ready",
    cardId: "02",
    options: { cardId: "02", format: "portrait", data: { year: 2026, prompts: 20, weekendActivity: true } },
  });
  assert.deepEqual(cards["05"], { status: "skipped", cardId: "05", reason: "missing_fields", fields: ["metrics.requests_by_local_hour"] });
  assert.deepEqual(cards["07"], {
    status: "ready",
    cardId: "07",
    options: {
      cardId: "07",
      format: "portrait",
      data: {
        personaName: "The Midnight Double Agent.",
        personaTagline: "Sleep is unconfirmed intel.\nEvery harness thinks it's the one.",
      },
    },
  });
  assert.deepEqual(cards["09"], { status: "skipped", cardId: "09", reason: "missing_fields", fields: ["timeline.dailyActivity"] });
});

test("the summary adapter skips prompts when the prompt aggregate is unknown", () => {
  const summary = deriveWrappedSummary({
    surface: "local",
    year: 2026,
    timezone: "UTC",
    cutoff: "2026-12-17T00:00:00.000Z",
    session_unit: "sessions",
    qualifying_sessions: 20,
    requests: 80,
    tokens: null,
    days: [{ day: "2026-01-03", requests: 80 }],
    months: [],
    harnesses: [{ harness: "codex", qualifying_sessions: 20 }],
    sources: [],
    requests_by_local_hour: Array.from({ length: 24 }, (_, hour) => hour === 23 ? 80 : 0),
    requests_by_local_weekday: [80, 0, 0, 0, 0, 0, 0],
    untimed_requests: 0,
    total_prompts: null,
    session_prompt_buckets: null,
    session_active_minute_buckets: null,
  });

  assert.deepEqual(adaptWrappedSummaryToStoryCards(summary)["02"], {
    status: "skipped",
    cardId: "02",
    reason: "missing_fields",
    fields: ["work_style.role.basis.total_prompts"],
  });
});

test("low-data cards skip instead of drawing a false zero or losing the orange cell", () => {
  assert.equal(planWrappedCard({ cardId: "02", format: "portrait", data: { year: 2026, prompts: 0, weekendActivity: false } }).reason, "no_activity");
  assert.equal(planWrappedCard({ cardId: "05", format: "portrait", data: { peakHour: 0, hourlyHeatmap: Array(24).fill(0) } }).reason, "no_activity");
  assert.equal(planWrappedCard({ cardId: "09", format: "portrait", data: { year: 2026, activeDays: [] } }).reason, "no_activity");
});

test("share plans use only the public payload and support both variants and formats", () => {
  const typePlan = planWrappedCard({ cardId: "share", format: "portrait", data: sharePayload });
  const statsPlan = planWrappedCard({ cardId: "share", format: "square", data: { ...sharePayload, variant: "stats_led" } });
  assert.equal(typePlan.status, "ready");
  assert.equal(statsPlan.status, "ready");
  assert.deepEqual([typePlan.width, typePlan.height], [1080, 1920]);
  assert.deepEqual([statsPlan.width, statsPlan.height], [1080, 1080]);
  for (const plan of [typePlan, statsPlan]) {
    assert.equal(plan.renderedText.includes("The Midnight Double Agent."), true);
    assert.equal(plan.renderedText.includes("62% of timed requests landed after dark."), true);
    assert.equal(plan.renderedText.includes("17 active days"), true);
    assert.equal(plan.renderedText.includes("20 sessions"), true);
    assert.equal(plan.renderedText.includes("Codex 60%"), true);
    assert.equal(plan.renderedText.includes("Claude Code 40%"), true);
    assert.equal(plan.renderedText.some((line) => line.includes("claude-code")), false);
    assert.equal(plan.renderedText.includes("agentrun.ai"), true);
    for (const unsafe of ["username-secret", "cost-secret", "project-secret", "/private/path", "timestamp-secret"]) {
      assert.equal(plan.renderedText.join(" ").includes(unsafe), false);
    }
  }

  const withUnsafeExtras = {
    ...sharePayload,
    username: "username-secret",
    cost: "cost-secret",
    project: "project-secret",
    path: "/private/path",
    timestamp: "timestamp-secret",
  };
  const extraPlan = planWrappedCard({ cardId: "share", format: "portrait", data: withUnsafeExtras });
  assert.equal(extraPlan.status, "ready");
  assert.equal(extraPlan.renderedText.join(" ").includes("secret"), false);
});

test("share plans shorten long harness names before the two-column layout", () => {
  const longHarnessPayload = {
    ...sharePayload,
    stats: {
      ...sharePayload.stats,
      harness_mix: [
        { harness: "my-company-custom-coding-assistant", qualifying_sessions: 8, denominator: 20 },
      ],
    },
  };
  const portrait = planWrappedCard({ cardId: "share", format: "portrait", data: longHarnessPayload });
  const square = planWrappedCard({ cardId: "share", format: "square", data: longHarnessPayload });

  assert.equal(portrait.status, "ready");
  assert.equal(square.status, "ready");
  assert.equal(portrait.renderedText.includes("My Company Cus… 40%"), true);
  assert.equal(square.renderedText.includes("My Company Custom Co… 40%"), true);
  assert.equal(portrait.renderedText.some((line) => line.includes("Coding Assistant")), false);
  assert.equal(square.renderedText.some((line) => line.includes("Coding Assistant")), false);
});
