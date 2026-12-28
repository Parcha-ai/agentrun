// RunCreate `github: "operator"` on the server (githuboperator/1): the capability says whether the server has a launch
// hook to ask; the field is refused with 422 where it has none, and any value but "operator" everywhere; the run keeps it
// across a continuation, and its read shows it; it counts toward the idempotency fingerprint. End to end in Mode 2 on the
// runner split's path (a runner apart from the server, the hook's ask relayed through the store): the run's bash command
// gets the token the operator's hook minted at the fake GitHub, the timeline and the journal hold nothing of it, and the
// claim's release revokes it there. Over the Archil fakes and a hook on 127.0.0.1: nothing leaves this process.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { agent, client, FAUX, follow, launchOf, serve, startInProcessRunner, startServe, whenFree, withEnv, writableTree } from "./support.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { hookServer, until } from "./trigger-support.mjs";

const { mintSecret, verify } = await import("../dist/standard-webhooks.js");
const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const { saveArchilSettings } = await import("../dist/archil-settings.js");
const { startFauxGitHub } = await import("../dist/github-faux.js");

const FAUX_CALLS = new URL("./fixtures/faux-email.mjs", import.meta.url).pathname;
const HOOK = () => ({ url: "http://127.0.0.1:9/agentrun/firings", secret: mintSecret() });

test("capabilities say github_operator only with a launch hook; a server with none refuses the field (422 not_allowed), and any value but operator is refused everywhere (422 not_an_option)", { timeout: 120_000 }, async (t) => {
  const bare = await serve(t, { runner: false });
  assert.equal((await bare.api("GET", "/capabilities")).body.features.github_operator, false);
  assert.equal((await bare.api("POST", "/agents", agent("plain", { harness: "pi" }))).status, 201);
  const refused = await bare.api("POST", "/agents/plain/runs", { input: { content: "hi" }, github: "operator" });
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.deepEqual(refused.body.error.fields.map((field) => [field.field, field.reason]), [["github", "not_allowed"]]);
  assert.match(JSON.stringify(refused.body.error.fields[0]), /github_operator/, "the refusal names the capability to read");
  const agentless = await bare.api("POST", "/runs", { agent_id: "plain", input: { content: "hi" }, github: "operator" });
  assert.equal(agentless.status, 422, JSON.stringify(agentless.body));
  await bare.stop();

  const hooked = await serve(t, { runner: false, launchHook: HOOK() });
  assert.equal((await hooked.api("GET", "/capabilities")).body.features.github_operator, true);
  assert.equal((await hooked.api("POST", "/agents", agent("plain", { harness: "pi" }))).status, 201);
  for (const value of ["app", true, "", null, { operator: true }]) {
    const wrong = await hooked.api("POST", "/agents/plain/runs", { input: { content: "hi" }, github: value });
    assert.equal(wrong.status, 422, `${JSON.stringify(value)}: ${JSON.stringify(wrong.body)}`);
    assert.deepEqual(wrong.body.error.fields.map((field) => [field.field, field.reason]), [["github", "not_an_option"]], JSON.stringify(value));
  }
});

test("a run started with github operator keeps it: its launch and its read say so, a continuation keeps it, and the idempotency fingerprint counts it", { timeout: 120_000 }, async (t) => {
  const server = await serve(t, { launchHook: HOOK() });
  assert.equal((await server.api("POST", "/agents", agent("builder", { harness: "pi" }))).status, 201);
  const key = { "idempotency-key": "op-github-1" };
  const started = await whenFree(() => server.api("POST", "/agents/builder/runs", { input: { content: "hi" }, github: "operator" }, key));
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  assert.equal(launchOf(server.data, runId).github, "operator");
  assert.equal((await server.api("GET", `/runs/${runId}`)).body.github, "operator");
  // The same key with the field left out is another request.
  const other = await server.api("POST", "/agents/builder/runs", { input: { content: "hi" } }, key);
  assert.equal(other.status, 409, JSON.stringify(other.body));
  assert.equal(other.body.error.code, "idempotency_mismatch");
  const again = await server.api("POST", "/agents/builder/runs", { input: { content: "hi" }, github: "operator" }, key);
  assert.equal(again.body.run_id, runId, "the same request replays");
  await follow(server.api, runId, ["completed", "failed"]);
  const continued = await whenFree(() => server.api("POST", `/runs/${runId}/messages`, { content: "And again." }));
  assert.ok(continued.status < 300, JSON.stringify(continued.body));
  await follow(server.api, runId, ["completed", "failed"], { after: 0 });
  assert.equal(launchOf(server.data, runId).github, "operator", "the continuation keeps it");
  assert.equal((await server.api("GET", `/runs/${runId}`)).body.github, "operator");
  // A run started without it shows none.
  const plain = await whenFree(() => server.api("POST", "/agents/builder/runs", { input: { content: "hi" } }));
  assert.equal(launchOf(server.data, plain.body.run_id).github, undefined);
  assert.equal((await server.api("GET", `/runs/${plain.body.run_id}`)).body.github, undefined);
});

