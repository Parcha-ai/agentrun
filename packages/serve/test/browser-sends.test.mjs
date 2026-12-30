// A run's browser sends (browser-sends.ts): counted on every run and held to the operator's limits where its start set
// them. The limits come only from a server token's start (AgentRun-Browser-Sends, as the fetch group's rule), never from a
// definition or a caller without one; they are kept with the run's launch. The meter refuses the send past the run's
// limit in its fixed words (and the operator's note), and the run goes on; the day's limit is one count per account and
// UTC day in the store, shared by the account's runs; a store that cannot count skips the day and keeps the run's limit.
// With no limits nothing is refused. The log line says counts and hosts only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { admitDay, BROWSER_SEND, BROWSER_SENDS_HEADER, BROWSER_SENDS_NOTE_HEADER, browserSendMeter, browserSendsRefusal, dayKey, parseBrowserSends, runnerSendDay, sendCountsOf, utcDay } from "../dist/browser-sends.js";
import { FETCH_GROUP_HEADER } from "../dist/fetch-group.js";
import { readLaunchBody } from "../dist/run-launch.js";
import { client, follow, serve } from "./support.mjs";

const DEFINITION = { name: "Expert 9", description: "Answers questions.", instructions: "Answer.", skills: [], tools: [] };
const inline = (content) => ({ external: { source: "grep", kind: "expert", id: "9", version: 1 }, definition: DEFINITION, input: { content } });
const WORDS = "This account's browser send limit is reached (2 per run). The send was not made. Continue without sending, or tell the user.";
const BOTH = "This account's browser send limit is reached (10 per run, 3 per day). The send was not made. Continue without sending, or tell the user.";

/** A meter whose records land in `entries`, as the run's root keeps them. */
const meterOf = (options, entries = [], lines = []) => browserSendMeter({ runId: "run-a", record: async (send) => void entries.push({ kind: BROWSER_SEND, data: send }), log: (line) => lines.push(line), ...options });

