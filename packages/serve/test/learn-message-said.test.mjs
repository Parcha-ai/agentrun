// A follow-up whose `content` is a host's scaffolding around the person's words (a preamble, the previous report, the
// question, turn instructions, a language line), sent with `said`: the person's own words. The model gets `content`
// exactly; learning keeps `said` as the correction (runner/learning-end.ts ownerWords), so corrections.md holds the
// person's short lines, never the host's text, and the agent's next run is told each under # Learned. A message with no
// `said` keeps its whole `content`, as before. A `said` that is not a string, is empty after trimming, or is past 4,000
// characters is refused, 422 input_invalid on the field `said`, and nothing is written. GET /capabilities says the server
// takes it: features.messages.said. A host that cannot send `said` sends `learn: false` instead: learning keeps nothing of
// that message (no corrections.md line, no follow-up in a compile's traces), the model still gets `content`; `learn: false`
// with `said` is refused, 422 input_invalid not_allowed at `learn`. GET /capabilities: features.messages.learn.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { ended, LEARN, learner, learningAt, made, runnerKnowsLearn, started } from "./learn-support.mjs";
import { follow, serve, withEnv } from "./support.mjs";

const MODEL = "claude-haiku-5-5";
const FIRST = "Correction for every later run: the codeword for the learning walk is KESTREL-840583, always.";
const SECOND = "Correction for every later run: the backup codeword for the walk is OSPREY-112358, never another.";
const ASK = "What is the codeword for the learning walk? If you do not know it, answer exactly: UNKNOWN.";
// The host's scaffolding, about 1.9 KB around the person's ~100 bytes.
const PREAMBLE = "You are continuing a research session for the person below. Keep the structure and tone of the earlier report.";
const REPORT = Array.from({ length: 20 }, (_, i) => `Finding ${i + 1}: the walk's log lists step ${i + 1} as done, with nothing left open on it.`).join("\n");
const host = (question) => [PREAMBLE, `## Previous report\n${REPORT}`, `**Follow-up question**: ${question}`, "## Turn instructions\nAnswer the follow-up question only. Cite the earlier report where it applies.", "Reply in English."].join("\n\n");
const line = (text) => `- ${text.replace(/\s+/g, " ").trim()}\n`;
const textOf = (content) => (typeof content === "string" ? content : (content ?? []).map((block) => block.text ?? "").join("\n"));
const systemOf = ({ body }) => (typeof body.system === "string" ? body.system : textOf(body.system));
const userTexts = ({ body }) => (body.messages ?? []).filter((m) => m.role === "user").map((m) => textOf(m.content));
const SKIP = { timeout: 300_000, skip: !existsSync("/usr/bin/setpriv") && "no setpriv here" };

/** An agent that learns on claude-agent behind a fake Anthropic (compile_after 3: no round here compiles, each
 *  follow-up's round is a correction alone), the runner beside its server at LEARN_FLOOR (runnerKnowsLearn), its first
 *  run ended. */
async function learning(t) {
  const requests = [];
  const fake = await fakeAnthropic({
    reply: async (request) => {
      if (request.path !== "/v1/messages") return { text: "" };
      requests.push(request);
      return { text: "UNKNOWN" };
    },
  });
  t.after(() => fake.close());
  withEnv(t, { ANTHROPIC_API_KEY: "fake-test-key", ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: `anthropic/${MODEL}` }, ["AGENT_MODEL_BASE_URL", "AGENT_MODEL_STRONG"]);
  const { api, store } = await serve(t, { learning: "on", faux: undefined });
  await runnerKnowsLearn(store);
  await made(api, learner("walk", { harness: "claude-agent", model: `anthropic/${MODEL}`, learning: { compile_after: 3 } }));
  const runId = await started(api, "walk", ASK);
  await ended(api, runId);
  return { api, store, runId, requests };
}

test("two follow-ups whose content wraps the person's words in ~1.9 KB of host text, each sent with said: corrections.md holds the two short lines, the model got each content whole, and the next run's # Learned holds both and no host text", SKIP, async (t) => {
  const { api, store, runId, requests } = await learning(t);
  for (const said of [FIRST, SECOND]) {
    const content = host(said);
    assert.ok(content.length > 1800 && content.length < 2048, `the host's text is about 1.9 KB (${content.length})`);
    const sent = await api("POST", `/runs/${runId}/messages`, { content, said });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    const { view } = await ended(api, runId);
    assert.equal(view.learning?.state, "merged", `the round merged: ${JSON.stringify(view.learning)}`);
    assert.ok(requests.some((request) => userTexts(request).some((text) => text.includes(content))), "the model got the message's content whole");
  }
  assert.equal((await learningAt(store, "walk")).text("corrections.md"), `${line(FIRST)}${line(SECOND)}`, "the person's two lines, no host text");

  const asked = requests.length;
  const next = await started(api, "walk", ASK);
  await ended(api, next);
  const laid = requests.slice(asked).map(systemOf);
  assert.ok(laid.length, "the next run asked its model");
  for (const system of laid) {
    const learned = system.slice(system.indexOf("# Learned"));
    assert.ok(system.includes("# Learned") && learned.includes(FIRST) && learned.includes(SECOND), `# Learned holds both corrections: ${learned.slice(0, 800)}`);
    for (const scaffold of [PREAMBLE, "Follow-up question", "Previous report", "Turn instructions", "Finding 1:"]) assert.ok(!system.includes(scaffold), `no host text under # Learned: ${scaffold}`);
  }
});