const REGION = "aws-us-east-1";
const FAKE_ARCHIL = "fake-test-key-archil-op-0001";
const UNSET = ["AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE", "AGENTRUN_UPLOAD_RETENTION"];

/** A Mode 2 server apart from its runner, with a launch hook whose host mints each run's token at the fake GitHub. */
async function split(t, { childRuns, envWith, expiresIn, serveWith = {}, tokenOf = (token) => token } = {}) {
  withEnv(t, { ARCHIL_API_KEY: FAKE_ARCHIL, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") }, ["ARCHIL_API_KEY", ...UNSET]);
  const github = await startFauxGitHub();
  t.after(() => github.close());
  const secret = mintSecret();
  const minted = [];
  const hook = await hookServer(t, async (res, sent) => {
    if (sent.kind !== "github_token") return res.writeHead(200, { "content-type": "application/json" }).end("{}");
    const token = await (await fetch(`${github.url}/app/installations/1/access_tokens`, { method: "POST", body: "{}" })).json();
    const given = tokenOf(token.token);
    minted.push(given);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token: given, expires_at: expiresIn === undefined ? token.expires_at : new Date(Date.now() + expiresIn).toISOString() }));
  });
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "operator-github-"));
  const data = join(dir, "server");
  const runnerData = join(dir, "runner");
  mkdirSync(runnerData);
  const disks = new Map();
  const diskOf = ({ disk: id }) => {
    if (!disks.has(id)) disks.set(id, Object.assign(new FakeArchilDisk(), { id }));
    return disks.get(id);
  };
  const control = archilControlFetch({ region: REGION });
  const archilControl = { baseUrl: control.baseUrl, fetch: control.fetch };
  const server = await startServe({ data, port: 0, faux: FAUX_CALLS, runnerApart: true, mcpLoopback: true, drainTimeout: "5s", launchHook: { url: hook.url, secret }, archilControl: { ...archilControl, makeDisk: diskOf }, ...serveWith });
  const store = await openSqliteStore({ dataDir: data, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.();
    await store.close().catch(() => {});
    await server.close();
    await writableTree(dir).then(() => rm(dir, { recursive: true, force: true }));
  });
  await saveArchilSettings(store, { region: REGION, s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
  runner = await startInProcessRunner(data, { envWith, faux: FAUX_CALLS, mcpOwn: server.own, ownData: runnerData, githubApi: github.url, archil: { makeDisk: diskOf, control: archilControl }, ...(childRuns ? { childRuns } : {}) });
  const api = client(server.baseUrl, server.token);
  assert.equal((await api("PUT", "/settings/tools", { bash: { permission: "allow" } })).status, 200);
  return { api, store, hook, secret, github, minted, disks, data };
}

for (const [name, childRuns] of [["in the runner's process", undefined], ["in a run's own process", {}]]) {
  test(`strict command grants ${name}: bash receives neither service token and never asks the hook`, { timeout: 180_000 }, async (t) => {
    const { api, hook, store } = await split(t, { childRuns, envWith: { AGENTRUN_COMMAND_GRANTS: "strict" } });
    assert.equal((await whenFree(() => api("POST", "/agents", agent("builder", { harness: "pi", tools: ["bash"] })))).status, 201);
    // The dev package can predate the release floor for accepting onepassword_token.
    const { RUN_ONEPASSWORD_FLOOR } = await import("../dist/runner/presence.js");
    const { RUNNER_STALE_MS } = await import("../dist/store/store.js");
    const runner = await until(async () => (await store.runners.live(RUNNER_STALE_MS))[0], 15_000, "runner presence");
    await store.runners.put({ ...runner, version: RUN_ONEPASSWORD_FLOOR });
    const command = 'echo "grants=[${GH_TOKEN+git}${GH_PROMPT_DISABLED+prompt}${GIT_CONFIG_VALUE_1+helper}${OP_SERVICE_ACCOUNT_TOKEN+vault}]"';
    const input = { content: `Email calls: ${JSON.stringify([["bash", { command }]])}` };
    const started = await whenFree(() => api("POST", "/agents/builder/runs", { input, github: "operator", onepassword_token: randomBytes(32).toString("hex") }));
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const id = started.body.run_id;
    await follow(api, id, ["completed", "failed"], { deadlineMs: 120_000 });
    const view = (await api("GET", `/runs/${id}`)).body;
    assert.equal(view.status, "completed", JSON.stringify(view));
    assert.match(view.result.final_answer, /grants=\[\]/);
    assert.equal(hook.got.some((ask) => ask.sent.kind === "github_token"), false);
  });

  test(`Mode 2, runner apart, ${name}: the bash command gets the operator's token through the relay; the timeline and journal hold none of it; the release revokes it at GitHub`, { timeout: 180_000 }, async (t) => {
    const { api, hook, secret, github, minted, disks, data } = await split(t, { childRuns });
    assert.equal((await whenFree(() => api("POST", "/agents", agent("builder", { harness: "pi", tools: ["bash"] })))).status, 201);
    const command = 'echo "token=$GH_TOKEN prompt=$GH_PROMPT_DISABLED helper=$GIT_CONFIG_VALUE_1"; printf "protocol=https\\nhost=github.com\\n\\n" | git credential fill | grep -c password=';
    const calls = [["bash", { command }]];
    const started = await whenFree(() => api("POST", "/agents/builder/runs", { input: { content: `Email calls: ${JSON.stringify(calls)}` }, github: "operator", labels: { job: "job_7" } }));
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const runId = started.body.run_id;
    const { rows } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 120_000 });
    const view = (await api("GET", `/runs/${runId}`)).body;
    assert.equal(view.status, "completed", JSON.stringify(view));
    // The hook was asked once, signed, with the run's id, agent and labels.
    const asks = hook.got.filter((one) => one.sent.kind === "github_token");
    assert.equal(asks.length, 1, JSON.stringify(hook.got.map((one) => one.sent)));
    const [ask] = asks;
    assert.equal(verify(secret, ask.headers, ask.body, Date.now()), undefined);
    assert.equal(ask.headers["webhook-id"], ask.sent.event_id);
    assert.deepEqual(Object.keys(ask.sent).sort(), ["agent_id", "event_id", "kind", "labels", "run_id"]);
    assert.deepEqual([ask.sent.run_id, ask.sent.agent_id, ask.sent.labels], [runId, "builder", { job: "job_7" }]);
    assert.equal(minted.length, 1);
    const [token] = minted;
    // The command ran with the token: what the model was handed says so, cut of the token itself.
    const final = view.result?.final_answer ?? "";
    assert.match(final, /prompt=1/, final);
    assert.match(final, /helper=!f\(\)/, final);
    assert.ok(!final.includes(token), "the model was never handed the token");
    // Nothing the run kept holds it: its timeline, its journal, its launch, the store's settings, any disk's file.
    assert.ok(!JSON.stringify(rows).includes(token), "the timeline");
    // Every row of every table of the store (the journal's batches, the run's launch, the settings' rows among them).
    const db = new DatabaseSync(join(data, "store.sqlite"), { readOnly: true, timeout: 5_000 });
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
      assert.ok(tables.includes("pi_entries"), tables.join(", "));
      let journaled = 0;
      for (const name of tables) {
        for (const row of db.prepare(`SELECT * FROM "${name}"`).all()) {
          const text = Object.values(row).map((value) => (value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : String(value))).join("\n");
          if (name.startsWith("pi_") && text.includes("prompt=1")) journaled++;
          assert.ok(!text.includes(token), `a row of ${name} holds the token`);
        }
      }
      assert.ok(journaled > 0, "the journal holds the command's output, cut of the token");
    } finally {
      db.close();
    }
    for (const disk of disks.values()) for (const [key, bytes] of disk.files) assert.ok(!Buffer.from(bytes).toString("latin1").includes(token), `${key}`);
    // Released: revoked at GitHub.
    // The release follows the run's end: read until it has revoked (or the bound runs out).
    const state = await until(async () => {
      const now = await (await fetch(`${github.url}/_faux/revoked`)).json();
      return now.revoked > 0 && now;
    }, 15_000, "the claim's release revoked no token");
    assert.equal(state.revoked, 1, JSON.stringify(state));
    const reads = await fetch(`${github.url}/installation/repositories`, { headers: { authorization: `token ${token}` } });
    assert.equal(reads.status, 401);
  });
}

