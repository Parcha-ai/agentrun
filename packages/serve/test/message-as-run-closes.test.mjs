// A message that comes as its run ends: the run's next turn, or refused before it is said to be taken. Never taken and then
// left out, and never in the way of reading the run's files. Through the real server, runner and store, against a stand-in
// model on loopback; the run's end is held where it counts its files.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { runCensus } from "../dist/run-census.js";
import { journalRecords } from "../dist/runner/journal-reader.js";
import { bootSealKey } from "../dist/seal-key.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { agent, runDir, serve, withEnv } from "./support.mjs";
import { until } from "./trigger-support.mjs";

const KEY = "not-a-secret-key-5c1e";
const OTHER = "not-a-secret-key-7a90";
const NAMES = ["AGENTRUN_SERVE_HARNESSES", "AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
const on = (t, harness, url) => withEnv(t, { AGENTRUN_SERVE_HARNESSES: "pi,codex,claude-agent", AGENT_MODEL_BASE_URL: url, AGENT_MODEL: harness === "claude-agent" ? "claude-sonnet-5-5" : "gpt-6.1-terra", AGENT_MODEL_PRICE: "1,2" }, NAMES);

/** A run of `harness` whose first end is held as it counts the run's files, with one file there to read. */
async function closing(t, harness) {
  const gateway = await startFauxGateway({ text: "Answered." });
  t.after(() => gateway.close());
  on(t, harness, gateway.url);
  let at;
  let counts = 0;
  let open;
  const held = new Promise((resolve) => (open = resolve));
  t.after(() => open());
  const census = async (...args) => {
    const n = ++counts;
    const { key } = await bootSealKey(at.store, at.data, { role: "runner" });
    const counted = await runCensus(at.store, { data: at.data, sealKey: key, env: process.env })(...args);
    if (n === 1) await held;
    return counted;
  };
  at = await serve(t, { faux: undefined, census });
  const ask = async (method, path, body, status, headers) => {
    const answer = await at.api(method, path, body, headers);
    if (status !== undefined) assert.equal(answer.status, status, JSON.stringify(answer.body));
    return answer;
  };
  await ask("POST", "/agents", agent("closing", { harness, max_cost_usd: 5 }), 201);
  const { body: { run_id: id } } = await ask("POST", "/agents/closing/runs", { input: { content: "Say heron." }, model_key: KEY }, 202);
  const folder = join(runDir(at.data, id), "work");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "note.txt"), "plain\n");
  await until(() => counts > 0, 60_000, "the end counts the run's files");
  // The count has read what the run was handed.
  await new Promise((resolve) => setTimeout(resolve, 400));
  for (const row of await at.store.runners.live(30_000)) await at.store.runners.put({ ...row, version: "0.1.0-beta.2000" });
  return {
    at, id, open,
    say: (content, extra, headers) => ask("POST", `/runs/${id}/messages`, { content, ...extra }, undefined, headers),
    asked: (word) => gateway.requests.filter((one) => one.method === "POST" && one.raw.includes(word)).length,
    rested: (states) => until(async () => {
      const { body } = await ask("GET", `/runs/${id}`);
      return (await at.store.runs.get(id)).runner === null && states.includes(body.status) && body;
    }, 60_000, `the run rests as ${states}`),
    file: async () => (await fetch(`${at.baseUrl}/runs/${id}/files/note.txt?cut=run`, { headers: { authorization: `Bearer ${at.token}` } })).status,
  };
}

