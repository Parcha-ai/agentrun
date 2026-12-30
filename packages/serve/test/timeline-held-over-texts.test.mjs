// A value a run holds, over several messages of one conversation, as a run's rows are read (store-reads/journal.ts
// coveredSeams): each page of them, from any cursor, and the event stream.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { coveredEdges } from "../dist/runner/redact.js";
import { coveredSeams } from "../dist/store-reads/journal.js";
import { timelineFrames } from "./fixtures/timeline-sse.mjs";
import { agent, serve, withEnv } from "./support.mjs";

const KEY = ["not-a-secret", "9Xp4Rt8Vb3NcHd6Jy1Ts"].join("-");
const COVER = "[redacted]";
const [A, B, C] = [KEY.slice(0, 11), KEY.slice(11, 22), KEY.slice(22)];
const pi = (conversationId, type, words) => ({ kind: "message", conversationId, model: [{ role: "assistant", content: [{ type, [type]: words }] }] });
const cli = (conversationId, text, role = "model") => ({ kind: KINDS.message, conversationId, data: { role, text } });
const person = { kind: "message", conversationId: 1, model: [{ role: "user", content: [{ type: "text", text: B }] }] };
const wordsOf = (entry) => entry.data?.text ?? entry.model[0].content[0].text ?? entry.model[0].content[0].thinking;
const read = (entries) => coveredSeams(entries, [KEY]).map(wordsOf);

for (const [who, say] of [["pi", (id, words) => pi(id, "text", words)], ["a CLI", cli]]) {
  test(`${who}: a value over two or three messages of one conversation is covered`, () => {
    assert.deepEqual(read([say(1, `It is ${A}`), say(1, `${B}${C} as said.`)]), [`It is ${COVER}`, `${COVER} as said.`]);
    assert.deepEqual(read([say(1, A), person, say(1, B), say(1, C)]), [COVER, B, COVER, COVER]);
  });
  test(`${who}: each conversation is read by itself, and an entry with nothing to cover is the one given`, () => {
    for (const given of [[say(1, A), say(2, B + C)], [say(1, A), say(1, "no"), say(1, B + C)], [say(1, "words")], []]) assert.equal(coveredSeams(given, [KEY]), given);
    const mixed = [say(1, "words"), say(1, A), say(2, A), say(1, B + C), say(2, `${B}${C}.`)];
    const out = coveredSeams(mixed, [KEY]);
    assert.deepEqual(out.map(wordsOf), ["words", COVER, COVER, COVER, `${COVER}.`]);
    assert.equal(out[0], mixed[0]);
  });
}
test("thinking and spoken words are each read by themselves", () => {
  assert.deepEqual(read([pi(1, "thinking", A), pi(1, "text", "x"), pi(1, "thinking", B + C)]), [COVER, "x", COVER]);
  assert.deepEqual(read([pi(1, "thinking", A), pi(1, "text", "x")]), [A, "x"]);
});
test("a person's words in a CLI's record are no agent's", () => {
  const given = [cli(1, A, "user"), cli(1, B + C, "user")];
  assert.equal(coveredSeams(given, [KEY]), given);
});
test("coveredSeams finds what coveredEdges finds over every text", () => {
  const other = "zz-another-held-value-01";
  for (let one = 1; one < KEY.length - 1; one++) for (let two = one; two < KEY.length; two += 5) {
    const texts = ["Before.", `It is ${KEY.slice(0, one)}`, KEY.slice(one, two), "", `${KEY.slice(two)} as said.`, "After."];
    const out = coveredSeams(texts.map((text) => pi(1, "text", text)), [other, KEY]).map(wordsOf);
    assert.deepEqual(out, coveredEdges(texts, [other, KEY]), `${one} ${two}`);
    assert.equal(out[1], `It is ${COVER}`);
  }
});