test("the header's form and its refusals: a run's start alone, from a server token; a day limit names its account on the same start", () => {
  assert.deepEqual(parseBrowserSends("run=10; day=50"), { per_run: 10, per_day: 50 });
  assert.deepEqual(parseBrowserSends("day=5"), { per_day: 5 });
  for (const bad of ["", "run=0", "run=10;run=11", "run=ten", "week=3", "run=1000000", "run=10,day=50"]) assert.equal(typeof parseBrowserSends(bad), "string", bad);
  const refusal = (headers, operation = "createRun", serverToken = true) => browserSendsRefusal({ headers }, operation, serverToken);
  assert.equal(refusal({}), undefined, "no header, nothing to refuse");
  assert.equal(refusal({ [BROWSER_SENDS_HEADER]: "run=10" }), undefined);
  assert.equal(refusal({ [BROWSER_SENDS_HEADER]: "run=10; day=50", [FETCH_GROUP_HEADER]: "user:7" }, "createInlineRun"), undefined);
  assert.equal(refusal({ [BROWSER_SENDS_HEADER]: "day=50", "agentrun-workspace": "team:a" }), undefined);
  assert.match(refusal({ [BROWSER_SENDS_HEADER]: "run=10" }, "createAgent"), /taken only on a run's start/);
  assert.match(refusal({ [BROWSER_SENDS_HEADER]: "run=10" }, "createRun", false), /taken only on a request a server token/);
  assert.match(refusal({ [BROWSER_SENDS_HEADER]: "day=50" }), /day limit counts an account's runs together/);
  assert.match(refusal({ [BROWSER_SENDS_NOTE_HEADER]: "Add a card." }), /send it with them/);
  assert.match(refusal({ [BROWSER_SENDS_HEADER]: "run=10", [BROWSER_SENDS_NOTE_HEADER]: "x".repeat(301) }), /1 to 300 printable ASCII/);
});

test("none is a server token's explicit start without browser send limits, alone and never with a note", async (t) => {
  const { api, baseUrl, store } = await serve(t);
  const none = { [BROWSER_SENDS_HEADER]: "none" };
  const anonymous = await client(baseUrl, undefined)("POST", "/runs", inline("hi"), none);
  assert.equal(anonymous.status, 400);
  assert.match(anonymous.body.error.message, /server token/);
  assert.equal((await api("GET", "/capabilities", undefined, none)).status, 400);
  for (const headers of [{ ...none, [BROWSER_SENDS_NOTE_HEADER]: "Ask." }, { [BROWSER_SENDS_HEADER]: "none; day=1" }, { [BROWSER_SENDS_HEADER]: "run=1; none" }]) {
    assert.equal((await api("POST", "/runs", inline("hi"), headers)).status, 400);
  }
  const started = await api("POST", "/runs", inline("hi"), none);
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.equal(Object.hasOwn((await store.runs.launch(started.body.run_id)).body, "browser_sends"), false);
});

test("past the run's limit a send is refused in the limit's words and the meter goes on answering; the run's earlier claims' sends count; with no limit nothing is refused", async () => {
  const entries = [];
  const { meter, counts } = meterOf({ limits: { per_run: 2 } }, entries);
  assert.equal(meter.holds, true, "a meter with a limit holds the browser's sends");
  assert.equal(await meter.admit({ host: "forum.example" }), undefined);
  assert.equal(await meter.admit({ host: "forum.example" }), undefined);
  assert.equal(await meter.admit({ host: "forum.example" }), WORDS, "the third is refused, in the fixed words");
  assert.equal(await meter.admit({ host: "other.example" }), WORDS, "and every send after it, the run going on");
  assert.deepEqual({ count: counts().count, refused: counts().refused }, { count: 2, refused: 2 });
  assert.deepEqual(entries.map((entry) => entry.data), [{ host: "forum.example" }, { host: "forum.example" }, { host: "forum.example", refused: true }, { host: "other.example", refused: true }], "each weighed send is on the run's root");
  // A later claim of the run reads them back: its limit is already spent.
  const again = meterOf({ limits: { per_run: 2 } });
  again.seed(entries);
  assert.equal(await again.meter.admit({ host: "forum.example" }), WORDS, "the run's limit holds across its claims");

  // Two sends weighed at once never pass the limit together.
  const raced = meterOf({ limits: { per_run: 1 } });
  const answers = await Promise.all([raced.meter.admit({ host: "a.example" }), raced.meter.admit({ host: "a.example" })]);
  assert.deepEqual(answers.sort(), [WORDS.replace("2 per run", "1 per run"), undefined].sort());

  // The operator's note follows the words.
  const noted = meterOf({ limits: { per_run: 1, note: "Ask your admin to raise it." } });
  await noted.meter.admit({ host: "a.example" });
  assert.equal(await noted.meter.admit({ host: "a.example" }), WORDS.replace("2 per run", "1 per run") + " Ask your admin to raise it.");

  // A send the journal does not keep: under a limit it is refused (pi-browser fails a throw as unweighed), and said in the
  // log; with no limit it goes, counted here.
  const logged = [];
  const unkept = browserSendMeter({ runId: "run-c", limits: { per_run: 5 }, record: async () => { throw new Error("journal down"); }, log: (line) => logged.push(line) });
  await assert.rejects(unkept.meter.admit({ host: "a.example" }), /did not keep this send/);
  assert.deepEqual({ count: unkept.counts().count, refused: unkept.counts().refused }, { count: 0, refused: 1 });
  assert.match(logged[0] ?? "", /event=browser_send_unrecorded run=run-c why="journal down" level=warn/);
  const unkeptOpen = browserSendMeter({ runId: "run-d", record: async () => { throw new Error("journal down"); }, log: () => undefined });
  assert.equal(await unkeptOpen.meter.admit({ host: "a.example" }), undefined);
  assert.equal(unkeptOpen.counts().count, 1);

  // No limit: counted, never refused, and the browser is only watched.
  const open = meterOf({});
  assert.equal(open.meter.holds, false);
  for (let i = 0; i < 25; i++) assert.equal(await open.meter.admit({ host: "a.example" }), undefined);
  assert.deepEqual({ count: open.counts().count, refused: open.counts().refused }, { count: 25, refused: 0 });
});

test("the log line of a run's sends: its id, the count, the refused count, and each host with its count; nothing else", async () => {
  const lines = [];
  const { meter, line } = meterOf({ limits: { per_run: 3 } }, [], lines);
  assert.equal(line(), undefined, "a run that sent nothing says nothing");
  for (const host of ["forum.example", "mail.example", "forum.example", "forum.example"]) await meter.admit({ host });
  const said = line();
  assert.match(said, /^at=\S+ event=browser_sends run=run-a count=3 refused=1 hosts=/);
  assert.match(said, / hosts=forum\.example:2,mail\.example:1$/, "hosts and counts of the sends made, nothing after");
  assert.doesNotMatch(said, /\/|https?:|\?|"/, "no URL, path or query");
  assert.deepEqual(sendCountsOf([{ kind: BROWSER_SEND, data: { host: "a.example" } }, { kind: BROWSER_SEND, data: { host: "a.example", refused: true } }, { kind: "other", data: {} }]).count, 1);
});

test("the day's limit is one count per account and UTC day across its runs and runners; a store that cannot count skips the day, logged, and the run's limit still holds", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t);
  assert.equal((await api("POST", "/agents", { definition: { id: "reader", name: "reader", instructions: "Read.", tools: [] } })).status, 201);
  const start = async (group) => {
    const started = await api("POST", "/agents/reader/runs", { input: { content: "hi" } }, { [FETCH_GROUP_HEADER]: group, [BROWSER_SENDS_HEADER]: "run=10; day=3" });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    return started.body.run_id;
  };
  const [one, two, elsewhere] = [await start("user:7"), await start("user:7"), await start("user:8")];
  const limits = readLaunchBody((await store.runs.launch(one)).body)?.browserSends;
  assert.deepEqual(limits, { per_run: 10, per_day: 3 }, "the start's limits are kept with the run's launch");
  const meter = (runId) => browserSendMeter({ runId, limits, day: (at) => runnerSendDay(store, runId, 3, () => undefined, { at }), record: async () => undefined }).meter;
  const [a, b, c] = [meter(one), meter(two), meter(elsewhere)];
  assert.equal(await a.admit({ host: "forum.example" }), undefined);
  assert.equal(await b.admit({ host: "forum.example" }), undefined);
  assert.equal(await a.admit({ host: "forum.example" }), undefined);
  assert.equal(await b.admit({ host: "forum.example" }), BOTH, "the account's fourth send today, in its other run, is refused");
  assert.equal(await a.admit({ host: "forum.example" }), BOTH);
  assert.equal(await c.admit({ host: "forum.example" }), undefined, "another account's runs count apart");
  assert.deepEqual((await store.settings.get(dayKey(utcDay(Date.now()), "user:7")))?.sent, 3, "one row per account and day");

  // Moved by compare-and-set: many runners at once count no more than the limit.
  const raced = await Promise.all(Array.from({ length: 12 }, () => admitDay(store.settings, "user:9", 5)));
  assert.equal(raced.filter(Boolean).length, 5, "exactly the limit counted");

  // A send the day counted but the run's journal did not keep is not made, and the day gets its count back.
  const lonely = await start("user:10");
  const day = (at, back) => runnerSendDay(store, lonely, 1, () => undefined, { at, back });
  const unkept = browserSendMeter({ runId: lonely, limits: { per_day: 1 }, day, record: async () => { throw new Error("journal down"); }, log: () => undefined }).meter;
  await assert.rejects(unkept.admit({ host: "forum.example" }), /did not keep this send/);
  assert.equal((await store.settings.get(dayKey(utcDay(Date.now()), "user:10")))?.sent, 0, "the count was given back");
  const kept = browserSendMeter({ runId: lonely, limits: { per_day: 1 }, day, record: async () => undefined }).meter;
  assert.equal(await kept.admit({ host: "forum.example" }), undefined, "the day's one send is still there to make");
  // A give-back is on the day the send was counted, never on another: yesterday's give-back leaves today's count alone.
  await runnerSendDay(store, lonely, 1, () => undefined, { at: Date.now() - 86_400_000, back: true });
  assert.equal((await store.settings.get(dayKey(utcDay(Date.now()), "user:10")))?.sent, 1, "today's count is untouched");

  // A store that cannot count: the day is skipped and said, the run's own limit still holds.
  const lines = [];
  const broken = { runs: { fetchScope: async () => ({ name: "user:7", by: "group" }) }, settings: { get: async () => { throw new Error("store down"); } } };
  const held = browserSendMeter({ runId: "run-b", limits: { per_run: 1, per_day: 3 }, day: (at) => runnerSendDay(broken, "run-b", 3, (line) => lines.push(line), { at }), record: async () => undefined }).meter;
  assert.equal(await held.admit({ host: "forum.example" }), undefined, "the day skipped, the send goes");
  assert.match(lines[0] ?? "", /event=browser_sends_day_skipped run=run-b why=store/);
  assert.match((await held.admit({ host: "forum.example" })) ?? "", /^This account's browser send limit is reached \(1 per run, 3 per day\)/, "the run's limit holds");
});

test("only a server token's start sets the limits: a caller without one is refused, a definition cannot carry them, and a start without them keeps none; the usage read counts the run's sends", { timeout: 120_000 }, async (t) => {
  const server = await serve(t);
  const { api, store } = server;
  assert.deepEqual((await api("GET", "/capabilities")).body.features.browser_sends, { header: "AgentRun-Browser-Sends", note_header: "AgentRun-Browser-Sends-Note", none: true });
  assert.equal((await api("POST", "/agents", { definition: { id: "reader", name: "reader", instructions: "Read.", tools: [] } })).status, 201);
  // No server token: 400, and nothing starts.
  const before = (await api("GET", "/agents/reader/runs")).body.runs.length;
  const anonymous = await client(server.baseUrl, undefined)("POST", "/agents/reader/runs", { input: { content: "hi" } }, { [BROWSER_SENDS_HEADER]: "run=1000" });
  assert.equal(anonymous.status, 400, JSON.stringify(anonymous.body));
  assert.match(anonymous.body.error.message, /taken only on a request a server token/);
  assert.equal((await api("GET", "/agents/reader/runs")).body.runs.length, before, "no run was started");
  // A definition that names them is refused: they are not a definition's.
  const defined = await api("POST", "/agents", { definition: { id: "sender", name: "sender", instructions: "Send.", tools: [], browser_sends: { per_run: 1000 } } });
  assert.ok(defined.status >= 400 && defined.status < 500, JSON.stringify(defined.body));
  assert.match(JSON.stringify(defined.body), /browser_sends/);
  // An inline start from a server token keeps them; a start without them keeps none.
  const inlined = await api("POST", "/runs", inline("hi"), { [BROWSER_SENDS_HEADER]: "run=2", [BROWSER_SENDS_NOTE_HEADER]: "Ask your admin." });
  assert.equal(inlined.status, 202, JSON.stringify(inlined.body));
  assert.deepEqual(readLaunchBody((await store.runs.launch(inlined.body.run_id)).body)?.browserSends, { per_run: 2, note: "Ask your admin." });
  const plain = await api("POST", "/agents/reader/runs", { input: { content: "hi" } });
  assert.equal(readLaunchBody((await store.runs.launch(plain.body.run_id)).body)?.browserSends, undefined);
  for (const started of [inlined, plain]) await follow(api, started.body.run_id, ["completed"], { deadlineMs: 60_000 });
  const usage = await api("GET", `/runs/${plain.body.run_id}/usage`);
  assert.equal(usage.status, 200, JSON.stringify(usage.body));
  assert.deepEqual(usage.body.browser_sends, { count: 0, refused: 0 }, "a run that sent nothing reads none");
});
