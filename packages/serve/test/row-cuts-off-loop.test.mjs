// A timeline's long texts are checked in a worker (row-cut-pool.ts). The result is the same: what is served is what the
// same cuts made here give, and a read whose cut is refused serves nothing uncut. Every value is synthetic, made fresh.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { storeOn } from "./store-helpers.mjs";
import { agent, serve } from "./support.mjs";
import { assistant, call, result, user } from "./timeline-lib-support.mjs";
import { suggestionsFor } from "./fixtures/faux-scout.mjs";
import { armed, fakeClock, schedule, until } from "./trigger-support.mjs";
import { ofType, PRIVATE_OK, receiver } from "./webhook-support.mjs";

const { lateReads } = await import("../dist/late-reads.js");
const { WITHHELD_TITLE } = await import("../dist/run-view.js");
const { redacted, redactedAnswer, redactedCall, withheldWhole, heldNumber } = await import("../dist/key-refusal.js");
const { cutRowsOffLoop, memoryNow, ROW_CUT_INLINE_CHARS, ROW_CUT_MOST_CHARS, ROW_CUT_THREAD_CHARS, rowCutBudget, rowCutMemory, rowCutsSent } = await import("../dist/row-cut-pool.js");
const { listingOverStore, momentOverStore, runViewOverStore, viewOverStore } = await import("../dist/store-view.js");
const { streamOpens } = await import("../dist/routes/run-timeline.js");
const { Waits } = await import("../dist/held-waits.js");
const { servedTimelineRows } = await import("../dist/run-timeline-served.js");
const { cutsKeptOf, forgetServedAnswers, runTimeline } = await import("../dist/store-reads/journal.js");
const { CALL_RESULT_CHARS, scrubUrls } = await import("../dist/timeline/index.js");

const value = () => `cv${randomBytes(16).toString("hex")}`;
const MIB = 1024 * 1024;
const prose = (chars, tag = "note") => {
  let text = "";
  for (let i = 0; text.length < chars; i++) text += `${tag} ${i}: the "widget" order <b>shipped</b> on time & was counted [1, 2].\n`;
  return text;
};

/** A live run whose journal a test writes to: `turn(name, args, output)` adds a call and its result, `rows(calls)` reads
 *  its Timeline as served under `held`, which a test may add to. */
async function liveRun(t, held, { store, id: runId = "run-1" } = {}) {
  if (!store) {
    ({ store } = await storeOn(t));
    await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  }
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Go." }, title: "Notes", place: { mode: "runner" } } });
  const journal = store.journal(await store.claim(runId, "runner-a", { leaseMs: 600_000 }));
  t.after(() => journal.close());
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], context);
  const add = async (entry) => commitWrites(journal, [{ type: "entry", value: { ...entry, id: await journal.mintId(), conversationId: 1 } }], context);
  let n = 0;
  await add(user("Go."));
  return {
    store,
    say: (text) => add(assistant([{ type: "text", text }])),
    turn: async (name, args, output = "ok") => {
      const id = `c${++n}`;
      await add(assistant([call(id, name, args)]));
      await add(result(id, name, output));
      return id;
    },
    rows: (calls = false) => servedTimelineRows({ serverSecrets: () => held, sealKey: undefined, keyEnv: () => ({}) }, store, runId, context, calls),
  };
}

/** What `read` sent to the worker. */
async function sentBy(read) {
  const before = { ...rowCutsSent };
  const value = await read();
  return { value, texts: rowCutsSent.texts - before.texts, chars: rowCutsSent.chars - before.chars };
}

/** The longest the event loop was held while `work` ran, by a 5 ms timer, and how long `work` took. */
async function loopHeldDuring(work) {
  let [last, most, ticks] = [performance.now(), 0, 0];
  const from = last;
  const timer = setInterval(() => {
    const now = performance.now();
    most = Math.max(most, now - last);
    last = now;
    ticks++;
  }, 5);
  try {
    const value = await work();
    return { value, ms: performance.now() - from, ticks, heldMs: Math.max(most, performance.now() - last) };
  } finally {
    clearInterval(timer);
  }
}