const HANDS = { "no key": {}, "the same key": { model_key: KEY }, "another key": { model_key: OTHER } };
for (const harness of ["pi", "codex", "claude-agent"]) {
  describe(harness, () => {
    for (const [hands, key] of Object.entries(HANDS)) {
      test(`${harness}: a message for the turn at work, handing ${hands}, as the run closes: refused before it is taken, and the run's files are read`, { timeout: 120_000 }, async (t) => {
        const run = await closing(t, harness);
        const headers = { "idempotency-key": "m-1" };
        const first = await run.say("Also crane.", { expect_mode: "steer", ...key }, headers);
        assert.deepEqual([first.status, first.body.error?.details?.reason ?? first.body.details?.reason], [412, "mode_not_expected"], JSON.stringify(first.body));
        run.open();
        const ended = await run.rested(["completed", "failed"]);
        assert.deepEqual([ended.status, (ended.refused_messages ?? []).length, run.asked("crane"), await run.file()], ["completed", 0, 0, 200]);
        // The same send again: the same answer. Sent as what the run takes now: asked, in one turn.
        assert.equal((await run.say("Also crane.", { expect_mode: "steer", ...key }, headers)).status, 412);
        const next = await run.say("Also crane.", { expect_mode: "follow_up", model_key: KEY }, { "idempotency-key": "m-2" });
        assert.equal(next.status, 202, JSON.stringify(next.body));
        await until(() => run.asked("crane") > 0, 60_000, "the message is asked");
        await run.rested(["completed"]);
        assert.deepEqual([run.asked("crane"), await run.file()], [1, 200]);
      });
    }

    test(`${harness}: a message for whatever the run takes, as the run closes: its next turn, asked once, and the run's files are read`, { timeout: 120_000 }, async (t) => {
      const run = await closing(t, harness);
      const sent = await run.say("Also crane.", { model_key: OTHER });
      assert.equal(sent.status, 202, JSON.stringify(sent.body));
      assert.equal(run.asked("crane"), 0, "not in the turn that ended");
      run.open();
      await until(() => run.asked("crane") > 0, 60_000, "the message is asked");
      const ended = await run.rested(["completed", "failed"]);
      assert.deepEqual([ended.status, (ended.refused_messages ?? []).length, run.asked("crane"), await run.file()], ["completed", 0, 1, 200]);
      // Each end's own figures, the run's so far: the first holds nothing of the message.
      const { entries } = await journalRecords(run.at.store.readJournal(run.id), BACKGROUND_CONTEXT);
      const ends = entries.filter((one) => one.kind === "agentrun.end").map((one) => one.data);
      assert.deepEqual(ends.map((end) => end.metrics.requests), [1, 2]);
      assert.equal(ends[1].costUsd, 2 * ends[0].costUsd);
    });

    test(`${harness}: a message that lands right before the run closes is its next turn`, { timeout: 120_000 }, async (t) => {
      const gateway = await startFauxGateway({ text: "Answered." });
      t.after(() => gateway.close());
      on(t, harness, gateway.url);
      const at = await serve(t, { faux: undefined });
      const store = Object.getPrototypeOf(at.store);
      const real = store.closeToMessages;
      let looks = 0;
      t.after(() => (store.closeToMessages = real));
      store.closeToMessages = async function (claim, options) {
        if (++looks === 1) await at.store.command(claim.runId, { kind: "steer", body: { text: "Also crane.", message_id: "m-late", reopens: false } });
        return real.call(this, claim, options);
      };
      assert.equal((await at.api("POST", "/agents", agent("closing", { harness, max_cost_usd: 5 }))).status, 201);
      const { body: { run_id: id } } = await at.api("POST", "/agents/closing/runs", { input: { content: "Say heron." }, model_key: KEY });
      const ended = await until(async () => {
        const { body } = await at.api("GET", `/runs/${id}`);
        return (await at.store.runs.get(id)).runner === null && ["completed", "failed"].includes(body.status) && body;
      }, 60_000, "the run rests");
      const asked = gateway.requests.filter((one) => one.method === "POST" && one.raw.includes("crane")).length;
      assert.deepEqual([ended.status, (ended.refused_messages ?? []).length, asked], ["completed", 0, 1]);
    });
  });
}

for (const kind of ["stop", "cancel"]) {
  test(`a ${kind} as the run closes is taken as before, and the run ends once`, { timeout: 120_000 }, async (t) => {
    const run = await closing(t, "pi");
    const sent = await run.at.api("POST", `/runs/${run.id}/${kind}`, {});
    assert.ok(sent.status < 300, JSON.stringify(sent.body));
    run.open();
    const ended = await until(async () => {
      const row = await run.at.store.runs.get(run.id);
      return row.runner === null && ["ended", "stopped"].includes(row.state) && row;
    }, 60_000, "the run rests");
    const waiting = (await run.at.store.commands(run.id, 0)).filter((one) => one.takenAt === null && one.refused === null);
    t.diagnostic(`${kind}: ${ended.state}, ${ended.outcome}`);
    assert.deepEqual([waiting.length, await run.file()], [0, 200]);
  });
}

test("an answer as the run closes, with no question open, is refused and kept nowhere, and the run ends completed", { timeout: 120_000 }, async (t) => {
  const run = await closing(t, "pi");
  const sent = await run.say("yes", { expect_mode: "answer", question_asked_at: new Date().toISOString() });
  assert.ok(sent.status >= 400 && sent.status < 500, JSON.stringify(sent.body));
  t.diagnostic(`answered ${sent.status} ${sent.body.error?.code}`);
  assert.equal((await run.at.store.commands(run.id, 0)).filter((one) => one.kind === "steer").length, 0);
  run.open();
  const ended = await run.rested(["completed", "failed"]);
  assert.deepEqual([ended.status, (ended.refused_messages ?? []).length, await run.file()], ["completed", 0, 200]);
});
