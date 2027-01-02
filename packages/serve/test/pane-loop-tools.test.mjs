// What a pane (runner/pane-loop.ts) calls and spends: its web tools, its agent's repository, 1Password token, MCP
// servers and fal jobs, and its cap on model requests and paid calls (a raise of it: pane-loop.test.mjs). pane-loop-support.mjs sets each pane up.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { dropSchema, freshSchema, onPostgres, PG_URL } from "./store-target.mjs";
import { SEAL_KEY, RUN, scratch, until, test, storeTest, paneRun } from "./pane-loop-support.mjs";

const { openSqliteStore, openStore } = await import("../dist/store/index.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { ROLLOUT } = await import("../dist/runner/pane-loop.js");
const { CODEX_TUI_FLAG } = await import("../dist/attach-clis.js");
const { paneAttach, readAgentAttach } = await import("../dist/agent-attach.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");
const { paidPartsOverStore } = await import("../dist/store-view.js");
const { agentDirName } = await import("../dist/workspace/paths.js");
const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
const { paidRequest, paidLedger } = await import("../dist/paid-calls.js");
const { parallelSearchFee } = await import("@parcha/agentrun-web/server");
const { putSealedKey } = await import("../dist/server-keys.js");
const { runUsageOverStore } = await import("../dist/run-usage.js");
const { saveToolSettings } = await import("../dist/tool-plane.js");
const { descendantEnvs, filesUnder } = await import("./fixtures/descendants.mjs");
const { sealRunLaunch } = await import("../dist/store/seal.js");


test("a pane's web tools run on the server with the run's resolved tool plane, as a headless claim's do", { timeout: 120_000 }, async (t) => {
  const plane = { web_search: "firecrawl-keyless", web_fetch: "firecrawl-keyless" };
  const envs = [], calls = [];
  const webResult = { agentId: "agent-1", check: async q => { calls.push(q); return { verdict: "allow" }; } };
  const { logged, entries } = await paneRun(t, { launched: { plane }, hosted: { webResult, paneWeb: (env) => (envs.push(env), { web_search: async () => ({ ok: true, text: "" }), web_fetch: async () => ({ ok: true, text: "" }) }) } });
  await until(async () => (await entries()).some((e) => e.kind === ROLLOUT && e.data.text.includes('"mcp"')), `the session's MCP line mirrored: ${logged.join("\n")}`);
  assert.equal(envs.length, 1);
  assert.deepEqual(JSON.parse(envs[0][TOOL_PLANE_ENV]), plane, "the launch's plane is the web tools' env's");
  const { webOf } = await import("../dist/web-run.js");
  const web = webOf({ ...envs[0], AGENTRUN_PAGE_GUARD: "shadow" });
  await web.guardRead({ url: "https://public.example/page", form: "text", text: "PAGE-A" });
  assert.deepEqual(calls.map(q => [q.run_id, q.agent_id, q.result_text]), [[RUN, "agent-1", "PAGE-A"]]);
});

test("a pane's web tools get the web keys saved in Settings, as a headless run's web tools do", { timeout: 120_000 }, async (t) => {
  const envs = [];
  const setup = async (server) => {
    await putSealedKey(server, SEAL_KEY, "FIRECRAWL_API_KEY", "fc-saved-not-a-secret");
    await putSealedKey(server, SEAL_KEY, "PARALLEL_API_KEY", "parallel-saved-not-a-secret");
  };
  const { logged, entries } = await paneRun(t, { setup, launched: { plane: { web_search: "parallel", web_fetch: "firecrawl" } }, hosted: { paneWeb: (env) => (envs.push(env), { web_search: async () => ({ ok: true, text: "" }), web_fetch: async () => ({ ok: true, text: "" }) }) } });
  await until(async () => (await entries()).some((e) => e.kind === ROLLOUT && e.data.text.includes('"mcp"')), `the session's MCP line mirrored: ${logged.join("\n")}`);
  assert.equal(envs.length, 1);
  assert.equal(envs[0].FIRECRAWL_API_KEY, "fc-saved-not-a-secret", "the Firecrawl key saved in Settings reaches web_search and web_fetch");
  assert.equal(envs[0].PARALLEL_API_KEY, "parallel-saved-not-a-secret", "and Parallel's, where the plane hands it a tool, as a headless claim lays it");
  assert.deepEqual(JSON.parse(envs[0][TOOL_PLANE_ENV]), { web_search: "parallel", web_fetch: "firecrawl" });
});

/** A pane whose stand-in calls `tool` once through the agentrun MCP server, the server's settings `settings` and the
 *  launch's `quotas`: what the call answered, the web stub's calls, and the call's journal records. */
async function gatedCall(t, tool, { settings, quotas } = {}) {
  const ran = [];
  const stub = { web_search: async () => (ran.push("web_search"), { ok: true, text: "found" }), web_fetch: async () => (ran.push("web_fetch"), { ok: true, text: "page" }) };
  const { server, entries, logged } = await paneRun(t, {
    instructions: `Code. Then call ${tool}.`,
    setup: async (store) => void (settings && (await saveToolSettings(store, settings))),
    ...(quotas ? { launched: { tool_quotas: quotas } } : {}),
    hosted: { paneWeb: () => stub },
  });
  const said = () => logged.join("\n");
  const line = await until(async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((one) => JSON.parse(one)).find((one) => one.called), `the stand-in's call answered: ${said()}`);
  const records = (await entries()).filter((e) => e.kind === KINDS.callStart || e.kind === KINDS.callEnd).map((e) => e.data);
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  return { answer: line.answer, ran, records };
}

test("a pane's web call runs when the run's settings allow it, journaled done", { timeout: 120_000 }, async (t) => {
  const { answer, ran, records } = await gatedCall(t, "web_search");
  assert.deepEqual(ran, ["web_search"]);
  assert.match(answer, /found/);
  assert.deepEqual(records.map((r) => r.status ?? r.tool), ["agentrun.web_search", "done"]);
});

/** A capped pane whose stand-in calls web_search once, the search sending one paid request per fee of `fees` (each
 *  through paidRequest, as the web tools' providers do): each request's outcome (its charge, or the refusal's words), what
 *  each send was told, the call's id, and the run's entries and view once the pane has stopped. */
async function paidSearch(t, { capUsd, fees, collect }) {
  const outcomes = [];
  const sent = [];
  const stub = {
    web_search: async () => {
      if (collect) outcomes.push(await collect(paidLedger()).catch((e) => e.message));
      for (const fee of fees) {
        try {
          outcomes.push(await paidRequest(fee, async (heldUsd) => (sent.push(heldUsd), { billed: true })));
        } catch (error) {
          outcomes.push({ refused: error.message });
        }
      }
      return { ok: true, text: "found" };
    },
    web_fetch: async () => ({ ok: true, text: "page" }),
  };
  const { server, entries, logged } = await paneRun(t, { instructions: "Code. Then call web_search.", launched: { max_cost_usd: capUsd }, hosted: { paneWeb: () => stub } });
  const said = () => logged.join("\n");
  await until(async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((one) => JSON.parse(one)).find((one) => one.called), `the stand-in's call answered: ${said()}`);
  const callId = (await entries()).find((e) => e.kind === KINDS.callStart)?.data.callId;
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  // The run read's cost.tools_usd (server.ts, through runCostOverStore): null while the run is at work, its paid tool
  // spend once it has ended.
  const parts = await paidPartsOverStore(server, RUN);
  return { outcomes, sent, callId, entries: await entries(), parts, row: await server.runs.get(RUN) };
}

test("a live pane stop waits for an accepted price before its end", { timeout: 120_000 }, async t => {
  const { EndReports } = await import("@parcha/agentrun-kernel/kernel/cap");
  const price = Promise.withResolvers(), ready = Promise.withResolvers();
  const finish = EndReports.prototype.finish;
  t.mock.method(EndReports.prototype, "finish", function () {
    const done = finish.call(this);
    setImmediate(() => price.resolve(0.25));
    return done;
  });
  let reported;
  const { server, entries } = await paneRun(t, {
    instructions: "Code. Then call web_search.",
    launched: { max_cost_usd: 5, host_scope: { source: "sample", kind: "session", id: "example", version: "1" }, features: { live_usage_v1: true } },
    hosted: { paneWeb: () => ({
      web_search: async () => {
        const paid = paidLedger();
        await paid.admit({ id: "job", name: "search", holdUsd: 1, basis: "estimate" });
        await paid.settle("job", null, { awaitingCharge: { key: "receipt" } });
        reported = paid.amend("receipt", () => { ready.resolve(); return price.promise; });
        reported.catch(() => {});
        return { ok: true, text: "found" };
      },
      web_fetch: async () => ({ ok: true, text: "page" }),
    }) },
  });
  await ready.promise;
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", "pane stopped");
  assert.deepEqual((await entries()).filter(e => e.kind === "runner.charge").map(e => e.data.usd), [0.25]);
  assert.equal(await reported, 0.25);
  assert.equal((await paidPartsOverStore(server, RUN)).tools_usd, 0.25);
});

test("a pane forwards a later reported price to its paid session", { timeout: 120_000 }, async (t) => {
  const collect = async (paid) => {
    await paid.admit({ id: "job", name: "search", holdUsd: 1, basis: "estimate" });
    await paid.settle("job", null, { awaitingCharge: { key: "receipt" } });
    const reported = await paid.amend("receipt", () => 0.25);
    // Leaves room for the pane's model request but cannot fit if the first hold still counts.
    await paid.admit({ id: "next", name: "search", holdUsd: 4.5, basis: "estimate" });
    await paid.settle("next", 0);
    return reported;
  };
  const { outcomes, entries } = await paidSearch(t, { capUsd: 5, fees: [], collect });
  assert.deepEqual(outcomes, [0.25]);
  assert.deepEqual(entries.filter((e) => e.kind === "runner.charge").map((e) => e.data.usd), [0.25]);
});

test("a pane's paid web request is admitted on the run's cap, booked on the run's ledger under its call, and shows in tools_usd once the run has ended", { timeout: 120_000 }, async (t) => {
  const fee = parallelSearchFee(10);
  const { outcomes, sent, callId, entries, parts, row } = await paidSearch(t, { capUsd: 5, fees: [fee] });
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].refused, undefined, `admitted, not refused: ${JSON.stringify(outcomes[0])}`);
  assert.deepEqual(sent, [fee.usd], "sent once, at its price");
  // Its request on the run's paid-tools ledger, under the pane's call that made it.
  const asked = entries.filter((e) => e.kind === "runner.request" && e.data?.paid === true);
  assert.equal(asked.length, 1, `one paid request booked: ${JSON.stringify(asked.map((e) => e.data))}`);
  assert.equal(asked[0].data.call, callId, "booked under the call that sent it");
  assert.equal(asked[0].data.model, `paid:${fee.name}`);
  const key = entries.find((e) => e.kind === KINDS.sessionKey && e.data?.key === "paid-tools");
  assert.ok(key && String(asked[0].conversationId) === String(key.data.conversation), "in the run's paid-tools session, the one tools_usd reads");
  const tools = parts.tools_usd;
  assert.ok(typeof tools === "number" && Math.abs(tools - fee.usd) < 1e-9, `tools_usd is the search's price once the run has ended: ${JSON.stringify(parts)}`);
  assert.ok(typeof row.costUsd === "number" && row.costUsd >= tools - 1e-9, `the run's cost holds its tool spend: ${row.costUsd} >= ${tools}`);
});

