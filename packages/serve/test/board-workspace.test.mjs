// Exercise enrollment and the scoped runner as two successive processes on the same private store.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { agent, client, follow, printed, serve } from "./support.mjs";
import { scriptJailPath } from "./script-jail-support.mjs";
import { lab, board as reservation } from "./device-support.mjs";
import { hookServer, until } from "./trigger-support.mjs";
import { mintSecret } from "../dist/standard-webhooks.js";
import { enrollVirtualBoard } from "../../../examples/board/virtual.mjs";

test("the virtual board pairs, attaches and starts a clap firing through reserved routes", async (t) => {
  const hook = await hookServer(t);
  const { server, owner, issue, status } = await lab(t, { launchHook: { url: hook.url, secret: mintSecret() } });
  const { code } = (await issue(reservation)).body;
  const enrolled = await enrollVirtualBoard({ server: server.baseUrl + "/embedded-device", code });
  assert.equal(enrolled.computer, reservation.computer);
  const board = await enrolled.connect();
  t.after(board.close);
  assert.equal((await status(reservation)).body.online, true);
  assert.equal((await owner("POST", "/agents", agent("monitor"))).status, 201);
  const trigger = await owner("POST", "/triggers", {
    name: "Clap", source: { kind: "device", computer: reservation.computer, event: "board.double_clap" },
    target: { kind: "start_run", agent_id: "monitor", input: { content: "Report." }, max_cost_usd: 0.5 },
  });
  assert.equal(trigger.status, 201);
  board.arm();
  const response = await board.doubleClap({ id: "ab".repeat(16), gap_ms: 350, peak: 500 });
  assert.equal(response.status, 202);
  await until(() => hook.got.length === 1, 5000, "clap handed to host");
  assert.deepEqual(response.body, { firings: [{ key: hook.got[0].sent.firing_id }] });
});

for (const apart of [false, true]) test(`a pre-enrolled device runs a scoped job after restart and is inaccessible from a different workspace (${apart ? "separate runner" : "one process"})`, { timeout: 120_000 }, async (t) => {
  // Both child processes share the fixture's data. Stop them before its cleanup runs.
  let stopRunner, stopServer;
  t.after(async () => { await stopRunner?.(); await stopServer?.(); });
  const local = await serve(t, { runner: false });
  const { baseUrl, data } = local;
  const issued = await local.api("POST", "/computers/pairings", {});
  assert.equal(issued.status, 201);
  const { computer, connect } = await enrollVirtualBoard({ server: baseUrl, code: issued.body.code });
  await local.stop();

  const workspace = "team:studio";
  const backend = randomBytes(32).toString("hex");
  const model = fileURLToPath(new URL("./fixtures/faux-board-dance.mjs", import.meta.url));
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const grant = JSON.stringify({ workspace, computer });
  const jail = await scriptJailPath(t);
  const child = spawn(process.execPath, [cli, "--data", data, "--port", new URL(baseUrl).port, "--faux", model, ...(apart ? ["--no-runner"] : [])], {
    env: {
      ...process.env, AGENTRUN_API_ONLY: "1", AGENTRUN_ACCOUNTS: "0", AGENTRUN_TELEMETRY: "0",
      AGENTRUN_TOKEN: randomBytes(32).toString("hex"), AGENTRUN_TOKENS: "backend:" + backend, AGENTRUN_WORKSPACE_TOKENS: "backend",
      AGENTRUN_SCRIPT_JAIL_PATH: jail, AGENTRUN_EMBEDDED_GRANT: grant,
    }, stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  stopServer = async () => { child.kill(); await exited; };
  await printed(child, /^agentrun-serve on /m);
  if (apart) {
    const runner = spawn(process.execPath, [cli, "runner", "--data", data, "--faux", model], {
      env: { ...process.env, AGENTRUN_TELEMETRY: "0", AGENTRUN_PUBLIC_URL: new URL(baseUrl).origin, AGENTRUN_SCRIPT_JAIL_PATH: jail, AGENTRUN_EMBEDDED_GRANT: grant },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const done = once(runner, "exit");
    stopRunner = async () => { runner.kill(); await done; };
    await printed(runner, /^Runner .* ready: /m);
  }
  let board = await connect();
  t.after(() => board.close());
  const api = client(baseUrl, backend);
  const scoped = (name) => (method, path, body) => api(method, path, body, { "agentrun-workspace": name });
  const other = scoped("team:elsewhere");
  const owner = scoped(workspace);
  const setting = agent("studio-dance", {
    computer: { kind: "embedded", provider: computer }, place: { mode: "runner" }, tool_settings: { embedded: { permission: "allow" } },
  });
  assert.equal((await other("POST", "/agents", setting)).status, 422);
  const saved = await owner("POST", "/agents", setting);
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const path = "/agents/studio-dance/runs";
  const request = { input: { content: "Dance once." } };
  assert.equal((await other("POST", path, request)).status, 404);
  const run = await owner("POST", path, request);
  assert.equal(run.status, 202, JSON.stringify(run.body));
  if (apart) {
    // The server releases the idle socket so the driver can dial the holding runner via the relay.
    const timeout = AbortSignal.timeout(20_000);
    const handoff = new Promise((_, reject) => timeout.addEventListener("abort", () => reject(new Error("The server did not release the board to the runner"))));
    assert.equal(await Promise.race([board.closed, handoff]), 1001);
    board = await connect();
  }
  const { last, rows } = await follow(owner, run.body.run_id, ["completed", "failed", "cancelled", "input_required"]);
  assert.equal(last.status, "completed", JSON.stringify(last.error));
  const calls = rows.filter((r) => r.kind === "tool_result" && r.tool_name === "computer_wasm_run");
  assert.equal(calls.length, 1);
  const receipt = JSON.parse(calls[0].tool_result_preview);
  assert.equal(receipt.tool, "dance");
  assert.equal(receipt.effects.length, 7);
  assert.equal(receipt.effectsApplied, false);
  assert.equal(receipt.simulated, true, "the simulation flag survives runner handoff");
  await board.close();
  assert.equal((await owner("POST", path, request)).status, 409);
});