for (const calls of [false, true]) {
  test(`long texts cut in the worker read as the same cuts made here${calls ? ", each call whole" : ""}: values in place, split across two strings or a line break, across two pieces, and none`, { timeout: 120_000 }, async (t) => {
    const [plain, split, broken, pieces] = [value(), value(), value(), value()];
    const held = [plain, split, broken, pieces];
    const run = await liveRun(t, held);
    const long = prose(2 * ROW_CUT_INLINE_CHARS);
    // A value that straddles where the reader of a call's output ends a piece (key-refusal.ts ANSWER_PIECE), at each
    // of the places around it, with a break inside so no piece holds it whole.
    const straddling = (at) => `${prose(at).slice(0, at)}${pieces.slice(0, 17)}\n${pieces.slice(17)} ${long}`;
    const ids = {
      clean: await run.turn("write", { path: "a.md", content: long }),
      inPlace: await run.turn("write", { path: "b.md", content: `${long}key ${plain} end` }),
      twoStrings: await run.turn("write", { path: "c.md", content: `${long}${split.slice(0, 17)}`, note: `${split.slice(17)} more` }),
      output: await run.turn("bash", { command: "cat log" }, `key ${plain} then\n${long}`),
      web: await run.turn("web_fetch", { url: "https://example.test/a" }, JSON.stringify({ url: "https://example.test/a", title: `the ${plain} page`, text: long })),
      webSplit: await run.turn("web_fetch", { url: "https://example.test/b" }, JSON.stringify({ url: "https://example.test/b", title: `x ${split.slice(0, 17)}`, text: `${split.slice(17)} ${long}` })),
      brokenOutput: await run.turn("bash", { command: "cat wrapped" }, `${broken.slice(0, 12)}\n${broken.slice(12)} ${long}`),
    };
    const edge = [];
    for (const at of [8160, 8175, 8191, 8192, 8193]) edge.push(await run.turn("bash", { command: `cat ${at}` }, straddling(at)));
    await run.say(`${prose(3 * ROW_CUT_INLINE_CHARS)}the key ${plain} and ${broken.slice(0, 12)}\n${broken.slice(12)}.`);

    // The same rows by redactors of the caller's own, which are asked here, text by text, as before.
    const direct = {
      redact: (text) => redacted(text, held), holds: (text) => withheldWhole(text, held), held: (number) => heldNumber(number, held), settled: false, ended: false,
      ...(calls ? { calls: { result: CALL_RESULT_CHARS, redact: (text) => redactedCall(text, held, CALL_RESULT_CHARS, scrubUrls), input: (text, shown) => redactedCall(text, held, shown), held: (number) => heldNumber(number, held) } } : {}),
    };
    const expected = new Map((await runTimeline(run.store, "run-1", context, direct)).map((row) => [row.id, row]));
    const { value: rows, texts } = await sentBy(() => run.rows(calls));
    assert.ok(texts > 0, "the long texts were cut in the worker");
    let compared = 0;
    for (const row of rows) {
      const was = expected.get(row.id);
      if (!was) continue;
      compared++;
      // A final answer is served whole (wholeAnswers), where the row's own text is its head.
      if (row.kind === "final_answer") assert.equal(row.text, redactedAnswer(`${prose(3 * ROW_CUT_INLINE_CHARS)}the key ${plain} and ${broken.slice(0, 12)}\n${broken.slice(12)}.`, held));
      else assert.deepEqual(row, was);
    }
    assert.ok(compared >= 2 * (Object.keys(ids).length + edge.length), `${compared} rows compared`);

    const shown = JSON.stringify(rows);
    for (const one of held) assert.equal(shown.includes(one), false, "no value shows");
    for (const [head, rest] of [[split.slice(0, 17), split.slice(17)], [broken.slice(0, 12), broken.slice(12)], [pieces.slice(0, 17), pieces.slice(17)]]) assert.equal(shown.includes(head) && shown.includes(rest), false, "nor both parts of one");
    const use = (id) => rows.find((row) => row.kind === "tool_use" && row.tool_use_id === id);
    assert.equal(use(ids.twoStrings).tool_input_preview, "[redacted]", "a value split across two arguments withholds them");
    assert.notEqual(use(ids.clean).tool_input_preview, "[redacted]");
    assert.equal(rows.find((row) => row.kind === "tool_result" && row.tool_use_id === ids.webSplit).tool_result_preview, "[redacted]");
    if (calls) {
      // Across two pieces it withholds the output, inside one that piece alone: either way neither part shows.
      const outputs = edge.map((id) => rows.find((row) => row.kind === "tool_result" && row.tool_use_id === id).tool_result_text);
      for (const output of outputs) assert.equal(output.includes(pieces.slice(0, 17)) || output.includes(pieces.slice(17)), false);
      assert.ok(outputs.includes("[redacted]"), "one of them was split across two pieces");
    }
  });

  test(`a run read again as it grows${calls ? ", each call whole" : ""}: after the first read only what is new is cut`, { timeout: 120_000 }, async (t) => {
    const held = [value(), value()];
    const run = await liveRun(t, held);
    const big = prose(MIB);
    for (let i = 0; i < 3; i++) await run.turn("write", { path: `${i}.md`, content: `${i} ${big}` });
    const { value: first, chars, heldMs, ms, ticks } = await loopHeldDuring(() => sentBy(() => run.rows(calls))).then(({ value, ...rest }) => ({ ...value, ...rest }));
    assert.ok(first.length >= 6);
    assert.ok(chars >= 3 * MIB);
    // One pass over one of the texts made here, beside which the loop was never held as long.
    const args = JSON.stringify({ path: "0.md", content: `0 ${big}` });
    const from = performance.now();
    withheldWhole(args, [...held]);
    const pass = performance.now() - from;
    t.diagnostic(`first read ${Math.round(ms)} ms, longest hold ${Math.round(heldMs)} ms, ${ticks} turns; one pass here ${Math.round(pass)} ms`);
    assert.ok(heldMs < ms / 4, `the loop was held ${Math.round(heldMs)} ms of a read of ${Math.round(ms)} ms`);
    assert.ok(ticks > 10, "other work ran meanwhile");
    for (let i = 0; i < 3; i++) {
      await run.turn("write", { path: `small-${i}.md`, content: "a short note" });
      const again = await sentBy(() => run.rows(calls));
      assert.equal(again.texts, 0, "nothing read before is cut again");
      assert.ok(JSON.stringify(again.value).includes(`small-${i}.md`), "and the new call shows");
    }
    await run.turn("write", { path: "next.md", content: `next ${big}` });
    const next = await sentBy(() => run.rows(calls));
    assert.ok(next.chars >= MIB && next.chars < 2.5 * MIB, `only the new call's text was cut (${next.chars} characters)`);
  });

  test(`a value held since the last read is taken out of texts already cut${calls ? ", each call whole" : ""}: what was kept under the set before is not served`, async (t) => {
    const [first, later] = [value(), value()];
    const held = [first];
    const run = await liveRun(t, held);
    const long = prose(2 * ROW_CUT_INLINE_CHARS);
    const id = await run.turn("write", { path: "a.md", content: `use ${later} now\n${long}` });
    const out = await run.turn("bash", { command: "cat a.md" }, `use ${later} now\n${long}`);
    const before = JSON.stringify(await run.rows(calls));
    assert.ok(before.includes(later), "not held yet: shown");
    held.push(later);
    const { value: rows, texts } = await sentBy(() => run.rows(calls));
    assert.ok(texts > 0, "cut again");
    assert.equal(JSON.stringify(rows).includes(later), false, "held now: taken out");
    assert.ok(rows.some((row) => row.tool_use_id === id) && rows.some((row) => row.tool_use_id === out));
  });
}

