// A message's `said` while a runner of an earlier build is there. The runner that ends a run reads `said` (its learning
// keeps it in place of `content`), never the server. A host's deploy that rolls the server before its runners (runners in
// processes of their own) has, for the roll, runners that do not know the field: one of them that ends the run reads the
// message without it and keeps its whole `content` (the host's text around the person's words) as the owner's correction.
// So the server refuses a message with `said` while any live runner (Runners.live, refusing or not, whichever would end
// the run) does not know it (knowsSaid: a release of SAID_FLOOR, 0.1.0-beta.64, or later, or a canary of the server's
// own build), as it refuses `learn: false` (refuseLearnWhileEarlierRunner): 503 `unavailable`, retryable, with
// `retry_after_ms`, nothing written. Once every live runner knows it (rolled, or gone) the same message is taken. A
// message without `said` is not refused for it, and a stale row (a runner that died without its close) does not count.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RUNNER_STALE_MS } from "../dist/store/store.js";
import { made, started } from "./learn-support.mjs";
import { storeOn, T0 } from "./store-helpers.mjs";
import { agent, serve } from "./support.mjs";

const OLD = { runner: "runner-old", incarnation: "i-old", refused: null, slots: 4 };
const NEW = { runner: "runner-new", incarnation: "i-new", refused: null, slots: 4 };
const SAID = "Always answer in metric units.";
const CONTENT = `You are continuing a session for the person below.\n\n**Follow-up**: ${SAID}\n\nReply in English.`;

/** The refusal: 503 unavailable, retryable, retry_after_ms, its words naming the earlier build and `said`. */
function refused(sent) {
  const words = JSON.stringify(sent.body).slice(0, 600);
  assert.equal(sent.status, 503, words);
  assert.equal(sent.body.error?.code, "unavailable", words);
  assert.equal(sent.body.error?.retryable, true, words);
  assert.ok(Number.isInteger(sent.body.error?.retry_after_ms) && sent.body.error.retry_after_ms > 0, `retry_after_ms: ${words}`);
  assert.match(sent.body.error.message, /earlier build/, words);
  assert.match(sent.body.error.message, /said/, words);
  assert.match(sent.body.error.message, /0\.1\.0-beta\.64 or later/, words);
  return sent.body.error.message;
}

test("said while a live runner does not know it (a release below 0.1.0-beta.64, another pre-release tag, build metadata, a canary of another build, no build): 503 unavailable, retryable, nothing written; with every live runner at the floor or later, or the earlier one gone, the same message is taken; a message without said is taken meanwhile", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t, { runner: false });
  await made(api, agent("said-skew"));
  const runId = await started(api, "said-skew");
  const commands = async () => (await store.commands(runId, 0)).length;
  for (const version of ["0.1.0-beta.63", "0.0.9", "0.1.0-rc.1", "0.1.0-beta.64+local", "0.1.0-canary.1.gdeadbee", null, "dev"]) {
    await store.runners.put({ ...OLD, version });
    const before = await commands();
    const message = refused(await api("POST", `/runs/${runId}/messages`, { content: CONTENT, said: SAID }));
    assert.match(message, new RegExp(`runner-old at ${version === null ? "no version" : version.replace(/[.+]/g, "\\$&")}`), message);
    assert.equal(await commands(), before, `nothing written while a runner of ${version ?? "no version"} is there`);
  }
  // A refusing runner of an earlier build counts too: it claims again once its words clear.
  await store.runners.put({ ...OLD, version: "0.1.0-beta.63", refused: "this runner claims nothing for now." });
  await store.runners.put({ ...NEW, version: "0.1.0-beta.71" });
  const before = await commands();
  refused(await api("POST", `/runs/${runId}/messages`, { content: CONTENT, said: SAID }));
  assert.equal(await commands(), before, "nothing written while a refusing runner of an earlier build is there");
  // Beside a runner that knows it: every live runner counts, and the words name the earlier one alone.
  await store.runners.put({ ...OLD, version: "0.1.0-beta.63" });
  const both = refused(await api("POST", `/runs/${runId}/messages`, { content: CONTENT, said: SAID }));
  assert.match(both, /\(runner-old at 0\.1\.0-beta\.63\)/, both);
  assert.doesNotMatch(both, /runner-new/, both);
  assert.equal(await commands(), before, "nothing written while one of two runners is of an earlier build");
  // A message without said is not under it.
  const plain = await api("POST", `/runs/${runId}/messages`, { content: "Go on." });
  assert.equal(plain.status, 202, JSON.stringify(plain.body).slice(0, 400));
  // The earlier runner rolled to the floor, the first release that knows said: taken.
  await store.runners.put({ ...OLD, incarnation: "i-floor", version: "0.1.0-beta.64" });
  const floor = await api("POST", `/runs/${runId}/messages`, { content: CONTENT, said: SAID });
  assert.equal(floor.status, 202, JSON.stringify(floor.body).slice(0, 400));
  // Back to an earlier build, then gone (its close removed its row): taken.
  await store.runners.put({ ...OLD, incarnation: "i-back", version: "0.1.0-beta.63" });
  refused(await api("POST", `/runs/${runId}/messages`, { content: CONTENT, said: SAID }));
  await store.runners.remove(OLD.runner, "i-back");
  const gone = await api("POST", `/runs/${runId}/messages`, { content: CONTENT, said: SAID });
  assert.equal(gone.status, 202, JSON.stringify(gone.body).slice(0, 400));
});

test("refuseSaidWhileEarlierRunner: every runner seen within RUNNER_STALE_MS on the store's clock counts, a stale row does not; a canary knows said only as the server's own build", async (t) => {
  const { refuseSaidWhileEarlierRunner } = await import("../dist/runner/presence.js");
  assert.equal(typeof refuseSaidWhileEarlierRunner, "function", "presence.js refuses said while an earlier runner is there");
  const clock = { now: T0 };
  const { store } = await storeOn(t, { clock });
  const server = "0.1.0-beta.83";
  const outcome = (build = server) => refuseSaidWhileEarlierRunner(store.runners, build).then(() => "taken", (error) => `${error.status} ${error.body("r").error.code}`);
  assert.equal(await outcome(), "taken", "no runner");
  await store.runners.put({ ...OLD, version: "0.1.0-beta.63" });
  assert.equal(await outcome(), "503 unavailable", "a live runner of 0.1.0-beta.63");
  clock.now = T0 + RUNNER_STALE_MS;
  await store.runners.put({ ...NEW, version: "0.1.0-beta.71" });
  assert.equal(await outcome(), "503 unavailable", "the earlier runner at RUNNER_STALE_MS still counts");
  clock.now = T0 + RUNNER_STALE_MS + 1;
  assert.equal((await store.runners.list()).length, 2, "its row is still in the store");
  assert.equal(await outcome(), "taken", "a stale row does not count");
  await store.runners.put({ ...NEW, version: "0.1.0-canary.7.gabc1234" });
  assert.equal(await outcome("0.1.0-canary.7.gabc1234"), "taken", "a canary of the server's own build");
  assert.equal(await outcome("0.1.0-canary.8.gdef5678"), "503 unavailable", "a canary of another build");
});
