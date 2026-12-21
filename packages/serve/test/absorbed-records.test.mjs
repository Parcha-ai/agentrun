// The agent loop's own checks of the run's spend (its over-cap end, its wrap-up's figures) read a session's records less
// what a provider the server absorbs charged, as the kernel cap leaves it out of its figures.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RUNNER_RECORDS, sessionSpendOf } from "@parcha/agentrun-kernel";
import { withoutAbsorbed } from "../dist/runner/adapter-loop.js";

const step = (turn, by, usd) => [{ kind: RUNNER_RECORDS.request, data: { turn, model: `paid:${by}`, paid: true, charged_by: by, heldUsd: usd } }, { kind: RUNNER_RECORDS.turn, data: { turn, usd, bookedUsd: usd } }];

test("a session's spend less its absorbed providers' charges", () => {
  const records = [...step(1, "jev", 0.6), ...step(2, "monid", 0.25), ...step(3, "parallel", 0.1)];
  assert.equal(sessionSpendOf(records).spentUsd, 0.95);
  const own = withoutAbsorbed(records, new Set(["jev", "parallel"]));
  assert.equal(sessionSpendOf(own).spentUsd, 0.25);
  assert.equal(withoutAbsorbed(records, new Set()), records, "none absorbed: the records as read");
});

test("a model request admitted against an absorbed provider stays out when a fallback deployment of another provider served it", () => {
  // Admitted against `absorbed` (held at $0, never put to the cap), answered by an openai deployment: the host pays for it
  // as it was admitted, so the run's own figures leave it out, as the kernel cap books it to the absorbed provider.
  const records = [
    { kind: RUNNER_RECORDS.request, data: { turn: 1, model: "m", charged_by: "absorbed", heldUsd: 0 } },
    { kind: RUNNER_RECORDS.turn, data: { turn: 1, usd: 3, servedHost: "api.openai.com" } },
    { kind: RUNNER_RECORDS.request, data: { turn: 2, model: "m", charged_by: "openai", heldUsd: 1 } },
    { kind: RUNNER_RECORDS.turn, data: { turn: 2, usd: 1, servedHost: "api.openai.com" } },
  ];
  assert.equal(sessionSpendOf(records).spentUsd, 4);
  assert.equal(sessionSpendOf(withoutAbsorbed(records, new Set(["absorbed"]))).spentUsd, 1);
});