test("two reads of a run at once cut each text once, the second waiting for the first's", async (t) => {
  const run = await liveRun(t, [value()]);
  for (let i = 0; i < 2; i++) await run.turn("bash", { command: `cat ${i}` }, `${i} ${prose(4 * ROW_CUT_INLINE_CHARS)}`);
  const { value: [one, two], texts } = await sentBy(() => Promise.all([run.rows(true), run.rows(true)]));
  assert.deepEqual(one, two);
  assert.equal(texts, 2);
});

test("reads of one run at once are made one after another, each as new as its own call; another run's is not kept waiting", { timeout: 60_000 }, async (t) => {
  const run = await liveRun(t, []);
  const other = await liveRun(t, [], { store: run.store, id: "run-2" });
  await run.turn("bash", { command: "cat log" }, prose(8 * ROW_CUT_INLINE_CHARS));
  await other.turn("bash", { command: "ls" }, "notes");
  const [held, begun] = [Promise.withResolvers(), Promise.withResolvers()];
  let open = 0, most = 0, first = true;
  t.mock.method(run.store, "snapshot", ((snapshot) => async function (...args) {
    most = Math.max(most, ++open);
    if (first) (first = false, begun.resolve(), await held.promise);
    try { return await snapshot.apply(this, args); } finally { open--; }
  })(run.store.snapshot));
  const done = [];
  const reads = [1, 2, 3].map((n) => run.rows(true).then((rows) => { done.push(n); return rows; }));
  // The run's first read stands still: another run of the store is read meanwhile, and the run's next ones wait.
  await begun.promise;
  assert.ok((await other.rows()).length > 0);
  assert.deepEqual([done, open], [[], 1]);
  most = 0;
  await run.turn("bash", { command: "date" }, "added while they wait");
  const last = run.rows(true);
  held.resolve();
  await Promise.all(reads);
  assert.ok(JSON.stringify(await last).includes("added while they wait"));
  assert.deepEqual([done, most], [[1, 2, 3], 1]);
});

test("a refused cut refuses the reads waiting behind it; a read asked after is made", async (t) => {
  const { ms } = rowCutBudget;
  t.after(() => { rowCutBudget.ms = ms; });
  const run = await liveRun(t, [value()]);
  await run.turn("bash", { command: "cat log" }, prose(4 * ROW_CUT_INLINE_CHARS));
  rowCutBudget.ms = 0;
  const { value: settled, texts } = await sentBy(() => Promise.allSettled([1, 2, 3].map(() => run.rows(true))));
  assert.deepEqual(settled.map((read) => read.reason?.status), [503, 503, 503]);
  assert.equal(texts, 1, "asked of the worker once");
  rowCutBudget.ms = ms;
  assert.ok((await run.rows(true)).length > 0);
});

test("a read of each call whole that is refused refuses no read of the rows alone waiting behind it, which needs none of its cuts", async (t) => {
  const { ms } = rowCutBudget;
  t.after(() => { rowCutBudget.ms = ms; });
  const key = value();
  const run = await liveRun(t, [key]);
  await run.turn("bash", { command: "cat log" }, `use ${key} now\n${prose(4 * ROW_CUT_INLINE_CHARS)}`);
  rowCutBudget.ms = 0;
  const [whole, rows, next] = await Promise.allSettled([run.rows(true), run.rows(), run.rows(true)]);
  assert.deepEqual([whole.reason?.status, rows.status, next.reason?.status], [503, "fulfilled", 503]);
  assert.ok(JSON.stringify(rows.value).includes("cat log"));
  assert.equal(JSON.stringify(rows.value).includes(key), false);
});

