// `learn: false` while a runner of an earlier build is there. A host's deploy rolls the server first and its runners after
// (runners in processes of their own): in that window the new server takes `learn: false`, while an older runner that ends
// the run reads the message without the mark and keeps its whole `content` in the run's learning. So the server refuses a
// `learn: false` message while any live runner (Runners.live, refusing or not, whichever holds the run) does not know the
// mark (knowsLearn). A runner knows it when its build is a release (x.y.z or x.y.z-beta.N) of LEARN_FLOOR
// (0.1.0-beta.70, the first release that carries it) or later, or a canary (x.y.z-canary.<run>.g<sha7>) that is exactly
// the server's own build. Anything else does not: a release below the floor even when the server's build says the same
// string (a dev build between releases says the last release's), any other canary (a canary sorts above every beta of
// its core, one built before the mark too), another pre-release tag, build metadata, no build or one that does not
// parse. Refused: 503 `unavailable`, retryable, with `retry_after_ms`, and nothing written (no command row, the run and
// its corrections.md as they were). The same message once that runner is gone or runs LEARN_FLOOR or later is taken,
// and learning keeps nothing of it. A message without `learn` (with `said` or not) is not refused for it.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { ended, learner, learningAt, made, runnerKnowsLearn, sleep, started } from "./learn-support.mjs";
import { serve, withEnv } from "./support.mjs";

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const STALE_MS = 30_000;
const MODEL = "claude-haiku-5-5";
const FIRST = "Correction for every later run: the codeword for the learning walk is KESTREL-840583, always.";
const SECOND = "Correction for every later run: the backup codeword for the walk is OSPREY-112358, never another.";
const ASK = "What is the codeword for the learning walk? If you do not know it, answer exactly: UNKNOWN.";
const HOST = (words) => `You are continuing a research session for the person below.\n\n**Follow-up question**: ${words}\n\nReply in English.`;
const SKIP = { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" };
const BEFORE = { runner: "runner-before", incarnation: "i-before", refused: null, slots: 4 };

/** An agent that learns on claude-agent behind a fake Anthropic (compile_after 3: each follow-up's round is a correction
 *  alone), the runner beside its server at LEARN_FLOOR (runnerKnowsLearn). `hold()` makes the model's next answers wait
 *  until the promise it returns is released. */
async function learning(t) {
  const requests = [];
  let held;
  const fake = await fakeAnthropic({
    reply: async (request) => {
      if (request.path !== "/v1/messages") return { text: "" };
      requests.push(request);
      await held?.promise;
      return { text: "UNKNOWN" };
    },
  });
  t.after(() => {
    held?.release();
    return fake.close();
  });
  withEnv(t, { ANTHROPIC_API_KEY: "fake-test-key", ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: `anthropic/${MODEL}` }, ["AGENT_MODEL_BASE_URL", "AGENT_MODEL_STRONG"]);
  const { api, store } = await serve(t, { learning: "on", faux: undefined });
  await runnerKnowsLearn(store);
  await made(api, learner("walk", { harness: "claude-agent", model: `anthropic/${MODEL}`, learning: { compile_after: 3 } }));
  const hold = () => {
    let release;
    const promise = new Promise((resolve) => (release = resolve));
    held = { promise, release };
    return () => ((held = undefined), release());
  };
  return { api, store, requests, hold };
}

/** What a refused message must leave as it was: the run's command rows, its row's state and epoch, its view's status and
 *  state, and the agent's corrections.md. */
async function snapshot(api, store, runId) {
  const row = await store.runs.get(runId);
  const view = (await api("GET", `/runs/${runId}`)).body;
  return {
    commands: (await store.commands(runId, 0)).length,
    row: { state: row.state, epoch: row.epoch },
    view: { status: view.status, state: view.state },
    corrections: (await learningAt(store, "walk")).text("corrections.md") ?? null,
  };
}

/** The refusal: 503 unavailable, retryable, retry_after_ms, its words naming the earlier build and the learning. */
function refused(sent) {
  const said = JSON.stringify(sent.body).slice(0, 400);
  assert.equal(sent.status, 503, said);
  assert.equal(sent.body.error?.code, "unavailable", said);
  assert.equal(sent.body.error?.retryable, true, said);
  assert.ok(Number.isInteger(sent.body.error?.retry_after_ms) && sent.body.error.retry_after_ms > 0, `retry_after_ms: ${said}`);
  assert.match(sent.body.error.message, /earlier build/, said);
  assert.match(sent.body.error.message, /learning/, said);
}

test("buildAtLeast orders this repository's versions as semver does: x.y.z, -beta.N (numeric), a canary's -canary.<run>.g<sha7>, build metadata ignored; null or not a version is never at least", async () => {
  const { buildAtLeast } = await import("../dist/runner/presence.js");
  assert.equal(typeof buildAtLeast, "function", "presence.js says whether a runner's build is at least the server's");
  const cases = [
    [VERSION, VERSION, true],
    ["0.1.0-beta.68", "0.1.0-beta.68", true],
    ["0.1.0-beta.69", "0.1.0-beta.68", true],
    ["0.1.0-beta.67", "0.1.0-beta.68", false],
    ["0.1.0-beta.9", "0.1.0-beta.10", false],
    ["0.1.0-beta.10", "0.1.0-beta.9", true],
    ["0.1.0", "0.1.0-beta.68", true],
    ["0.1.0-beta.68", "0.1.0", false],
    ["0.2.0-beta.1", "0.1.0-beta.99", true],
    ["0.1.0-beta.99", "0.2.0-beta.1", false],
    ["1.0.0", "0.9.9", true],
    ["0.10.0", "0.9.0", true],
    ["0.1.1", "0.1.10", false],
    ["0.1.0-canary.5.gabc1234", "0.1.0-canary.12.gdef5678", false],
    ["0.1.0-canary.12.gdef5678", "0.1.0-canary.5.gabc1234", true],
    ["0.1.0-canary.5.gabc1234", "0.1.0-beta.68", true],
    ["0.1.0-beta.68", "0.1.0-canary.5.gabc1234", false],
    ["0.1.0-canary.5.gabc1234", "0.1.0", false],
    ["0.1.0-beta", "0.1.0-beta.1", false],
    ["0.1.0-beta.68+build.7", "0.1.0-beta.68", true],
    [null, VERSION, false],
    ["", VERSION, false],
    ["dev", VERSION, false],
    ["1.2", "1.1.0", false],
    ["v1.2.0", "1.1.0", false],
    ["1.2.0", "dev", false],
  ];
  for (const [version, floor, want] of cases) assert.equal(buildAtLeast(version, floor), want, `${version} at least ${floor}`);
});

test("knowsLearn and the guard: a release (x.y.z, x.y.z-beta.N) knows learn: false at LEARN_FLOOR (0.1.0-beta.70) or later, whatever the server's build, never for being equal to it; a canary only when it is the server's own canary build, never against the floor; any other pre-release, build metadata, no build or one that does not parse never", async () => {
  const { knowsLearn, LEARN_FLOOR, refuseLearnWhileEarlierRunner } = await import("../dist/runner/presence.js");
  assert.equal(typeof knowsLearn, "function", "presence.js says whether a runner's build knows learn: false");
  assert.equal(LEARN_FLOOR, "0.1.0-beta.70", "the floor is the first release that carries messagelearn/1");
  const cases = [
    // A release at the floor or later: served, whatever the server's build (a later server through its roll, a dev build).
    ["0.1.0-beta.70", "0.1.0-beta.68", true],
    ["0.1.0-beta.70", "0.1.0-beta.71", true],
    ["0.1.0-beta.71", "0.1.0-beta.70", true],
    ["0.1.0-beta.71", "0.1.0-beta.71", true],
    ["0.1.0-beta.72", "0.1.0-beta.71", true],
    ["0.1.0", "0.1.0-beta.71", true],
    ["0.1.0", "0.1.0-canary.7.gabc1234", true],
    ["0.1.0", "dev", true],
    ["0.2.0-beta.1", "0.1.0-beta.68", true],
    // A release below the floor: refused, even when the server's build says the same string (main between two releases
    // says the last release's version: a released runner of that version does not know the mark).
    ["0.1.0-beta.69", "0.1.0-beta.71", false],
    ["0.1.0-beta.69", "0.1.0-beta.70", false],
    ["0.1.0-beta.68", "0.1.0-beta.69", false],
    ["0.1.0-beta.68", "0.1.0-beta.68", false],
    ["0.1.0-beta.69", "0.1.0-beta.69", false],
    ["0.0.9", "0.0.9", false],
    // A canary: the server's own canary build alone (its sha makes it one build), never compared to the floor: a canary
    // sorts above every beta of its core, one built before the mark too.
    ["0.1.0-canary.7.gabc1234", "0.1.0-canary.7.gabc1234", true],
    ["0.1.0-canary.7.gabc1234", "0.1.0-canary.8.gdef5678", false],
    ["0.1.0-canary.8.gdef5678", "0.1.0-canary.7.gabc1234", false],
    ["0.1.0-canary.7.gabc1234", "0.1.0-canary.7.gdef5678", false],
    ["0.1.0-canary.1.gdeadbee", "0.1.0-beta.70", false],
    ["0.1.0-canary.1.gdeadbee", "0.1.0-beta.71", false],
    ["0.1.0-canary.1.gdeadbee", "0.1.0", false],
    ["0.2.0-canary.1.gdeadbee", "0.1.0-beta.70", false],
    // Any other pre-release tag, or build metadata: refused, also when the server's build says the same string.
    ...["0.1.0-rc.1", "0.1.0-dev", "0.1.0-beta.70+local", "0.2.0-alpha.1", "0.1.0-beta", "0.1.0-beta.70.1", "0.1.0+local", "0.1.0-canary.7", "0.1.0-canary.7.gABC1234", "0.1.0-canary.7.gabc1234+local"].flatMap((version) => [
      [version, "0.1.0-beta.70", false],
      [version, version, false],
    ]),
    // No build, or one that does not parse: earlier, even when the server's string is the same.
    [null, "0.1.0-beta.71", false],
    ["", "0.1.0-beta.71", false],
    ["dev", "0.1.0-beta.71", false],
    ["", "", false],
    ["dev", "dev", false],
    ["v0.1.0-beta.70", "v0.1.0-beta.70", false],
  ];
  for (const [version, server, want] of cases) assert.equal(knowsLearn(version, server), want, `${JSON.stringify(version)} on a server of ${JSON.stringify(server)}`);

  const rows = (...versions) => ({ live: async () => versions.map((version, i) => ({ runner: `runner-${i}`, incarnation: `i-${i}`, refused: null, host: null, port: null, seenAt: 0, version, slots: 4, knows: null })) });
  const refusal = async (runners, server) => {
    const error = await refuseLearnWhileEarlierRunner(runners, server).then(() => undefined, (thrown) => thrown);
    assert.ok(error, `refused on a server of ${server}`);
    const body = error.body("r").error;
    assert.equal(error.status, 503);
    assert.equal(body.code, "unavailable");
    assert.equal(body.retryable, true);
    assert.ok(Number.isInteger(body.retry_after_ms) && body.retry_after_ms > 0, JSON.stringify(body));
    assert.match(body.message, /earlier build/);
    assert.match(body.message, /a release 0\.1\.0-beta\.70 or later/, "its words name the floor as a release");
    assert.doesNotMatch(body.message, /or this server's build/, "a release is never served for being the server's build");
    return body;
  };
  await refuseLearnWhileEarlierRunner(rows("0.1.0-beta.70", "0.1.0-beta.71"), "0.1.0-beta.71");
  await refuseLearnWhileEarlierRunner(rows("0.1.0-beta.70"), "0.1.0-beta.68");
  await refuseLearnWhileEarlierRunner(rows("0.1.0-canary.7.gabc1234", "0.1.0-beta.70"), "0.1.0-canary.7.gabc1234");
  await refuseLearnWhileEarlierRunner(rows(), "0.1.0-beta.71");
  assert.match((await refusal(rows("0.1.0-beta.70", "0.1.0-beta.69"), "0.1.0-beta.71")).message, /runner-1 at 0\.1\.0-beta\.69/);
  // A canary built before the mark, live beside a beta.70 server: it sorts above the floor, and is refused.
  assert.match((await refusal(rows("0.1.0-canary.1.gdeadbee"), "0.1.0-beta.70")).message, /runner-0 at 0\.1\.0-canary\.1\.gdeadbee/);
  assert.match((await refusal(rows("0.1.0-canary.7.gabc1234", "0.1.0-canary.8.gdef5678"), "0.1.0-canary.8.gdef5678")).message, /runner-0 at 0\.1\.0-canary\.7\.gabc1234/);
  // A released beta.68 runner beside a dev server whose package.json says beta.68 too.
  assert.match((await refusal(rows("0.1.0-beta.68"), "0.1.0-beta.68")).message, /runner-0 at 0\.1\.0-beta\.68/);
  await refusal(rows("0.1.0-rc.1"), "0.1.0-rc.1");
  await refusal(rows(null), "0.1.0-beta.71");
  await refusal(rows(""), "");
  await refusal(rows("dev"), "dev");
});

test("learn: false while a live runner does not know it (a release below LEARN_FLOOR, the server's own string included; a canary that is not the server's own, one built before the mark included; another pre-release tag; build metadata; no build or one that does not parse): 503 unavailable, retryable, nothing written; once it runs a release of the floor or later, or is gone, the same message is taken and learning keeps nothing of it; a message without learn is taken meanwhile", SKIP, async (t) => {
  const { api, store, requests } = await learning(t);
  const runId = await started(api, "walk", ASK);
  await ended(api, runId);
  const first = await api("POST", `/runs/${runId}/messages`, { content: HOST(FIRST), said: FIRST });
  assert.equal(first.status, 202, JSON.stringify(first.body));
  await ended(api, runId);
  assert.equal((await learningAt(store, "walk")).text("corrections.md"), `- ${FIRST}\n`);
  const content = HOST("A follow-up the host cannot tell apart from its own text: never keep this one.");
  // A release below the floor (0.1.0-beta.68: what main says between releases, the string this server says as this is
  // written), a canary that is not this server's build (one built before the mark sorts above the floor in semver),
  // another pre-release tag, build metadata, no build, a build that does not parse.
  for (const version of ["0.0.9", "0.1.0-beta.0", "0.1.0-beta.68", "0.1.0-beta.69", "0.1.0-canary.1.gdeadbee", "0.1.0-rc.1", "0.1.0-beta.70+local", null, "", "dev"]) {
    await store.runners.put({ ...BEFORE, version });
    const before = await snapshot(api, store, runId);
    refused(await api("POST", `/runs/${runId}/messages`, { content, learn: false }));
    assert.deepEqual(await snapshot(api, store, runId), before, `nothing written while a runner of ${version ?? "no version"} is there`);
  }
  // A message without learn is not under it: a runner of 0.1.0-beta.69 knows said (0.1.0-beta.64), not learn.
  await store.runners.put({ ...BEFORE, version: "0.1.0-beta.69" });
  const plain = await api("POST", `/runs/${runId}/messages`, { content: HOST(SECOND), said: SECOND });
  assert.equal(plain.status, 202, JSON.stringify(plain.body).slice(0, 400));
  await ended(api, runId);
  // The runner rolled: its row says a release past the floor. Taken; learning keeps nothing of it.
  await store.runners.put({ ...BEFORE, incarnation: "i-after", version: "0.1.0-beta.71" });
  const asked = requests.length;
  const rolled = await api("POST", `/runs/${runId}/messages`, { content, learn: false });
  assert.equal(rolled.status, 202, JSON.stringify(rolled.body).slice(0, 400));
  await ended(api, runId);
  assert.ok(requests.slice(asked).some((request) => JSON.stringify(request.body).includes("never keep this one")), "the model got its content");
  // A runner at the floor, the first release that knows the mark: taken.
  await store.runners.put({ ...BEFORE, incarnation: "i-floor", version: "0.1.0-beta.70" });
  const floor = await api("POST", `/runs/${runId}/messages`, { content, learn: false });
  assert.equal(floor.status, 202, JSON.stringify(floor.body).slice(0, 400));
  await ended(api, runId);
  // The runner of the earlier build went (its close removed its row): taken too.
  await store.runners.put({ ...BEFORE, version: "0.0.9" });
  await store.runners.remove(BEFORE.runner, BEFORE.incarnation);
  const gone = await api("POST", `/runs/${runId}/messages`, { content, learn: false });
  assert.equal(gone.status, 202, JSON.stringify(gone.body).slice(0, 400));
  await ended(api, runId);
  assert.equal((await learningAt(store, "walk")).text("corrections.md"), `- ${FIRST}\n- ${SECOND}\n`, "the said lines alone: nothing of the learn: false messages");
});

test("a run held by a runner that knows learn: false, while another live runner says an earlier build: learn: false is still refused (whichever runner ends the run applies it), its words naming that runner alone, nothing written", SKIP, async (t) => {
  const { api, store, requests, hold } = await learning(t);
  const release = hold();
  const runId = await started(api, "walk", ASK);
  for (let i = 0; !requests.length || !(await store.runs.get(runId))?.runner; i++) {
    assert.ok(i < 600, "the run is claimed and asks its model");
    await sleep(100);
  }
  const holder = (await store.runs.get(runId)).runner;
  const live = await store.runners.live(STALE_MS);
  assert.deepEqual(live.map((row) => [row.runner, row.version]), [[holder, "0.1.0-beta.70"]], "the run is held by the one runner there, at the floor");
  await store.runners.put({ ...BEFORE, version: "0.0.9" });
  const before = await snapshot(api, store, runId);
  const sent = await api("POST", `/runs/${runId}/messages`, { content: HOST("Mid-turn words the host wrapped: never keep them."), learn: false });
  refused(sent);
  assert.match(sent.body.error.message, /\(runner-before at 0\.0\.9\)/, "the earlier runner alone");
  assert.deepEqual(await snapshot(api, store, runId), before, "nothing written");
  assert.equal((await store.runs.get(runId)).runner, holder, "still held by the runner that knows the mark");
  release();
  await ended(api, runId);
});
