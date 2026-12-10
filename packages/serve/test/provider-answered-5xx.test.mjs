// A provider that answered a computer's start with its own server's error (a 500) is said to have answered with an error
// on its side, never that it couldn't be reached: the person is told what happened. It is still class down, so the launch tries
// it again and the run's end is still computer_unavailable with reason unreached, retryable. A provider not reached (no
// answer in its bound, a socket not opened, a gateway's 502, 503 or 504) keeps "couldn't be reached". The errors are the
// shapes the computer package's providers throw; the Orgo one is its upload's own words.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { providerErrorWords } from "../dist/workspace/provider-error-words.js";
import { CAPACITY_WORDS, capacityEnd, startRefusedEnd } from "../dist/computer-capacity.js";
import { launchUnreached } from "../dist/workspace/computer-for-claim.js";
import { unreachedEnd, unreachedEndMessage } from "../dist/computer-capacity.js";

const AT = { provider: "Orgo", kind: "desktop" };
const ANSWERED = "Orgo answered with an error on its side. Try again, or pick another place in Settings.";
const UNREACHED = "Orgo couldn't be reached. Try again, or pick another place in Settings.";

const UPLOAD_500 = { code: "vendor", vendor: "orgo", message: "Orgo's POST /files/upload answered 500: Upload failed" };

test("a provider whose server answered a 500 is said to have answered with an error on its side, and is still tried again", () => {
  assert.deepEqual(providerErrorWords(UPLOAD_500, AT), { class: "down", words: ANSWERED });
  assert.equal(launchUnreached(UPLOAD_500), true, "a 500 is still tried again");
});

test("an answered 5xx is read from the status the error carries, or its words where it carries none: 500, 501 and 505 up", () => {
  for (const error of [
    { code: "vendor", message: "upload failed", status: 500 },
    { code: "vendor", message: "upload failed", response: { status: 507 } },
    { code: "vendor", message: "not implemented", statusCode: 501 },
    { code: "vendor", message: "POST /sandboxes answered 500: internal" },
    // Text alone, as a provider words an HTTP answer it got: a 501 and a 5xx past 504 are class down too, as the same
    // status carried on the error is, so they are tried again and said in these words.
    { code: "vendor", message: "Orgo's POST /files/upload answered 501: Not implemented" },
    { code: "vendor", message: "Orgo's POST /files/upload answered 507: Upload failed" },
    { code: "vendor", message: "POST /sandboxes answered 520: unknown" },
  ]) {
    assert.equal(providerErrorWords(error, AT).words, ANSWERED, JSON.stringify(error));
    assert.equal(launchUnreached(error), true, `tried again: ${JSON.stringify(error)}`);
  }
});

test("a provider not reached keeps 'couldn't be reached': a bound passed, a socket not opened, a gateway's 502, 503 or 504", () => {
  for (const error of [
    { code: "timeout", message: "Orgo's POST /files/upload did not answer within 120 s (500 ms poll)" },
    { code: "unreachable", message: "no route" },
    { code: "vendor", message: "POST /sandboxes: connect ECONNREFUSED" },
    { code: "vendor", message: "POST /sandboxes answered 502 internal: upstream error" },
    { code: "vendor", message: "GET /sandboxes/x answered 503" },
    { code: "vendor", message: "upstream", status: 504 },
    { code: "vendor", message: "read ECONNRESET after answered 500" },
  ]) {
    const said = providerErrorWords(error, AT);
    assert.deepEqual(said, { class: "down", words: UNREACHED }, JSON.stringify(error));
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
    { code: "vendor", message: "upload failed", status: 503 },
    { code: "timeout", message: "no answer" },
    { code: "denied", message: "key refused" },
    { code: "limit", message: "out of credit" },
    { code: "gone", message: "machine gone" },
    { code: "no_daemon", message: "no build" },
    { code: "daemon_mismatch", message: "other release" },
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
