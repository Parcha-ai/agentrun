// A run's own process holds the model login its host supplied, and its runner never does. What the process hands its runner
// of the run's own words (a held-state post, a log line, a span, a check's question) is cut of what the run carries,
// read at each use: with nothing carried it goes as it is. The runner cuts a commit again as it writes it, and that
// second cut finds nothing left. The journal's own writes are proved end to end in host-model-login.test.mjs.
// Tokens are made up here, never real.
import assert from "node:assert/strict";
import { test } from "node:test";

const { childDeps, cutAnswers } = await import("../dist/runner/run-child-deps.js");
const { liveTick } = await import("../dist/runner/run-child-live.js");
const { cutCarriedWrites, heldRedactor } = await import("../dist/runner/redact.js");
const { harnessLog } = await import("../dist/adapters.js");
const { harnessLogTo } = await import("../dist/harness-log-sink.js");

const token = "not-a-secret-login-token-Qe83Vn5LpZx9";
const carriedOf = () => {
  const redact = heldRedactor((text) => text);
  redact.carry("run", [token]);
  return redact.carried("run");
};
const init = { claim: { runId: "run", epoch: 1 }, data: "/nowhere", signal: new AbortController().signal };
const posts = () => {
  const sent = [];
  return { sent, channel: { post: (to, method, args) => void sent.push({ to, method, args }), tryPost: (to, method, args) => sent.push({ to, method, args }) > 0, call: async (to, method, args) => (sent.push({ to, method, args }), undefined) } };
};

/** The most characters of `form` in a row that `text` holds. */
const shownOf = (text, form) => {
  let most = 0;
  for (let from = 0; from < form.length; from++) while (text.includes(form.slice(from, from + most + 1)) && from + most < form.length) most++;
  return most;
};

test("the held state a run's process posts is cut of what it carries, read at each tick; with nothing carried it is posted as it is", () => {
  const state = { tools: [{ callId: "c-1", name: "Bash", args: { command: `echo ${token}`, n: 1 } }], partial: { text: `the login is ${token}, and more words follow it. ${"so on ".repeat(100)}` } };
  let cut;
  const sent = [];
  const channel = { tryPost: (to, method, args) => sent.push(args) > 0 };
  const tick = liveTick(channel, () => state, () => false, () => cut);
  tick();
  assert.equal(sent[0][0], state, "nothing carried: the same object goes out");
  cut = carriedOf();
  state.tools[0].args.n = 2;
  tick();
  assert.deepEqual(sent[1][0].tools, [{ callId: "c-1", name: "Bash", args: { command: "echo [redacted]", n: 2 } }]);
  assert.ok(sent[1][0].partial.text.startsWith("the login is [redacted], and more words follow it. so on "), sent[1][0].partial.text);
  assert.match(state.partial.text, /Qe83Vn5LpZx9/, "the process's own state is not changed");
  cut = Object.defineProperty((text) => text, "heldValues", { value: () => { throw new Error("no values"); } });
  state.tools[0].args.n = 3;
  tick();
  assert.deepEqual(sent[2][0], { tools: [] }, "a state that cannot be cut is not posted");
});

for (const form of ["base64", "base64url", "hex", "utf8"]) {
  test(`while a run writes its login (${form}), no tick posts a readable piece of it, as an answer or a tool's output`, () => {
    const said = Buffer.from(token).toString(form);
    const before = "Here is what I was asked for. ".repeat(20);
    let text = "";
    const sent = [];
    const tick = liveTick({ tryPost: (to, method, args) => sent.push(args) > 0 }, () => ({ tools: [{ callId: "c-1", name: "Bash", output: text }], partial: { text } }), () => false, carriedOf);
    for (let n = 1; n <= said.length; n++) {
      text = before + said.slice(0, n);
      tick();
    }
    assert.equal(sent.length, said.length, "one post for each character written");
    for (const [state] of sent) {
      assert.match(state.partial.text, /^Here is what I was asked for\. /, "what came long before is shown");
      for (const shown of [state.partial.text, state.tools[0].output]) assert.ok(shownOf(shown, said) < 4, shown.slice(-80));
    }
  });
}

test("a log line, a harness's line and a span of a run's process are cut of what it carries; a question to the runner's check too; none before it carries one", async (t) => {
  t.after(() => harnessLogTo(undefined));
  let cut;
  const { sent, channel } = posts();
  const deps = childDeps({ ...init, traced: true, content: true, resultCheck: true }, {}, {}, {}, channel, () => cut);
  const say = async () => {
    sent.length = 0;
    deps.log(`the login is ${token}`);
    harnessLog("agy", {})(`model proxy: ${token}`, {});
    const span = (await deps.tracing).open();
    span.event({ type: "text", delta: `my login ${token}` });
    span.event({ type: "turn_end" });
    deps.toolCheck({ tool: "Bash", arguments: { command: `echo ${token}` } });
    await deps.resultCheck({ tool: "Bash", arguments: {}, result_text: token });
    return JSON.stringify(sent.map((one) => one.args));
  };
  assert.ok((await say()).includes(token), "positive control: before the run carries it, the posts hold it as the process wrote it");
  cut = carriedOf();
  const after = await say();
  assert.ok(!after.includes(token) && !after.includes(Buffer.from(token).toString("base64")), after);
  for (const method of ["log", "event", "toolCheck", "resultCheck"]) assert.ok(sent.some((one) => one.method === method), `${method} was posted`);
});

test("a run's end, and an error its loop threw, are cut of what it carries as they are answered; with nothing carried they go as they are", async () => {
  const words = `the harness said: ${token}, or in hex ${Buffer.from(token).toString("hex")}`;
  const cutWords = "the harness said: [redacted], or in hex [redacted]";
  class Refused extends Error {}
  const end = { state: "failed", error: { code: "run-failed", message: words } };
  const thrown = () => Object.assign(new Refused(words, { cause: new Error(token) }), { detail: { said: token } });
  let cut;
  const answers = cutAnswers(async (method) => {
    if (method === "start") return end;
    throw thrown();
  }, () => cut);
  assert.equal(await answers("start", []), end, "nothing carried: the same end");
  await assert.rejects(async () => await answers("command", []), (error) => error.message === words);
  cut = carriedOf();
  assert.deepEqual(await answers("start", []), { state: "failed", error: { code: "run-failed", message: cutWords } });
  await assert.rejects(async () => await answers("command", []), (error) => {
    assert.ok(error instanceof Refused, "its class still says what it is");
    assert.equal(error.message, cutWords);
    assert.ok(![error.stack, error.cause.message, error.cause.stack, JSON.stringify(error.detail)].some((text) => text.includes(token)));
    return true;
  });
  assert.equal(end.error.message, words, "the process's own end is not changed");
});

test("a commit cut in the process is cut again by the runner with no change, whole or in pieces", () => {
  const cut = carriedOf();
  const batches = [{ rows: [{ kind: "agentrun.message", data: { role: "model", text: `login ${token}, ${Buffer.from(token).toString("hex")}` } }, { data: { text: token.slice(0, 20) } }, { data: { text: token.slice(20) } }] }];
  const once = cutCarriedWrites(batches, cut);
  assert.ok(!JSON.stringify(once).includes(token.slice(0, 20)) && !JSON.stringify(once).includes(token.slice(20)), JSON.stringify(once));
  assert.deepEqual(cutCarriedWrites(once, cut), once, "a second cut changes nothing");
});
