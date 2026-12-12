// EXPERIMENTAL (rollouts.ts): GET /v2/rollouts lists the pane runs a caller reads, and GET /v2/runs/{run_id}/rollouts
// pages one pane run's pieces of its CLI's session files by the journal's own key, cut by the run's one cut at the read.
// Runs on SQLite and, under `npm run test:pg`, on Postgres (Runs.paneRuns is one query over both).
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";

const { listRollouts, runRollouts, ROLLOUT_PAGE_BYTES } = await import("../dist/rollouts.js");
const { ROLLOUT } = await import("../dist/runner/pane-rollout.js");

const T0 = Date.parse("2026-12-01T00:00:00Z");
const DAY = 86_400_000;
const url = (path, query = {}) => new URL(`http://x${path}?${new URLSearchParams(query)}`);
const pane = (store, id, { agentId = "agent-1", revisionId = "rev-1", harness = "codex", startedAt, workspace } = {}) =>
  store.runs.create({ id, agentId, revisionId, pane: true, ...(startedAt ? { startedAt } : {}), ...(workspace ? { workspace } : {}) }, { body: { input: { content: "" }, pane: harness } });
const end = async (store, runId) => {
  const claim = await store.claim(runId, "runner-a");
  await store.runs.update(claim, { state: "stopped", outcome: "cancelled", summary: "stopped" });
};
/** Entries appended to run `runId`'s ROOT conversation under a claim, as the pane appends them (pane-loop.ts
 *  commitEntries): the conversation made with the first, each entry's id minted by the journal. */
async function appendAsPane(store, runId, entries) {
  const claim = await store.claim(runId, "runner-a");
  const journal = store.journal(claim);
  const writes = [];
  if (!(await journal.conversation(1, ctx))) writes.push({ type: "conversation", value: { id: 1 } });
  for (const { kind, data } of entries) writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, data } });
  const result = await journal.commit([writes], () => {}, ctx);
  if (result.kind === "refused") throw result.refused;
  await store.release(claim).catch(() => {});
}
/** Pieces appended to run `runId`'s journal, as the pane's mirror appends them, among other entries ("other"). */
const append = (store, runId, pieces) => appendAsPane(store, runId, pieces.map((piece) => (piece === "other" ? { kind: "agentrun.note", data: { said: "not a rollout" } } : { kind: ROLLOUT, data: piece })));
const deps = (secrets = []) => ({ serverSecrets: () => secrets, sealKey: undefined });

test("the list: pane runs alone, newest first, each with its CLI; one agent's with `agent`; a workspace's own alone; a cursor pages it", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await store.agents.create({ id: "agent-w2", name: "w2", workspace: "w2" }, { id: "rev-w2", kind: "agentic", body: { instructions: "Answer." } });
  await pane(store, "p-old", { startedAt: T0 });
  await end(store, "p-old");
  await store.runs.create({ id: "plain", agentId: "agent-1", revisionId: "rev-1", startedAt: T0 + 1000 });
  await pane(store, "p-new", { harness: "pi", startedAt: T0 + 2000 });
  await pane(store, "p-w2", { agentId: "agent-w2", revisionId: "rev-w2", startedAt: T0 + 3000 });

  const all = await listRollouts(store, url("/rollouts"), {});
  assert.deepEqual(all.runs.map((run) => [run.run_id, run.harness, run.state]), [["p-w2", "codex", "queued"], ["p-new", "pi", "queued"], ["p-old", "codex", "stopped"]], "pane runs alone, newest first");
  assert.equal(all.has_more, false);
  assert.deepEqual((await listRollouts(store, url("/rollouts", { agent: "agent-1" }), {})).runs.map((run) => run.run_id), ["p-new", "p-old"]);
  assert.deepEqual((await listRollouts(store, url("/rollouts"), { workspace: "w2" })).runs.map((run) => run.run_id), ["p-w2"], "a workspace's own alone");

  const first = await listRollouts(store, url("/rollouts", { limit: "2" }), {});
  assert.deepEqual(first.runs.map((run) => run.run_id), ["p-w2", "p-new"]);
  assert.equal(first.has_more, true);
  const next = await listRollouts(store, url("/rollouts", { limit: "2", after: first.cursor }), {});
  assert.deepEqual(next.runs.map((run) => run.run_id), ["p-old"]);
  assert.equal(next.has_more, false);

  for (const [query, field] of [[{ limit: "0" }, "limit"], [{ limit: "501" }, "limit"], [{ since: "yesterday" }, "since"], [{ after: "%%%" }, "after"]]) {
    await assert.rejects(listRollouts(store, url("/rollouts", query), {}), (error) => error.code === "input_invalid" && error.extra.fields[0].field === field, JSON.stringify(query));
  }
});

test("`since`: the runs started since then, and the ones still going however old", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await agentWithRevision(store, "agent-2", "rev-2");
  await pane(store, "old-ended", { startedAt: T0 });
  await end(store, "old-ended");
  await pane(store, "old-live", { agentId: "agent-2", revisionId: "rev-2", startedAt: T0 + 1000 });
  await pane(store, "new-ended", { startedAt: T0 + 10 * DAY });
  await end(store, "new-ended");
  const since = new Date(T0 + 5 * DAY).toISOString();
  const page = await listRollouts(store, url("/rollouts", { since }), {});
  assert.deepEqual(page.runs.map((run) => run.run_id).sort(), ["new-ended", "old-live"]);
});