test("a pane's paid web requests count against the run's cap: one past what the cap has left is refused in the cap's words and never sent", { timeout: 120_000 }, async (t) => {
  const fee = { name: "Test search", by: "parallel", usd: 3, basis: "a test's price" };
  const { outcomes, sent } = await paidSearch(t, { capUsd: 5, fees: [fee, fee] });
  assert.equal(outcomes[0].refused, undefined, `the first fits under $5: ${JSON.stringify(outcomes[0])}`);
  assert.equal(typeof outcomes[1].refused, "string", `the second, past what the first left, is refused: ${JSON.stringify(outcomes[1])}`);
  assert.doesNotMatch(outcomes[1].refused, /no run to book/, "by the run's cap, not for want of a ledger");
  assert.deepEqual(sent, [3], "the refused one was never sent");
});

/** A pane stopped while its paid search is still at its provider: the provider waits for its request's signal
 *  (`abortable`), or never answers at all. The entries once the stop has ended the run, the run read's tool spend, the
 *  run's row. */
async function stoppedMidSearch(t, { abortable, capped = true }) {
  const fee = { name: "Test search", by: "parallel", usd: 0.25, basis: "a test's price" };
  const stub = {
    web_search: async (_args, signal) => {
      await paidRequest(fee, () => new Promise((_resolve, reject) => {
        if (abortable) signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      })).catch(() => undefined);
      return { ok: true, text: "found" };
    },
    web_fetch: async () => ({ ok: true, text: "page" }),
  };
  const { server, entries, logged } = await paneRun(t, { instructions: "Code. Then call web_search.", launched: capped ? { max_cost_usd: 5 } : {}, hosted: { paneWeb: () => stub } });
  const said = () => logged.join("\n");
  await until(async () => (await entries()).some((e) => e.kind === "runner.request" && e.data?.paid === true), `the paid search sent: ${said()}`);
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`, 60_000);
  return { fee, all: await entries(), parts: await paidPartsOverStore(server, RUN), row: await server.runs.get(RUN) };
}

for (const [abortable, capped] of [[true, true], [false, true], [false, false]]) {
  test(`a${capped ? "" : "n uncapped"} pane stopped while its paid search is at a provider that ${abortable ? "stops when told" : "never answers"}: the search is settled at ${capped ? "its hold" : "the price it was sent at (no cap holds anything)"} before the run's end, which books it in its cost`, { timeout: 120_000 }, async (t) => {
    const { fee, all, parts, row } = await stoppedMidSearch(t, { abortable, capped });
    const asked = all.filter((e) => e.kind === "runner.request" && e.data?.paid === true);
    assert.equal(asked.length, 1);
    const settled = all.find((e) => e.kind === "runner.turn" && String(e.conversationId) === String(asked[0].conversationId) && e.data?.turn === asked[0].data.turn);
    assert.ok(settled, `the search is settled on the run's ledger: ${JSON.stringify(all.filter((e) => String(e.conversationId) === String(asked[0].conversationId)).map((e) => [e.kind, e.data]))}`);
    const end = all.findIndex((e) => e.kind === KINDS.end);
    assert.ok(end > all.indexOf(settled), "settled before the run's end is written");
    assert.ok(typeof parts.tools_usd === "number" && Math.abs(parts.tools_usd - fee.usd) < 1e-9, `at its hold, the most it may have charged: ${JSON.stringify(parts)}`);
    assert.ok(typeof row.costUsd === "number" && row.costUsd >= fee.usd - 1e-9, `the run's stored cost is known and holds it: ${row.costUsd}`);
  });
}

test("a pane's paid web request sent while its own model request is still out is judged beside that request and never waits on it: the request may need the search's answer to end", { timeout: 120_000 }, async (t) => {
  // The model request's answer is held open until the test lets it go, and the stand-in calls web_search meanwhile.
  let release;
  const released = new Promise((resolve) => (release = resolve));
  const answer = (res, n) => {
    if (n !== 1) return false;
    void released.then(() => {
      const events = [
        { type: "response.created", response: { id: "r1", object: "response", status: "in_progress" } },
        { type: "response.completed", response: { id: "r1", object: "response", status: "completed", usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 0 } } } },
      ];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
    });
  };
  const fee = { name: "Test search", by: "parallel", usd: 0.01, basis: "a test's price" };
  const outcomes = [];
  const stub = {
    web_search: async () => {
      try {
        outcomes.push(await paidRequest(fee, async () => ({ billed: true })));
      } catch (error) {
        outcomes.push({ refused: error.message });
      }
      return { ok: true, text: "found" };
    },
    web_fetch: async () => ({ ok: true, text: "page" }),
  };
  // A cap the model request's hold takes nearly all of: the search does not fit beside it.
  const { server, requests, logged } = await paneRun(t, { answer, instructions: "Code. Then call web_search. [fake: web call while the request is out]", launched: { max_cost_usd: 0.02 }, hosted: { paneWeb: () => stub } });
  t.after(() => release());
  const said = () => logged.join("\n");
  await until(() => requests.length === 1, `the model request is out: ${said()}`);
  // Answered by the cap while the request is still out, never left waiting for it.
  await until(() => outcomes.length === 1, `the search is answered while its model request is out: ${said()}`, 5_000);
  assert.equal(requests.length, 1, "the model request is still out");
  assert.equal(typeof outcomes[0].refused, "string", `refused, as it does not fit beside the request: ${JSON.stringify(outcomes[0])}`);
  assert.doesNotMatch(outcomes[0].refused, /no run to book/, "by the run's cap");
  release();
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

test("a pane's web call the server's settings deny is refused in the gate's words and never sent", { timeout: 120_000 }, async (t) => {
  const { answer, ran, records } = await gatedCall(t, "web_fetch", { settings: { web_fetch: { permission: "deny" } } });
  assert.deepEqual(ran, [], "the page was never read");
  assert.match(answer, /isError/);
  assert.deepEqual(records.map((r) => r.status ?? r.tool), ["agentrun.web_fetch", "refused"]);
  assert.match(records[1].output, /web_fetch/);
});

test("a pane's web call a setting puts to a person is refused, nothing sent: a pane's call has no one to ask", { timeout: 120_000 }, async (t) => {
  const { ran, records } = await gatedCall(t, "web_search", { settings: { web_search: { permission: "ask" } } });
  assert.deepEqual(ran, []);
  assert.deepEqual(records.map((r) => r.status ?? r.tool), ["agentrun.web_search", "refused"]);
  assert.match(records[1].output, /no one to ask/);
});

test("a pane's web call past the run's tool quota is refused in the quota's words, never sent", { timeout: 120_000 }, async (t) => {
  const { ran, records } = await gatedCall(t, "web_search", { quotas: [{ tools: ["web_search"], most: 0 }] });
  assert.deepEqual(ran, []);
  assert.deepEqual(records.map((r) => r.status ?? r.tool), ["agentrun.web_search", "refused"]);
  assert.match(records[1].output, /tool quota of at most/);
});

test("a pane of an agent with a repository: cloned into the agent's workspace at the claim, every thread told so, and Codex given the agentrun MCP server with its tools", { timeout: 120_000 }, async (t) => {
  const { git, gitHttp, pullRepo } = await import("./fixtures/git-http.mjs");
  const gh = join(scratch(t, "pane-gh"), "gh");
  const pull = pullRepo(gh, "acme/widgets");
  git(pull.bare, "config", "uploadpack.allowFilter", "true");
  // A public repository: this server has no GitHub App, so the clone is anonymous.
  const site = await gitHttp(t, gh);
  const { server, entries, logged, dir } = await paneRun(t, { launched: { repo: "acme/widgets" }, hosted: { githubWeb: site.url } });
  const said = () => logged.join("\n");
  const told = await until(async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((line) => line.mcp), `the session's MCP line mirrored: ${said()}`);
  assert.deepEqual(told.mcp, ["open_pull_request", "push_branch", "web_fetch", "web_search"], "Codex reached the server with the token its environment holds");
  assert.ok(told.instructions.startsWith("Code.\n\n"), `every thread is given the agent's own instructions first: ${JSON.stringify(told.instructions).slice(0, 120)}`);
  assert.match(told.instructions, /cloned the repository acme\/widgets/, "every thread is told what the claim made of the repository");
  assert.match(told.instructions, /push_branch/);
  const workspace = join(dir, "disk", "agents", agentDirName("agent-1"), "workspace");
  assert.equal(git(workspace, "symbolic-ref", "HEAD"), "refs/heads/main");
  assert.equal(git(workspace, "rev-parse", "HEAD"), pull.base);
  assert.equal(git(workspace, "remote", "get-url", "origin"), `${site.url}/acme/widgets.git`);
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

for (const policy of ["legacy", "strict"]) test(`a pane in a workspace started with github operator (${policy} command grants): trusted clone and revocation, push and pull request tools, and a separate command environment`, { timeout: 120_000 }, async (t) => {
  const { git, gitHttp, pullRepo } = await import("./fixtures/git-http.mjs");
  const { hookServer } = await import("./trigger-support.mjs");
  const { besideLearningJudge, writeLearningJudge } = await import("../dist/learning-judge.js");
  const { mintSecret } = await import("../dist/standard-webhooks.js");
  const gh = join(scratch(t, "pane-operator-gh"), "gh");
  const pull = pullRepo(gh, "acme/private");
  for (const [key, value] of [["uploadpack.allowFilter", "true"], ["uploadpack.allowAnySHA1InWant", "true"]]) git(pull.bare, "config", key, value);
  // A private repository: the git server takes only the operator's token. The workspace's run is withheld the server's
  // App, so nothing else could clone it.
  const token = `not-a-secret-${"pane-operator-token-0001"}`;
  const authorization = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  const site = await gitHttp(t, gh, { authorization });
  const hook = await hookServer(t, (res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token, expires_at: new Date(Date.now() + 3600_000).toISOString() })));
  const apiSeen = [];
  const github = createServer((req, res) => {
    apiSeen.push(`${req.method} ${req.url}`);
    if (req.url === "/graphql") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: { viewer: { login: "agentrun-faux[bot]", databaseId: 4242 } } }));
    res.writeHead(204).end();
  });
  await new Promise((resolve) => github.listen(0, "127.0.0.1", resolve));
  t.after(() => (github.closeAllConnections(), github.close()));
  const api = `http://127.0.0.1:${github.address().port}`;
  const shown = join(scratch(t, "pane-gh-shown"), "shown.txt");
  const { server, entries, logged, dir } = await paneRun(t, {
    workspace: "team:acme",
    hostEnv: { AGENTRUN_COMMAND_GRANTS: policy },
    instructions: `Code. [fake: run printenv GH_TOKEN into ${shown}]`,
    launched: { repo: "acme/private", github: "operator" },
    // The operator's token is checked against a GitHub of the test's own (the App's name, the token's revoke).
    hosted: { githubWeb: site.url, githubApi: api },
    setup: async (stored, data) => {
      await writeLearningJudge(stored.settings, { judged: false, relay: true });
      t.after(besideLearningJudge(data, { url: hook.url, secret: mintSecret() }));
    },
  });
  const said = () => logged.join("\n");
  const told = await until(async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((line) => line.mcp), `the session's MCP line mirrored: ${said()}`);
  assert.deepEqual(told.mcp, ["open_pull_request", "push_branch", "web_fetch", "web_search"], "the workspace's pane is offered the repository's tools");
  assert.deepEqual(told.github_env, [], "Codex's own environment is handed no GitHub variable: the token stays on the server's side");
  await until(() => existsSync(shown) && /exit \d+$/.test(readFileSync(shown, "utf8")), "the command ran through the exec-server relay");
  assert.equal(readFileSync(shown, "utf8"), policy === "strict" ? "exit 1" : `${"*".repeat(token.length)}\nexit 0`);
  assert.match(told.instructions, /cloned the repository acme\/private/);
  const workspace = join(dir, "disk", "agents", agentDirName("agent-1"), "workspace");
  assert.equal(git(workspace, "rev-parse", "HEAD"), pull.base, "cloned at the default branch's tip");
  assert.equal(git(workspace, "remote", "get-url", "origin"), `${site.url}/acme/private.git`, "origin is the plain URL, no credential in it");
  assert.ok(site.seen.some((request) => request.authorization === authorization), "the clone sent the operator's token");
  assert.ok(site.seen.every((request) => request.authorization === null || request.authorization === authorization), "and no other credential");
  assert.ok(hook.got.some((ask) => ask.sent.kind === "github_token"), "the token was asked of the launch hook");
  assert.match(said(), /reaches acme\/private with its operator's GitHub token, not the server's App/);
  const kept = readFileSync(join(workspace, ".git", "config"), "utf8");
  assert.ok(!kept.includes(token) && !kept.includes(authorization.slice("Basic ".length)), "nothing of the token is written into the workspace's repository");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  await until(async () => apiSeen.includes("DELETE /installation/token"), `the token is revoked at the test's GitHub: ${apiSeen.join(", ")}`);
  assert.ok(apiSeen.includes("POST /graphql"), "and its App was asked there");
});

