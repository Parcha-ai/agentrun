// The cap's wrap-up in a fan-out (wrap-up.ts wrapUpTaken): a subagent's reads beside its siblings' requests in flight are
// judged on what the run has spent, each sibling's request at the lesser of its hold and one typical step and the least
// answer, one more step and answer for the conversation waiting on them, and the caller's own step and answer; never on
// more than every hold whole, the room admission lent those requests. Admission alone
// keeps the cap a ceiling. Through the API with faux models (fixtures/faux-cap-fanout.mjs), no key, no network:
// - 3 children hold requests open while a 4th reads 9 times: no read is refused, no wrap-up note is told, the run completes;
// - the same fan-out with the siblings answering at their whole hold: the run ends at or under its cap, parked in words
//   that name the cap, never a plain completion;
// - 8 children all answering at their whole hold: what is booked reaches the cap and never passes it;
// - the wrap-up's figure itself, at its boundary, and never stricter than every hold whole (wrapUpTaken over a session's
//   records).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { sessionSpendOf } from "@parcha/agentrun-kernel";
import { agent, follow, journalOf, serve, withEnv } from "./support.mjs";

const { wrappingUp, wrapUpTaken } = await import("../dist/wrap-up.js");

const FAUX_FANOUT = new URL("./fixtures/faux-cap-fanout.mjs", import.meta.url).pathname;
const ENDED = ["completed", "failed", "cancelled", "input_required"];
/** The fixture's figures: a request held at its whole allowance, the least it is sent with, and what an answer costs. */
const HOLD = 0.2;
const LEAST = 0.1024;
const ANSWER = 0.01;

/** Every admission of the run, replayed from its journal in log order (every session's runner records): the booked
 *  spend and the open holds together as each step was admitted. */
function admissions(entries) {
  const open = new Map();
  let spent = 0;
  const peaks = [];
  for (const entry of entries) {
    const data = entry.data ?? {};
    const id = `${entry.conversationId}:${data.turn}`;
    if (entry.kind === "runner.request") {
      open.set(id, typeof data.heldUsd === "number" ? data.heldUsd : 0);
      peaks.push(spent + [...open.values()].reduce((sum, usd) => sum + usd, 0));
    } else if (entry.kind === "runner.turn") {
      const held = open.get(id) ?? 0;
      open.delete(id);
      const figure = typeof data.bookedUsd === "number" ? data.bookedUsd : typeof data.usd === "number" ? data.usd : held;
      spent += data.unsent || data.givenBack ? 0 : figure;
    }
  }
  return { peaks, spent };
}
/** The run's bookings in log order, for a reader: each step's session with "+" its hold or "-" what it was booked at. */
const traceOf = (entries) => entries.filter((e) => e.kind === "runner.request" || e.kind === "runner.turn").map((e) => `${e.conversationId}${e.kind === "runner.request" ? `+${(e.data?.heldUsd ?? 0).toFixed(4)}` : `-${(e.data?.bookedUsd ?? e.data?.usd ?? 0).toFixed(4)}`}`).join(" ");
const kinds = (entries, kind) => entries.filter((e) => e.kind === kind);

async function until(ready, what, ms = 90_000) {
  for (const end = Date.now() + ms; !(await ready()); await new Promise((resolve) => setTimeout(resolve, 50))) assert.ok(Date.now() < end, `waited for ${what}`);
}

