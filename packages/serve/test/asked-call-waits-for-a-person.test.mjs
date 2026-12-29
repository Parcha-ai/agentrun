// A question already put to a person waits for a person. What answers it by a setting is the owner's own save in their
// signed-in session (tool-settings-saved-by.ts keeps, for each tool or MCP server, who saved the value it has now): a
// save by a token lets new calls run, and leaves the question where it is, at the save, at a later claim, after a message
// and on another runner. No mark, an unknown one, or one of another value than the setting's leaves it waiting too.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { closeOpenSessions, piAdapterSpec, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { queue, STEADY_LEASE, stores, until } from "./runner-support.mjs";
import { agent, asOwner, follow, serve as serveOf, whenFree, withEnv } from "./support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { adapterRunGate } = await import("../dist/runner/adapter-run-spec.js");
const { loadToolSettings, saveToolSettings, TOOL_SETTINGS_KEY } = await import("../dist/tool-plane.js");
const { loadSavedBy, ownerAnswers, TOOL_SETTINGS_SAVED_BY_KEY } = await import("../dist/tool-settings-saved-by.js");
after(closeOpenSessions);

const FAUX_MCP = new URL("./fixtures/faux-mcp.mjs", import.meta.url).pathname;
const TOKEN = `not-a-secret-${"asked-call-waits-0123"}`;
const NOTE = "mcp:fake/note";
const ALLOW = { [NOTE]: { permission: "allow" } };
const ASK = { [NOTE]: { permission: "ask" } };

/** A server with accounts, its token's `api`, its owner's session `owner`, and an MCP server whose `note` is a write. */
async function opened(t) {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const server = await serveOf(t, { faux: FAUX_MCP, accounts: true, openSetup: true });
  const owner = asOwner(server);
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  fake.tools.note = { description: "Write a note.", input: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false }, annotations: { readOnlyHint: false, destructiveHint: false }, run: () => ({ content: [{ type: "text", text: "noted" }] }) };
  assert.equal((await server.api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "bearer", token: TOKEN } })).status, 200);
  assert.equal((await whenFree(() => server.api("POST", "/agents", agent("writer", { tools: [NOTE] })))).status, 201);
  const start = async (text) => {
    const run = await whenFree(() => server.api("POST", "/agents/writer/runs", { input: { content: `Call mcp__fake__note with {"text":"${text}"}` } }));
    assert.equal(run.status, 202, JSON.stringify(run.body));
    return run.body.run_id;
  };
  const waiting = async (text) => {
    const runId = await start(text);
    await follow(server.api, runId, ["input_required"], { deadlineMs: 60_000 });
    const { pending } = (await server.api("GET", `/runs/${runId}`)).body;
    assert.equal(pending?.kind, "approval", JSON.stringify(pending));
    return { runId, id: pending.id };
  };
  const sent = () => fake.log.filter((entry) => entry.method === "tools/call" && entry.tool === "note").length;
  /** Still the same question, with nothing sent, once the run is parked and no runner holds it. */
  const stillWaits = async ({ runId, id }, at) => {
    // Long past the runner's poll: a wake would have claimed it by now.
    await sleep(1_500);
    await until(async () => {
      const row = await server.store.runs.get(runId);
      return row.state === "parked" && row.runner === null;
    }, `the run parked again ${at}`, 30_000);
    const view = (await server.api("GET", `/runs/${runId}`)).body;
    assert.deepEqual([view.status, view.pending?.id], ["input_required", id], `${at}: ${JSON.stringify(view)}`);
  };
  return { ...server, owner, start, waiting, sent, stillWaits };
}

test("a token's save leaves a waiting question to its person, at once and at a later claim, while a new call runs without asking; the person's answer runs it", { timeout: 180_000 }, async (t) => {
  const { api, store, owner, start, waiting, sent, stillWaits } = await opened(t);
  const asked = await waiting("first");
  const before = await store.runs.get(asked.runId);
  assert.equal((await api("PUT", "/settings/tools", ALLOW)).status, 200);
  const fresh = await start("second");
  await follow(api, fresh, ["completed"], { deadlineMs: 60_000 });
  assert.equal(sent(), 1, "the new call ran, asked of nobody");
  await stillWaits(asked, "after the token's save");
  assert.equal((await store.runs.get(asked.runId)).epoch, before.epoch, "the save woke nothing");
  // Any other reason to claim the run: its gate asks who saved the setting, as the wake does.
  assert.equal(await store.runs.wake(asked.runId), true);
  await until(async () => (await store.runs.get(asked.runId)).epoch > before.epoch, "the run claimed again", 30_000);
  await stillWaits(asked, "at a later claim");
  assert.equal(sent(), 1);
  assert.equal((await owner("POST", `/runs/${asked.runId}/approvals/${encodeURIComponent(asked.id)}`, { decision: "allow" })).status, 204);
  await follow(api, asked.runId, ["completed"], { deadlineMs: 60_000 });
  assert.equal(sent(), 2, "the person's answer ran it, once");
});

