import assert from "node:assert/strict";
import test from "node:test";
import {
  adaptWrappedSummaryToStoryCards,
  planWrappedCard,
  validateWrappedPersonaFit,
} from "../dist/wall/index.js";
import { deriveWrappedSummary } from "../dist/index.js";

const persona = {
  personaName: "The Graveyard Double Agent.",
  personaTagline: "Sleep is a suggestion.\nLoyal to no harness.",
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
      { day: "2026-01-03", requests: 40 },
      { day: "2026-01-05", requests: 40 },
    ],
    months: [],
    harnesses: [{ harness: "codex", qualifying_sessions: 20 }],
    sources: [],
  });
  const cards = adaptWrappedSummaryToStoryCards(summary);
  assert.equal(cards["01"].status, "ready");
  assert.deepEqual(cards["02"], { status: "skipped", cardId: "02", reason: "missing_fields", fields: ["timeline.dailyActivity"] });
  assert.deepEqual(cards["05"], { status: "skipped", cardId: "05", reason: "missing_fields", fields: ["timeline.peakHour", "timeline.hourlyHeatmap"] });
  assert.deepEqual(cards["07"], { status: "skipped", cardId: "07", reason: "missing_fields", fields: ["work_style.shift.id", "work_style.role.id", "work_style.copy"] });
  assert.deepEqual(cards["09"], { status: "skipped", cardId: "09", reason: "missing_fields", fields: ["timeline.dailyActivity"] });
});

test("low-data cards skip instead of drawing a false zero or losing the orange cell", () => {
  assert.equal(planWrappedCard({ cardId: "02", format: "portrait", data: { year: 2026, prompts: 0, weekendActivity: false } }).reason, "no_activity");
  assert.equal(planWrappedCard({ cardId: "05", format: "portrait", data: { peakHour: 0, hourlyHeatmap: Array(24).fill(0) } }).reason, "no_activity");
  assert.equal(planWrappedCard({ cardId: "09", format: "portrait", data: { year: 2026, activeDays: [] } }).reason, "no_activity");
});