test("two views of a run at once cut its long answer once, the second waiting for the first's", async (t) => {
  const key = value();
  const run = await liveRun(t, [key]);
  const answer = `${prose(4 * ROW_CUT_INLINE_CHARS)}${key}`;
  await run.say(answer);
  const deps = { origin: "", serverSecrets: () => [key], sealKey: undefined };
  const view = () => runViewOverStore(run.store, "run-1", deps);
  const { value: [one, two], texts } = await sentBy(() => Promise.all([view(), view()]));
  assert.equal(texts, 1);
  assert.deepEqual(one.view.result, two.view.result);
  assert.equal(JSON.stringify(one.view).includes(key), false);
});

test("many short strings of one call are cut in the worker as one long string is", async (t) => {
  const key = value();
  const run = await liveRun(t, [key]);
  await run.turn("write", { path: "a.md", parts: Array.from({ length: 200 }, (_, i) => `${i} ${prose(400)}`), last: key });
  const { value: rows, texts } = await sentBy(() => run.rows(true));
  assert.ok(texts > 1);
  const input = rows.find((row) => row.kind === "tool_use").tool_input;
  assert.equal(input.parts.length, 200);
  assert.equal(input.last, "[redacted]");
});

test("a cut the worker refuses serves no row (503, read it again) and keeps nothing; the next read serves them", async (t) => {
  const ms = rowCutBudget.ms;
  t.after(() => { rowCutBudget.ms = ms; });
  const key = value();
  const run = await liveRun(t, [key]);
  await run.turn("bash", { command: "cat log" }, `${prose(4 * ROW_CUT_INLINE_CHARS)}${key}`);
  rowCutBudget.ms = 0;
  await assert.rejects(run.rows(true), (error) => error.status === 503 && !error.message.includes(key));
  rowCutBudget.ms = ms;
  const rows = await run.rows(true);
  assert.ok(rows.some((row) => row.kind === "tool_result"));
  assert.equal(JSON.stringify(rows).includes(key), false);
});

/** The run's long texts, each of a kind its view cuts: a call's argument, and its answer. */
async function longRun(add, key) {
  await add(assistant([call("c1", "bash", { command: `${prose(4 * ROW_CUT_INLINE_CHARS)}${key}` })]));
  await add(result("c1", "bash", "ok"));
  await add(assistant([{ type: "text", text: `${prose(2 * ROW_CUT_INLINE_CHARS)}${key}` }]));
}

test("a run whose cut is refused is viewed withheld: its view, its moment and its list item; its read is refused (503), and the next one shows it", async (t) => {
  const { ms } = rowCutBudget;
  t.after(() => { rowCutBudget.ms = ms; });
  const said = [];
  t.mock.method(console, "warn", (line) => said.push(String(line)));
  const key = value();
  const run = await liveRun(t, [key]);
  await run.turn("bash", { command: `${prose(4 * ROW_CUT_INLINE_CHARS)}${key}` });
  await run.say(`${prose(2 * ROW_CUT_INLINE_CHARS)}${key}`);
  const deps = { origin: "", serverSecrets: () => [key], sealKey: undefined };
  rowCutBudget.ms = 0;
  assert.equal(JSON.stringify(await viewOverStore(run.store, "run-1", deps)).includes("widget"), false, "no word of it");
  await assert.rejects(runViewOverStore(run.store, "run-1", deps), (error) => error.status === 503);
  assert.equal((await momentOverStore(run.store, "run-1", deps)).id, "run-1");
  const listed = await listingOverStore(run.store, "run-1", deps);
  assert.ok(listed.until !== null, "the kept item is built again");
  await assert.rejects(run.rows(), (error) => error.status === 503);
  // Said by its size and why, never a word of it.
  const lines = said.filter((line) => line.includes("row cut"));
  assert.ok(lines.length > 0);
  for (const line of lines) assert.match(line, /^\[serve\] a row cut of \d+ characters was refused: the row cut did not finish within 0 ms$/);
  rowCutBudget.ms = ms;
  const shown = await runViewOverStore(run.store, "run-1", deps);
  assert.equal(shown.withheld, false);
  assert.equal(JSON.stringify(shown.view).includes(key), false);
});

/** Run `id`, which no runner has, ended completed with `answer`. */
async function completeWith(store, id, answer, endedAt = Date.now()) {
  const claim = await store.claim(id, "runner-a", { leaseMs: 600_000 });
  const journal = store.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], context);
  for (const entry of [user("Read the notes."), assistant([{ type: "text", text: answer }])]) await commitWrites(journal, [{ type: "entry", value: { ...entry, id: await journal.mintId(), conversationId: 1 } }], context);
  await journal.close();
  await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Read.", costUsd: 0.01, endedAt });
}