async function setup(t) {
  const tag = randomBytes(6).toString("hex");
  const log = join(process.env.TMPDIR ?? "/tmp", `faux-cap-fanout-${tag}.jsonl`);
  const release = join(process.env.TMPDIR ?? "/tmp", `faux-cap-fanout-${tag}.release`);
  withEnv(t, { FAUX_FANOUT_LOG: log, FAUX_FANOUT_RELEASE: release, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") }, ["AGENT_MODEL_STRONG", "AGENT_MODEL_FAST"]);
  const server = await serve(t, { faux: FAUX_FANOUT });
  const lines = () => {
    try {
      return readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  const start = async (id, content, maxCostUsd) => {
    const made = await server.api("POST", "/agents", agent(id, { approvals: "never", tools: ["read", "subagent"] }));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const started = await server.api("POST", `/agents/${id}/runs`, { input: { content }, max_cost_usd: maxCostUsd });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    return started.body.run_id;
  };
  const ended = async (runId) => {
    await follow(server.api, runId, ENDED, { deadlineMs: 150_000 });
    return (await server.api("GET", `/runs/${runId}`)).body;
  };
  /** The reader's requests so far (its "Read <n> times" line), and whether the run refused any call for its cap. */
  const readerAsked = () => lines().filter((line) => line.child && /^Read \d+ times /.test(line.asked)).length;
  const refusedAny = (runId) => kinds(journalOf(server.data, runId), "agentrun.cap_refused").length > 0;
  /** Lets the held children answer once the reader has asked `n` times (its 9th read judged beside their holds) or a call
   *  was refused, after a beat so a request the reader asks next is already waiting. */
  const releaseAfter = async (runId, n) => {
    await until(() => readerAsked() >= n || refusedAny(runId), `the reader's ${n} requests`);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    writeFileSync(release, "go");
  };
  /** Lets the held children answer once `n` of them hold a request open together. */
  const releaseWhenHeld = async (n) => {
    await until(() => lines().filter((line) => "held" in line).length >= n, `${n} children holding a request`);
    writeFileSync(release, "go");
  };
  return { ...server, lines, start, ended, releaseAfter, releaseWhenHeld };
}

const delegate = (prompts) => `Delegate ${JSON.stringify(prompts.map((prompt) => ({ prompt, ...(prompt.startsWith("Read ") ? { tools: ["read"] } : {}) })))}`;

test("a fan-out under a cap its spend leaves room in: a child's reads beside its siblings' held requests are never refused, and no wrap-up is told", { timeout: 240_000 }, async (t) => {
  const { start, ended, releaseAfter, data } = await setup(t);
  // $0.8105: the root's request ($0.01) and all four children's at their whole hold ($0.20) fit at once, whatever order
  // they are admitted in. After the reader's k-th answer, cap - spent - siblings' holds = 0.2005 - 0.01k: the old
  // reading (every hold whole, plus one step and the least answer, $0.1124) refused its 9th read at the latest; the run
  // has spent about $0.10 of $0.81 by then.
  const runId = await start("fanout", delegate(["Hold h1", "Hold h2", "Hold h3", "Read 9 times notes.md"]), 0.8105);
  await releaseAfter(runId, 10);
  const view = await ended(runId);
  const entries = journalOf(data, runId);
  t.diagnostic(`booked in order (session, +hold or -booked): ${traceOf(entries)}`);
  assert.equal(view.status, "completed", JSON.stringify({ status: view.status, pending: view.pending, error: view.error }));
  assert.match(view.result?.final_answer ?? "", /Read 9 of 9; refused 0/, "every read went through");
  assert.deepEqual(kinds(entries, "agentrun.cap_refused").map((e) => e.data), [], "no call was refused for the cap");
  assert.deepEqual(kinds(entries, "agentrun.cap_wrapup").map((e) => e.data), [], "no wrap-up note was told");
  // The siblings did hold their whole allowance while the reader read: the case is the one the old reading refused.
  const held = kinds(entries, "runner.request").map((e) => e.data?.heldUsd ?? 0);
  assert.ok(held.filter((usd) => Math.abs(usd - HOLD) < 1e-9).length >= 4, `requests held at their whole allowance: ${held}`);
  const { peaks } = admissions(entries);
  assert.ok(Math.max(...peaks) <= 0.8105 + 1e-9, `never past the cap: ${Math.max(...peaks)}`);
});

test("the same fan-out whose siblings then spend their whole hold: the run ends at or under its cap, parked in the cap's words", { timeout: 240_000 }, async (t) => {
  const { start, ended, releaseAfter, data, lines } = await setup(t);
  // The siblings answer at their whole $0.20 hold. The reader's reads go through while there is room beside what they
  // could take; its 11th request (after 10 reads, $0.1005 left beside their holds, under its $0.1024 least) waits for
  // them, and once they have spent it all it fits nowhere: the run parks for a raise, saying so. (A 10th read judged
  // after they booked is refused: by then the run has spent $0.71 of its cap.)
  const runId = await start("fullhold", delegate(["Hold [bound] h1", "Hold [bound] h2", "Hold [bound] h3", "Read 20 times notes.md"]), 0.8105);
  await releaseAfter(runId, 10);
  const view = await ended(runId);
  const entries = journalOf(data, runId);
  t.diagnostic(`booked in order (session, +hold or -booked): ${traceOf(entries)}`);
  // No read was refused while the siblings' requests were still out: a refusal comes only once they booked their whole hold.
  const spentAll = entries.findLastIndex((e) => e.kind === "runner.turn" && Math.abs((e.data?.bookedUsd ?? e.data?.usd ?? 0) - HOLD) < 1e-9);
  const refused = entries.flatMap((e, at) => (e.kind === "agentrun.cap_refused" ? [at] : []));
  assert.ok(spentAll >= 0 && refused.every((at) => at > spentAll), `refused at entries ${refused}, the siblings booked by entry ${spentAll}: ${traceOf(entries)}`);
  assert.ok(lines().filter((line) => line.child && line.asked.startsWith("Read ")).length >= 10, "the reader read on beside its siblings' holds");
  // Not silent: never a plain completion with no answer; parked, its words naming the cap.
  assert.notEqual(view.status, "completed", JSON.stringify({ status: view.status, answer: view.result?.final_answer }));
  assert.deepEqual([view.status, view.pending?.kind], ["input_required", "budget"], JSON.stringify({ status: view.status, pending: view.pending, error: view.error }));
  assert.match(view.pending?.said ?? "", /\$0\.81\d* cap|cap is \$0\.81/, JSON.stringify(view.pending));
  assert.match(view.pending?.said ?? "", /Raise the cap to at least \$\d+\.\d\d to continue\./, JSON.stringify(view.pending));
  // The siblings did book their whole holds, and the run's booked spend stays within its cap.
  const booked = kinds(entries, "runner.turn").map((e) => e.data?.bookedUsd ?? e.data?.usd ?? 0);
  assert.equal(booked.filter((usd) => Math.abs(usd - HOLD) < 1e-9).length, 3, `the siblings booked their whole hold: ${booked}`);
  const { peaks, spent } = admissions(entries);
  assert.ok(spent <= 0.8105 + 1e-9, `booked ${spent}, within the cap`);
  assert.ok(Math.max(...peaks) <= 0.8105 + 1e-9, `never past the cap: ${Math.max(...peaks)}`);
  assert.ok(view.cost.usd <= 0.8105 + 1e-9, `cost ${view.cost.usd}, within the cap`);
});

test("8 children all answering at their whole hold: what is booked reaches the cap and never passes it", { timeout: 240_000 }, async (t) => {
  const { start, ended, releaseWhenHeld, data } = await setup(t);
  // $0.75: the root's $0.01 and three children at $0.20 out at once, a fourth sent beside them limited to what is left
  // ($0.14); all four hold their requests open together, then every one answers at the most it was sent with, so the cap
  // is spent to the cent and the next child's request fits nowhere.
  const runId = await start("ceiling", delegate(Array.from({ length: 8 }, (_, i) => `Hold [bound] c${i}`)), 0.75);
  await releaseWhenHeld(4);
  const view = await ended(runId);
  const entries = journalOf(data, runId);
  t.diagnostic(`booked in order (session, +hold or -booked): ${traceOf(entries)}`);
  assert.deepEqual([view.status, view.pending?.kind], ["input_required", "budget"], JSON.stringify({ status: view.status, pending: view.pending, error: view.error }));
  const turns = kinds(entries, "runner.turn");
  const requests = kinds(entries, "runner.request");
  const heldOf = new Map(requests.map((e) => [`${e.conversationId}:${e.data?.turn}`, e.data?.heldUsd ?? 0]));
  for (const turn of turns) {
    const booked = turn.data?.bookedUsd ?? turn.data?.usd ?? 0;
    assert.ok(booked <= heldOf.get(`${turn.conversationId}:${turn.data?.turn}`) + 1e-12, `each booked at no more than its hold: ${traceOf(entries)}`);
  }
  // It reached the ceiling (each answered at its bound), and one request was sent limited below its whole allowance.
  const { peaks, spent } = admissions(entries);
  assert.ok(spent <= 0.75 + 1e-9, `booked ${spent}, never past the cap`);
  assert.ok(spent >= 0.75 - LEAST, `booked ${spent}: the run spent its cap at its requests' bounds`);
  assert.ok(requests.some((e) => (e.data?.heldUsd ?? 0) > 0 && e.data.heldUsd < HOLD - 1e-9), `one request limited to what was left: ${traceOf(entries)}`);
  // The four were out together: the cap was held whole at one admission, and never past it.
  assert.ok(Math.max(...peaks) >= 0.75 - 1e-9, `four requests out together: ${traceOf(entries)}`);
  assert.ok(Math.max(...peaks) <= 0.75 + 1e-9, `never past the cap: ${Math.max(...peaks)}`);
  assert.ok(view.cost.usd <= 0.75 + 1e-9, `cost ${view.cost.usd}, within the cap`);
});

const request = (turn, heldUsd, extra = {}) => ({ kind: "runner.request", data: { turn, model: "m", heldUsd, ...extra } });
const answered = (turn, usd) => ({ kind: "runner.turn", data: { turn, usd, bookedUsd: usd } });

test("the wrap-up's figure: each in-flight model request at the lesser of its hold and the reserve, one more reserve for the conversation waiting while any is out; a hold-only step whole", () => {
  const R = 0.25;
  // The run's model session: one answer at $0.125 and three requests in flight, each held at $0.50: each at the reserve,
  // and one reserve more for the conversation waiting on them, under the $1.625 every hold whole comes to.
  const own = sessionSpendOf([request(1, 0.5), answered(1, 0.125), request(2, 0.5), request(3, 0.5), request(4, 0.5)]);
  const taken = wrapUpTaken([{ read: own }], 0, R);
  assert.equal(taken, 0.125 + 3 * R + R);
  // At its boundary: the caller's own step and answer on top fit a cap of exactly that, and not a hair under it.
  assert.equal(wrappingUp(1.375, taken, R), false);
  assert.equal(wrappingUp(1.375 - 1e-6, taken, R), true);
  // A request held below the reserve counts at its hold.
  const small = sessionSpendOf([request(1, 0.5), answered(1, 0.125), request(2, 0.5), request(3, 0.5), request(4, 0.5), request(5, 0.0625)]);
  assert.equal(wrapUpTaken([{ read: small }], 0, R), 0.125 + 3 * R + 0.0625 + R);
  // With nothing out, no conversation waits on one: the session's spend alone.
  const settled = sessionSpendOf([request(1, 0.5), answered(1, 0.125)]);
  assert.equal(wrapUpTaken([{ read: settled }], 0, R), 0.125);
  // A hold-only step (a browser session's reserve) counts whole and is no request out; so does what was spent beside it.
  const holdOnly = sessionSpendOf([request(1, 0.5, { hold: true })]);
  assert.equal(wrapUpTaken([{ read: holdOnly }], 0, R), 0.5);
  // With no reserve priced yet, a request in flight counts at its hold; an unknown figure leaves it unknown.
  assert.equal(wrapUpTaken([{ read: own }], 0, undefined), 0.125 + 1.5);
  assert.equal(wrapUpTaken([{ read: own }], null, R), null);
  assert.equal(wrapUpTaken([{ read: sessionSpendOf([{ kind: "runner.request", data: { turn: 1, model: "m" } }]) }], 0, R), null);
});

test("the wrap-up's figure pools every session's requests in flight: a paid call's or a decision's still out counts at the lesser of its hold and the reserve beside the model's, one reserve more for the conversation waiting; a pending or hold-only step whole", () => {
  const R = 0.25;
  // The run's model session: $0.125 answered, three requests out at $0.50 each. Its paid tool session: one search answered
  // at $0.0625, one still out at $0.50. Its decision session: one decision out at $0.50. One pool of five requests in
  // flight, each at R, one R more for the conversation waiting: $1.50, under the $2.50 their holds come to whole.
  const own = sessionSpendOf([request(1, 0.5), answered(1, 0.125), request(2, 0.5), request(3, 0.5), request(4, 0.5)]);
  const paid = sessionSpendOf([request(1, 0.5, { paid: true }), answered(1, 0.0625), request(2, 0.5, { paid: true })]);
  const decided = sessionSpendOf([request(1, 0.5)]);
  const taken = wrapUpTaken([{ read: own }, { read: paid }, { read: decided }], 0.03125, R);
  assert.equal(taken, 0.03125 + 0.125 + 0.0625 + 5 * R + R);
  // At its boundary: the caller's own step and answer on top fit a cap of exactly that, and not a hair under it.
  assert.equal(wrappingUp(taken + R, taken, R), false);
  assert.equal(wrappingUp(taken + R - 1e-6, taken, R), true);
  // A paid call alone in flight beside a settled model session: its request at R, one R for the conversation waiting on it.
  const settled = sessionSpendOf([request(1, 0.5), answered(1, 0.125)]);
  const search = sessionSpendOf([request(1, 0.9, { paid: true })]);
  assert.equal(wrapUpTaken([{ read: settled }, { read: search }], 0, R), 0.125 + 2 * R);
  // Never more than every hold whole: one held under R counts at its hold.
  const small = sessionSpendOf([request(1, 0.1, { paid: true })]);
  assert.equal(wrapUpTaken([{ read: settled }, { read: small }], 0, R), 0.125 + 0.1);
  // A pending paid step (its call returned; a later call settles it) is committed spend: whole, beside the pool, and no
  // request out that a conversation waits on.
  const pending = sessionSpendOf([request(1, 0.9, { paid: true, pending: true })]);
  assert.deepEqual([...pending.pending], [1]);
  assert.equal(wrapUpTaken([{ read: settled }, { read: pending }], 0, R), 0.125 + 0.9);
  assert.equal(wrapUpTaken([{ read: own }, { read: pending }], 0, R), 0.125 + 3 * R + R + 0.9);
  // Once settled it is spend at what it charged, and no longer pending.
  const charged = sessionSpendOf([request(1, 0.9, { paid: true, pending: true }), answered(1, 0.4)]);
  assert.deepEqual([...charged.pending], []);
  assert.equal(wrapUpTaken([{ read: settled }, { read: charged }], 0, R), 0.125 + 0.4);
  // A hold-only step stays whole beside the pool too.
  const reserve = sessionSpendOf([request(1, 0.9, { paid: true, hold: true })]);
  assert.equal(wrapUpTaken([{ read: own }, { read: reserve }], 0, R), 0.125 + 3 * R + R + 0.9);
  // Unknown: a request out in another session with no hold, or a figure beside the run no one knows.
  assert.equal(wrapUpTaken([{ read: settled }, { read: sessionSpendOf([{ kind: "runner.request", data: { turn: 1, model: "m" } }]) }], 0, R), null);
  assert.equal(wrapUpTaken([{ read: settled }, { read: search }], null, R), null);
});

test("the wrap-up's figure is never stricter than every hold at worst case: where those come to less, it is theirs", () => {
  const R = 0.25;
  // Two requests out at $0.0625 each: every hold whole comes to $0.25 with the answer, under the $0.50 the reserve's
  // reading would make it; the figure is the $0.25, so the wrap-up comes no sooner than with every hold whole.
  const low = sessionSpendOf([request(1, 0.5), answered(1, 0.125), request(2, 0.0625), request(3, 0.0625)]);
  assert.equal(low.spentUsd, 0.25);
  assert.equal(wrapUpTaken([{ read: low }], 0, R), low.spentUsd);
  assert.equal(wrappingUp(0.5, wrapUpTaken([{ read: low }], 0, R), R), false);
  // One request out held between one reserve and two: $0.375 whole, $0.50 by the reserve's reading.
  const one = sessionSpendOf([request(1, 0.5), answered(1, 0.125), request(2, 0.375)]);
  assert.equal(wrapUpTaken([{ read: one }], 0, R), 0.125 + 0.375);
  assert.equal(wrappingUp(0.75, wrapUpTaken([{ read: one }], 0, R), R), false);
});