test("after a token's save, a message never lets the waiting call run", { timeout: 180_000 }, async (t) => {
  const { api, waiting, sent } = await opened(t);
  const { runId } = await waiting("first");
  assert.equal((await api("PUT", "/settings/tools", ALLOW)).status, 200);
  const message = await api("POST", `/runs/${runId}/messages`, { content: "How is it going?" });
  assert.ok(message.status < 300, JSON.stringify(message.body));
  const { rows } = await follow(api, runId, ["completed", "input_required"], { deadlineMs: 60_000 });
  assert.equal(sent(), 0, "not sent");
  assert.ok(!rows.some((row) => /as its setting allows it|Allowed by the tool's setting/.test(row.summary ?? "")), JSON.stringify(rows.map((row) => row.summary)));
});

test("the owner's save answers a waiting question; the same allow over a token's does not, and ask, then allow, does", { timeout: 180_000 }, async (t) => {
  const { api, owner, waiting, sent, stillWaits } = await opened(t);
  const first = await waiting("first");
  assert.equal((await owner("PUT", "/settings/tools", ALLOW)).status, 200);
  await follow(api, first.runId, ["completed"], { deadlineMs: 60_000 });
  assert.equal(sent(), 1, "the owner's save ran it");

  assert.equal((await owner("PUT", "/settings/tools", ASK)).status, 200);
  const second = await waiting("second");
  assert.equal((await api("PUT", "/settings/tools", ALLOW)).status, 200);
  // A value the save leaves as it was keeps its mark, whoever saves it.
  assert.equal((await owner("PUT", "/settings/tools", ALLOW)).status, 200);
  await stillWaits(second, "after the owner saved the token's allow as it was");
  assert.equal((await owner("PUT", "/settings/tools", ASK)).status, 200);
  await stillWaits(second, "at the owner's ask");
  assert.equal(sent(), 1);
  assert.equal((await owner("PUT", "/settings/tools", ALLOW)).status, 200);
  await follow(api, second.runId, ["completed"], { deadlineMs: 60_000 });
  assert.equal(sent(), 2, "the owner's own allow ran it");
});

test("a lost runner in between changes nothing: another runner's claim leaves the question waiting after a token's save, and after a save of no known writer; the owner's save lets it run", { timeout: 120_000 }, async (t) => {
  const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
  const { server, runners: [one, two], clock } = await stores({ runners: 2 });
  await saveToolSettings(server, { web_fetch: { permission: "ask" } }, "owner");
  await queue(server, "run-1");
  let ran = 0;
  const tools = { web_fetch: { name: "web_fetch", replaySafe: false, ask: false, run: async () => ((ran += 1), "the page") } };
  const script = [{ call: "web_fetch", args: { url: "https://example.com/a" } }, { sayLastResult: true }];
  const base = piAdapterSpec({ script, tools, hooks: { beforeIntent: async () => {}, beforeResult: async () => {} } }, { fetch: scriptedOrigin(script, []) });
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "asked-call-waits-"));
  const loopOn = (store) => createAdapterLoop(async (claim, spec) => ({ ...(await base(claim, spec)), gate: await adapterRunGate(store, claim, { kind: "agentic", body: { approvals: "ask" } }, root, undefined, { facts: undefined }) }));
  const runners = [startRunner({ store: one, createLoop: loopOn(one), name: "runner-a", ...TIMING })];
  t.after(() => Promise.all(runners.map((runner) => runner.close())));
  const row = () => server.runs.get("run-1");
  const settled = (state, past = 0) => until(async () => {
    const now = await row();
    return now.state === state && now.runner === null && now.epoch > past && now;
  }, `the run ${state}`, 30_000);
  const claimedAgain = async () => {
    const { epoch } = await row();
    await server.runs.wake("run-1");
    return settled("parked", epoch);
  };
  await settled("parked");
  runners[0].kill();
  await saveToolSettings(server, { web_fetch: { permission: "allow" } }, "program");
  clock.skewMs = TIMING.leaseMs * 2;
  runners.push(startRunner({ store: two, createLoop: loopOn(two), name: "runner-b", ...TIMING }));
  await claimedAgain();
  assert.equal(ran, 0, "the token's save");
  // Saved before the marks were kept.
  await server.settings.put(TOOL_SETTINGS_SAVED_BY_KEY, {});
  await claimedAgain();
  assert.equal(ran, 0, "no mark");
  const now = await row();
  const { entries } = await journalRecords(server.journal({ runId: "run-1", runner: "reader", epoch: now.epoch, until: 0, from: now.state }), BACKGROUND_CONTEXT);
  assert.ok(!entries.some((entry) => entry.kind === "agentrun.answer"), "nothing answered it");
  await saveToolSettings(server, { web_fetch: { permission: "ask" } }, "owner");
  await saveToolSettings(server, { web_fetch: { permission: "allow" } }, "owner");
  await server.runs.wake("run-1");
  await settled("ended");
  assert.equal(ran, 1, "the owner's save");
});

