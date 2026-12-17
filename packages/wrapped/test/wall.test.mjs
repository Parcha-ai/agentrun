import assert from "node:assert/strict";
import test from "node:test";
import {
  planWrappedCard,
  validateWrappedPersonaFit,
} from "../dist/wall/index.js";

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
