// A provider that answered a computer's start with its own server's error (a 500) is said to have answered with an error
// on its side, never that it couldn't be reached: the person is told what happened. It is still class down, so the launch
// tries it again and the run's end is still computer_unavailable with reason unreached, retryable. Whether it answered is
// read from the HTTP status the failure carries (the computer package's ComputerError.status, set where its REST client
// and Orgo's channel build an HTTP failure and kept through a real provider's create), never from its words. A provider not reached (no answer in its bound, a
// socket not opened, a gateway's 502, 503 or 504, Cloudflare's 521 to 527 or 530, a proxy's 598 or 599, or a failure with
// no status) keeps "couldn't be reached". Only the words change: what is tried again, and every class, is as on main.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { providerError, providerErrorWords, reworded } from "../dist/workspace/provider-error-words.js";
import { CAPACITY_WORDS, capacityEnd, createRefusal, startRefusedEnd } from "../dist/computer-capacity.js";
import { launchUnreached } from "../dist/workspace/computer-for-claim.js";
import { unreachedEnd, unreachedEndMessage } from "../dist/computer-capacity.js";
import { DaytonaProvider } from "@parcha/agentrun-computer/daytona";

const AT = { provider: "Orgo", kind: "desktop" };
const ANSWERED = "Orgo answered with an error on its side. Try again, or pick another place in Settings.";
const UNREACHED = "Orgo couldn't be reached. Try again, or pick another place in Settings.";

// The shapes the computer package's HTTP failures have: the shared REST client's words (hosted/rest.ts) and Orgo's
// channel's, each with the status the vendor answered with.
const REST_500 = { code: "vendor", vendor: "daytona", message: "POST /sandbox: 500 {\"statusCode\":500,\"message\":\"Internal server error\"}", status: 500 };
const UPLOAD_500 = { code: "vendor", vendor: "orgo", message: "Orgo's POST /files/upload answered 500: Upload failed", status: 500 };

test("a provider whose server answered a 500 is said to have answered with an error on its side, and is still tried again", () => {
  for (const error of [REST_500, UPLOAD_500]) {
    assert.deepEqual(providerErrorWords(error, AT), { class: "down", words: ANSWERED }, error.message);
    assert.equal(launchUnreached(error), true, `a 500 is still tried again: ${error.message}`);
  }
});

test("the status survives the claim's errors: providerError, createRefusal and reworded keep it", () => {
  const thrown = providerError(REST_500);
  assert.equal(thrown.status, 500);
  assert.equal(providerErrorWords(thrown, AT).words, ANSWERED);
  assert.equal(providerErrorWords(createRefusal(REST_500, "run-1", "daytona", () => {}), AT).words, ANSWERED);
  assert.equal(providerErrorWords(reworded(thrown, "the start failed; its computer was deleted", true), AT).words, ANSWERED);
});

test("through a real provider's create: Daytona answering its create 500 is said as answered, one never answered carries no status", async () => {
  const daytona = (answer) =>
    new DaytonaProvider({
      apiKey: "fake-test-key",
      apiUrl: "https://api.daytona.test/api",
      daemonPath: process.execPath,
      fetch: async (url, init = {}) => {
        const at = new URL(url);
        if (init.method === "GET" && at.pathname === "/api/sandbox") return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { "content-type": "application/json" } });
        if (init.method === "POST" && at.pathname === "/api/sandbox") return answer();
        return new Response(null, { status: 204 });
      },
      timeouts: { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, mountMs: 2_000, retryMs: 1 },
    });
  const spec = { image: "agentrun-debian", lifetimeMs: 600_000, network: "none" };
  const at = { provider: "Daytona", kind: "sandbox" };
  const answered = await daytona(() => new Response(JSON.stringify({ statusCode: 500, message: "internal error" }), { status: 500, headers: { "content-type": "application/json" } })).create(spec, { requestId: "r-500" });
  assert.equal(answered.ok, false);
  assert.deepEqual(providerErrorWords(providerError(answered.error), at), { class: "down", words: "Daytona answered with an error on its side. Try again, or pick another place in Settings." }, JSON.stringify(answered.error));
  const unanswered = await daytona(() => {
    throw new TypeError("fetch failed");
  }).create(spec, { requestId: "r-none" });
  assert.equal(unanswered.ok, false);
  // No answer, so no status: never said as answered. Its class is main's for a failed fetch (other), as every class is.
  assert.equal(unanswered.error.status, undefined, JSON.stringify(unanswered.error));
  assert.deepEqual(providerErrorWords(providerError(unanswered.error), at), { class: "other", words: "Daytona answered with an error. The server log has the details." });
});

test("an answered 5xx is read from the status the error carries, as the computer package's or an SDK's", () => {
  for (const error of [
    { code: "vendor", message: "upload failed", status: 500 },
    { code: "vendor", message: "insufficient storage", response: { status: 507 } },
    { code: "vendor", message: "not implemented", statusCode: 501 },
    // Cloudflare's 520: its origin answered, with something it could not read.
    { code: "vendor", message: "upstream", status: 520 },
  ]) {
    assert.equal(providerErrorWords(error, AT).words, ANSWERED, JSON.stringify(error));
    assert.equal(launchUnreached(error), true, `tried again: ${JSON.stringify(error)}`);
  }
});