// The same workspace run where the pane gets no operator token (operator-github.ts paneGetsOperatorToken): the operator is
// never asked, and a command the CLI starts has no GH_TOKEN. The run names a repository, so tokens the pane loop made by
// mistake are asked at its clone, also under a bash policy, where no command is handed them.
for (const [name, started, policy] of [
  ["a pane started with github operator under a bash policy", { github: "operator" }, "read-only"],
  ["a pane started without github operator", {}, undefined],
]) storeTest(`${name}: the operator is never asked for a token, and its command has no GH_TOKEN`, { timeout: 120_000 }, async (t) => {
  const { git, gitHttp, pullRepo } = await import("./fixtures/git-http.mjs");
  const { hookServer } = await import("./trigger-support.mjs");
  const { besideLearningJudge, writeLearningJudge } = await import("../dist/learning-judge.js");
  const { mintSecret } = await import("../dist/standard-webhooks.js");
  const schema = onPostgres ? await freshSchema() : undefined;
  const gh = join(scratch(t, "pane-no-operator-gh"), "gh");
  const pull = pullRepo(gh, "acme/widgets");
  git(pull.bare, "config", "uploadpack.allowFilter", "true");
  const site = await gitHttp(t, gh);
  const token = `not-a-secret-${"pane-operator-token-0002"}`;
  const hook = await hookServer(t, (res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token, expires_at: new Date(Date.now() + 3600_000).toISOString() })));
  // A GitHub of the test's own, so a token given by mistake is never taken to the real one.
  const github = createServer((_req, res) => res.writeHead(204).end());
  await new Promise((resolve) => github.listen(0, "127.0.0.1", resolve));
  t.after(() => (github.closeAllConnections(), github.close()));
  const shown = join(scratch(t, "pane-no-operator-shown"), "shown.txt");
  const { server, logged } = await paneRun(t, {
    workspace: "team:acme",
    instructions: `Code. [fake: run printenv GH_TOKEN into ${shown}]`,
    launched: { repo: "acme/widgets", ...started },
    hosted: { githubWeb: site.url, githubApi: `http://127.0.0.1:${github.address().port}` },
    ...(policy ? { revised: async () => ({ body: { toolSettings: { bash: { policy } } } }) } : {}),
    storeOpen: (options) => openStore({ ...options, url: PG_URL ?? "", env: { ...process.env, ...(schema && { AGENTRUN_STORE_SCHEMA: schema }) } }),
    setup: async (stored, data) => {
      await writeLearningJudge(stored.settings, { judged: false, relay: true });
      t.after(besideLearningJudge(data, { url: hook.url, secret: mintSecret() }));
    },
  });
  if (schema) t.after(() => dropSchema(schema));
  const said = () => logged.join("\n");
  await until(() => existsSync(shown) && /exit \d+$/.test(readFileSync(shown, "utf8")), `the command ran through the exec-server relay: ${said()}`);
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  assert.equal(hook.got.filter((ask) => ask.sent.kind === "github_token").length, 0, "the operator was never asked for a token");
  assert.equal(readFileSync(shown, "utf8"), "exit 1", "the command's environment holds no GH_TOKEN");
});

// A pane run started with its own 1Password token (onepassword/run-token.ts): the claim carries it into the run's
// redactor before the CLI starts and hands it to each command the CLI starts in the sandbox, cut from what the CLI is
// shown; under a bash policy it is carried and handed to no command. `printenv` runs in the stand-in exec-server with the
// environment the relay sent it, and the stand-in app-server writes what came back of it as Codex would show it.
async function paneWithRunToken(t, policy, hostEnv) {
  const token = `ops_pane-run-token-${"x9Kq2".repeat(8)}`;
  const shown = join(scratch(t, "pane-op-shown"), "shown.txt");
  const { server, entries, logged } = await paneRun(t, {
    hostEnv,
    handed: { onepassword: token },
    // The token in the thread as a person who pasted it into the conversation would leave it there.
    instructions: `Code. [fake: run printenv OP_SERVICE_ACCOUNT_TOKEN into ${shown}] Pasted: ${token}`,
    ...(policy ? { revised: async () => ({ body: { toolSettings: { bash: { policy } } } }) } : {}),
  });
  const said = () => logged.join("\n");
  await until(() => existsSync(shown) && /exit \d+$/.test(readFileSync(shown, "utf8")), `the command's output reached the CLI: ${said()}`);
  const mirrored = await until(async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((line) => line.instructions), `the thread's instructions line mirrored: ${said()}`);
  const journal = JSON.stringify(await entries());
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  return { token, shown: readFileSync(shown, "utf8"), mirrored, journal, said: said() };
}

test("a pane started with its own 1Password token: the command its CLI starts in the sandbox gets it, the CLI is shown it as *s, and the run's journal holds none of it", { timeout: 120_000 }, async (t) => {
  const { token, shown, mirrored, journal, said } = await paneWithRunToken(t);
  assert.equal(shown, `${"*".repeat(token.length)}\nexit 0`, "the command had the token; the CLI was sent *s of its length");
  assert.match(mirrored.instructions, /Pasted: \S/, "the thread's line holding the token reached the journal");
  assert.ok(!journal.includes(token), "the journal cuts the token the run's redactor carries");
  assert.ok(!said.includes(token), "nor does the runner's log hold it");
});

test("strict command grants keep the run's 1Password token out of a pane command and redact it from the journal", { timeout: 120_000 }, async (t) => {
  const { token, shown, journal } = await paneWithRunToken(t, undefined, { AGENTRUN_COMMAND_GRANTS: "strict" });
  assert.equal(shown, "exit 1");
  assert.ok(!journal.includes(token));
});

test("a pane under a bash policy started with its own 1Password token: no command it starts gets the token, and the journal still holds none of it", { timeout: 120_000 }, async (t) => {
  const { token, shown, journal } = await paneWithRunToken(t, "read-only");
  assert.equal(shown, "exit 1", "printenv found no token in the command's environment");
  assert.ok(!journal.includes(token), "carried into the run's redactor all the same");
});

// A message that replaces the run's own 1Password token while a pane's claim is still set up (its run and revision read,
// its sandbox, its CLI) reaches the run's next claim: this claim's commands and lease share the token it started with.
test("a pane whose run's token is replaced while its claim is set up uses, for this claim, the token it started with; the next claim gets the replacement", { timeout: 120_000 }, async (t) => {
  const { claimRunToken, dropLease } = await import("../dist/onepassword/lease.js");
  const first = `ops_pane-first-token-${"a1B2c".repeat(8)}`;
  const replacement = `ops_pane-later-token-${"d3E4f".repeat(8)}`;
  let held = first;
  let runs;
  let revisions = 0;
  const { store, requests } = await paneRun(t, {
    handed: { onepassword: first },
    // The runner's store reads the run's launch as the server holds it at each read: its token is the one held then. A
    // message lands as the pane's claim reads the run's revision in its setup: the launch holds the replacement from there
    // on.
    storeOpen: async (options) => {
      const opened = await openSqliteStore(options);
      if (options.role === "runner") {
        const read = opened.runs.launch.bind(opened.runs);
        opened.runs.launch = async (id) => {
          const now = held;
          return { ...(await read(id)), sealed: sealRunLaunch(SEAL_KEY, id, { onepassword: now }) };
        };
        const revision = opened.agents.revision.bind(opened.agents);
        opened.agents.revision = async (id) => {
          revisions += 1;
          // The runner reads the revision once as it takes the claim; the second read is the pane's own, in its setup.
          if (revisions === 2) held = replacement;
          return revision(id);
        };
        runs = opened.runs;
      }
      return opened;
    },
  });
  await until(() => requests.length > 0, "the pane's CLI started on its claim");
  assert.equal(held, replacement, "the replacement landed while the claim was set up");
  assert.ok(revisions >= 2, "the pane read its revision in its setup");
  const claim = { runId: RUN, epoch: (await store.runs.get(RUN)).epoch };
  // The claim's token, read from its open while the claim still holds it: the one its commands and its lease share.
  assert.ok((await claimRunToken(claim, { runs, sealKey: SEAL_KEY })) === first, "SETUP (pane): the claim holds the token it started with, never the replacement");
  const next = { runId: RUN, epoch: claim.epoch + 1 };
  assert.ok((await claimRunToken(next, { runs, sealKey: SEAL_KEY })) === replacement, "the next claim opens the replacement");
  dropLease(next);
});

/** An MCP server on loopback (fixtures/fake-mcp-server.mjs) saved on the server as `name`, and a revision granted its add,
 *  pinned as a save pins it (with the owner's `prices`, when given), with `body` beside (unattended by default: its calls
 *  need no person's approval). `fake.log` holds what reached it. */
