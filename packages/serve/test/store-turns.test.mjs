// What this server's queues order here, ordered across the servers on a store too (store-turn.ts): a change of a saved
// MCP server, a trigger's removal or move, a file's bytes, a sealed model login and the scout agent each wait for the turn
// another server holds, and the first starts of one inline agent on two servers share its id.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { saveArchilSettings } from "../dist/archil-settings.js";
import { ComposioTriggers } from "../dist/composio-triggers.js";
import { mcpServersOverStore } from "../dist/mcp-servers-store.js";
import { firstAgentKey } from "../dist/runs-over-store.js";
import { openStore } from "../dist/store/index.js";
import { storeTurns } from "../dist/store-turn.js";
import { Suggestions } from "../dist/suggestions.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { storeOn } from "./store-helpers.mjs";
import { serve, withEnv } from "./support.mjs";

/** A key the fakes never check, held in a name so no literal sits beside a key variable. */
const STAND_IN = "not-a-secret-turns";

/** A server on a disk service's fake: an agent with a trigger, a saved MCP server, a file with no bytes yet. */
async function setup(t) {
  withEnv(t, { ARCHIL_API_KEY: STAND_IN }, ["AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL"]);
  const control = archilControlFetch({ region: "aws-us-east-1", strict: true });
  const disks = new Map();
  const makeDisk = ({ disk }) => disks.get(disk) ?? disks.set(disk, Object.assign(new FakeArchilDisk(), { id: disk })).get(disk);
  const server = await serve(t, { runner: false, archilControl: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk } });
  await saveArchilSettings(server.store, { region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
  return server;
}
const made = (answer, status = 201) => (assert.equal(answer.status, status, JSON.stringify(answer.body)), answer.body);

test("a change waits while another server holds the turn of what it changes, and goes on once it lets go", { timeout: 120_000 }, async (t) => {
  const { api, store, baseUrl, token } = await setup(t);
  made(await api("POST", "/workspace/disk"), 200);
  const agent = made(await api("POST", "/agents", { definition: { name: "Watch", description: "Watches.", instructions: "Watch.", skills: [], tools: [] } }));
  const trigger = made(await api("POST", "/triggers", { name: "daily", source: { kind: "schedule", cron: "0 18 * * *", timezone: "UTC" }, target: { kind: "start_run", agent_id: agent.agent_id, input: { content: "Go." } } }));
  await store.mcp.put({ name: "fixture", url: "https://example.invalid/mcp", auth: "per_run", tools: [], sealed: null });
  const { file, upload } = made(await api("POST", "/files", { path: "a.txt", size_bytes: 5 }));
  const bytes = (path, body) => fetch(new URL(path, baseUrl), { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" }, body });

  let scout;
  t.mock.method(Suggestions.prototype, "list", async function () { scout = this.deps.scoutAgent; return {}; });
  made(await api("GET", "/suggestions"), 200);
  const changes = [
    ["mcp_servers.turn.composio", () => api("DELETE", "/settings/mcp-servers/fixture"), 204],
    [`trigger.turn.${trigger.id}`, () => api("DELETE", `/triggers/${trigger.id}`), 204],
    [`upload.turn.${file.file_id}`, () => bytes(upload.url, "hello"), 200],
    [`model_login.turn.${createHash("sha256").update(JSON.stringify([null, "conn-1"])).digest("hex")}`, () => bytes("/v2/workspace/disk/model-logins/conn-1", "sealed"), 200],
    ["github.turn.scout.", async () => ({ status: (await scout()) ? 200 : 500 }), 200],
  ];
  for (const [key, change, status] of changes) {
    const held = { holder: "another server", until: Date.now() + 60_000 };
    await store.settings.put(key, held);
    const changed = change();
    assert.equal(await Promise.race([changed.then(({ status: said }) => said), sleep(300, "waits")]), "waits", key);
    assert.ok(await store.settings.removeIf(key, held));
    const answer = await changed;
    assert.equal(answer.status, status, `${key}: ${JSON.stringify(answer.body)}`);
    // A route may answer inside its turn, so the turn's row can outlive the answer by a moment.
    const by = Date.now() + 5_000;
    while ((await store.settings.get(key)) !== undefined && Date.now() < by) await sleep(20);
    assert.equal(await store.settings.get(key), undefined, `${key}: no turn is left`);
  }
});

const inline = { external: { source: "host", kind: "expert", id: "42", version: 1 }, definition: { name: "Expert", description: "Answers.", instructions: "Answer.", skills: [], tools: [] }, input: { content: "Go." } };
const KEY = firstAgentKey("host:expert:42", null);

test("an inline agent's first start takes the id another server's first start holds, and lets it go once the agent is written", { timeout: 60_000 }, async (t) => {
  const { api, store } = await serve(t, { runner: false });
  const agentId = "019b0000-0000-7000-8000-00000000000a";
  await store.settings.put(KEY, { agentId });
  const { run_id } = made(await api("POST", "/runs", inline), 202);
  assert.equal((await store.runs.get(run_id)).agentId, agentId);
  assert.equal(await store.settings.get(KEY), undefined);
});

test("an inline agent another server wrote as this start asked for its id is the one this start runs", { timeout: 60_000 }, async (t) => {
  const written = "019b0000-0000-7000-8000-00000000000b";
  let raced = false;
  const { api, store } = await serve(t, {
    runner: false,
    openStore: async (options) => {
      const db = await openStore(options);
      const putIfAbsent = db.settings.putIfAbsent.bind(db.settings);
      t.mock.method(db.settings, "putIfAbsent", async (key, value) => {
        if (key === KEY && !raced) {
          raced = true;
          await db.runs.createInline({
            agent: { id: written, name: "Expert", description: "Answers.", ref: "host:expert:42" }, revision: { id: "rev-other", version: "0", kind: "agentic", body: { instructions: "Answer.", tools: [], skills: {} }, skills: {} },
            run: { id: "run-other" }, launch: { body: { input: { content: "Go." }, title: "Go.", place: { mode: "runner" } } },
          });
        }
        return putIfAbsent(key, value);
      });
      return db;
    },
  });
  const { run_id } = made(await api("POST", "/runs", inline), 202);
  assert.ok(raced);
  assert.equal((await store.runs.get(run_id)).agentId, written);
  assert.equal(await store.settings.get(KEY), undefined);
  assert.equal((await store.agents.list()).length, 1);
});

test("saves of one MCP server, and steps of one Composio project, on two servers go one at a time", { timeout: 60_000 }, async (t) => {
  const { store } = await storeOn(t);
  const fake = await startFakeMcp({});
  t.after(() => fake.close());
  const env = { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") };
  let at = 0;
  let most = 0;
  /** A server's turns, counting how many servers are at work in one at once. */
  const counted = (thing) => {
    const turn = storeTurns(store, { keyOf: (name) => `${thing}.turn.${name}`, what: thing });
    return (name, work) => turn(name, async () => {
      most = Math.max(most, ++at);
      await sleep(20);
      return work().finally(() => at--);
    });
  };
  const registries = [0, 1].map(() => {
    const registry = mcpServersOverStore(store, env, "0.0.0", undefined, counted("mcp_server"));
    registry.attach("", "", true);
    t.after(() => registry.close?.());
    return registry;
  });
  const saves = await Promise.allSettled([0, 1, 0, 1].map((i) => registries[i].save("srv", { url: fake.url, auth: { type: "none" } })));
  assert.ok(saves.some(({ status }) => status === "fulfilled"));
  // One that finds another's row since it read is refused, as on one server.
  for (const { reason } of saves) if (reason) assert.equal(reason.code, "precondition_failed", String(reason));
  assert.deepEqual([most, at], [1, 0]);

  most = 0;
  let steps = 0;
  const composio = [0, 1].map(() => new ComposioTriggers({ onStore: counted("composio_project"), credential: async () => ({ key: STAND_IN, user: "u", toolkit: "github" }), holders: async () => [], signal: new AbortController().signal, say: () => {}, sealed: {}, control: {} }));
  await Promise.all([0, 1, 0, 1].map((i) => composio[i].inTurnOf("srv", async () => void steps++)));
  assert.deepEqual([most, at, steps], [1, 0, 4]);
  assert.deepEqual((await store.settings.all()).filter(({ key }) => key.includes(".turn.")), []);
});