async function noticeRun(t, log) {
  const hook = await receiver(t);
  const { api, store, stop } = await serve(t, { ...PRIVATE_OK, runner: false, listerIdleMs: Infinity, log });
  assert.equal((await api("PUT", "/settings/webhook", { url: hook.url })).status, 201);
  assert.equal((await api("POST", "/agents", agent("reader"))).status, 201);
  const id = (await api("POST", "/agents/reader/runs", { input: { content: "Read the notes." } })).body.run_id;
  const titles = async () => {
    await hook.when(1);
    await stop();
    return ofType(hook.got, "run.ended").map((post) => JSON.parse(post.body).data.title);
  };
  return { store, id, titles };
}

test("an end notice reads the summary again and sends the run's title once", async (t) => {
  const { ms } = rowCutBudget;
  const { againMs } = lateReads;
  t.after(() => { rowCutBudget.ms = ms; lateReads.againMs = againMs; });
  const { store, id, titles } = await noticeRun(t, (line) => {
    if (line.includes("condition=run_notice_unread")) rowCutBudget.ms = ms;
  });
  lateReads.againMs = 0;
  rowCutBudget.ms = 0;
  await completeWith(store, id, prose(4 * ROW_CUT_INLINE_CHARS));
  assert.deepEqual(await titles(), ["Read the notes."]);
  assert.equal(rowCutBudget.ms, ms, "the first summary could not be served");
});

test("an end notice still withholds the title when the run's sign-in cannot be read", async (t) => {
  const { store, id, titles } = await noticeRun(t);
  const claim = await store.claim(id, "runner-a", { leaseMs: 600_000 });
  await store.runs.update(claim, { signInHanded: ["f".repeat(64)], state: "ended", outcome: "completed", endedAt: Date.now() });
  assert.deepEqual(await titles(), [WITHHELD_TITLE]);
});

test("over HTTP with every cut refused: a start, a start sent again and a message are answered, the message written once; the run's read and its timeline are 503, and the next reads are whole", { timeout: 120_000 }, async (t) => {
  const { ms } = rowCutBudget;
  t.after(() => { rowCutBudget.ms = ms; });
  const { api, store } = await serve(t, { runner: false });
  assert.equal((await api("POST", "/agents", { definition: { id: "reader", name: "reader", instructions: "Answer.", tools: [] } })).status, 201);
  const start = (content) => api("POST", "/agents/reader/runs", { input: { content } }, { "idempotency-key": "start-once" });
  const long = prose(4 * ROW_CUT_INLINE_CHARS);
  rowCutBudget.ms = 0;
  const started = await start(long);
  assert.equal(started.status, 202, JSON.stringify(started.body).slice(0, 400));
  const id = started.body.run_id;
  const journal = store.journal(await store.claim(id, "runner-a", { leaseMs: 600_000 }));
  t.after(() => journal.close());
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], context);
  await longRun(async (entry) => commitWrites(journal, [{ type: "entry", value: { ...entry, id: await journal.mintId(), conversationId: 1 } }], context), "");
  const again = await start(long);
  assert.deepEqual([again.status < 300, again.body.run_id], [true, id], "the same run, never a refusal");
  const before = (await store.commands(id, 0)).length;
  const sent = await api("POST", `/runs/${id}/messages`, { content: "And the total?" });
  assert.equal(sent.status, 202, JSON.stringify(sent.body));
  assert.equal((await store.commands(id, 0)).length, before + 1, "written once");
  const read = await api("GET", `/runs/${id}`);
  assert.deepEqual([read.status, read.body.error.code, read.headers.get("retry-after")], [503, "unavailable", "5"]);
  const timeline = await api("GET", `/runs/${id}/timeline`);
  assert.deepEqual([timeline.status, timeline.body.error.code], [503, "unavailable"]);
  const stream = await api("GET", `/runs/${id}/timeline`, undefined, { accept: "text/event-stream" });
  assert.deepEqual([stream.status, stream.headers.get("retry-after")], [503, "5"], "never an empty stream");
  rowCutBudget.ms = ms;
  const whole = await api("GET", `/runs/${id}`);
  assert.equal(whole.status, 200);
  assert.ok(JSON.stringify(whole.body).includes("widget"));
  assert.ok(JSON.stringify((await api("GET", `/runs/${id}/timeline`)).body).includes("widget"));
});

test("a completed run with a long answer whose cut is refused reads 503, never completed with no answer; the next read gives the answer whole", { timeout: 120_000 }, async (t) => {
  const { ms } = rowCutBudget;
  t.after(() => { rowCutBudget.ms = ms; });
  const { api, store } = await serve(t, { runner: false });
  assert.equal((await api("POST", "/agents", { definition: { id: "reader", name: "reader", instructions: "Answer.", tools: [] } })).status, 201);
  const id = (await api("POST", "/agents/reader/runs", { input: { content: "Read the notes." } })).body.run_id;
  const answer = prose(4 * ROW_CUT_INLINE_CHARS).trimEnd();
  rowCutBudget.ms = 0;
  await completeWith(store, id, answer);
  const refused = await api("GET", `/runs/${id}`);
  assert.deepEqual([refused.status, refused.headers.get("retry-after")], [503, "5"]);
  assert.equal(JSON.stringify(refused.body).includes("widget"), false);
  rowCutBudget.ms = ms;
  const read = await api("GET", `/runs/${id}`);
  assert.deepEqual([read.status, read.body.status], [200, "completed"]);
  assert.equal(read.body.result.final_answer, answer);
});

