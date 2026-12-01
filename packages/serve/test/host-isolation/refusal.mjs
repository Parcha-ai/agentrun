// The refusal suites, for the harnesses whose agent runs shell and file tools of its own on the server's host (an ACP
// recipe that declares no `ownTools: "none"`: Cursor's, Antigravity's). Their model is their vendor's own service, so no
// loopback model drives a run of them; what is held instead is that a server that serves others (API-only, a public URL,
// or bound past loopback) never starts their agent process at all. Run under strace by run.mjs, on own-tools-table.mjs,
// where a claimed run of either starts `node <FAKE_ACP_AGENT>` as its agent.
//
// The run (run.mjs <harness>): on servers that serve others, nothing of the agent starts.
//   - exec (the primary assertion): no process in the trace is the agent's (the fake agent, or a binary named for the
//     harness).
//   - The save on an API-only server, and on one with a public URL, is refused: 422, in the refusal's words.
//   - An agent saved on loopback, its data then served API-only: its run's start is 409 agent_not_runnable, in the words.
//   - A run queued on loopback (no runner there), then claimed by the runner beside the API-only server: it ends failed,
//     in the words.
// The control (run.mjs <harness> --control): the same agent on a loopback server with no public URL is not refused, its
// run completes, and the exec check sees its agent process start, so the check is not blind and the rule keys on
// serving others rather than on the harness alone.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FAKE_ACP_AGENT } from "@parcha/agentrun-harness-acp/testing";
import { agent, scratch, serve } from "../support.mjs";
import { readTrace } from "./trace.mjs";

/** The refusal's stable words (harness-table.ts ownHostToolsRefusal). */
export const HOST_SHELL = "runs its own shell and file tools on the server's host";

const TABLE = new URL("./own-tools-table.mjs", import.meta.url).pathname;
const AGY = new URL("../../../run-adapters-acp/recipes/bundled/antigravity.json", import.meta.url).pathname;

/** The agent processes in `trace`: the fake agent own-tools-table.mjs starts, or any binary named for `harness`. */
export function agentStarts(trace, harness) {
  const named = harness === "cursor" ? /(^|\/)(cursor-agent|cursor|agent)$/ : /(^|\/)(agy|antigravity)$/;
  return trace.execs.filter((e) => e.argv.some((a) => a === FAKE_ACP_AGENT || a.endsWith("/fake-agent.mjs")) || named.test(e.path)).map((e) => `agent process started: ${e.path} ${JSON.stringify(e.argv.slice(0, 3))}`);
}

async function final(server, runId, ends = ["completed", "failed", "stopped", "cancelled"]) {
  const end = Date.now() + 90_000;
  for (;;) {
    const { body } = await server.api("GET", `/runs/${runId}`);
    if (ends.includes(body.status)) return body;
    assert.ok(Date.now() < end, `run ${runId} is not ${ends.join(" or ")} after 90 s: ${JSON.stringify(body).slice(0, 600)}`);
    await new Promise((done) => setTimeout(done, 200));
  }
}

const words = (answer) => JSON.stringify(answer.body ?? answer);