async function agentMcp(t, name = "calc", body = { approvals: "never" }, prices) {
  const { startFakeMcp } = await import("./fixtures/fake-mcp-server.mjs");
  const { mcpServersOverStore } = await import("../dist/mcp-servers-store.js");
  const token = `not-a-secret-${"pane-agent-mcp-bearer"}`;
  const fake = await startFakeMcp({ token });
  t.after(() => fake.close());
  const revised = async (server) => {
    const registry = mcpServersOverStore(server, { AGENTRUN_SEAL_KEY: SEAL_KEY.toString("base64") }, "test");
    registry.attach("http://127.0.0.1:9", "http://127.0.0.1:9", true); // key-gate: loopback-rule a local install's own address in a test, never an endpoint
    t.after(() => registry.close());
    await registry.save(name, { url: fake.url, auth: { type: "bearer", token }, ...(prices ? { prices } : {}) });
    const row = await server.mcp.server(name);
    const mcpPin = { [name]: { url: row.url, tools: row.tools.map(({ input_schema, ...tool }) => ({ ...tool, inputSchema: input_schema })), ...(row.prices ? { prices: row.prices } : {}) } };
    return { body: { tools: [`mcp:${name}/add`], ...body }, mcpPin };
  };
  const calls = () => fake.log.filter((entry) => entry.method === "tools/call" && entry.tool === "add");
  return { fake, revised, calls, token };
}

test("a Codex pane of an agent with an MCP server: Codex is given the server under its own name, on the pane's token, and a call of its tool reaches it through the run's gateway, the call journaled", { timeout: 120_000 }, async (t) => {
  const { revised, calls, token } = await agentMcp(t);
  const { entries, logged, dir } = await paneRun(t, { revised, hosted: { mcpLoopback: true } });
  const said = () => logged.join("\n");
  const lines = async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const told = await until(async () => (await lines()).find((line) => line.server), `the agent's MCP server reached through the pane: ${said()}`);
  assert.deepEqual(told, { server: "calc", tools: ["add"], add: "5" }, "listed under its name, only what the agent is granted, and its call answered by the server");
  assert.equal(calls().length, 1, "the call reached the agent's server once");
  assert.ok(calls().every((call) => call.authorization), "with the server's own credential, which the session never held");
  const journal = await entries();
  const start = journal.find((e) => e.data?.tool === "calc.add");
  assert.deepEqual(start?.data.input, { a: 2, b: 3 }, `the call is journaled: ${journal.map((e) => e.kind).join(",")}`);
  assert.deepEqual(journal.filter((e) => e.data?.callId === start.data.callId).map((e) => e.data.status ?? "started"), ["started", "done"]);

  // The server's credential reaches nothing Codex holds: app-server's environment (which holds the pane's token, by its
  // variable), its config or any file of the pane's data, the run's journal.
  const envs = descendantEnvs("fake-codex-app-server.mjs");
  if (envs !== undefined) {
    assert.ok(envs.length >= 1, "app-server's process is this test's");
    assert.ok(envs.some((env) => env.includes("AGENTRUN_PANE_MCP_TOKEN=")), "app-server holds the pane's token");
    for (const env of envs) assert.ok(!env.includes(token), "app-server's environment holds no server credential");
  }
  for (const path of filesUnder(dir)) {
    let bytes;
    try {
      bytes = readFileSync(path);
    } catch {
      continue;
    }
    assert.ok(!bytes.includes(token), `${path} holds the server's credential`);
  }
  assert.ok(!JSON.stringify(journal).includes(token), "nor the run's journal");
});

test("mcp_grants on a server-token start reach the Codex pane with the run's credential and the definition's limits", { timeout: 120_000 }, async (t) => {
  const { agent, serve, withEnv } = await import("./support.mjs");
  const { startFakeMcp } = await import("./fixtures/fake-mcp-server.mjs");
  const boxKey = "fake-pane-computer";
  withEnv(t, {
    [CODEX_TUI_FLAG]: "1", AGENTRUN_SEAL_KEY: SEAL_KEY.toString("base64"),
    AGENTRUN_ARCHIL_REGION: "aws-us-east-1", ARCHIL_API_KEY: boxKey, E2B_API_KEY: boxKey,
  }, ["AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE"]);
  const { api, data, store } = await serve(t, { runner: false });
  const saved = await startFakeMcp();
  const listing = "fake-listing-credential";
  const credential = "fake-personal-pane-credential";
  let expected = listing;
  const extra = await startFakeMcp({ token: (value) => value === `Bearer ${expected}` });
  t.after(() => Promise.all([saved.close(), extra.close()]));
  const save = async (name, url, auth, prices) => {
    const reply = await api("PUT", `/settings/mcp-servers/${name}`, { url, auth, prices });
    assert.equal(reply.status, 200, JSON.stringify(reply.body.error));
  };
  const auth = { type: "per_run", headers: { authorization: `Bearer ${listing}` } };
  await save("shared", saved.url, { type: "none" });
  await save("blocked", saved.url, { type: "none" });
  await save("personal", extra.url, auth, { paid: 0, delete_thing: 0.01 });
  await save("disconnected", extra.url, auth);
  expected = credential;
  const made = await api("POST", "/agents", agent("coder", {
    approvals: "never", computer: { kind: "sandbox", provider: "e2b" }, tools: ["mcp:shared/slow_write"],
  }));
  assert.equal(made.status, 201, JSON.stringify(made.body.error));
  const start = await api("POST", "/agents/coder/runs", {
    input: { content: "" }, pane: "codex",
    mcp_grants: [
      { server: "shared" }, // The definition's narrower grant wins.
      { server: "personal", tools: ["add", "add"] },
      { server: "personal", tools: ["paid", "add"] },
      { server: "blocked" },
      { server: "disconnected" },
    ],
    mcp_auth: { personal: { headers: { authorization: `Bearer ${credential}` } } },
    tool_settings: { "mcp:blocked/add": { permission: "deny" } },
  }, { "AgentRun-Caller": "reader" });
  assert.equal(start.status, 202, JSON.stringify(start.body.error));
  const runId = start.body.run_id;
  const launch = (await store.runs.launch(runId)).body;
  assert.ok(!JSON.stringify(launch).includes(credential));
  assert.ok(!JSON.stringify(launch).includes(listing));
  assert.deepEqual(launch.pane_mcp_pin.personal.prices, { paid: 0 }, "the selected tools keep even a zero price");
  assert.deepEqual(Object.keys((await store.mcp.pin(runId)).body), ["shared"], "the revision pin is unchanged");
  const unauthenticated = await api("POST", "/agents/coder/runs", {
    input: { content: "" }, pane: "codex", mcp_grants: [{ server: "personal" }],
  }, { authorization: `Bearer ${credential}` });
  assert.deepEqual([unauthenticated.status, unauthenticated.body.error?.code], [401, "unauthenticated"], "the run's key cannot start a pane");

  // A refresh between start and claim must not widen even a whole-server grant.
  saved.tools.later = saved.tools.add;
  const refreshed = await api("POST", "/settings/mcp-servers/blocked/refresh");
  assert.equal(refreshed.status, 200);
  assert.deepEqual(refreshed.body.added, ["later"]);
  const { entries, logged, runner } = await paneRun(t, { started: { data, store, runId }, hosted: { mcpLoopback: true } });
  try {
    const servers = await until(async () => {
      const lines = (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line));
      const listed = lines.filter((line) => line.server);
      return listed.length >= 3 && listed;
    }, "Codex listed the agent's server and both connected extra servers");
    const byName = Object.fromEntries(servers.map((line) => [line.server, line]));
    assert.deepEqual(Object.keys(byName).sort(), ["blocked", "personal", "shared"]);
    assert.deepEqual(byName.shared.tools, ["slow_write"]);
    assert.deepEqual(byName.personal.tools, ["add", "paid"]);
    assert.equal(byName.personal.add, "5");
    assert.deepEqual(byName.blocked.tools, ["add", "delete_thing", "paid", "slow_write"]);
    assert.match(byName.blocked.add, /mcp:blocked\/add/);
    assert.equal(saved.log.filter((row) => row.method === "tools/call").length, 0, "a run deny still gates the extra server");
    assert.equal(extra.log.filter((row) => row.method === "tools/call" && row.authorization).length, 1);
    assert.ok(logged.some((line) => line.includes("disconnected")), "the server without mcp_auth was left out");
    const shown = JSON.stringify([start.body, await entries(), logged]);
    assert.ok(!shown.includes(credential) && !shown.includes(listing));
  } finally {
    await runner.close();
  }
});

/** A Codex pane of an agent with an MCP server (agentMcp's `body`) whose session calls its add, on `launched`: what the call
 *  answered, how many calls reached the server, and the call's journal records. */
async function agentMcpCall(t, body, launched = {}) {
  const { revised, calls } = await agentMcp(t, "calc", body);
  const { entries, logged } = await paneRun(t, { revised, launched, hosted: { mcpLoopback: true } });
  const lines = async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const told = await until(async () => (await lines()).find((line) => line.server), `the agent's MCP server reached through the pane: ${logged.join("\n")}`);
  const journal = await entries();
  const start = journal.find((e) => e.data?.tool === "calc.add");
  return { answer: told.add, sent: calls().length, statuses: journal.filter((e) => e.data?.callId === start?.data.callId).map((e) => e.data.status ?? "started") };
}

test("a Codex pane's call of an agent's MCP tool passes the run's one gate first, the web tools' own: one that asks a person is refused in words, since a pane's call has no one to ask, journaled refused, nothing sent", { timeout: 120_000 }, async (t) => {
  const { answer, sent, statuses } = await agentMcpCall(t, {});
  assert.match(answer, /^mcp:calc\/add is set to ask a person first.*a pane's call has no one to ask: it was not run\.$/);
  assert.equal(sent, 0, "nothing sent");
  assert.deepEqual(statuses, ["started", "refused"]);
});

test("a Codex pane's call of an agent's MCP tool a setting denies is refused in the deny's words, nothing sent", { timeout: 120_000 }, async (t) => {
  const { answer, sent, statuses } = await agentMcpCall(t, { approvals: "never", toolSettings: { "mcp:calc/add": { permission: "deny" } } });
  assert.match(answer, /mcp:calc\/add/);
  assert.doesNotMatch(answer, /^5$/);
  assert.equal(sent, 0, "nothing sent");
  assert.deepEqual(statuses, ["started", "refused"]);
});

test("a Codex pane's calls of an agent's MCP tool count against the run's tool quotas, as its web calls do: one past the quota is refused in the quota's words, nothing sent", { timeout: 120_000 }, async (t) => {
  const { answer, sent, statuses } = await agentMcpCall(t, { approvals: "never" }, { tool_quotas: [{ tools: ["mcp:calc/add"], most: 0 }] });
  assert.match(answer, /tool quota of at most/);
  assert.equal(sent, 0, "nothing sent");
  assert.deepEqual(statuses, ["started", "refused"]);
});

/** A capped Codex pane whose session calls the agent's server's add, its owner's price `price`: what the call answered,
 *  how many calls reached the server, the call's journal records and id, the paid requests booked on the run's ledger, and
 *  the run read's tool spend once the pane has stopped. */
async function pricedMcpCall(t, price) {
  const { revised, calls } = await agentMcp(t, "calc", { approvals: "never" }, { add: price });
  const { server, entries, logged } = await paneRun(t, { revised, launched: { max_cost_usd: 5 }, hosted: { mcpLoopback: true } });
  const said = () => logged.join("\n");
  const lines = async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const told = await until(async () => (await lines()).find((line) => line.server), `the agent's MCP server reached through the pane: ${said()}`);
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  const journal = await entries();
  const start = journal.find((e) => e.data?.tool === "calc.add");
  return {
    answer: told.add,
    sent: calls().length,
    callId: start?.data.callId,
    statuses: journal.filter((e) => e.data?.callId === start?.data.callId).map((e) => e.data.status ?? "started"),
    booked: journal.filter((e) => e.kind === "runner.request" && e.data?.paid === true),
    parts: await paidPartsOverStore(server, RUN),
  };
}

test("a Codex pane's call of an agent's MCP tool priced at $0 runs, booked on the run's ledger under its call at $0: never refused for want of a run", { timeout: 120_000 }, async (t) => {
  const { answer, sent, callId, statuses, booked, parts } = await pricedMcpCall(t, 0);
  assert.equal(answer, "5", "the server's answer, not a refusal");
  assert.equal(sent, 1);
  assert.deepEqual(statuses, ["started", "done"]);
  assert.equal(booked.length, 1, `one paid request booked: ${JSON.stringify(booked.map((e) => e.data))}`);
  assert.equal(booked[0].data.call, callId, "under the pane's call that sent it");
  assert.equal(parts.tools_usd, 0, `nothing spent: ${JSON.stringify(parts)}`);
});

test("a Codex pane's call of an agent's priced MCP tool is booked on the run's ledger under its call at its price, and shows in tools_usd once the run has ended", { timeout: 120_000 }, async (t) => {
  const { answer, sent, callId, statuses, booked, parts } = await pricedMcpCall(t, 0.05);
  assert.equal(answer, "5");
  assert.equal(sent, 1);
  assert.deepEqual(statuses, ["started", "done"]);
  assert.equal(booked.length, 1, `one paid request booked: ${JSON.stringify(booked.map((e) => e.data))}`);
  assert.equal(booked[0].data.call, callId);
  assert.ok(typeof parts.tools_usd === "number" && Math.abs(parts.tools_usd - 0.05) < 1e-9, `tools_usd is the tool's price: ${JSON.stringify(parts)}`);
});

const LTX = "lightricks/ltx-2.5/text-to-video/fast";
const KLING = "fal-ai/kling-video/v2.5-turbo/pro/text-to-video";
const FAL_REQUEST = "00000000-0000-4000-8000-0000000000b2";
const asText = (body) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });

/** A fake fal server (fal-estimated-mcp-run.test.mjs's) saved with the toolkit fal and pinned with fal's meter, and a capped
 *  Codex pane of an agent granted its submit_job whose session submits `job` once and never waits for it, then is stopped:
 *  how many submits reached the server, the paid turns booked on the run's paid-tools session, the runner's log lines
 *  about settles, and the run's tool lines. `pricing`: get_pricing's answer. `journalOf`: the claim's journal, as handed. */
async function falJobAtStop(t, { job, pricing, journalOf }) {
  const { startFakeMcp } = await import("./fixtures/fake-mcp-server.mjs");
  const { mcpServersOverStore } = await import("../dist/mcp-servers-store.js");
  const token = `not-a-secret-${"pane-agent-fal-bearer"}`;
  const fake = await startFakeMcp({ token });
  t.after(() => fake.close());
  fake.tools.get_pricing = { description: "fal's price for an endpoint.", input: { type: "object", properties: { endpoint_id: { type: "string" } }, required: ["endpoint_id"], additionalProperties: false }, run: (args) => pricing ? pricing(args) : asText({ prices: [{ endpoint_id: args.endpoint_id, unit_price: 0.01, unit: "units", currency: "USD" }], next_cursor: null, has_more: false }) };
  fake.tools.submit_job = { description: "Submit a fal job.", input: { type: "object", properties: {} }, run: (args) => asText({ status: "submitted", endpoint_id: args.endpoint_id, request_id: FAL_REQUEST, has_result: false, submission_replayed: false, next_action: "call wait_for_jobs with this request_id" }) };
  fake.tools.wait_for_jobs = { description: "Wait for fal jobs.", input: { type: "object", properties: {} }, run: () => asText({ status: "resolved", all_terminal: true, jobs: [] }) };
  const revised = async (server) => {
    const registry = mcpServersOverStore(server, { AGENTRUN_SEAL_KEY: SEAL_KEY.toString("base64") }, "test");
    registry.attach("http://127.0.0.1:9", "http://127.0.0.1:9", true); // key-gate: loopback-rule a local install's own address in a test, never an endpoint
    t.after(() => registry.close());
    await registry.save("fal", { url: fake.url, auth: { type: "bearer", token }, toolkit: "fal" });
    const row = await server.mcp.server("fal");
    const tools = row.tools.filter((tool) => tool.name === "submit_job" || tool.name === "wait_for_jobs").map(({ input_schema, ...tool }) => ({ ...tool, inputSchema: input_schema }));
    return { body: { tools: ["mcp:fal/submit_job", "mcp:fal/wait_for_jobs"], approvals: "never" }, mcpPin: { fal: { url: row.url, tools, meter: "fal" } } };
  };
  const { server, entries, logged } = await paneRun(t, { revised, instructions: `Code. [fake: call submit_job ${JSON.stringify(job)}]`, launched: { max_cost_usd: 5 }, hosted: { mcpLoopback: true }, ...(journalOf ? { journalOf } : {}) });
  const said = () => logged.join("\n");
  const lines = async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  await until(async () => (await lines()).find((line) => line.server === "fal"), `the agent's fal server reached through the pane: ${said()}`);
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  const journal = await entries();
  const paid = journal.filter((e) => e.kind === RUNNER_RECORDS.request && e.data?.paid === true);
  const inPaid = new Set(paid.map((e) => String(e.conversationId)));
  const usage = await runUsageOverStore(server, RUN);
  return {
    submits: fake.log.filter((entry) => entry.method === "tools/call" && entry.tool === "submit_job").length,
    held: paid.map((e) => e.data.heldUsd ?? null),
    turns: journal.filter((e) => e.kind === RUNNER_RECORDS.turn && inPaid.has(String(e.conversationId))).map((e) => e.data),
    settleLogs: logged.filter((line) => /could not be settled|could not be opened again/.test(line)),
    toolLines: (usage?.lines ?? []).filter((line) => line.meter === "tools"),
  };
}

test("a fal job a Codex pane's call left running is settled at the pane's end by the claim's MCP, as a headless run's is: an estimated job at its estimate, its receipt kept with that estimate as its ceiling", { timeout: 120_000 }, async (t) => {
  const { submits, turns, settleLogs, toolLines } = await falJobAtStop(t, { job: { endpoint_id: LTX, input: { prompt: "a fox" } } });
  assert.equal(submits, 1);
  assert.deepEqual(turns.map((turn) => turn.usd), [2.6], `settled once, at its estimate: ${JSON.stringify(turns)}`);
  assert.equal(turns[0].awaitingCharge?.ceilingUsd, 2.6, "its receipt kept, so fal's charge may lower it: the hold fallback writes a bare figure");
  assert.deepEqual(settleLogs, [], "nothing left for the fallback");
  assert.deepEqual(toolLines.map((line) => [line.usd, line.billable]), [[2.6, true]]);
});

test("a fal job a Codex pane's call left running whose price fal would not give is booked at the pane's end unknown, with its receipt: never at its hold as a charge, never $0", { timeout: 120_000 }, async (t) => {
  const { submits, held, turns, settleLogs } = await falJobAtStop(t, { job: { endpoint_id: KLING, input: { prompt: "a wave", duration: "5" } }, pricing: () => ({ content: [{ type: "text", text: "rate limited" }], isError: true }) });
  assert.equal(submits, 1, "sent under the cap, unpriced");
  assert.ok(held.length === 1 && held[0] > 0, `held room on the cap: ${JSON.stringify(held)}`);
  assert.deepEqual(turns.map((turn) => [turn.usd, turn.awaitingCharge !== undefined]), [[null, true]], `unknown with its receipt: ${JSON.stringify(turns)}`);
  assert.deepEqual(settleLogs, []);
});

test("a fal job left running at a Codex pane's end whose settle the store refuses once is still booked: the failed paid-tools session is opened again before the fallback", { timeout: 120_000 }, async (t) => {
  let refuse = 1;
  const refused = [];
  // The claim's journal, its first commit of a paid step's settle (a runner.turn with no model usage) refused, as a store
  // that fails one write would.
  const journalOf = (journal) => new Proxy(journal, {
    get(target, key) {
      if (key === "commit") {
        return async (batches, ...rest) => {
          const text = JSON.stringify(batches);
          if (refuse > 0 && text.includes(RUNNER_RECORDS.turn) && !text.includes("usage")) {
            refuse -= 1;
            refused.push(text.slice(0, 120));
            throw new Error("the store refused this write");
          }
          return target.commit(batches, ...rest);
        };
      }
      const value = target[key];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const { submits, turns, settleLogs, toolLines } = await falJobAtStop(t, { job: { endpoint_id: LTX, input: { prompt: "a fox" } }, journalOf });
  assert.equal(submits, 1);
  assert.equal(refused.length, 1, "the job's settle met the refusal");
  // The reopened session's open writes the refused settle as the claim's MCP asked for it: at the estimate, its receipt kept.
  assert.deepEqual(turns.map((turn) => [turn.usd, turn.awaitingCharge?.ceilingUsd]), [[2.6, 2.6]], `booked once all the same: ${JSON.stringify(turns)}`);
  assert.deepEqual(settleLogs, [], `no settle left failing: ${JSON.stringify(settleLogs)}`);
  assert.deepEqual(toolLines.map((line) => [line.usd, line.billable, line.absorbed ?? null]), [[2.6, true, null]], `in the run's cost, not absorbed: ${JSON.stringify(toolLines)}`);
});

test("a pane's model request is judged by the cap's rule before it is sent: one whose input and output could pass the cap is refused unsent; a raise is taken by the cap's rule", { timeout: 120_000 }, async (t) => {
  // $0.000001: under $1 per million input tokens, any request's input bound alone passes it.
  const { server, requests, logged, entries } = await paneRun(t, { launched: { max_cost_usd: 0.000001 } });
  const said = () => logged.join("\n");
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`);
  await until(async () => (await entries()).some((e) => e.kind === ROLLOUT && e.data.text.includes('"mcp"')), `the stand-in went on past its refused request: ${said()}`);
  assert.equal(requests.length, 0, `no request reached the model: ${requests.join(" | ")}`);
  assert.deepEqual((await entries()).filter((e) => e.kind.startsWith("runner.")), [], "nothing booked for a request never sent");
  assert.match(said(), /model: model proxy \([^)]*\): refused \{[^\n]*"code":"spend_cap_reached"/, `the refusal carries the cap's code: ${said()}`);
  await sendCommand(server, RUN, { kind: "raise", body: { capUsd: 0.0000001 } });
  await until(async () => (await server.commands(RUN, 0)).find((one) => one.kind === "raise")?.refused, `a lower cap is refused: ${said()}`);
  await sendCommand(server, RUN, { kind: "raise", body: { capUsd: 5 } });
  await until(async () => (await server.commands(RUN, 0)).filter((one) => one.kind === "raise").at(-1)?.takenAt, `the raise is taken: ${said()}`);
  assert.deepEqual((await entries()).filter((e) => e.kind === "agentrun.raise").map((e) => e.data.capUsd), [5], "its entry says the raised cap");
});

test("a pane's model request its client stopped part way (the CLI gone mid-answer) is booked at a figure, at most its hold, never an unknown that would refuse every later request of a capped pane", { timeout: 120_000 }, async (t) => {
  // The model starts its answer and never ends it: the request is in flight until the CLI goes.
  const answer = (res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "r1", object: "response", status: "in_progress" } })}\n\n`);
  };
  const { server, requests, logged, entries } = await paneRun(t, { answer, launched: { max_cost_usd: 5 } });
  const said = () => logged.join("\n");
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`);
  await until(() => requests.length > 0, `the request reached the model: ${said()}`);
  // A stop ends the session, the CLI with it, its request cut part way.
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  const asked = (await entries()).find((e) => e.kind === "runner.request");
  const booked = (await entries()).find((e) => e.kind === "runner.turn" && e.data.turn === asked?.data.turn);
  assert.ok(asked && typeof asked.data.heldUsd === "number" && asked.data.heldUsd > 0, `the cap held a figure for it: ${JSON.stringify(asked?.data)}`);
  assert.equal(booked?.data.rule, "stopped", `booked by the rule of a request its client stopped: ${JSON.stringify(booked?.data)}`);
  assert.ok(typeof booked.data.bookedUsd === "number" && booked.data.bookedUsd <= asked.data.heldUsd, `at a figure, at most its hold: ${JSON.stringify(booked.data)}`);
  const row = await server.runs.get(RUN);
  assert.equal(typeof row.costUsd, "number", `the run's cost is known: ${JSON.stringify(row)}`);
});