/** A run whose journal the test writes: its reads, and each message, call and result as an entry. */
async function written(t) {
  withEnv(t, { ANTHROPIC_API_KEY: KEY });
  const server = await serve(t, { runner: false, listerIdleMs: Infinity });
  assert.equal((await server.api("POST", "/agents", agent("seams"))).status, 201);
  const runId = (await server.api("POST", "/agents/seams/runs", { input: { content: "Go." } })).body.run_id;
  const claim = await server.store.claim(runId, "writer", { leaseMs: 60_000 });
  const journal = server.store.journal(claim);
  const entry = async (kind, message) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, model: [{ timestamp: Date.now(), ...message }] } });
  const text = (words) => ({ type: "text", text: words });
  const person = (words) => entry("pi.user", { role: "user", content: [text(words)] });
  const says = (words, call) => entry("pi.assistant", { role: "assistant", stopReason: call ? "toolUse" : "stop", content: [text(words), ...(call ? [{ type: "toolCall", id: call, name: "bash", arguments: { command: "sleep 60" } }] : [])] });
  const result = (call) => entry("pi.tool-result", { role: "toolResult", toolCallId: call, toolName: "bash", content: [text("ran")], isError: false });
  const commit = (...entries) => commitWrites(journal, entries, BACKGROUND_CONTEXT);
  await commit({ type: "conversation", value: { id: 1 } }, await person("Go."));
  const abort = new AbortController();
  t.after(() => abort.abort());
  const get = async (path) => {
    const { status, body } = await server.api("GET", path);
    assert.equal(status, 200, JSON.stringify(body));
    return body;
  };
  return {
    person, says, result, commit,
    timeline: (query = "") => get(`/runs/${runId}/timeline${query}`),
    run: () => get(`/runs/${runId}`),
    stream: (after) => timelineFrames(server, runId, AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]), after === undefined ? {} : { after: String(after) }),
    end: async (last) => {
      journal.stage({ run: { state: "ended", summary: "done" }, effect: Number(last.value.id) });
      await commit(last);
    },
    over: () => server.store.runs.update(claim, { state: "ended", summary: "done" }),
  };
}
const spoken = (rows) => rows.filter((row) => ["text_block", "final_answer"].includes(row.kind)).map((row) => row.text);
/** The first of `stream`'s frames that `holds`. */
async function until(stream, holds) {
  for (;;) {
    const { value, done } = await stream.next();
    assert.ok(!done, "the stream ended first");
    if (value.event === "rows" && holds(value.data.rows)) return value.data.rows;
  }
}

for (const [size, more] of [["short", ""], ["long", " and more plain words".repeat(200)]]) {
  test(`every read of a run at work and once it is over reads its conversation as one, over two calls: a ${size} answer`, { timeout: 60_000 }, async (t) => {
    const at = await written(t);
    await at.commit(await at.says(`It is ${A}`, "c1"));
    const { next_after: middle } = await at.timeline();
    const clean = (value, what) => { for (const piece of [B, C]) assert.ok(!JSON.stringify(value).includes(piece), `${what} holds a piece`); };
    const late = at.stream(middle);
    await late.next();
    const next = until(late, (rows) => spoken(rows).length > 0);
    // The second call runs.
    await at.commit(await at.result("c1"), await at.says(B, "c2"));
    assert.ok(spoken(await next).includes(COVER));
    const start = at.stream();
    clean(await until(start, (rows) => spoken(rows).includes(COVER)), "the stream from its start");
    assert.deepEqual(spoken((await at.timeline()).rows), [`It is ${COVER}`, COVER]);
    const reads = async (when) => {
      for (const [what, value] of [["the timeline", await at.timeline()], ["a read from a cursor", await at.timeline(`?after=${middle}`)], ["calls=whole", await at.timeline("?calls=whole")], ["the run", await at.run()]]) clean(value, `${what} ${when}`);
      for (let after = 0, left = true, n = 0; left && n < 30; n++) {
        const page = await at.timeline(`?limit=1&after=${after}`);
        clean(page, `a page ${when}`);
        ({ next_after: after, has_more: left } = page);
      }
    };
    await reads("at work");
    const [lateEnd, startEnd] = [late, start].map((stream) => until(stream, (rows) => spoken(rows).some((words) => words.includes("as said"))));
    await at.commit(await at.result("c2"));
    await at.end(await at.says(`${C} as said.${more}`));
    clean([await lateEnd, await startEnd], "the streams' end");
    await reads("once it is over");
    assert.deepEqual(spoken((await at.timeline()).rows), [`It is ${COVER}`, COVER, `${COVER} as said.${more}`]);
    assert.ok(JSON.stringify(await at.run()).includes(`${COVER} as said.${more}`), "the run's answer is whole");
  });

  test(`a run at work and one that is over are each read by themselves, whatever was read before: a ${size} answer`, { timeout: 60_000 }, async (t) => {
    const at = await written(t);
    await at.commit(await at.says(`Before.${more} It is ${A}`));
    const alone = [`Before.${more} It is ${A}`];
    assert.deepEqual(spoken((await at.timeline()).rows), alone);
    await at.commit(await at.person("Go on."), await at.says(B));
    for (let n = 0; n < 2; n++) assert.deepEqual(spoken((await at.timeline()).rows), [`Before.${more} It is ${COVER}`, COVER], "at work");
    assert.equal(JSON.stringify(await at.run()).includes(B), false);
    await at.over();
    for (let n = 0; n < 2; n++) assert.deepEqual(spoken((await at.timeline()).rows), [...alone, B], "over");
  });
}