test("a run's pieces: in order, after a cursor, at most `limit`, other entries passed over; a run that is no pane is 404", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await pane(store, "p1");
  await append(store, "p1", [{ path: "a.jsonl", text: "one\n" }, "other", { path: "a.jsonl", text: "two\n" }, { path: "b.jsonl", text: "three\n" }]);
  const whole = await runRollouts(deps(), store, "p1", url("/runs/p1/rollouts"), ctx);
  assert.equal(whole.harness, "codex");
  assert.deepEqual(whole.rollouts.map((piece) => [piece.path, piece.text]), [["a.jsonl", "one\n"], ["a.jsonl", "two\n"], ["b.jsonl", "three\n"]]);
  assert.equal(whole.has_more, false);
  const head = await runRollouts(deps(), store, "p1", url("/runs/p1/rollouts", { limit: "1" }), ctx);
  assert.deepEqual(head.rollouts.map((piece) => piece.text), ["one\n"]);
  assert.equal(head.has_more, true);
  const rest = await runRollouts(deps(), store, "p1", url("/runs/p1/rollouts", { after: head.cursor }), ctx);
  assert.deepEqual(rest.rollouts.map((piece) => piece.text), ["two\n", "three\n"]);
  const none = await runRollouts(deps(), store, "p1", url("/runs/p1/rollouts", { after: rest.cursor }), ctx);
  assert.deepEqual(none.rollouts, []);
  assert.equal(none.cursor, rest.cursor, "nothing new: the same cursor");

  await store.runs.create({ id: "plain", agentId: "agent-1", revisionId: "rev-1" });
  await assert.rejects(runRollouts(deps(), store, "plain", url("/runs/plain/rollouts"), ctx), (error) => error.code === "not_found");
});

test("a piece's text is cut by the run's cut at the read: a secret value in a session file comes back cut, never raw", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await pane(store, "p1");
  const secret = "plum-velvet-orchid-42-quartz-river";
  await append(store, "p1", [{ path: "t.jsonl", text: `{"output":"the key is ${secret} ok"}\n` }]);
  const page = await runRollouts(deps([secret]), store, "p1", url("/runs/p1/rollouts"), ctx);
  assert.ok(!page.rollouts[0].text.includes(secret), page.rollouts[0].text);
  assert.ok(!page.rollouts[0].text.includes("orchid-42-quartz"), "no part of it");
  assert.match(page.rollouts[0].text, /the key is .* ok/, "the rest of the piece is kept");
});

test(`a page stops before the piece that would pass ${ROLLOUT_PAGE_BYTES} bytes, and always carries one`, async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await pane(store, "p1");
  const big = "x".repeat(Math.ceil(ROLLOUT_PAGE_BYTES * 0.6));
  await append(store, "p1", [{ path: "a", text: big }, { path: "b", text: big }]);
  const first = await runRollouts(deps(), store, "p1", url("/runs/p1/rollouts"), ctx);
  assert.deepEqual(first.rollouts.map((piece) => piece.path), ["a"]);
  assert.equal(first.has_more, true);
  const second = await runRollouts(deps(), store, "p1", url("/runs/p1/rollouts", { after: first.cursor }), ctx);
  assert.deepEqual(second.rollouts.map((piece) => piece.path), ["b"]);
});

test("a pane queued and not yet claimed (no conversation yet) answers an empty page, not an error", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await pane(store, "fresh");
  const page = await runRollouts(deps(), store, "fresh", url("/runs/fresh/rollouts"), ctx);
  assert.deepEqual([page.rollouts, page.cursor, page.has_more], [[], "0", false]);
});

test("a value split across two pieces of one file (a line longer than the mirror's read) is cut in both: neither piece holds a part of it", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await pane(store, "p1");
  const secret = "plum-velvet-orchid-42-quartz-river";
  const cut = 15;
  await append(store, "p1", [{ path: "long.jsonl", text: `{"output":"head ${secret.slice(0, cut)}` }, { path: "long.jsonl", text: `${secret.slice(cut)} tail"}\n` }]);
  const page = await runRollouts(deps([secret]), store, "p1", url("/runs/p1/rollouts"), ctx);
  const [first, second] = page.rollouts.map((piece) => piece.text);
  assert.ok(!first.includes(secret.slice(0, cut)), first);
  assert.ok(!second.includes(secret.slice(cut)), second);
  assert.match(first, /^\{"output":"head /, "the rest of each piece kept");
  assert.match(second, / tail"\}\n$/);
});

test("a piece holding a short value (8 bytes, shorter than the mark) keeps the rest of its text: only the value is cut", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await pane(store, "p1");
  const secret = "velvet42";
  await append(store, "p1", [{ path: "t.jsonl", text: `{"output":"before ${secret} after"}\n` }]);
  const page = await runRollouts(deps([secret]), store, "p1", url("/runs/p1/rollouts"), ctx);
  assert.equal(page.rollouts[0].text, '{"output":"before [redacted] after"}\n');
});