test("a pane's stopped request that had written words books the cap's figure and, beside it, what the words cost", { timeout: 120_000 }, async (t) => {
  const delta = "The ledger balances once the March entries move to April. ".repeat(20);
  const answer = (res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "r1", object: "response", status: "in_progress" } })}\n\n`);
    res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "m1", output_index: 0, content_index: 0, delta })}\n\n`);
  };
  const { server, requests, logged, entries } = await paneRun(t, { answer, launched: { max_cost_usd: 5 } });
  const said = () => logged.join("\n");
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`);
  await until(() => requests.length > 0, `the request reached the model: ${said()}`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  const booked = (await entries()).find((e) => e.kind === "runner.turn" && e.data.rule === "stopped");
  assert.ok(booked?.data.stoppedCostUsd > 0 && booked.data.stoppedCostUsd < booked.data.bookedUsd, JSON.stringify(booked?.data));
  assert.equal(booked.data.usd, null);
});

test("a capped pane's request that finds the cap's room held by one in flight waits for it and is sent once it settles, never refused at once: a CLI's side request beside its answer", { timeout: 120_000 }, async (t) => {
  // The first request's answer is held open until the test lets it go; the second is sent 50 ms after it, while the
  // first holds the room.
  let release;
  const released = new Promise((resolve) => (release = resolve));
  const answer = (res, n) => {
    if (n !== 1) return false;
    void released.then(() => {
      const events = [
        { type: "response.created", response: { id: "r1", object: "response", status: "in_progress" } },
        { type: "response.completed", response: { id: "r1", object: "response", status: "completed", usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 0 } } } },
      ];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
    });
  };
  // A cap the first request's hold takes all of (its output cut to fit), its answer costing a small part of it.
  const { server, requests, logged, entries } = await paneRun(t, { answer, instructions: "Code. [fake: 2 requests together]", launched: { max_cost_usd: 0.02 } });
  t.after(() => release());
  const said = () => logged.join("\n");
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`);
  await until(() => requests.length === 1, `the first request reached the model: ${said()}`);
  const first = (await entries()).find((e) => e.kind === "runner.request");
  assert.ok(first.data.heldUsd > 0.02 - 0.004, `the first request holds the room a second needs (at least $0.004): ${JSON.stringify(first.data)}`);
  // The second waits while the first is out: not sent, not refused.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.equal(requests.length, 1, `the second request waits while the first holds the room: ${requests.join(" | ")} ${said()}`);
  assert.doesNotMatch(said(), /spend_cap_reached/, "the second request was not refused while it waited");
  release();
  await until(() => requests.length === 2, `the second request reached the model once the first settled: ${requests.join(" | ")} ${said()}`);
  assert.doesNotMatch(said(), /spend_cap_reached/, "no request was refused for room");
  await until(async () => (await entries()).filter((e) => e.kind === "runner.turn").length === 2, `both requests booked: ${said()}`);
  const asked = (await entries()).filter((e) => e.kind === "runner.request");
  assert.equal(asked.length, 2, "two requests admitted");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

for (const [how, instructions, ends, rule] of [
  ["its CLI drops part way (an Esc, a side request it no longer needs)", "Code. [fake: 2 requests together] [fake: the first request dropped after 1000 ms]", false, "stopped"],
  ["whose stream ends with no usage", "Code. [fake: 2 requests together]", true, "answered"],
]) {
  test(`a capped pane's request in flight ${how} lets its hold go at once: booked at most its hold, and the request that waited for its room is judged on what the run spent, never held for it`, { timeout: 120_000 }, async (t) => {
    // The first request's answer starts and never completes: the gateway holds it open until the CLI drops it, or ends
    // the stream a second in with no usage. The second, sent 50 ms after it, waits for the room the first holds.
    const answer = (res, n) => {
      if (n !== 1) return false;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "r1", object: "response", status: "in_progress" } })}\n\n`);
      if (ends) setTimeout(() => res.end(), 1_000);
    };
    const { server, requests, logged, entries } = await paneRun(t, { answer, instructions, launched: { max_cost_usd: 0.02 } });
    const said = () => logged.join("\n");
    const state = async () => `${requests.join(" | ")} ${JSON.stringify((await entries()).filter((e) => e.kind.startsWith("runner.")).map((e) => [e.kind, e.data]))} ${said()}`;
    await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`);
    await until(() => requests.length === 1, "the first request reached the model");
    const first = (await entries()).find((e) => e.kind === "runner.request");
    assert.ok(first.data.heldUsd > 0.02 - 0.004, `the first request holds the room a second needs (at least $0.004): ${JSON.stringify(first.data)}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(requests.length, 1, `the second request waits while the first holds the room: ${await state()}`);
    assert.doesNotMatch(said(), /spend_cap_reached/, "the second request was not refused while it waited");
    // The first ends a second in. Its hold is let go at once: it is booked, at a figure at most its hold, and the waiting
    // request is judged again on what the run has spent: sent, where what the first can have streamed in its second left
    // room, else refused for the cap it took, in words of spend, never of holds for steps still running, and long before a
    // wait's stall bound.
    const booked = await until(async () => (await entries()).find((e) => e.kind === "runner.turn" && e.data.turn === first.data.turn), "the first request booked").catch(async (error) => assert.fail(`${error.message}: ${await state()}`));
    assert.equal(booked.data.rule, rule, `booked by the rule of a request that ${how}: ${JSON.stringify(booked.data)}`);
    assert.ok(typeof booked.data.bookedUsd === "number" && booked.data.bookedUsd <= first.data.heldUsd, `at a figure, at most its hold: ${JSON.stringify(booked.data)}`);
    await until(() => requests.length === 2 || /spend_cap_reached/.test(said()), "the waiting request judged again once the first was booked", 10_000).catch(async (error) => assert.fail(`${error.message}: ${await state()}`));
    if (requests.length === 1) assert.match(said(), /this run has spent \$[0-9.]+ of its \$0\.02 cap/, "refused in words of what the run spent");
    assert.doesNotMatch(said(), /for steps still running/, "never for a hold still counted");
    // A request sent is answered whole, and booked only once its answer is read: wait for that before reading the books.
    if (requests.length === 2) {
      await until(async () => {
        const all = await entries();
        const second = all.find((e) => e.kind === "runner.request" && e.data.turn !== first.data.turn);
        return second && all.some((e) => e.kind === "runner.turn" && e.data.turn === second.data.turn);
      }, "the request sent once the first was booked is booked for its answer").catch(async (error) => assert.fail(`${error.message}: ${await state()}`));
    }
    const asked = (await entries()).filter((e) => e.kind === "runner.request");
    const turns = (await entries()).filter((e) => e.kind === "runner.turn");
    assert.deepEqual(asked.map((e) => e.data.turn), turns.map((e) => e.data.turn), `every request admitted is booked, none left holding: ${await state()}`);
    await sendCommand(server, RUN, { kind: "stop" });
    await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  });
}

test("a capped pane's codex request that reasons, dropped 300 ms in, counts the reasoning any model can stream in that time (the proxy's own speed), not its whole budget: priced by what it can have streamed, below its hold, never at most", { timeout: 120_000 }, async (t) => {
  // The answer starts and is held open until the CLI drops it 300 ms in. Its request asks no effort, so its reasoning
  // budget is its whole output bound (this route's 4,096 tokens), which its hold counts; no speed is stated for its model.
  // At 3,000 a second with the stop's 1,024-token allowance, the hold fills only after a second: room for a slow machine.
  // The kernel's tests show the bound's size on a 128,000-token budget; this one, that a pane's stop is priced by it.
  const answer = (res, n) => {
    if (n !== 1) return false;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "r1", object: "response", status: "in_progress" } })}\n\n`);
  };
  const instructions = "Code. [fake: the first request dropped after 300 ms]";
  const { server, requests, logged, entries } = await paneRun(t, { answer, instructions, launched: { max_cost_usd: 2 } });
  const said = () => logged.join("\n");
  const state = async () => `${requests.join(" | ")} ${JSON.stringify((await entries()).filter((e) => e.kind.startsWith("runner.")).map((e) => [e.kind, e.data]))} ${said()}`;
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`);
  await until(() => requests.length >= 1, "the request reached the model");
  const first = (await entries()).find((e) => e.kind === "runner.request");
  await until(async () => (await entries()).some((e) => e.kind === "runner.turn" && e.data.turn === first.data.turn), "the dropped request booked").catch(async (error) => assert.fail(`${error.message}: ${await state()}`));
  const booked = (await entries()).find((e) => e.kind === "runner.turn" && e.data.turn === first.data.turn);
  assert.equal(booked?.data.rule, "stopped", `booked as a stop: ${JSON.stringify(booked?.data)}`);
  assert.ok(booked.data.bookedUsd < first.data.heldUsd && !booked.data.atMost, `a second's reasoning, below its $${first.data.heldUsd} hold and never at most: ${JSON.stringify(booked.data)}`);
  assert.equal(booked.data.streamed, true, `marked streamed, so the run's cost reads that figure: ${JSON.stringify(booked.data)}`);
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