test("each value keeps the mark of who saved it: a changed or removed one takes its saver's, an unchanged one keeps its own, and a value no save here wrote has none", async () => {
  const { server } = await stores({ runners: 1 });
  const marks = async () => Object.fromEntries(Object.entries(await loadSavedBy(server)).map(([key, { permission }]) => [key, permission.by]));
  await server.settings.put(TOOL_SETTINGS_KEY, { bash: { permission: "ask" } });
  await saveToolSettings(server, { bash: { permission: "ask" }, web_fetch: { permission: "allow" }, read: { permission: "allow" } }, "program");
  assert.deepEqual(await marks(), { web_fetch: "program", read: "program" }, "bash was there before");
  await saveToolSettings(server, { bash: { permission: "ask" }, web_fetch: { permission: "allow" }, web_search: { provider: "off" } }, "owner");
  assert.deepEqual(await marks(), { web_fetch: "program", read: "owner" }, "removed by the owner; a provider alone is no permission");
  await saveToolSettings(server, { web_fetch: { permission: "allow" } });
  assert.deepEqual(await marks(), { web_fetch: "program", read: "owner", bash: "program" }, "no writer named counts as a program");
});

test("which saves answer a question: every setting that decides the tool is the owner's as it stands now", async () => {
  const { server } = await stores({ runners: 1 });
  const saves = async (...each) => {
    await server.settings.put(TOOL_SETTINGS_KEY, {});
    await server.settings.put(TOOL_SETTINGS_SAVED_BY_KEY, {});
    for (const [by, map] of each) await saveToolSettings(server, map, by);
  };
  const answered = async (tool, { named = [], ...rest } = {}) => ownerAnswers({ tool, named }, { server: (await loadToolSettings(server)).settings, savedBy: await loadSavedBy(server), ...rest });
  const wildcard = { "mcp:fake/*": { permission: "allow" } };
  await saves(["owner", wildcard]);
  assert.equal(await answered(NOTE), true, "the owner's server-wide allow");
  await saves(["program", wildcard]);
  assert.equal(await answered(NOTE), false, "a token's");
  await saves(["program", wildcard], ["owner", { ...wildcard, ...ALLOW }]);
  assert.equal(await answered(NOTE), true, "the tool's own allow, the owner's, decides it");
  await saves(["owner", { ...wildcard, ...ASK }], ["program", wildcard]);
  assert.equal(await answered(NOTE), false, "a token took the tool's own ask away");
  await saves(["owner", { web_fetch: { permission: "ask" } }], ["owner", {}]);
  assert.equal(await answered("web_fetch"), true, "the owner took the ask away");
  await saves(["owner", { web_fetch: { permission: "ask" } }], ["program", {}]);
  assert.equal(await answered("web_fetch"), false, "a token took it away");
  assert.equal(await answered("web_search"), false, "nothing saved answers nothing");
  await saves(["owner", { bash: { permission: "allow" } }]);
  assert.equal(await answered("bash_output"), true, "a shell tool is held to bash's setting");
  await saves(["program", { "mcp:fake/*": { allow_reads: true } }]);
  assert.equal(await answered(NOTE, { effectOf: () => "read" }), false, "a token's Allow reads");
  await saves(["owner", { "mcp:fake/*": { allow_reads: true } }]);
  assert.equal(await answered(NOTE, { effectOf: () => "read" }), true, "the owner's");
  assert.equal(await answered(NOTE, { effectOf: () => "write" }), false, "a write still asks");
  // Each of a server's two values has its own mark: a save of one never vouches for the other.
  const both = { "mcp:fake/*": { permission: "allow", allow_reads: true } };
  await saves(["program", wildcard], ["owner", both]);
  assert.equal(await answered(NOTE), false, "the owner turned Allow reads on over a token's allow");
  assert.equal(await answered(NOTE, { effectOf: () => "read" }), false, "the allow is what lets a read run too");
  await saves(["owner", wildcard], ["program", both]);
  assert.equal(await answered(NOTE), true, "a token's Allow reads takes nothing from the owner's allow");
  await saves(["owner", ALLOW]);
  assert.equal(await answered(NOTE, { agent: ASK }), false, "the agent's own ask stands");
  // A learned workflow's question is about the actions its card named.
  assert.equal(await answered("learned_workflow", { named: [NOTE] }), true);
  assert.equal(await answered("learned_workflow", { named: [NOTE, "mcp:fake/add"] }), false, "each of them");
  // The settings changed with no mark written: by a server of a version before, or a save cut half way.
  await server.settings.put(TOOL_SETTINGS_KEY, wildcard);
  assert.equal(await answered(NOTE), false, "a mark of another value than the setting's");
  await server.settings.put(TOOL_SETTINGS_KEY, ALLOW);
  for (const row of ["not marks", { [NOTE]: "owner" }, { [NOTE]: { permission: { by: "someone", value: "allow" } } }]) {
    await server.settings.put(TOOL_SETTINGS_SAVED_BY_KEY, row);
    assert.equal(await answered(NOTE), false, JSON.stringify(row));
  }
});