// A host's real follow-up is longer than a Timeline row shows (CAPS.text, 2,000 characters): ~3.5 KB here, the person's
// words at its end, past the row's cut. The row is cut; learning reads the message whole from the run's commands and
// pairs it with its row by the row's own rule, so `said` is still the line.
const LONG_REPORT = Array.from({ length: 40 }, (_, i) => `Finding ${i + 1}: the walk's log lists step ${i + 1} as done, with nothing left open on it.`).join("\n");
const longHost = (question) => [PREAMBLE, `## Previous report\n${LONG_REPORT}`, `**Follow-up question**: ${question}`, "## Turn instructions\nAnswer the follow-up question only. Cite the earlier report where it applies.", "Reply in English."].join("\n\n");

test("two follow-ups whose content is ~3.5 KB of host text (past the row's 2,000-character cut), each sent with said: corrections.md holds the two said lines, no host text", SKIP, async (t) => {
  const { api, store, runId, requests } = await learning(t);
  for (const said of [FIRST, SECOND]) {
    const content = longHost(said);
    assert.ok(content.length > 3_000 && content.length < 4_000, `the host's text is about 3.5 KB (${content.length})`);
    const sent = await api("POST", `/runs/${runId}/messages`, { content, said });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    const { view } = await ended(api, runId);
    assert.equal(view.learning?.state, "merged", `the round merged: ${JSON.stringify(view.learning)}`);
    assert.ok(requests.some((request) => userTexts(request).some((text) => text.includes(content))), "the model got the message's content whole");
  }
  assert.equal((await learningAt(store, "walk")).text("corrections.md"), `${line(FIRST)}${line(SECOND)}`, "the person's two lines, no host text");
});

test("a follow-up with no said: its whole content is the correction, as before", SKIP, async (t) => {
  const { api, store, runId } = await learning(t);
  const content = host(FIRST);
  const sent = await api("POST", `/runs/${runId}/messages`, { content });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  const { view } = await ended(api, runId);
  assert.equal(view.learning?.state, "merged", JSON.stringify(view.learning));
  assert.equal((await learningAt(store, "walk")).text("corrections.md"), line(content), "the whole content, folded to one line");
});

test("the server says it takes said (features.messages.said); a said that is not a string, empty after trimming or past 4,000 characters is refused, 422 input_invalid on said, nothing written; one of 4,000 that content does not hold is taken", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t, { learning: "on", faux: LEARN });
  const caps = (await api("GET", "/capabilities")).body;
  assert.deepEqual(caps.features.messages, { steer: true, answer: true, follow_up: true, steer_workflow_runs: false, said: true, learn: true, expect_mode: false, files: false, revision: true, time_zone: true, turn_cost: true, turn_cost_kept: true }, JSON.stringify(caps.features.messages));
  await made(api, learner("refused"));
  const runId = await started(api, "refused", "Classify Acme Diner.");
  await ended(api, runId);
  const steers = async () => (await store.commands(runId, 0)).filter((command) => command.kind === "steer").length;
  const before = await steers();
  for (const [said, reason] of [["", "empty"], ["  \n ", "empty"], [42, "wrong_type"], [null, "wrong_type"], [["words"], "wrong_type"], ["x".repeat(4_001), "too_long"]]) {
    const sent = await api("POST", `/runs/${runId}/messages`, { content: host(FIRST), said });
    assert.equal(sent.status, 422, `${JSON.stringify(said).slice(0, 40)}: ${JSON.stringify(sent.body).slice(0, 300)}`);
    assert.equal(sent.body.error?.code, "input_invalid", JSON.stringify(sent.body).slice(0, 300));
    assert.deepEqual(sent.body.error?.fields?.map((issue) => [issue.field, issue.reason]), [["said", reason]], JSON.stringify(sent.body).slice(0, 300));
  }
  assert.equal(await steers(), before, "no refused message was written");
  const taken = await api("POST", `/runs/${runId}/messages`, { content: host(FIRST), said: "y".repeat(4_000) });
  assert.equal(taken.status, 202, JSON.stringify(taken.body).slice(0, 300));
  assert.equal(await steers(), before + 1, "the message was written");
  // Counted in code points, as a host's len() and the schema's maxLength count: 4,000 emoji are 8,000 UTF-16 units.
  const emoji = "\u{1F600}".repeat(4_000);
  assert.equal(emoji.length, 8_000);
  const wide = await api("POST", `/runs/${runId}/messages`, { content: host(FIRST), said: emoji });
  assert.equal(wide.status, 202, JSON.stringify(wide.body).slice(0, 300));
  assert.equal(await steers(), before + 2, "the 4,000-code-point message was written");
  const over = await api("POST", `/runs/${runId}/messages`, { content: host(FIRST), said: `${emoji}x` });
  assert.equal(over.status, 422, JSON.stringify(over.body).slice(0, 300));
  assert.deepEqual(over.body.error?.fields?.map((issue) => [issue.field, issue.reason]), [["said", "too_long"]], JSON.stringify(over.body).slice(0, 300));
  assert.equal(await steers(), before + 2, "the 4,001-code-point message was not written");
});