test("a trigger whose last run's cut is refused starts no run; its firing is tried again and starts one run, handed that run's result", { timeout: 120_000 }, async (t) => {
  const { ms } = rowCutBudget;
  t.after(() => { rowCutBudget.ms = ms; });
  const clock = fakeClock("2026-06-01T00:00:00Z");
  const { api, store } = await serve(t, { runner: false, triggerClock: clock });
  const schema = { type: "object", required: ["items"], properties: { items: { type: "array", items: { type: "string" } } } };
  assert.equal((await api("POST", "/agents", agent("digest", { output_schema: schema }))).status, 201);
  const made = await api("POST", "/triggers", schedule("digest", { every_s: 600, start_at: "2026-06-01T00:10:00Z" }));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const firings = async () => (await api("GET", `/triggers/${made.body.id}/firings`)).body.firings;
  const runs = async () => (await store.runs.list({ agentId: "digest" })).map((run) => run.id);
  clock.to("2026-06-01T00:10:00Z");
  const first = await until(async () => (await firings())[0]?.run_id, 30_000, "the first firing's run");
  rowCutBudget.ms = 0;
  await completeWith(store, first, `${prose(4 * ROW_CUT_INLINE_CHARS)}\n\`\`\`json\n{"items":["Pulse launched"]}\n\`\`\``, clock.now());
  await armed(clock, Date.parse("2026-06-01T00:20:00Z"), 30_000);
  clock.to("2026-06-01T00:20:00Z");
  const waiting = await until(async () => (await firings()).find((firing) => firing.attempts === 1), 30_000, "the second firing's failed try");
  assert.deepEqual([waiting.status, waiting.run_id], ["due", null], JSON.stringify(waiting));
  assert.deepEqual(await runs(), [first], "no run started");
  rowCutBudget.ms = ms;
  // The next try's timer is set after its failed one is written: the clock is moved until it is.
  const second = await until(async () => (clock.to("2026-06-01T00:20:10Z"), await firings()).find((firing) => firing.status === "started" && firing.run_id !== first)?.run_id, 30_000, "the second firing's run");
  assert.deepEqual((await runs()).sort(), [first, second].sort(), "one run, once");
  assert.match(JSON.stringify((await store.runs.launch(second)).body), /Pulse launched/);
});

test("a run's export is refused when its cut is, never made without its answer; the next one holds it", { timeout: 120_000 }, async (t) => {
  const { ms } = rowCutBudget;
  t.after(() => { rowCutBudget.ms = ms; });
  const { api, store } = await serve(t, { runner: false });
  assert.equal((await api("POST", "/agents", agent("reader"))).status, 201);
  const id = (await api("POST", "/agents/reader/runs", { input: { content: "Read the notes." } })).body.run_id;
  await completeWith(store, id, prose(4 * ROW_CUT_INLINE_CHARS));
  rowCutBudget.ms = 0;
  const refused = await api("GET", `/runs/${id}/export`);
  assert.deepEqual([refused.status, JSON.stringify(refused.body).includes("widget")], [503, false]);
  rowCutBudget.ms = ms;
  const made = await api("GET", `/runs/${id}/export`);
  assert.equal(made.status, 200, JSON.stringify(made.body).slice(0, 300));
  assert.ok(JSON.stringify(made.body).includes("widget"));
});

test("a run whose cut is refused is still listed among the running computers, withheld, beside the others", { timeout: 120_000 }, async (t) => {
  const { ms } = rowCutBudget;
  const FIRST = Symbol.for("agentrun.test.first");
  const HELD = Symbol.for("agentrun.test.held");
  let letGo;
  let looks = 0;
  globalThis[HELD] = new Promise((resolve) => (letGo = resolve));
  globalThis[FIRST] = () => { looks += 1; };
  t.after(() => {
    rowCutBudget.ms = ms;
    letGo();
    delete globalThis[FIRST];
    delete globalThis[HELD];
  });
  const { api } = await serve(t, { faux: new URL("./fixtures/faux-desktop-long.mjs", import.meta.url).pathname });
  assert.equal((await api("POST", "/agents", agent("desk", { computer: { kind: "desktop", provider: "faux-desktop" } }))).status, 201);
  rowCutBudget.ms = 0;
  const start = async (content) => (await api("POST", "/agents/desk/runs", { input: { content } })).body.run_id;
  const ids = [await start("[take-notes] Look at the desktop."), await start("Look at the desktop.")];
  await until(() => looks >= 2, 30_000, "both runs took their first look");
  assert.deepEqual(await Promise.all(ids.map(async (id) => (await api("GET", `/runs/${id}`)).status)), [503, 200], "one is refused");
  const { status, body } = await api("GET", "/computers/running");
  assert.equal(status, 200);
  assert.deepEqual(body.runs.map((run) => run.run_id).sort(), [...ids].sort());
  assert.equal(JSON.stringify(body).includes("widget"), false, "no word of it");
});

