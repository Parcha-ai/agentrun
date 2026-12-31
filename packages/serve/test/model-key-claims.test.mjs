import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { openRunLaunch, sealHandedLaunch, sealRunLaunch } from "../dist/store/seal.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { agent, serve, startInProcessRunner, withEnv } from "./support.mjs";
import { until } from "./trigger-support.mjs";

const credential = () => randomBytes(24).toString("hex");

test("a child inherits the credential and gateway as its own launch key", () => {
  const sealKey = randomBytes(32);
  const model = { key: credential(), origin: "https://gateway.invalid", fromMessage: true };
  const sealed = sealRunLaunch(sealKey, "parent", { model });
  const copy = sealHandedLaunch(sealKey, "parent", sealed, "child", true);
  const child = openRunLaunch(sealKey, "child", copy)?.model;
  assert.ok(child?.key === model.key && child.origin === model.origin);
  assert.equal(child.fromMessage, undefined);
});

// At $100 per million output tokens the least request costs $0.1024. Keep the
// runner down between the raise and the message so the next claim sees both.
for (const [name, options] of [
  ["a new runner sends on the message key", {}],
  ["a run process gets the message key from its runner", { childRuns: {} }],
  ["a raise alone wakes a run still holding the message key", { wake: true }],
  ["a new runner still enforces the launch key budget", { launch: true }],
  ["another provider's allowance cannot pay for the message key's request", { reserved: true }],
]) test(name, { timeout: 120_000 }, async (t) => {
  const gateway = await startFauxGateway({ text: "Done." });
  t.after(() => gateway.close());
  const posts = () => gateway.requests.filter((r) => r.method === "POST");
  withEnv(t, { AGENT_MODEL_BASE_URL: gateway.url, AGENT_MODEL: "gpt-6.1-terra", AGENT_MODEL_PRICE: "0,100" },
    ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_PRICE", "AGENT_MODEL_API_KEY", "AGENT_MODEL_GATEWAY_IDS", "OPENAI_API_KEY", "OPENROUTER_API_KEY"]);
  const { api, store, data, closeRunner } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("limited"))).status, 201);
  const start = await api("POST", "/agents/limited/runs", {
    input: { content: "Go." }, model_key: credential(), limits: { time_usd: 0, other_usd: 0.01 },
  });
  assert.equal(start.status, 202);
  const id = start.body.run_id;
  const path = `/runs/${id}`;
  let epoch = 0;
  const settle = async () => {
    const row = await until(async () => {
      const run = await store.runs.get(id);
      return run.epoch > epoch && run.runner === null && ["parked", "ended", "failed", "stopped"].includes(run.state) && run;
    }, 35_000, "the next claim did not settle");
    epoch = row.epoch;
    return (await api("GET", path)).body;
  };
  assert.equal((await settle()).pending?.kind, "budget");
  assert.equal(posts().length, 0);
  await closeRunner();
  const raise = async (limits) => {
    const result = await api("PATCH", path, { limits });
    assert.equal(result.status, 200);
    assert.equal(result.body.resumed, true);
  };
  await raise(options.reserved ? { allowances: [{ provider: "daytona", usd: 5 }] } : { other_usd: options.wake ? 0.02 : 5 });
  const next = credential();
  if (!options.launch) assert.equal((await api("POST", path + "/messages", { content: "Continue.", model_key: next })).status, 202);
  const stop = await startInProcessRunner(data, { childRuns: options.childRuns });
  t.after(() => stop());
  let run = await settle();
  if (options.wake) {
    assert.equal(run.pending?.kind, "budget");
    assert.equal(posts().length, 0);
    await raise({ other_usd: 5 });
    run = await settle();
  }
  if (options.reserved || options.launch) {
    assert.equal(posts().length, 0);
    if (options.reserved) assert.equal(run.pending?.kind, "budget");
    else assert.equal(run.status, "failed");
  } else {
    assert.ok(posts().length > 0, "the raised cap covers the next request");
    assert.ok(posts().every((r) => r.headers.authorization === `Bearer ${next}`));
    assert.equal(run.status, "completed");
  }
});

test("after a ceiling raise, model spend and excess computer time park the run for another raise", async (t) => {
  const { cap, capRun, quiet, rootEntries, SONNET } = await import("./adapter-pi-cap-support.mjs");
  const { piAdapterSpec, scriptedOrigin, closeOpenSessions } = await import("./conformance-pi-adapter.mjs");
  const { launchAllowancesOf } = await import("../dist/run-limits.js");
  const { sendCommand } = await import("../dist/runner/commands.js");
  t.after(closeOpenSessions);
  const script = [{ call: "raise" }, { call: "again" }, { say: "Done." }];
  const limits = { timeUsd: 0.01, otherUsd: 0.15, allowances: [] };
  const capUsd = 0.16;
  const { claimModelKey, onClaimKey } = await import("../dist/runner/claim-secrets.js");
  const sealKey = randomBytes(32);
  const origin = "https://gateway.invalid";
  const sealed = sealRunLaunch(sealKey, "run-1", { model: { key: credential(), origin } });
  const runKey = await claimModelKey({ sealKey, env: { AGENT_MODEL_BASE_URL: origin }, store: { runs: { launch: async () => ({ sealed }) } } }, "run-1");
  let server;
  let charged = false;
  const specOf = (sent) => async (claim, run) => {
    const tools = {
      raise: { name: "raise", replaySafe: false, run: async () => {
        const { id } = await sendCommand(server, "run-1", { kind: "raise", body: {
          capUsd: 0.21, ceilingUsd: 0.5, limits: { time_usd: 0.01, other_usd: 0.2, allowances: [] },
        } });
        await until(async () => (await server.commands("run-1", id - 1)).some((c) => c.id === id && c.takenAt !== null), 10_000, "raise not taken");
        await run.ledger.paid.admit({ id: "time", name: "computer time", holdUsd: 0.02, basis: "one stretch", chargedBy: "daytona", tool: "compute" });
        await run.ledger.paid.settle("time", 0.02);
        charged = true;
        return "Done.";
      } },
      again: { name: "again", replaySafe: false, run: async () => "Again." },
    };
    return piAdapterSpec({ script, tools, hooks: quiet }, { fetch: scriptedOrigin(script, sent), price: () => 0.095 })(claim, run);
  };
  const { row, sent, store } = await capRun(t, {
    script, specOf, during: async (opened) => { server = opened; },
    cap: { capUsd, park: (refusal, now) => cap.parkOf(refusal, now), checkRaise: cap.checkRaise, followUpOf: cap.followUpOf },
    runCap: { ceilingUsd: () => 0.5, capUsd: () => capUsd, modelOf: () => SONNET, ...launchAllowancesOf({ limits }, new Set(["daytona"]), onClaimKey(runKey)) },
  });
  // Two $0.095 requests leave less than the minimum on the $0.20 key.
  // Computer time used $0.02 of the $0.21 cap, twice its own budget.
  assert.deepEqual((await rootEntries(store, "agentrun.raise")).map((r) => r.keyUsd), [0.2]);
  assert.equal(charged, true);
  assert.equal(sent.length, 2);
  assert.equal(row.state, "parked");
  assert.equal((await rootEntries(store, "agentrun.budget")).length, 1);
});
