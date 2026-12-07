import assert from "node:assert/strict";
import { test } from "node:test";
import { sdkRunKey } from "../dist/sdk/runs.js";
import { openStore } from "../dist/store/index.js";
import { queued } from "./store-helpers.mjs";
import { atTestEnd, dropSchema, freshSchema, PG_URL } from "./store-target.mjs";
import { serve, withEnv } from "./support.mjs";

test("run deletion can be retried when an SDK inbox still holds its learning", async (t) => {
  if (PG_URL) {
    const schema = await freshSchema();
    withEnv(t, { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema });
    atTestEnd(() => dropSchema(schema));
  }

  const runId = "run-1";
  const key = sdkRunKey("sdk-example");
  const inbox = {
    run_id: "sdk-example",
    learning_writers: [runId],
    learning_workflows: [{ name: "example", workflow: { instructions: "Example workflow text." } }],
  };
  let competing = true;
  const { api, store } = await serve(t, {
    runner: false,
    openStore: async (options) => {
      const real = await openStore(options);
      const replaceIf = real.settings.replaceIf.bind(real.settings);
      t.mock.method(real.settings, "replaceIf", async (rowKey, ...args) =>
        rowKey === key && competing ? false : replaceIf(rowKey, ...args),
      );
      return real;
    },
    agentDeleteAt: async (step, id) => {
      // An inbox written after the first cleanup pass must be cleared by the post-tombstone pass.
      if (step === "run_forgotten" && id === runId) await store.settings.put(key, inbox);
    },
  });
  await queued(store, runId);
  const claim = await store.claim(runId, "runner-test");
  assert.ok(claim);
  await store.runs.update(claim, { state: "ended" });

  const deletion = await api("DELETE", `/runs/${runId}`);
  assert.deepEqual(await store.settings.get(key), inbox);
  assert.equal(deletion.status, 503);
  assert.equal(deletion.body.error.code, "unavailable");
  assert.equal(deletion.body.error.retryable, true);
  assert.equal((await api("GET", `/runs/${runId}`)).status, 410);

  competing = false;
  assert.equal((await api("DELETE", `/runs/${runId}`)).status, 204);
  assert.deepEqual(await store.settings.get(key), { ...inbox, learning_workflows: [] });
});