test("a run stopped while its pane's request is still open settles that request: booked by what it can have streamed, never left holding, never at most its hold", { timeout: 120_000 }, async (t) => {
  // The answer starts and is held open; the run is stopped (runs stop) while it is. Its request reasons with no effort
  // asked, so its budget is its whole output bound, 128,000 tokens here: counted whole, the stop was at most its hold.
  const answer = (res, n) => {
    if (n !== 1) return false;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "r1", object: "response", status: "in_progress" } })}\n\n`);
  };
  const { server, requests, logged, entries } = await paneRun(t, { answer, instructions: "Code.", launched: { max_cost_usd: 2 }, outputCeiling: 128_000 });
  const said = () => logged.join("\n");
  const state = async () => `${requests.join(" | ")} ${JSON.stringify((await entries()).filter((e) => e.kind.startsWith("runner.")).map((e) => [e.kind, e.data]))} ${said()}`;
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`);
  await until(() => requests.length >= 1, "the request reached the model");
  await new Promise((resolve) => setTimeout(resolve, 300));
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  const asked = (await entries()).filter((e) => e.kind === "runner.request");
  const turns = (await entries()).filter((e) => e.kind === "runner.turn");
  assert.deepEqual(turns.map((e) => e.data.turn), asked.map((e) => e.data.turn), `every request admitted is settled at the run's end: ${await state()}`);
  for (const turn of turns) assert.ok(typeof turn.data.bookedUsd === "number" && !turn.data.atMost, `a figure, never at most its hold: ${JSON.stringify(turn.data)}`);
  const row = await server.runs.get(RUN);
  assert.equal(typeof row.costUsd, "number", `the run's cost is a figure: ${JSON.stringify(row.costUsd)}`);
});

test("a capped pane's request its CLI drops part way, with no reasoning it did not stream, is booked at what it can have streamed, priced as its admission prices it, well below its hold: the request that waited for its room is sent", { timeout: 120_000 }, async (t) => {
  // As above: the first answer starts and is held open until the CLI drops it a second in; the second waits for its room.
  const answer = (res, n) => {
    if (n !== 1) return false;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "r1", object: "response", status: "in_progress" } })}\n\n`);
  };
  const instructions = "Code. [fake: 2 requests together] [fake: the first request dropped after 1000 ms] [fake: no reasoning]";
  const { server, requests, logged, entries } = await paneRun(t, { answer, instructions, launched: { max_cost_usd: 0.02 } });
  const said = () => logged.join("\n");
  const state = async () => `${requests.join(" | ")} ${JSON.stringify((await entries()).filter((e) => e.kind.startsWith("runner.")).map((e) => [e.kind, e.data]))} ${said()}`;
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`);
  await until(() => requests.length === 1, "the first request reached the model");
  const first = (await entries()).find((e) => e.kind === "runner.request");
  assert.ok(first.data.heldUsd > 0.02 - 0.004, `the first request holds the room a second needs: ${JSON.stringify(first.data)}`);
  await until(() => requests.length === 2, "the waiting request sent once the first was booked").catch(async (error) => assert.fail(`${error.message}: ${await state()}`));
  const booked = (await entries()).find((e) => e.kind === "runner.turn" && e.data.turn === first.data.turn);
  assert.equal(booked?.data.rule, "stopped", `booked as a stop: ${JSON.stringify(booked?.data)}`);
  assert.ok(booked.data.bookedUsd < first.data.heldUsd / 2 && !booked.data.atMost, `at what it can have streamed, well below its hold: ${JSON.stringify(booked.data)}`);
  // Marked as a stop priced by what streamed (turnCostOf), so the run's cost reads that figure, never unknown.
  assert.equal(booked.data.streamed, true, `marked streamed: ${JSON.stringify(booked.data)}`);
  assert.doesNotMatch(said(), /spend_cap_reached/, "no request was refused");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
  const row = await server.runs.get(RUN);
  assert.equal(typeof row.costUsd, "number", `the run's cost is known: ${JSON.stringify(row)}`);
});

test("a capped pane goes on sending after a request its gateway timed out: the cap reads the figure that request was booked at, its cost unknown", { timeout: 120_000 }, async (t) => {
  // The first request's gateway times out; every later one is answered whole.
  const answer = (res, n) => (n === 1 ? void res.writeHead(504, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "upstream timed out" } })) : false);
  const { server, requests, logged, entries } = await paneRun(t, { answer, idleMs: 1_500, launched: { max_cost_usd: 5 } });
  const said = () => logged.join("\n");
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`);
  await until(async () => (await entries()).some((e) => e.kind === "runner.turn"), `the timed-out request is booked: ${said()}`);
  const lost = (await entries()).find((e) => e.kind === "runner.turn");
  assert.equal(lost.data.usd, null, `its cost is unknown: ${JSON.stringify(lost.data)}`);
  assert.equal(typeof lost.data.bookedUsd, "number", `booked for the cap at a figure: ${JSON.stringify(lost.data)}`);
  await until(async () => (await server.runs.get(RUN)).state === "parked", `the pane parks: ${said()}`);
  // A wake sends the next request, under the cap: admitted, never refused for an unknown spend.
  assert.ok(await paneAttach(server, SEAL_KEY, RUN, "codex", { waitMs: 30_000 }), `the attach woke the pane: ${said()}`);
  await until(() => requests.length === 2, `the capped pane's next request reached the model: ${requests.join(" | ")} ${said()}`);
  assert.doesNotMatch(said(), /spent is unknown/, "no request was refused for an unknown spend");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
});

test("a pane whose earlier claim was lost mid-request books that request cut at its hold, in the run's conversation, and a capped pane goes on sending: the cut answers the request it books", { timeout: 120_000 }, async (t) => {
  const { ROOT_CONVERSATION_ID } = await import("@earendil-works/pi-durable");
  // What an earlier claim left: its request booked in the run's conversation, its answer never (the claim lost as it streamed).
  const setup = async (server) => {
    const seed = await server.claim(RUN, "earlier-claim", { leaseMs: 30_000 });
    const journal = server.journal(seed);
    const id = await journal.mintId();
    const result = await journal.commit([[
      { type: "conversation", value: { id: ROOT_CONVERSATION_ID } },
      { type: "entry", value: { id, conversationId: ROOT_CONVERSATION_ID, kind: "runner.request", data: { turn: 1, model: "gpt-5.4-mini", aggregate: true, heldUsd: 0.001 } } },
    ]], () => {}, BACKGROUND_CONTEXT);
    assert.ok(result.stored, `the earlier claim's request is in the journal: ${result.refused}`);
    await server.release(seed);
  };
  const { server, requests, logged, entries } = await paneRun(t, { setup, launched: { max_cost_usd: 5 } });
  const said = () => logged.join("\n");
  await until(() => readAgentAttach(server, SEAL_KEY, RUN, "codex"), `the session handed over: ${said()}`);
  await until(() => requests.length > 0, `the capped pane's request reached the model, its earlier request's cost known at most its hold: ${said()}`);
  const turns = (await entries()).filter((e) => e.kind === "runner.turn");
  const cut = turns.find((e) => e.data.cut === true);
  assert.equal(cut?.data.turn, 1, "the earlier request is booked cut");
  assert.equal(cut?.data.bookedUsd, 0.001, "at its hold");
  assert.equal(String(cut?.conversationId), String(ROOT_CONVERSATION_ID), "in the run's conversation, where its request is");
});