test("the operator's token leaves the other runs' kept listings as they were built, so the next list builds none of them again", { timeout: 180_000 }, async (t) => {
  const { api, store, minted } = await split(t);
  assert.equal((await whenFree(() => api("POST", "/agents", agent("builder", { harness: "pi", tools: ["bash"] })))).status, 201);
  const run = async (command, more = {}) => {
    const started = await whenFree(() => api("POST", "/agents/builder/runs", { input: { content: `Email calls: ${JSON.stringify([["bash", { command }]])}` }, ...more }));
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 120_000 });
    return started.body.run_id;
  };
  const list = async () => (await api("GET", "/runs")).body.runs.map((item) => item.run_id);
  const keptOf = async (id) => (await store.runs.listings([id]))[0];
  const plain = await run("echo hi");
  // Its run may still write as it is released: listed until a list leaves its listing current.
  const before = await until(async () => {
    await list();
    const kept = await keptOf(plain);
    return kept.listing && !kept.behind && kept;
  }, 15_000, "the first run's listing never settled");
  assert.equal(minted.length, 0);
  const operator = await run("echo hi", { github: "operator" });
  assert.equal(minted.length, 1, "the second run was given a token");
  assert.deepEqual((await list()).sort(), [plain, operator].sort());
  const after = await keptOf(plain);
  assert.equal(after.listing.cut, before.listing.cut, "the token is no part of what the first run's listing was cut of");
  assert.deepEqual([after.listMark, after.behind], [before.listMark, false], "and it was not built again");
});