test("a text longer than any a run writes is withheld whole and never sent, so its read ends", async () => {
  const over = "a ".repeat(ROW_CUT_MOST_CHARS / 2 + 1);
  const told = [];
  const before = { ...rowCutsSent };
  await cutRowsOffLoop(["holds", "answer", "redact"].map((how) => ({ how, text: over })), [value()], (_, cut) => told.push(cut));
  assert.deepEqual(told, [true, "[redacted]", "[redacted]"]);
  assert.deepEqual({ ...rowCutsSent }, before, "none sent");
});

test("a run forgotten while its texts are cut leaves nothing kept", async (t) => {
  const run = await liveRun(t, [value()]);
  await run.turn("bash", { command: "cat log" }, prose(8 * ROW_CUT_INLINE_CHARS));
  const before = rowCutsSent.texts;
  const read = run.rows(true);
  while (rowCutsSent.texts === before) await new Promise((resolve) => setImmediate(resolve));
  forgetServedAnswers(run.store, "run-1");
  await read;
  assert.equal(cutsKeptOf(run.store).texts, 0);
});

test("a text longer than the thread takes is cut in a process of its own: the same answers", { timeout: 120_000 }, async (t) => {
  const key = value();
  const long = prose(2 * ROW_CUT_THREAD_CHARS);
  const asks = [
    { how: "holds", text: `${long}${key.slice(0, 12)}\n${key.slice(12)}` },
    { how: "holds", text: long },
    { how: "call", text: `use ${key} now\n${long}`, shown: CALL_RESULT_CHARS },
  ];
  const cuts = new Map();
  const { ms, heldMs } = await loopHeldDuring(() => cutRowsOffLoop(asks, [key], (ask, made) => cuts.set(ask, made)));
  t.diagnostic(`${Math.round(ms)} ms, longest hold ${Math.round(heldMs)} ms`);
  assert.deepEqual(asks.map((ask) => cuts.get(ask)), [true, false, redactedCall(asks[2].text, [key], CALL_RESULT_CHARS, scrubUrls)]);
  assert.ok(heldMs < ms / 4, `the loop was held ${Math.round(heldMs)} ms of ${Math.round(ms)} ms`);
});

/** The worker thread in the test's hand, called before a run ends: whatever reads the run first (the server's own list does,
 *  as it ends) finds no cut made, however fast the machine. Its jobs wait until `refuse`, which stops the worker at each of
 *  them, so each is refused; or `letGo`, which lets them run, as the test's end does. */
function heldWorker(t) {
  const { postMessage } = Worker.prototype;
  const jobs = [];
  let refusing = false;
  Worker.prototype.postMessage = function (job, ...rest) {
    if (!Array.isArray(job?.asks)) return postMessage.call(this, job, ...rest);
    if (refusing) void this.terminate();
    else jobs.push({ worker: this, send: () => postMessage.call(this, job, ...rest) });
  };
  const letGo = () => {
    Worker.prototype.postMessage = postMessage;
    for (const { send } of jobs.splice(0)) send();
  };
  const refuse = () => {
    refusing = true;
    for (const { worker } of jobs.splice(0)) void worker.terminate();
  };
  t.after(letGo);
  return { letGo, refuse };
}
/** A run with a long answer on a server of the test's, its worker held (heldWorker), and its event stream read: its status
 *  and its text as it came, and what had come at its first event, when `opened` is called. */
async function streamed(t) {
  const { ms } = streamOpens;
  t.after(() => { streamOpens.ms = ms; });
  // Before the server, so a test that fails lets the worker go before the server closes, which waits for its streams.
  const worker = heldWorker(t);
  const server = await serve(t, { runner: false });
  assert.equal((await server.api("POST", "/agents", agent("reader"))).status, 201);
  const id = (await server.api("POST", "/agents/reader/runs", { input: { content: "Read the notes." } })).body.run_id;
  await completeWith(server.store, id, prose(4 * ROW_CUT_INLINE_CHARS));
  streamOpens.ms = 50;
  const stream = async (opened = () => {}) => {
    const answer = await fetch(`${server.baseUrl}/runs/${id}/timeline`, { headers: { authorization: `Bearer ${server.token}`, accept: "text/event-stream" } });
    const decoder = new TextDecoder();
    let [text, first] = ["", undefined];
    for await (const piece of answer.body) {
      text += decoder.decode(piece, { stream: true });
      if (first !== undefined || !text.includes("\n\n")) continue;
      first = text;
      opened();
    }
    return { status: answer.status, text, first, rows: text.split("event: rows").length - 1 };
  };
  return { stream, worker };
}

test("an event stream whose first page is slow opens before it, with a keepalive, and then sends its rows once", { timeout: 120_000 }, async (t) => {
  const { stream, worker } = await streamed(t);
  const { status, text, first, rows } = await stream(worker.letGo);
  assert.deepEqual([status, first], [200, ": keepalive\n\n"], "the head and a keepalive before the first page");
  assert.equal(rows, 1);
  assert.ok(text.includes("widget") && text.includes("event: end"));
});