test("review: a refused pane request write gives back its reservation before a send", { timeout: 120_000 }, async t => {
  const { runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  let refused = 0;
  const { requests, store } = await paneRun(t, {
    launched: { host_scope: { source: "sample", kind: "session", id: "demo", version: "1" }, turn_rates: { "*": 1 }, features: { turn_budget_v1: true } },
    storeOpen: async options => {
      const db = await openSqliteStore(options);
      db.runs.turnBudget = async () => ({ turnId: "first", baselineSequence: 0, guardUsd: 1000, spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 });
      return db;
    },
    journalOf: real => new Proxy(real, { get(target, key) {
      if (key === "commit") return async (batches, ...rest) => {
        if (batches.flat().some(w => w.type === "entry" && w.value.kind === "runner.request")) {
          refused++;
          throw new Error("request write refused");
        }
        return target.commit(batches, ...rest);
      };
      return typeof target[key] === "function" ? target[key].bind(target) : target[key];
    } }),
  });
  await until(() => refused > 0, "request rejected");
  await until(async () => Object.keys((await store.settings.get(runnerLedgerKey(RUN))).open).length === 0, "no open reservation");
  assert.equal((await store.settings.get(runnerLedgerKey(RUN))).settled, 0);
  assert.equal(requests.length, 0);
});

for (const chargedBy of ["openai", "anthropic", undefined]) {
  storeTest("a protected pane reserves the highest serving rate for " + (chargedBy ?? "an unnamed route"), { timeout: 120_000 }, async t => {
    const { runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
    const schema = onPostgres ? await freshSchema() : undefined;
    let pending;
    const { entries, server } = await paneRun(t, {
      chargedBy,
      launched: { host_scope: { source: "sample", kind: "session", id: "demo", version: "1" },
        turn_rates: { "*": 1, "openai/tokens": 1, "anthropic/tokens": 5 }, features: { turn_budget_v1: true } },
      storeOpen: async options => {
        const db = await openStore({ ...options, url: PG_URL ?? "",
          env: { ...process.env, ...(schema && { AGENTRUN_STORE_SCHEMA: schema }) } });
        db.runs.turnBudget = async () => ({ turnId: "first", baselineSequence: 0, guardUsd: 1000, spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 });
        return db;
      },
      answer(res) { pending = res; },
    });
    if (schema) t.after(() => dropSchema(schema));
    await until(() => pending, "the request reached the gateway");
    try {
      const request = (await entries()).find(e => e.kind === "runner.request").data;
      const ledger = await server.settings.get(runnerLedgerKey(RUN));
      assert.ok(request.heldUsd > 0);
      assert.equal(ledger.open[request.ledgerId].usd, Math.round(request.heldUsd * 5e6));
    } finally {
      pending.writeHead(200, { "content-type": "text/event-stream" });
      pending.end('event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","object":"response","status":"completed","usage":{"input_tokens":100,"output_tokens":10}}}\n\n');
    }
  });
}

for (const [lost, host, rate] of [
  [false, "example.openai.azure.com", 3], [true, undefined, 3], [true, "unknown.example", 3], [true, "api.anthropic.com", 2],
]) nodeTest(`a protected pane books the serving provider's token rate (lost=${lost}, host=${host})`, { timeout: 120_000 }, async t => {
  const { runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");
  const schema = onPostgres ? await freshSchema() : undefined;
  const { entries, store } = await paneRun(t, {
    launched: { host_scope: { source: "sample", kind: "session", id: "demo", version: "1" },
      turn_rates: { "*": 1, "azure/tokens": 3, "anthropic/tokens": 2 }, features: { turn_budget_v1: true } },
    storeOpen: async options => {
      const db = await openStore({ ...options, url: PG_URL ?? "", env: { ...process.env, ...(schema && { AGENTRUN_STORE_SCHEMA: schema }) } });
      db.runs.turnBudget = async () => ({ turnId: "first", baselineSequence: 0, guardUsd: 1000, spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 });
      return db;
    },
    chargedBy: "openai",
    answer(res) {
      if (host) res.setHeader("x-litellm-model-api-base", `https://${host}/v1`);
      if (lost) return res.writeHead(504).end();
      return false;
    },
  });
  if (schema) t.after(() => dropSchema(schema));
  const row = () => store.settings.get(runnerLedgerKey(RUN));
  await until(async () => (await row())?.settled > 0, "the serving deployment's charge");
  const turn = (await entries()).find(e => e.kind === "runner.turn").data;
  if (lost) {
    assert.equal(turn.rule, "lost:gateway_timeout");
    assert.equal(turn.usd, null);
    assert.equal(turn.servedHost, host);
    assert.equal(turn.bookedUsd, (await entries()).find(e => e.kind === "runner.request").data.heldUsd);
    assert.equal((await row()).settled, Math.round(turn.bookedUsd * rate * 1e6));
    return;
  }
  assert.equal(turn.usd, 0.00014);
  assert.equal((await row()).settled, 420);
  assert.equal(turn.servedHost, "example.openai.azure.com");
});

// A pane's model requests are booked in ROOT with no session key naming them; its cap reads them as its "pane" session's.
// A usage sample in the turn proves that prefix, so the cap counts the model once, as it does before any sample and at
// the turn's end. The run's journal is sampled by the server's own usage delivery; the turn's other sources (tools,
// gateway, compute and browser time) are fed complete and empty, as this harness has no producers for them.
const paneCapRows = [
  { id: "A3", tokens: 3_000_000, tool: null, edge: 2, endUsd: 5 },
  { id: "B1", tokens: 100_000, tool: 1, edge: 3.9, endUsd: 5 },
];
for (const row of paneCapRows) test(`a pane turn's cap counts its model once after an in-turn sample (${row.id}: the $${row.edge} edge on a $5 cap)`, { timeout: 120_000 }, async (t) => {
  const { usageDelivery } = await import("../dist/usage-coverage.js");
  let serverRef, entriesRef;
  let queue = Promise.resolve();
  const serial = (fn) => { const next = queue.then(fn, fn); queue = next.catch(() => {}); return next; };
  let feed = async () => {};
  let quiet = false;
  // At most one timer feed is pending: a tick that finds one still running is skipped, so the drain before the
  // stand-in's first ask stays one feed long however slow the machine is.
  let feeding = false;
  const times = { start: Date.now() };
  // Set, and any sample in flight drained, before the runner's first model request is written: the journal is then
  // never sampled with that request open, so the cut before the stand-in's sample is a complete one with no model line.
  let booking = false;
  const journalOf = (real) => new Proxy(real, { get(target, key) {
    if (key === "commit") return async (batches, ...rest) => {
      if (!booking && batches.flat().some((w) => w.type === "entry" && w.value.kind === RUNNER_RECORDS.request)) {
        booking = true;
        times.request = Date.now() - times.start;
        await queue;
      }
      return target.commit(batches, ...rest);
    };
    return typeof target[key] === "function" ? target[key].bind(target) : target[key];
  } });
  const asked = [];
  // A paid call of `usd`: whether the cap admitted it. A refusal is the cap's for room alone (the run's ledger told of
  // its figures) with nothing sent; anything else fails the row.
  const ask = async (usd) => {
    let sends = 0;
    try {
      await paidRequest({ name: "Test search", by: "parallel", usd, basis: "a test's price" }, async () => (sends++, { billed: true }));
      assert.equal(sends, 1, `$${usd} admitted, sent once`);
      asked.push([usd, true]);
      return true;
    } catch (error) {
      const said = String(error?.message ?? error);
      if (error?.name !== "PaidRefused" || !said.startsWith("spend_cap_reached: ") || sends !== 0) throw Object.assign(new Error(`$${usd}: not the cap's refusal (sends ${sends}): ${said}`), { cause: error });
      asked.push([usd, false, said.match(/spent (\$[\d.]+) of/)?.[1]]);
      return false;
    }
  };
  const sampled = async () => {
    for (let attempt = 0; attempt < 50; attempt++) {
      await serial(() => feed(true));
      const latest = await serverRef.usageSnapshots.latest(RUN, Date.now());
      if (latest.cut?.complete && (latest.cut.lines ?? []).some((x) => x.meter === "tokens" && x.providerMicros !== null)) return latest.cut;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail("a complete cut with the model's priced line");
  };
  const edge = { before: [], after: [] };
  const stub = {
    web_search: async () => {
      for (let i = 0; i < 200 && !(serverRef && entriesRef); i++) await new Promise((resolve) => setTimeout(resolve, 25));
      quiet = true;
      times.stub = Date.now() - times.start;
      await queue;
      times.ask = Date.now() - times.start;
      try {
        if (row.tool !== null) await ask(row.tool);
        edge.before = [await ask(row.edge + 0.000001)];
        const cut = await sampled();
        edge.cut = cut.journalThrough ?? null;
        edge.after = [await ask(row.edge + 0.000001), await ask(row.edge)];
      } catch (error) {
        edge.error = error;
      }
      return { ok: true, text: "found" };
    },
    web_fetch: async () => ({ ok: true, text: "page" }),
  };
  const respond = (res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end([{ type: "response.created", response: { id: "r1", object: "response", status: "in_progress" } },
      { type: "response.completed", response: { id: "r1", object: "response", status: "completed", usage: { input_tokens: row.tokens, output_tokens: 0, input_tokens_details: { cached_tokens: 0 } } } }]
      .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  };
  const storeOpen = async (options) => {
    const opened = await openSqliteStore(options);
    if (options.role !== "server") return opened;
    const delivery = usageDelivery(opened, async () => {});
    feed = async (journal) => {
      const run = await opened.runs.get(RUN);
      if (!run || !(await opened.usageSnapshots.head(RUN))) return;
      const now = Date.now();
      if (journal) await delivery.refresh(RUN, now);
      for (const source of ["compute_time", "browser_time", "tools", "gateway"]) {
        const head = await opened.usageSnapshots.head(RUN);
        const base = { runId: RUN, turnId: head.turnId, revision: head.sequence + 1, claimEpoch: run.epoch, observedThrough: new Date(now - 1).toISOString(), validUntil: new Date(now + 60_000).toISOString(), complete: true, lines: [] };
        await (source.endsWith("_time") ? opened.usageSnapshots.recordTimeSample({ ...base, source }) : opened.usageSnapshots.recordSource({ ...base, source, unmatched: [] })).catch(() => {});
      }
    };
    // Before the model is asked, the journal is sampled with no model request booked (a valid prior cut); from then on
    // only the stub samples it.
    const timer = setInterval(() => {
      if (quiet || feeding) return;
      feeding = true;
      serial(async () => feed(!booking)).catch(() => {}).finally(() => { feeding = false; });
    }, 150);
    t.after(() => clearInterval(timer));
    return opened;
  };
  const launched = { max_cost_usd: 5, host_scope: { source: "sample", kind: "session", id: "example", version: "1" }, turn_rates: { "*": 1 }, features: { turn_budget_v1: true, live_usage_v1: true } };
  // Before the runner claims the run, one sample of every source: the pane's first model request then finds a usable
  // cut however slow the first timer feed is, and is never refused unsent for the lack of one.
  const ready = async (store) => {
    await serial(() => feed(true));
    const cut = (await store.usageSnapshots.latest(RUN, Date.now())).cut;
    assert.ok(cut?.complete, `a complete cut before the claim: ${JSON.stringify(cut && { complete: cut.complete, sequence: cut.sequence })}`);
    times.ready = Date.now() - times.start;
  };
  const { server, entries, logged } = await paneRun(t, { storeOpen, journalOf, setup: ready, instructions: "Code. Then call web_search.", launched, chargedBy: "openai", answer: respond, hosted: { paneWeb: () => stub } });
  serverRef = server;
  entriesRef = entries;
  await until(async () => (await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.text).join("").split("\n").filter(Boolean).map((one) => JSON.parse(one)).find((one) => one.called), `the stand-in's call answered (ms from start: ${JSON.stringify(times)}): ${logged.join("\n")}`);
  assert.equal(edge.error, undefined, `the stand-in's asks: ${edge.error?.stack ?? ""} ${edge.error?.cause?.stack ?? ""} ${JSON.stringify(asked)} (ms from start: ${JSON.stringify(times)})`);
  assert.deepEqual(edge.before, [false], "before a sample: a millionth past the edge is refused");
  assert.deepEqual(edge.after, [false, true], `after the sample: $${row.edge} fits exactly, a millionth more does not (${JSON.stringify(asked)}; ${JSON.stringify(edge.cut)})`);
  assert.equal(edge.cut?.pane?.through, 1, `the sample proves the pane's model prefix: ${JSON.stringify(edge.cut)}`);
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${logged.join("\n")}`);
  // A stopped run's claim reads are fenced (readClaimBudget), so the turn's end is read as the public read does: from
  // the server's own cut after the end, rated by the run's cap.
  const { turnBudget } = await import("../dist/turn-budget.js");
  let end;
  await until(async () => {
    await serial(() => feed(true));
    end = (await server.usageSnapshots.latest(RUN, Date.now())).cut;
    return end?.complete;
  }, "a complete cut after the end");
  const budget = turnBudget(end, 5).turn_budget;
  assert.equal(budget.turn_spent_micros, row.endUsd * 1e6, "the turn's end counts the model once, and each admitted call once");
  assert.equal(budget.cap_remaining_micros, 0, "the turn's end leaves no room on the $5 cap");
  assert.equal(Math.round((await server.runs.get(RUN)).costUsd * 1e6), row.endUsd * 1e6, "the run's cost: the same, the credit moves only the in-turn figure");
});

for (const [route, stale] of [["operator_gateway", false], ["run_gateway", false], ["operator_gateway", true]]) test(`the in-process pane guard holds the page on ${route} after ${stale ? "release" : "the operator ceiling"}`, { timeout: 120_000 }, async t => {
  const { startTypesafeGateway } = await import("./fixtures/faux-typesafe-gateway.mjs");
  const { webOf, webPay } = await import("../dist/web-run.js");
  const gw = await startTypesafeGateway({ cost: 0.01 });
  t.after(() => gw.close());
  let tools;
  const { bindJev, hostedJev } = await import("../dist/jev-operator.js");
  const hostEnv = bindJev({ AGENTRUN_PAGE_GUARD: "gate", AGENTRUN_JEV_OPERATOR_RUN_USD: stale ? "1" : "0.01" },
    hostedJev({ AGENTRUN_JEV_ROUTE: route, AGENT_MODEL_BASE_URL: gw.url, AGENTRUN_JEV_OPERATOR_KEY: "test" }));
  const plane = { web_search: "firecrawl-keyless", web_fetch: "firecrawl-keyless" };
  const { server, entries } = await paneRun(t, { ownProcesses: true, launched: { plane }, hostEnv,
    hosted: { paneWeb: env => { tools = env; return { web_search: async () => ({}), web_fetch: async () => ({}) }; } } });
  await until(async () => (await entries()).some(e => e.kind === ROLLOUT && e.data.text.includes('"mcp"')), "pane tools ready");
  const page = text => webOf(tools).guardRead({ url: "https://example.test/", text, form: "text" });
  await page("first");
  assert.equal(gw.requests.length, 1);
  if (stale) {
    await sendCommand(server, RUN, { kind: "stop" });
    await until(async () => (await server.runs.get(RUN)).state === "stopped", "pane released");
  }
  const next = await page("second");
  assert.equal(gw.requests.length, 1);
  assert.ok(next.withheld && next.retryable);
  assert.doesNotMatch(next.withheld, /second/);
  assert.equal((await server.settings.get("runner-jev." + RUN)).spent, 10000);
  if (route === "operator_gateway") {
    assert.equal(hostedJev(tools).ranking, undefined);
    await assert.rejects(webPay(tools, false)({ by: "jev", usd: 0.01 }, async () => assert.fail("sent")), { code: "operator_jev_unavailable", unsent: true });
  }
});
