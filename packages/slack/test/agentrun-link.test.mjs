// AgentRunLink.runOf: a firing is read again while it is due. An opener's answer names no run until its run starts; a
// continuation's names its run at once but is still due, and the run may yet refuse it (skipped), so a run_id alone
// settles nothing. AgentRunLink.conversation: a thread's run is read from the trigger's conversation route.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentRunLink } from "../dist/index.js";

const firing = (over) => ({ key: "fir_1", status: "due", nominal_at: "2026-12-04T00:00:00Z", at: "2026-12-04T00:00:00.123Z", run_id: null, reason: null, error: null, ...over });

/** A link whose requests answer `reads` in turn (the last one again after that): a body, or a function that makes the
 *  answer (a refusal, a thrown network error); and the requests it made. */
function linkReading(reads) {
  const urls = [];
  const fetch = async (url) => {
    urls.push(String(url));
    const read = reads[Math.min(urls.length - 1, reads.length - 1)];
    return typeof read === "function" ? read() : Response.json(read);
  };
  return { link: new AgentRunLink({ url: "https://agentrun.example", apiKey: "not-a-secret", triggerId: "trg_1", secret: "whsec_bm90LWEtc2VjcmV0", fetch }), urls };
}

test("an opener is read until its run has started", async () => {
  const { link, urls } = linkReading([firing({}), firing({ status: "started", run_id: "run_1" })]);
  const reached = await link.runOf(firing({}), { timeoutMs: 10_000 });
  assert.deepEqual([reached.runId, reached.firing.status], ["run_1", "started"]);
  assert.equal(urls[0], "https://agentrun.example/v2/triggers/trg_1/firings/fir_1");
});

test("a continuation named its run at once, but is read until it settles: sent, or skipped in the run's words", async () => {
  const sent = linkReading([firing({ status: "sent", run_id: "run_1" })]);
  assert.deepEqual(await sent.link.runOf(firing({ run_id: "run_1" }), { timeoutMs: 10_000 }).then((r) => [r.runId, r.firing.status]), ["run_1", "sent"]);
  assert.equal(sent.urls.length, 1, "a due answer is never taken as delivered");
  const skipped = linkReading([firing({ run_id: "run_1" }), firing({ status: "skipped", reason: "The run is waiting on a person." })]);
  const refused = await skipped.link.runOf(firing({ run_id: "run_1" }), { timeoutMs: 10_000 });
  assert.deepEqual([refused.firing.status, refused.firing.reason], ["skipped", "The run is waiting on a person."]);
});

test("a firing waiting for room is read until its run starts, however long; a timeout answers it as it stands", async () => {
  const waiting = firing({ reason: "1 of this trigger's runs have not ended (max_active_runs 1)." });
  const queued = linkReading([waiting, waiting, waiting, waiting, firing({ status: "started", run_id: "run_2" })]);
  assert.deepEqual(await queued.link.runOf(waiting).then((r) => [r.runId, r.firing.status]), ["run_2", "started"]);
  assert.equal(queued.urls.length, 5);
  const still = linkReading([waiting]);
  const asItStands = await still.link.runOf(waiting, { timeoutMs: 300 });
  assert.deepEqual([asItStands.runId, asItStands.firing.status, asItStands.firing.reason], [undefined, "due", waiting.reason]);
  const stopping = new AbortController();
  stopping.abort();
  assert.equal((await still.link.runOf(waiting, { signal: stopping.signal })).firing.status, "due", "a bridge that closes stops waiting");
});

test("a firing that settled in its answer is not read again", async () => {
  const { link, urls } = linkReading([]);
  const reached = await link.runOf(firing({ status: "skipped", reason: "no conversation" }));
  assert.deepEqual([reached.runId, reached.firing.reason, urls.length], [undefined, "no conversation", 0]);
});

test("a thread's run is read from the trigger's conversation, its key escaped", async () => {
  const kept = { key: "T1:C1:1700000100.000100", state: "open", run_id: "run_1", last_at: "2026-12-04T00:00:00.000Z" };
  const { link, urls } = linkReading([kept]);
  assert.deepEqual(await link.conversation(kept.key), kept);
  assert.equal(urls[0], "https://agentrun.example/v2/triggers/trg_1/conversations/T1%3AC1%3A1700000100.000100");
});

test("a firing read that fails while the server is down or busy is read again, and the run it starts is still found; any other failure is thrown", async () => {
  const busy = () => new Response(JSON.stringify({ error: { code: "busy", message: "Busy." } }), { status: 503, headers: { "content-type": "application/json", "retry-after": "3600" } });
  const down = () => Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) }));
  const { link, urls } = linkReading([busy, busy, firing({}), firing({ status: "started", run_id: "run_1" })]);
  const reached = await link.runOf(firing({}), { timeoutMs: 30_000 });
  assert.deepEqual([reached.runId, reached.firing.status], ["run_1", "started"], "the run the taken firing started, found after the outage");
  assert.ok(urls.length >= 4);
  const gone = linkReading([() => new Response(JSON.stringify({ error: { code: "not_found", message: "No such firing." } }), { status: 404, headers: { "content-type": "application/json" } })]);
  await assert.rejects(gone.link.runOf(firing({}), { timeoutMs: 30_000 }), /404/);
  const unreachable = linkReading([down, firing({ status: "started", run_id: "run_2" })]);
  assert.equal((await unreachable.link.runOf(firing({}), { timeoutMs: 60_000 })).runId, "run_2");
});

test("a message Slack sent again is not followed again: a duplicate, or the firing answered again (idempotent-replayed)", async () => {
  const message = { conversation: "T1:C1:1700000100.000100", webhookId: "slack-T1:C1:1700000100.000100", opens: true, text: "say alpha", user: "U1", channel: "C1", team: "T1", stop: false };
  const fresh = linkReading([() => Response.json(firing({}), { status: 202 })]);
  assert.equal((await fresh.link.send(message))?.key, "fir_1");
  const replayed = linkReading([() => Response.json(firing({ status: "started", run_id: "run_1" }), { headers: { "idempotent-replayed": "true" } })]);
  assert.equal(await replayed.link.send(message), undefined, "the first delivery's run is the one followed");
  const duplicate = linkReading([{ ok: "duplicate" }]);
  assert.equal(await duplicate.link.send(message), undefined);
});

test("the run a taken message reached is read through a busy server; any other failure is thrown", async () => {
  const busy = () => new Response(JSON.stringify({ error: { code: "busy", message: "Busy." } }), { status: 503, headers: { "content-type": "application/json", "retry-after": "3600" } });
  const { link, urls } = linkReading([busy, busy, { id: "run_1", created_at: "2026-12-04T00:00:00.000Z" }]);
  assert.equal(await link.runCreatedAt("run_1"), Date.parse("2026-12-04T00:00:00.000Z"));
  assert.equal(urls.at(-1), "https://agentrun.example/v2/runs/run_1");
  const gone = linkReading([() => new Response(JSON.stringify({ error: { code: "not_found", message: "No such run." } }), { status: 404, headers: { "content-type": "application/json" } })]);
  await assert.rejects(gone.link.runCreatedAt("run_1"), /404/);
});
