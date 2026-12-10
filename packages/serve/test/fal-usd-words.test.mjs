// What a fal job's `usd` is (GRE-5919): fal's price for the call. Whoever runs the model gateway bills the run for it and
// can bill more (a hosted server adds its margin), so the tool's description says so, on both routes. Words only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { falDescription } from "../dist/fal-gateway.js";

test("the tool's description says usd is fal's price for the call and the run's bill can be higher, on both routes", () => {
  for (const route of ["gateway", "direct"]) {
    assert.match(falDescription(["fal-ai/flux/schnell"], route), /\(usd: fal's price for this call; the run's bill for it can be higher\. result: fal's answer\)/, route);
  }
});
