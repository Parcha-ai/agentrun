import assert from "node:assert/strict";
import { test } from "node:test";
import { computerObservation, denial, runnerPolicy, sandboxReporter } from "../dist/sandbox-policy.js";
import { sandboxEvent } from "../dist/timeline/sandbox.js";
import { keepPresence } from "../dist/runner/presence.js";
import { serve } from "./support.mjs";

test("capabilities require current process marks, ignore refused runners and expose no runner identity", async t => {
  const { api, store } = await serve(t, { runner: false, runnerApart: true });
  const read = async () => (await api("GET", "/capabilities")).body.sandbox;
  assert.deepEqual(await read(), { reporting: false, evidence: "no_claimants" });
  const presence = keepPresence(store.runners, "private-runner", null, { settings: store.settings, isolation: "uid", env: {} });
  t.after(() => presence.close());
  await presence.relay(null);
  const caps = await read();
  assert.ok(Number.isFinite(Date.parse(caps.expires_at)));
  assert.deepEqual(caps, { reporting: true, policy_version: "sandbox/1", evidence: "runner_presence",
    expires_at: caps.expires_at, user: "separate", script_jail: "off" });
  await store.runners.put({ runner: "old", incarnation: "unmarked", refused: null, slots: 1, version: null });
  assert.equal((await read()).reporting, false);
  assert.equal((await read()).user, "unknown");
  await store.runners.put({ runner: "old", incarnation: "unmarked", refused: "offline", slots: 1, version: null });
  assert.equal((await read()).reporting, true);
  await presence.close();
  assert.deepEqual(await store.settings.all({ prefix: "runner.sandbox." }), []);
});

test("a flood coalesces by reason and phase and leaves room for an unknown outcome", () => {
  let at = 0;
  const events = [];
  const report = sandboxReporter((summary, event) => events.push(event), () => at);
  for (let second = 0; second < 100; second++) {
    at = second * 1000;
    for (let i = 0; i < 10; i++) report(denial("gate_denied"));
    if (second === 4) assert.equal(events.length, 1);
  }
  assert.equal(events.length, 12);
  report(denial("gate_denied", true));
  assert.equal(events.length, 13);
  assert.equal(events.at(-1).next, "reconcile");
  assert.equal(new Set(events.map(event => event.operation_id)).size, events.length);
  for (const event of events) assert.deepEqual(sandboxEvent(event), event);
});

test("a computer can still receive command grants without a run-folder shell", () => {
  assert.equal(runnerPolicy("process", "none", undefined, true, { granted: true, computer: { card: { groups: ["exec"] } } }).command_credentials, "configured");
  assert.equal(runnerPolicy("process", "none", "read-only", true).command_credentials, "withheld");
  assert.equal(runnerPolicy("process", "none", undefined, false).command_credentials, "unset");
});

test("only host decisions can assert non-dispatch, never a provider code or arbitrary returned text", () => {
  for (const code of ["denied", "refused", "timeout", "unreachable", "gone", "unfinished"]) {
    const event = computerObservation(code);
    assert.equal(event.evidence, "observation");
    assert.equal(event.dispatch, "unknown");
    assert.equal(event.next, "reconcile");
  }
  assert.equal(computerObservation("denied at https://private.invalid/?key=test"), undefined);
  const launch = runnerPolicy("process", "local", "private policy", true);
  assert.equal(launch.user, "shared");
  assert.equal(launch.serverless_network, "deny_requested");
  assert.equal(launch.command_credentials, "withheld");
  assert.equal(launch.bash_policy, "unknown");
  const event = { ...launch, policy_version: "sandbox/1" };
  assert.deepEqual(sandboxEvent(event), event);
  assert.equal(sandboxEvent({ ...event, command: "private" }), undefined);
  assert.equal(sandboxEvent({ ...event, evidence: "private" }), undefined);
});

test("credential evidence distinguishes withheld grants from absent grants and checks computer execution", () => {
  const access = (enabled, groups, offered, granted) => runnerPolicy("uid", "none", undefined, offered,
    { granted, computer: { exec: enabled, card: { groups } } }).command_credentials;
  assert.equal(access(false, ["exec"], true, true), "withheld");
  assert.equal(access(undefined, ["display"], true, true), "withheld");
  assert.equal(access(undefined, ["exec"], false, true), "withheld");
  assert.equal(access(undefined, ["processes"], true, true), "configured");
  assert.equal(access(undefined, ["exec"], false, false), "unset");
  assert.equal(runnerPolicy("uid", "local", undefined, false, { granted: true }).command_credentials, "withheld");
  assert.equal(runnerPolicy("uid", "local", undefined, true, { granted: true }).command_credentials, "configured");
});

test("a mounted computer permits image reads beyond the folder even without shell execution", () => {
  const event = runnerPolicy("uid", "none", undefined, false, { granted: false, computerImages: true });
  assert.equal(event.filesystem, "run_folder_and_computer_images");
  assert.equal(runnerPolicy("uid", "local", undefined, false).filesystem, "run_folder");
  assert.deepEqual(sandboxEvent({ ...event, policy_version: "sandbox/1" }), { ...event, policy_version: "sandbox/1" });
});

test("imported evidence cannot upgrade a specification or an uncertain outcome", () => {
  const spec = { surface: "computer", phase: "claim", provider: "test", layer: "computer", evidence: "spec",
    managed_by: "server", requested: "allow", selected: "allow", enforced: "unknown", expires_at: null };
  const read = event => sandboxEvent({ ...event, policy_version: "sandbox/1" });
  assert.ok(read(spec));
  assert.equal(read({ ...spec, enforced: "open" }), undefined);
  assert.equal(read({ ...spec, evidence: "provider_readback" }), undefined);
  for (const event of [computerObservation("timeout"), denial("approval_denied", true)]) {
    assert.ok(read(event));
    assert.equal(read({ ...event, dispatch: "not_sent", next: "request_scoped_access" }), undefined);
    assert.equal(read({ ...event, next: "request_scoped_access" }), undefined);
  }
  assert.equal(read({ ...denial("gate_denied"), layer: "computer" }), undefined);
  assert.equal(read({ ...denial("gate_denied"), reason: "outcome_unknown" }), undefined);
  assert.equal(read({ ...runnerPolicy("uid", "local", undefined, false), surface: "computer" }), undefined);
});