test("an event stream whose slow first page is refused ends with no row; the next one is whole", { timeout: 120_000 }, async (t) => {
  const { stream, worker } = await streamed(t);
  const refused = await stream(worker.refuse);
  assert.deepEqual([refused.status, refused.first, refused.rows, refused.text.includes("widget"), refused.text.includes("event: end")], [200, ": keepalive\n\n", 0, false, false]);
  worker.letGo();
  const whole = await stream();
  assert.deepEqual([whole.status, whole.rows], [200, 1]);
  assert.ok(whole.text.includes("widget") && whole.text.includes("event: end"));
});

test("a scan whose run's cut is refused still reads running, beside the other scans; the next read has its suggestions", { timeout: 120_000 }, async (t) => {
  const { ms } = rowCutBudget;
  t.after(() => { rowCutBudget.ms = ms; });
  const { api, store } = await serve(t, { runner: false });
  assert.equal((await api("POST", "/agents", agent("scout", { output_schema: { type: "object" } }))).status, 201);
  const id = (await api("POST", "/agents/scout/runs", { input: { content: "Scan it." } })).body.run_id;
  const output = { repository: "example/widgets", commit: "", app: "An app.", suggestions: suggestionsFor() };
  await completeWith(store, id, `${prose(4 * ROW_CUT_INLINE_CHARS)}\n\`\`\`json\n${JSON.stringify(output)}\n\`\`\``);
  await store.settings.put("suggestions.scan.example/widgets", { repo: "example/widgets", run_id: id, agent_id: "scout", started_at: Date.now() });
  rowCutBudget.ms = 0;
  const refused = await api("GET", "/suggestions");
  assert.deepEqual([refused.status, refused.body.repositories[0].scan.status, refused.body.suggestions.length], [200, "running", 0], JSON.stringify(refused.body));
  rowCutBudget.ms = ms;
  const read = await api("GET", "/suggestions");
  assert.equal(read.body.repositories[0].scan.status, "completed", JSON.stringify(read.body.repositories));
  assert.equal(read.body.suggestions.length, suggestionsFor().length);
});

/** The memory `limit` MiB of which `held` are held, in force until the test ends. */
function withMemory(t, limit, held) {
  t.after(() => { rowCutMemory.now = memoryNow; });
  rowCutMemory.now = () => ({ limitBytes: limit * MIB, usedBytes: held * MIB });
}
const holdsIn = async (chars) => {
  let cut;
  await cutRowsOffLoop([{ how: "holds", text: prose(chars) }], [value()], (_, made) => { cut = made; });
  return cut;
};

test("with no memory left for that process, or a heap it outgrows, the text is refused and the server goes on; with room again it is cut", { timeout: 120_000 }, async (t) => {
  const { heapMb } = rowCutMemory;
  t.after(() => { rowCutMemory.heapMb = heapMb; });
  withMemory(t, 4096, 3600);
  await assert.rejects(holdsIn(4 * ROW_CUT_THREAD_CHARS), (error) => error.status === 503, "what the container holds counts, not this server's memory alone");
  withMemory(t, 4096, 1024);
  rowCutMemory.heapMb = () => 48;
  await assert.rejects(holdsIn(4 * ROW_CUT_THREAD_CHARS), (error) => error.status === 503, "its heap too small");
  rowCutMemory.heapMb = heapMb;
  assert.equal(await holdsIn(4 * ROW_CUT_THREAD_CHARS), false);
});

test("on a server of 1 GiB a text of some millions of characters is cut, and one no memory of its could hold reads withheld whole, never refused for good", { timeout: 120_000 }, async (t) => {
  withMemory(t, 1024, 300);
  assert.equal(await holdsIn(2 * ROW_CUT_THREAD_CHARS), false);
  const before = { ...rowCutsSent };
  assert.equal(await holdsIn(12 * ROW_CUT_THREAD_CHARS), true);
  assert.deepEqual({ ...rowCutsSent }, before, "none sent");
});

test("two runs read at once are both served, each text once cut", { timeout: 120_000 }, async (t) => {
  const runs = [await liveRun(t, [value()]), await liveRun(t, [value()])];
  for (const [n, run] of runs.entries()) for (let i = 0; i < 2; i++) await run.turn("bash", { command: `cat ${i}` }, `${n}.${i} ${prose(MIB)}`);
  const { value: { value: served, texts }, ms, heldMs, ticks } = await loopHeldDuring(() => sentBy(() => Promise.all(runs.map((run) => run.rows(true)))));
  t.diagnostic(`both reads ${Math.round(ms)} ms, longest hold ${Math.round(heldMs)} ms, ${ticks} turns`);
  for (const [n, rows] of served.entries()) assert.ok(JSON.stringify(rows).includes(`${n}.1 note 0`));
  assert.equal(texts, 4);
  assert.ok(heldMs < ms / 4 && ticks > 10, `the loop was held ${Math.round(heldMs)} ms of ${Math.round(ms)} ms`);
});