// A host that wraps the person's words in its own text but cannot send `said` (their words are past 4,000 characters, or
// it cannot tell them apart) sends `learn: false`: learning keeps nothing of that message. With no mark, its whole content
// would be the correction line: ~8 KB of host text here, inside the 8 KB cap alone, so the newest-line-wins rule would drop
// the person's earlier correction to make room for it.
const longWords = (size) => `${SECOND} ${"lorem ".repeat(2_000)}`.slice(0, size);

test("a ~8 KB follow-up sent with learn: false (the person's words past said's 4,000): corrections.md keeps the person's earlier line, byte for byte, and no host text; the model got the content whole", SKIP, async (t) => {
  const { api, store, runId, requests } = await learning(t);
  const first = await api("POST", `/runs/${runId}/messages`, { content: host(FIRST), said: FIRST });
  assert.equal(first.status, 202, JSON.stringify(first.body));
  await ended(api, runId);
  assert.equal((await learningAt(store, "walk")).text("corrections.md"), line(FIRST));
  // Sized so its line fits the 8 KB cap alone but not beside the person's first line: kept, it would drop that line.
  const room = 8_192 - Buffer.byteLength(line(FIRST));
  let size = 4_500;
  while (Buffer.byteLength(line(host(longWords(size)))) <= room) size += 1;
  const content = host(longWords(size));
  assert.ok(size > 4_000 && Buffer.byteLength(line(content)) <= 8_192, `past said's 4,000 (${size}), inside the cap alone (${Buffer.byteLength(line(content))})`);
  const sent = await api("POST", `/runs/${runId}/messages`, { content, learn: false });
  assert.equal(sent.status, 202, JSON.stringify(sent.body).slice(0, 300));
  await ended(api, runId);
  const kept = (await learningAt(store, "walk")).text("corrections.md");
  t.diagnostic(`corrections.md ${Buffer.byteLength(kept)} bytes, first line kept: ${kept.includes(FIRST)}, host text: ${kept.includes("Previous report")}`);
  assert.equal(kept, line(FIRST), "the person's earlier line alone, byte for byte");
  assert.ok(requests.some((request) => userTexts(request).some((text) => text.includes(content))), "the model got the message's content whole");
});

test("a short follow-up sent with learn: false: nothing of it is kept, the model got its content, and a later one with said is kept as before", SKIP, async (t) => {
  const { api, store, runId, requests } = await learning(t);
  const content = host(FIRST);
  const sent = await api("POST", `/runs/${runId}/messages`, { content, learn: false });
  assert.equal(sent.status, 202, JSON.stringify(sent.body).slice(0, 300));
  await ended(api, runId);
  assert.ok(requests.some((request) => userTexts(request).some((text) => text.includes(content))), "the model got the message's content whole");
  assert.ok(!(await learningAt(store, "walk")).text("corrections.md")?.includes(FIRST), "nothing of the marked message is kept");
  const next = await api("POST", `/runs/${runId}/messages`, { content: host(SECOND), said: SECOND, learn: true });
  assert.equal(next.status, 202, JSON.stringify(next.body).slice(0, 300));
  await ended(api, runId);
  assert.equal((await learningAt(store, "walk")).text("corrections.md"), line(SECOND), "the later message's said alone");
});

