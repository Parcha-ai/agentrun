import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { openStore } from "../dist/store/index.js";
import { STEADY_LEASE, within } from "./runner-support.mjs";
import { atTestEnd, dropSchema, freshSchema, PG_URL } from "./store-target.mjs";
import { agent, serve, withEnv } from "./support.mjs";

test("the input_required filter includes an asking run whose runner releases it during the list read", { timeout: 120_000 }, async (t) => {
  if (PG_URL) {
    const schema = await freshSchema();
    withEnv(t, { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema });
    atTestEnd(() => dropSchema(schema));
  }
  let beforeFilteredRead;
  const { api, data, store } = await serve(t, {
    listerIdleMs: Infinity,
    runnerTiming: STEADY_LEASE,
    openStore: async (options) => {
      const opened = await openStore(options);
      const listed = opened.runs.listed;
      t.mock.method(opened.runs, "listed", async (filter) => {
        if (filter.agentId === "asks" && filter.status === "input_required") await beforeFilteredRead?.();
        return listed(filter);
      });
      return opened;
    },
  });
  const releasing = Promise.withResolvers();
  const allowRelease = Promise.withResolvers();
  const released = Promise.withResolvers();
  let runId;
  const prototype = Object.getPrototypeOf(store);
  const release = prototype.release;
  t.mock.method(prototype, "release", async function (claim, options) {
    if (claim.runId !== runId) return release.call(this, claim, options);
    releasing.resolve();
    await allowRelease.promise;
    try {
      return await release.call(this, claim, options);
    } finally {
      released.resolve();
    }
  });

  try {
    assert.equal((await api("POST", "/agents", agent("asks", { tools: ["ask_person"] }))).status, 201);
    const ask = join(data, "ask");
    const started = await api("POST", "/agents/asks/runs", { input: { content: `Pick a region once ${ask} exists.` } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    runId = started.body.run_id;
    await writeFile(ask, "");
    await within(releasing.promise, "the asking run reaches release", 30_000);

    const path = "/runs?agent=asks";
    assert.equal((await api("GET", `/runs/${runId}`)).body.status, "input_required");
    const before = await api("GET", path);
    assert.deepEqual(before.body.runs.map((run) => run.status), ["input_required"]);
    const [{ listStatus, behind }] = (await store.runs.listed({ agentId: "asks", archived: false, limit: 1 })).rows;
    assert.equal(listStatus, "input_required");
    assert.equal(behind, false);

    let releasedDuringRead = false;
    beforeFilteredRead = async () => {
      beforeFilteredRead = undefined;
      allowRelease.resolve();
      await within(released.promise, "the release commits", 30_000);
      assert.equal((await store.runs.get(runId)).runner, null);
      releasedDuringRead = true;
    };
    const filtered = await api("GET", `${path}&status=input_required`);
    assert.equal(filtered.status, 200, JSON.stringify(filtered.body));
    assert.ok(releasedDuringRead, "the release landed during the filtered read");
    assert.equal((await api("GET", `/runs/${runId}`)).body.status, "input_required");
    assert.deepEqual(filtered.body.runs.map((run) => run.run_id), [runId], "the filter includes the same run as its detail read");
  } finally {
    allowRelease.resolve();
  }
});
