// What a fal answer's `usd` is, in the words a model reads: the price this server booked the job at, never the run's bill,
// which a hosted server can add a margin to. On the gateway that is the gateway's stated charge, else the price the job was
// held at (the operator's price for the model, or fal's list price for its input); on fal's own key, fal's list price.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FAL_MARGIN_WORDS, falDescription, falUsdWords } from "../dist/fal-gateway.js";
import { TOOLS } from "../dist/tools.js";

test("the fal tool's description says what usd is on its route, and that the run's bill for the job can be higher", () => {
  const gateway = falDescription(["fal-ai/flux/schnell"], "gateway");
  assert.ok(gateway.includes(`(${falUsdWords("gateway")}; result: fal's answer)`), gateway);
  // Catches: the operator's price (AGENT_FAL_PRICES) called fal's own.
  assert.match(falUsdWords("gateway"), /else the price the job was held at \(the operator's price for the model where one is named below, else fal's list price for its input\)/);
  // Catches: an unpriced job's missing usd (no price worked out, no charge stated) explained as the price it was held at.
  assert.match(falUsdWords("gateway"), /omitted for a job whose price could not be worked out when the gateway states no charge for it; /);
  const direct = falDescription(["fal-ai/flux/schnell"], "direct");
  assert.ok(direct.includes(`(${falUsdWords("direct")}; result: fal's answer)`), direct);
  assert.match(falUsdWords("direct"), /^usd: fal's list price for the job's input, omitted if unknown \(fal still bills the server's key\); /);
  for (const words of [falUsdWords("gateway"), falUsdWords("direct")]) assert.ok(words.endsWith(FAL_MARGIN_WORDS), words);
});

test("the fal tool's catalog lines say usd is the price this server booked, which the run's bill can exceed", () => {
  const fal = TOOLS.fal;
  for (const line of [fal.summary, fal.callerSummary]) assert.match(line, /usd: the price this server booked for the job, .*, omitted for a job whose price could not be worked out and whose charge the gateway did not state; the run's bill for it can be higher where a margin is added/);
});