test("the operator's token leaves the other runs' cut texts as they are: their next read cuts no row of them again", { timeout: 180_000 }, async (t) => {
  const { cutPasses } = await import("../dist/key-refusal.js");
  const { CLOCK_SLACK_MS } = await import("../dist/token-made.js");
  // The host hands on a token that starts as GitHub's installation tokens do (token-made.ts). It expires far
  // enough ahead that its time, less the clocks' slack, is after the first read.
  // The count is the whole process's, and the server cuts the second run's title as that run ends: in its listing passes,
  // off here, and for its end's notice, waited for below.
  const { api, hook, minted } = await split(t, { serveWith: { listerIdleMs: Infinity, webhookPrivateTargets: true }, expiresIn: 60 * 60_000 + CLOCK_SLACK_MS, tokenOf: () => `ghs_${randomBytes(20).toString("hex")}` });
  assert.equal((await api("PUT", "/settings/webhook", { url: hook.url })).status, 201);
  assert.equal((await whenFree(() => api("POST", "/agents", agent("builder", { harness: "pi", tools: ["bash"] })))).status, 201);
  const run = async (commands, more = {}) => {
    const started = await whenFree(() => api("POST", "/agents/builder/runs", { input: { content: `Email calls: ${JSON.stringify(commands.map((command) => ["bash", { command }]))}` }, ...more }));
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 120_000 });
    return started.body.run_id;
  };
  const plain = await run(Array.from({ length: 8 }, (_, i) => `echo line ${i}`));
  // Its rows through the calls-free read a page follows, and what that read cut: nothing once it is read twice.
  const read = async () => {
    const before = cutPasses.count;
    const { body } = await api("GET", `/runs/${plain}/timeline?limit=100`);
    return { rows: JSON.stringify(body.rows ?? body), cut: cutPasses.count - before };
  };
  const settled = await until(async () => {
    const now = await read();
    return now.cut === 0 && now;
  }, 15_000, "the first run's rows never settled");
  const operator = await run(["echo hi"], { github: "operator" });
  assert.equal(minted.length, 1, "the second run was given a token");
  await until(() => hook.got.some(({ sent }) => sent.type === "run.ended" && sent.data.run_id === operator), 15_000, "the second run's end was never told");
  const after = await read();
  assert.equal(after.rows, settled.rows);
  // The run's title is cut at each build, whatever is held: it is not among the rows.
  assert.ok(after.cut <= 2, `no row of the first run was cut again: ${after.cut}`);
});

test("Mode 2: a run started without the field asks nothing and its command gets no token", { timeout: 180_000 }, async (t) => {
  const { api, hook } = await split(t);
  assert.equal((await whenFree(() => api("POST", "/agents", agent("builder", { harness: "pi", tools: ["bash"] })))).status, 201);
  const calls = [["bash", { command: 'echo "token=[${GH_TOKEN:-none}]"' }]];
  const started = await whenFree(() => api("POST", "/agents/builder/runs", { input: { content: `Email calls: ${JSON.stringify(calls)}` } }));
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 120_000 });
  const view = (await api("GET", `/runs/${started.body.run_id}`)).body;
  assert.match(view.result?.final_answer ?? "", /token=\[none\]/);
  assert.equal(hook.got.filter((one) => one.sent.kind === "github_token").length, 0);
});