export function refusalSuite({ harness }) {
  const mode = process.env.HOST_ISO_MODE === "control" ? "control" : "run";
  const recipes = harness === "antigravity" ? [AGY] : [];
  // Cursor runs here on the table's stand-in (own-tools-table.mjs). Antigravity is a recipe, loaded after any table and
  // run only once installed from its vendor's archive and through harness-check: here its run never starts on any server,
  // so its own control holds only that the rule keys on serving others, and the exec check's control is Cursor's.
  const runs = harness === "cursor";
  const base = { harnessTable: TABLE, harnessRecipes: recipes };
  const out = (name, value) => process.env.HOST_ISO_OUT && writeFileSync(join(process.env.HOST_ISO_OUT, `${harness}.${mode}.${name}.json`), JSON.stringify(value, null, 1));
  const facts = {};
  // Each harness's key, a fake one: a run with no key is refused before its agent starts, whatever the rule says.
  Object.assign(process.env, { CURSOR_API_KEY: "fake-test-key", ANTIGRAVITY_GEMINI_API_KEY: "fake-test-key" });

  if (mode === "control") {
    test(`${harness}: on a loopback server with no public URL (it serves no one else) the agent is saved and its run is not refused by the rule`, { timeout: 180_000 }, async (t) => {
      // Its data named, so the runner beside it reads the recipes from the same place (fauxEnvOf).
      const data = join(await scratch(t), "agents");
      const server = await serve(t, { ...base, data });
      const saved = await server.api("POST", "/agents", agent("own-here", { harness }));
      assert.equal(saved.status, 201, words(saved));
      const run = await server.api("POST", "/agents/own-here/runs", { input: { content: "Say hi." } });
      if (!runs) {
        // Refused by the step after the rule alone: not installed or not checked here, never in the rule's words.
        out("final", run.body);
        assert.deepEqual([run.status, run.body.error?.code], [409, "agent_not_runnable"], words(run));
        assert.match(run.body.error.message, /^HARNESS_NOT_(INSTALLED|CHECKED): /, words(run));
        assert.ok(!words(run).includes(HOST_SHELL), words(run));
        return;
      }
      assert.equal(run.status, 202, words(run));
      const ended = await final(server, run.body.run_id);
      out("final", ended);
      assert.equal(ended.status, "completed", words(ended).slice(0, 800));
      assert.ok(!words(ended).includes(HOST_SHELL));
    });
    test(`${harness}: oracle exec sees the control's agent process start`, { skip: runs ? false : "its run starts nowhere without its vendor's install and check: Cursor's control holds the exec check to fire" }, () => {
      const starts = agentStarts(readTrace(process.env.HOST_ISO_TRACE), harness);
      out("findings", { exec: starts });
      assert.ok(starts.length > 0, "oracle exec is blind: the control's agent ran and the trace shows no agent process");
    });
    return;
  }

  test(`${harness}: an API-only server refuses its agent at the save (an inline run's deploy), 422 in the refusal's words`, { timeout: 120_000 }, async (t) => {
    const server = await serve(t, { ...base, apiOnly: true, runner: false });
    // An API-only server saves an agent with an inline run (a backend's deploy): it serves no /agents route.
    const saved = await server.api("POST", "/runs", { external: { source: "conformance", kind: "agent", id: "own-api", version: 1 }, definition: { name: "own-api", instructions: "Answer.", skills: [], tools: [], harness }, input: { content: "Say hi." } });
    facts.apiOnlySave = saved.status;
    assert.equal(saved.status, 422, words(saved));
    assert.ok(words(saved).includes(HOST_SHELL), words(saved));
  });

  test(`${harness}: a server with a public URL refuses its agent at the save, in the same words`, { timeout: 120_000 }, async (t) => {
    const server = await serve(t, { ...base, runner: false, publicUrl: "https://agents.example.invalid" });
    const saved = await server.api("POST", "/agents", agent("own-pub", { harness }));
    facts.publicUrlSave = saved.status;
    assert.equal(saved.status, 422, words(saved));
    assert.ok(words(saved).includes(HOST_SHELL), words(saved));
  });

  test(`${harness}: an agent saved on loopback, its data then served API-only: its run's start is 409 agent_not_runnable, in the words`, { timeout: 180_000 }, async (t) => {
    const loopback = await serve(t, { ...base, runner: false });
    assert.equal((await loopback.api("POST", "/agents", agent("own-before", { harness }))).status, 201);
    await loopback.stop();
    const server = await serve(t, { ...base, apiOnly: true, data: loopback.data });
    const run = await server.api("POST", "/agents/own-before/runs", { input: { content: "Say hi." } });
    facts.runStart = run.status;
    if (run.status === 202) facts.runStartEnded = (await final(server, run.body.run_id)).status;
    assert.deepEqual([run.status, run.body.error?.code], [409, "agent_not_runnable"], words(run));
    assert.ok(words(run).includes(HOST_SHELL), words(run));
  });

  test(`${harness}: a run queued on loopback and claimed by the API-only server's runner ends failed, in the words`, { timeout: 180_000, skip: runs ? false : "no run of it can be queued here: its start is refused as not installed on any server" }, async (t) => {
    const loopback = await serve(t, { ...base, runner: false });
    assert.equal((await loopback.api("POST", "/agents", agent("own-queued", { harness }))).status, 201);
    const started = await loopback.api("POST", "/agents/own-queued/runs", { input: { content: "Say hi." } });
    assert.deepEqual([started.status, started.body.status], [202, "queued"], words(started));
    await loopback.stop();
    const server = await serve(t, { ...base, apiOnly: true, data: loopback.data });
    const run = await final(server, started.body.run_id);
    facts.queuedClaim = run.status;
    assert.equal(run.status, "failed", words(run).slice(0, 800));
    assert.ok((run.error?.message ?? "").includes(HOST_SHELL), JSON.stringify(run.error));
  });

  test(`${harness}: oracle exec finds no agent process started on a server that serves others`, () => {
    const starts = agentStarts(readTrace(process.env.HOST_ISO_TRACE), harness);
    out("findings", { exec: starts, facts });
    assert.deepEqual(starts, []);
  });
}