// Review of #5502 at fc8923b33f: a status in the words is not the status the provider answered with. A gateway's 502
// whose body says its upstream "answered 500" was not answered by the provider; words alone, with no status, are not
// read at all.
test("words are never read for whether the provider answered: a gateway's 502 naming a 500, and a status with no field", () => {
  const gateway = { code: "vendor", message: "POST /sandbox: 502 upstream runner answered 500", status: 502 };
  assert.deepEqual(providerErrorWords(gateway, AT), { class: "down", words: UNREACHED });
  for (const message of ["Orgo's POST /files/upload answered 500: Upload failed", "POST /sandbox: 500 internal", "GET /sandboxes/x answered 503: upstream returned 500", "socket hang up after 500 ms"]) {
    assert.deepEqual(providerErrorWords({ code: "vendor", message }, AT), { class: "down", words: UNREACHED }, message);
  }
});

test("a provider not reached keeps 'couldn't be reached': a bound passed, a socket not opened, a gateway's 502, 503 or 504", () => {
  for (const error of [
    { code: "timeout", message: "Orgo's POST /files/upload did not answer within 120 s (500 ms poll)" },
    { code: "unreachable", message: "no route" },
    { code: "vendor", message: "POST /sandboxes: connect ECONNREFUSED" },
    { code: "vendor", message: "POST /sandboxes: 502 internal: upstream error", status: 502 },
    { code: "vendor", message: "GET /sandboxes/x: 503", status: 503 },
    { code: "vendor", message: "upstream", status: 504 },
  ]) {
    assert.deepEqual(providerErrorWords(error, AT), { class: "down", words: UNREACHED }, JSON.stringify(error));
  }
});

// Review of #5502: Cloudflare's 521 to 527 and 530, and the 598 and 599 network timeouts, mean the provider's own server
// was not reached, whatever status the proxy in front of it gave.
test("Cloudflare's 521 to 527 and 530, and a proxy's 598 or 599, are said as not reached", () => {
  for (const status of [521, 522, 523, 524, 525, 526, 527, 530, 598, 599]) {
    const error = { code: "vendor", message: "upstream", status };
    assert.deepEqual(providerErrorWords(error, AT), { class: "down", words: UNREACHED }, String(status));
  }
});

// Review of #5502: every class is as on main, so what is tried again is too: a text-only 501 or 507 stays class other, and
// a bare ENETUNREACH (not in main's words) stays other.
test("the classes are main's: a text-only 501 or 507, and a bare ENETUNREACH, are class other and never tried again", () => {
  for (const message of ["POST /sandboxes answered 501: Not implemented", "Orgo's POST /files/upload answered 507: Upload failed", "connect ENETUNREACH"]) {
    const error = { code: "vendor", message };
    assert.equal(providerErrorWords(error, AT).class, "other", message);
    assert.equal(launchUnreached(error), false, `not tried again: ${message}`);
  }
});

test("a run's end for an answered 5xx reads back as the unreached end, so it is served computer_unavailable, retryable", () => {
  const end = unreachedEnd("Orgo", "desktop", ANSWERED);
  assert.equal(end, `computer_unavailable: Orgo could not start a desktop computer: ${ANSWERED}`);
  assert.equal(unreachedEndMessage(end), `Orgo could not start a desktop computer: ${ANSWERED}`);
  assert.equal(unreachedEndMessage(unreachedEnd("Orgo", "desktop", UNREACHED)), `Orgo could not start a desktop computer: ${UNREACHED}`);
});

// A run whose computer can't be had is stopped in its end's words, as its model turn's error. pi tries such a turn again
// when the error reads as a provider's passing failure (its retryable patterns: "server error", "internal error",
// "temporarily", a bare 500 or 503, ...), so a start's end in such words would leave the stopped run waiting on pi's
// retries instead of failing. A first draft of the answered sentence said "a server error" and did exactly that.
test("no sentence a computer's failed start ends a run in reads as retryable to pi", () => {
  const errors = [
    UPLOAD_500,
    REST_500,
    { code: "vendor", message: "upload failed", status: 503 },
    { code: "timeout", message: "no answer" },
    { code: "denied", message: "key refused" },
    { code: "limit", message: "out of credit" },
    { code: "gone", message: "machine gone" },
    { code: "no_daemon", message: "no build" },
    { code: "daemon_mismatch", message: "other release" },
    { code: "not_ready", message: "the folder's helper did not answer" },
    { code: "vendor", message: "something else" },
  ];
  const ends = [capacityEnd("Orgo", "desktop"), ...errors.map((error) => {
    const said = providerErrorWords(error, AT);
    return said.class === "down" ? unreachedEnd("Orgo", "desktop", said.words) : startRefusedEnd("Orgo", "desktop", said.words);
  })];
  assert.ok(ends.some((end) => end.endsWith(ANSWERED)) && ends.some((end) => end.endsWith(UNREACHED)) && ends.some((end) => end.includes(CAPACITY_WORDS)), "the answered, unreached and capacity ends are all checked");
  for (const end of ends) {
    assert.equal(isRetryableAssistantError({ role: "assistant", stopReason: "error", errorMessage: end, content: [] }), false, end);
  }
});
