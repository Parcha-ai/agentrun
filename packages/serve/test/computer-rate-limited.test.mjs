// A computer provider's rate limit past the waits its calls had (ComputerError.rateLimited): kept through the claim's
// errors, turned into the server's own words at a create, and served as computer_unavailable with reason rate_limited,
// retryable, apart from capacity and from a refused start.
import assert from "node:assert/strict";
import test from "node:test";
import { capacityEnd, createRefusal, isRateLimited, RATE_LIMITED_REASON, RateLimited, rateLimitedEnd, rateLimitedEndMessage, startRefusedEnd, startRefusedEndMessage } from "../dist/computer-capacity.js";
import { errorOfRow } from "../dist/run-failure.js";
import { isOwnWords, providerError, reworded } from "../dist/workspace/provider-error-words.js";

const RATE = { code: "limit", vendor: "groundbox", message: "GET /v1/sandboxes/sbx_1 answered 429 rate_limited: Too many requests; still refused after 3 tries and 26 s of waits for its rate limit", status: 429, rateLimited: true };

test("the rate limit survives the claim's errors: providerError and reworded keep it, and nothing else gains it", () => {
  const thrown = providerError(RATE);
  assert.equal(isRateLimited(thrown), true);
  assert.equal(isRateLimited(reworded(thrown, "the launch failed; its computer was deleted", true)), true);
  assert.equal(isRateLimited(providerError({ code: "limit", message: "out of credit", status: 402 })), false);
  assert.equal(isRateLimited(reworded(new Error("x"), "y")), false);
});

test("a create refused for the rate limit is RateLimited in serve's words, its vendor's on the log; a limit without it stays capacity", () => {
  const logged = [];
  const refused = createRefusal(RATE, "run-1", "groundbox", (line) => logged.push(line));
  assert.ok(refused instanceof RateLimited);
  assert.equal(isOwnWords(refused), true);
  assert.doesNotMatch(refused.message, /429|Too many/);
  assert.deepEqual(logged, [`run run-1: groundbox refused its computer's create for its rate limit: ${RATE.message}`]);
  assert.equal(createRefusal({ code: "limit", message: "This team can run 5 sandboxes at once", status: 429 }, "run-1", "groundbox", () => {}).name, "CapacityRefused");
});

test("a run that ended rateLimitedEnd is served computer_unavailable, retryable, reason rate_limited; capacity and start_refused keep theirs", () => {
  const end = rateLimitedEnd("Groundbox", "desktop");
  assert.equal(end, "computer_unavailable: Groundbox could not start a desktop computer: the computer provider kept rate-limiting this server's calls; try again shortly.");
  assert.deepEqual(errorOfRow(end), { code: "computer_unavailable", message: end.slice("computer_unavailable: ".length), retryable: true, details: { reason: RATE_LIMITED_REASON, provider: "groundbox", status: 429 } });
  // A provider that is not built in is named by its label in the words alone.
  assert.deepEqual(errorOfRow(rateLimitedEnd("Acme Boxes", "sandbox")).details, { reason: RATE_LIMITED_REASON, status: 429 });
  assert.equal(RATE_LIMITED_REASON, "rate_limited");
  assert.equal(rateLimitedEndMessage(capacityEnd("Groundbox", "desktop")), undefined);
  assert.equal(rateLimitedEndMessage(startRefusedEnd("Groundbox", "desktop", "Groundbox refused its key.")), undefined);
  assert.deepEqual(errorOfRow(capacityEnd("Groundbox", "desktop")).details, { reason: "capacity" });
  assert.deepEqual(errorOfRow(startRefusedEnd("Groundbox", "desktop", "Groundbox refused its key.")).details, { reason: "start_refused" });
  // The start-refused reader would take the words too, so errorOfRow reads rate_limited first.
  assert.notEqual(startRefusedEndMessage(end), undefined);
});
