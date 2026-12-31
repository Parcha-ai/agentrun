import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { readBackOf } from "@parcha/agentrun-computer";
import { agent, client, serve } from "./support.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { localWorkspace } from "../dist/workspace/local.js";
import { runTools } from "../dist/workspace/run-tools.js";
import { readLaunchBody } from "../dist/run-launch.js";

const path = "/agents/one/runs";
const input = { content: "Wait for the report." };
async function world(t) {
  const server = await serve(t, { runner: false, tokens: [{ id: "host", token: "not-a-secret-" + "0".repeat(24) }], accounts: true });
  const { api } = server;
  assert.equal((await api("POST", "/agents", agent("one"))).status, 201);
  return { ...server, start: command_seconds => api("POST", path, { input, command_seconds }) };
}

test("only a server token can set command_seconds, and naming a computer still needs the listed token", async t => {
  const { api, baseUrl, token } = await world(t);
  const key = await client(baseUrl, token, { owner: true })("POST", "/settings/api-keys", { name: "member" });
  assert.equal(key.status, 201);
  const answer = await client(baseUrl, key.body.api_key)("POST", path, { input, command_seconds: 60 });
  assert.equal(answer.status, 403);
  assert.deepEqual(answer.body.error.details, { reason: "server_token_only", field: "command_seconds" });
  const named = await api("POST", path, { input, command_seconds: 60, computer: { existing: "box" } });
  assert.equal(named.status, 403);
  assert.equal(named.body.error.details.field, "computer");
  assert.equal((await api("GET", "/runs")).body.runs.length, 0);
});

test("the launch keeps the requested whole seconds at both bounds", async t => {
  const { store, start } = await world(t);
  for (const value of [59, 60.1, 3601, "90", null]) assert.equal((await start(value)).status, 422);
  for (const value of [60, 3600]) {
    const made = await start(value);
    assert.equal(made.status, 202);
    assert.equal(readLaunchBody((await store.runs.launch(made.body.run_id)).body).commandSeconds, value);
  }
});

test("an earlier runner disables the feature and refuses only opted-in starts before writing", async t => {
  const { api, store, start } = await world(t);
  const feature = async () => (await api("GET", "/capabilities")).body.features.command_seconds;
  assert.equal(await feature(), true);
  await store.runners.put({ runner: "old", incarnation: "old-1", refused: null, host: null, port: null, seenAt: Date.now(), version: "0.1.0-beta.1000", slots: 1 });
  assert.equal(await feature(), false);
  assert.equal((await start(90)).status, 503);
  assert.equal((await api("GET", "/runs")).body.runs.length, 0);
  assert.equal((await start()).status, 202);
});

for (const commandSeconds of [undefined, 90]) {
  test(commandSeconds ? "only a foreground command gets sign-ins and the background answer explains why" : "without command_seconds both commands get the usual environment and text", async t => {
    const root = mkdtempSync(join(tmpdir(), "commands-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const box = realProcesses(fakeComputer(root), root);
    const seen = [];
    const start = box.overrides["process.start"];
    box.overrides["process.start"] = params => {
      seen.push(["OP_SERVICE_ACCOUNT_TOKEN", "GH_TOKEN"].filter(name => name in (params.env ?? {})));
      return start(params);
    };
    const tools = await runTools(localWorkspace(root), { kind: "sandbox", computer: box, check: { readBackOf } }, {
      mode: 1, context, commandSeconds, commandEnv: async env => ({ ...env, OP_SERVICE_ACCOUNT_TOKEN: "stand-in", GH_TOKEN: "stand-in" }),
    });
    const [bash, background] = tools.hostTools(["bash", "bash_background"]);
    const ask = { callId: "call", signal: new AbortController().signal };
    const both = ["OP_SERVICE_ACCOUNT_TOKEN", "GH_TOKEN"];
    assert.equal((await bash.call({ command: "true" }, ask)).isError, false);
    assert.deepEqual(seen.at(-1), both);
    const started = await background.call({ command: "true" }, { ...ask, callId: "second" });
    assert.match(started.text, /Started background process/);
    assert.deepEqual(seen.at(-1), commandSeconds ? [] : both);
    if (commandSeconds) {
      assert.match(started.text, /without the run's own sign-ins/);
      assert.match(background.description, /90 seconds.*wake.*cut off.*files.*&.*server.*watcher/i);
    } else assert.doesNotMatch(background.description + started.text, /outlive its turn|sign-ins/);
    await tools.end();
  });
}

const login = { kind: "host_login", provider: "claude", connection_id: "conn-ok", generation: 5 };
test("a model sign-in from the host excludes command_seconds before a run is written", async t => {
  const { api } = await world(t);
  const answer = await api("POST", path, { input, command_seconds: 60, model_access: login });
  assert.equal(answer.status, 422);
  assert.ok(answer.body.error.fields.some(issue => issue.field === "command_seconds" && issue.message === "command_seconds can't be used on a run whose model sign-in comes from its host."));
  assert.equal((await api("GET", "/runs")).body.runs.length, 0);
});

test("an earlier launch with both still runs on its login with the usual turn end", async t => {
  const { store, start } = await world(t);
  const made = await start(60);
  const stored = (await store.runs.launch(made.body.run_id)).body;
  const read = readLaunchBody({ ...stored, model_access: login });
  assert.equal(read.modelAccess.provider, "claude");
  assert.equal(read.commandSeconds, undefined);
});
