// Run only against the disposable Postgres test service. The released launcher makes the seed and later serves
// both stores. Only the pull request's launcher migrates them. No provider credentials enter either process.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { FAUX, printed } from "../test/support.mjs";

const url = process.env.AGENTRUN_TEST_PG_URL;
const previous = process.env.AGENTRUN_TEST_PREVIOUS_BIN;
assert.ok(url && previous, "Set AGENTRUN_TEST_PG_URL and AGENTRUN_TEST_PREVIOUS_BIN for the release smoke");
const head = fileURLToPath(new URL("../launcher/agentrun-serve", import.meta.url));

async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  const done = once(child, "exit");
  const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
  child.kill("SIGTERM");
  try { await done; } finally { clearTimeout(timer); }
}

async function serve(env, work) {
  const server = spawn(previous, ["--data", env.HOME, "--port", "0", "--faux", FAUX, "--no-runner"], { env });
  try {
    const output = await printed(server, /^Open /m, { backstopMs: 30_000 });
    const base = /^agentrun-serve on (http:\/\/127\.0\.0\.1:\d+\/v2) /m.exec(output)?.[1];
    assert.ok(base, "the released server printed its address");
    const api = async (path, body) => {
      const answer = await fetch(base + path, {
        method: body ? "POST" : "GET", headers: { authorization: "Bearer " + env.AGENTRUN_TOKEN, "content-type": "application/json" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
      });
      assert.ok(answer.ok, `${path.split("/")[1]} returned ${answer.status}`);
      return answer.json();
    };
    await work(api);
  } finally {
    await stop(server);
  }
}

const create = (api, id) => api("/agents", { definition: { id, name: id, instructions: "Answer.", tools: [] } });

async function run(api, client, schema, runner) {
  await create(api, "smoke");
  const { run_id } = await api("/agents/smoke/runs", { input: { content: "Hello" } });
  assert.ok(run_id);
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    assert.equal(runner.exitCode ?? runner.signalCode, null, "the published runner exited before completion");
    const { status } = await api("/runs/" + run_id);
    assert.ok(!["failed", "cancelled"].includes(status), `run ended ${status}`);
    if (status === "completed") {
      const { rows: [claim] } = await client.query(`SELECT epoch, runner, state FROM ${schema}.runs WHERE id = $1`, [run_id]);
      if (claim.state === "ended" && Number(claim.epoch) > 0 && claim.runner === null) return;
    }
    await delay(200);
  }
  assert.fail("the published runner did not claim, complete and release the run");
}

for (const seeded of [false, true]) {
  test(`published server and runner on the upgraded ${seeded ? "seeded" : "empty"} store`, async (t) => {
    const schema = "smoke_" + randomBytes(10).toString("hex");
    const home = await mkdtemp(join(tmpdir(), "store-smoke-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    t.after(async () => {
      try { await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await client.end(); }
    });
    const env = {
      HOME: home, PATH: process.env.PATH, AGENTRUN_TELEMETRY: "0", AGENTRUN_ACCOUNTS: "0",
      AGENTRUN_STORE_URL: url, AGENTRUN_STORE_SCHEMA: schema, AGENTRUN_MIGRATE: "off",
      AGENTRUN_TOKEN: "ar_test_" + randomBytes(24).toString("hex"), AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"),
    };
    if (seeded) await serve({ ...env, AGENTRUN_MIGRATE: "auto" }, (api) => create(api, "seed"));
    const result = JSON.parse(execFileSync(head, ["migrate", "--json"], { env, timeout: 90_000 }));
    assert.equal(result.version, result.build);
    assert.deepEqual(result.validationPending, []);
    await serve(env, async (api) => {
      if (seeded) await api("/agents/seed");
      const runner = spawn(previous, ["runner", "--data", home, "--faux", FAUX, "--loops", "1"], { env, stdio: "ignore" });
      try { await run(api, client, schema, runner); } finally { await stop(runner); }
      if (seeded) {
        // Exercise the read itself. Apply the incompatible fixture directly so the policy cannot catch it first.
        await api("/agents/seed");
        await client.query(`ALTER TABLE ${schema}.agents DROP COLUMN description`);
        await assert.rejects(api("/agents/seed"), /agents returned 500/);
      }
    });
  });
}