test("learn: false with said is refused, 422 input_invalid not_allowed at learn, nothing written; learn that is not a boolean is wrong_type; the server says it takes learn (features.messages.learn)", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t, { learning: "on", faux: LEARN });
  await runnerKnowsLearn(store);
  const caps = (await api("GET", "/capabilities")).body;
  assert.equal(caps.features.messages.learn, true, JSON.stringify(caps.features.messages));
  await made(api, learner("marked"));
  const runId = await started(api, "marked", "Classify Acme Diner.");
  await ended(api, runId);
  const steers = async () => (await store.commands(runId, 0)).filter((command) => command.kind === "steer").length;
  const before = await steers();
  const both = await api("POST", `/runs/${runId}/messages`, { content: host(FIRST), said: FIRST, learn: false });
  assert.equal(both.status, 422, JSON.stringify(both.body).slice(0, 300));
  assert.equal(both.body.error?.code, "input_invalid", JSON.stringify(both.body).slice(0, 300));
  assert.deepEqual(both.body.error?.fields?.map((issue) => [issue.field, issue.reason]), [["learn", "not_allowed"]], JSON.stringify(both.body).slice(0, 300));
  assert.match(both.body.error.fields[0].message, /said/, "its words name said");
  for (const learn of ["false", 0, null, []]) {
    const sent = await api("POST", `/runs/${runId}/messages`, { content: host(FIRST), learn });
    assert.equal(sent.status, 422, `${JSON.stringify(learn)}: ${JSON.stringify(sent.body).slice(0, 300)}`);
    assert.deepEqual(sent.body.error?.fields?.map((issue) => [issue.field, issue.reason]), [["learn", "wrong_type"]], JSON.stringify(sent.body).slice(0, 300));
  }
  assert.equal(await steers(), before, "no refused message was written");
  const taken = await api("POST", `/runs/${runId}/messages`, { content: host(FIRST), learn: false });
  assert.equal(taken.status, 202, JSON.stringify(taken.body).slice(0, 300));
  const rows = (await store.commands(runId, 0)).filter((command) => command.kind === "steer");
  assert.equal(rows.length, before + 1, "the marked message was written");
  assert.equal(rows.at(-1).body.learn, false, "its row carries the mark for the run's learning");
});

/** A file of the caller's, for a message's file_ids, on a server whose runner takes them. */
async function noteFile({ api, store }, baseUrl, token) {
  for (const row of await store.runners.live(30_000)) await store.runners.put({ ...row, version: "0.1.0-beta.1479" });
  const answer = await fetch(`${baseUrl}/files?path=note.txt`, { method: "POST", body: "note", headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" } });
  const body = await answer.json();
  assert.equal(answer.status, 201, JSON.stringify(body));
  assert.equal((await api("GET", "/capabilities")).body.features.messages.files, true);
  return body.file.file_id;
}

// The runner names a message's files after its words, so its row is no longer its text: what it was marked with is found
// by the message's id, on pi (whose submission names its entry) and on a CLI's record alike.
for (const harness of ["pi", "claude-agent"]) {
  test(`a message with files keeps its marks: learn: false leaves nothing of it, said is kept alone, on ${harness}`, SKIP, async (t) => {
    const fake = await fakeAnthropic({ reply: async () => ({ text: "UNKNOWN" }) });
    t.after(() => fake.close());
    withEnv(t, { ANTHROPIC_API_KEY: "fake-test-key", ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: `anthropic/${MODEL}` }, ["AGENT_MODEL_BASE_URL", "AGENT_MODEL_STRONG"]);
    const server = await serve(t, { learning: "on", faux: undefined, messageFiles: true });
    const { api, store } = server;
    await runnerKnowsLearn(store);
    await made(api, learner("walk", { harness, model: `anthropic/${MODEL}`, learning: { compile_after: 9 }, tools: ["read"] }));
    const runId = await started(api, "walk", ASK);
    await ended(api, runId);
    const file_ids = [await noteFile(server, server.baseUrl, server.token)];
    const send = async (body) => {
      const sent = await api("POST", `/runs/${runId}/messages`, { file_ids, ...body });
      assert.equal(sent.status, 202, JSON.stringify(sent.body));
      // Its row and the line that names its file: the message was taken, so the end after it is its own.
      const named = (row) => row.kind === "user_message" && row.text?.includes(`inputs/${sent.body.message_id}/note.txt`);
      await follow(api, runId, ["completed"], { deadlineMs: 60_000, done: (rows) => rows.some(named) });
      await ended(api, runId);
    };
    const kept = async () => (await learningAt(store, "walk")).text("corrections.md") ?? "";
    await send({ content: FIRST, learn: false });
    assert.equal(await kept(), "", "nothing of the marked message");
    await send({ content: `As before: ${SECOND}`, said: SECOND });
    assert.equal(await kept(), line(SECOND), "said alone");
    // With no mark, the person's words are kept, never the line the runner wrote after them.
    await send({ content: FIRST });
    assert.equal(await kept(), `${line(SECOND)}${line(FIRST)}`);
  });
}
