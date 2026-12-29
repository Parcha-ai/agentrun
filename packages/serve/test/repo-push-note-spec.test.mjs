// What a run on a repository checkout is told of pushing, through both spec builders (pi's and the CLI's), over the
// Archil fake: only a run whose commands may receive the operator's GitHub token is
// told it can push its branch (runner/cli-run-spec.ts and adapter-run-spec.ts `pushing`, pr-checkout.ts
// RepoCheckoutOptions.push). A read-only run (a bash policy, as the scout's) and a run with no push credential are not.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pullRepo } from "./fixtures/git-http.mjs";
import { onePasswordFixture } from "./fixtures/onepassword.mjs";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { firstToolCall, mode2Run } from "./fixtures/mode2-mounted-run.mjs";

const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { FakeArchilDisk } = await import("./fixtures/archil-fake.mjs");
const { bookedIn } = await import("../dist/paid-calls.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");

const PUSH = /push your branch there to share your work/;

for (const [name, harness, build] of [["pi's spec", undefined, adapterRunSpecFromLaunch], ["the CLI spec (opencode)", "opencode", cliRunSpecFromLaunch]]) {
  test(`${name}: only a run whose commands can get the operator token is told it can push its checkout's branch`, { timeout: 180_000 }, async (t) => {
    const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "push-note-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const gh = join(dir, "gh");
    pullRepo(gh, "acme/widgets");
    const input = { content: "Work on https://github.com/acme/widgets." };
    const cases = [
      ["operator token, no bash policy", { github: "operator" }, {}, true],
      ["operator token, a read-only bash policy", { github: "operator" }, { toolSettings: { bash: { policy: "read-only" } } }, false],
      ["operator token, strict command grants", { github: "operator" }, {}, false, { AGENTRUN_COMMAND_GRANTS: "strict" }],
      ["no push credential", {}, {}, false],
    ];
    for (const [what, launch, body, told, env] of cases) {
      const run = await mode2Run(t, { harness, env, disk: new FakeArchilDisk(), processes: true, body: { checkout: "repository", ...body }, launch: { input, ...launch }, deps: { githubWeb: `file://${gh}` } });
      const { spec } = await run.claimNext(build);
      const line = spec.session.system.find((one) => / checked out in repo\//.test(one));
      assert.ok(line, `${what}: the checkout is named (${spec.session.system.join(" | ").slice(0, 400)})`);
      assert.match(line, /on the run's own branch agentrun\//, what);
      if (told) assert.match(line, PUSH, what);
      else assert.doesNotMatch(line, PUSH, what);
    }
  });
}

test("strict command grants withhold both tokens from the CLI shell and background processes while a named read works", async (t) => {
  const { hookServer } = await import("./trigger-support.mjs");
  const { besideLearningJudge, writeLearningJudge } = await import("../dist/learning-judge.js");
  const { mintSecret } = await import("../dist/standard-webhooks.js");
  const { leaseFor, dropLease } = await import("../dist/onepassword/lease.js");
  const { RUN_TOKEN_NOTE } = await import("../dist/onepassword/run-token.js");
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "command-grants-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const vault = onePasswordFixture(dir);
  const run = await mode2Run(t, {
    harness: "opencode", disk: new FakeArchilDisk(), processes: true, body: { tools: ["read", "bash"] },
    env: { AGENTRUN_COMMAND_GRANTS: "strict", AGENTRUN_1PASSWORD_FAKE: vault.path },
    launch: { github: "operator" }, handed: { onepassword: vault.token },
  });
  const hook = await hookServer(t);
  await writeLearningJudge(run.deps.store.settings, { judged: false, relay: true });
  t.after(besideLearningJudge(run.data, { url: hook.url, secret: mintSecret() }));
  const { claim, spec } = await run.claimNext(cliRunSpecFromLaunch);
  t.after(() => dropLease(claim));
  const ref = "op://Shared/Sentry/credential";
  const values = await leaseFor(claim, run.deps).grant([ref]);
  assert.deepEqual(values.get(ref), { value: vault.values.shared });
  const command = 'echo "${OP_SERVICE_ACCOUNT_TOKEN+vault}"';
  await firstToolCall(spec);
  await spec.hands.exec(command, { timeoutS: 10, onOutput: () => {} });
  await spec.hands.processes.start({ argv: ["sh", "-c", command], cwd: "", log: "background.log", waitGroup: true, orphans: "keep" });
  const starts = run.computer.calls.filter(([method, params]) => method === "process.start" && params.argv.some((word) => word.endsWith(command)));
  assert.equal(starts.length, 2);
  for (const [, params] of starts) {
    assert.equal(params.env?.OP_SERVICE_ACCOUNT_TOKEN, undefined);
    assert.equal(params.env?.GH_TOKEN, undefined);
  }
  assert.equal(hook.got.some((ask) => ask.sent.kind === "github_token"), false);
  assert.ok(!spec.session.system.join("\n").includes(RUN_TOKEN_NOTE));
});

for (const [name, harness, build, keeps] of [["pi's spec", undefined, adapterRunSpecFromLaunch, false], ["the CLI spec (opencode)", "opencode", cliRunSpecFromLaunch, true]]) {
  test(`${name}: a run whose bash is at the disk hands GitHub's token alone and says 1Password needs a computer; one with a computer stays as it was`, { timeout: 180_000 }, async (t) => {
    const { DISK_TOKEN_NOTE, RUN_TOKEN_NOTE } = await import("../dist/onepassword/run-token.js");
    const { hookServer } = await import("./trigger-support.mjs");
    const { besideLearningJudge, writeLearningJudge } = await import("../dist/learning-judge.js");
    const { mintSecret } = await import("../dist/standard-webhooks.js");
    const vault = `not-a-secret-${"onepassword-run"}`;
    const github = `not-a-secret-${"github-operator"}`;
    const hook = await hookServer(t, (res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token: github, expires_at: new Date(Date.now() + 3_600_000).toISOString() })));
    const cases = [
      ["at the disk", { computer: false }, [DISK_TOKEN_NOTE], "withheld"],
      ["at the disk, no bash", { computer: false, body: { tools: ["read"] } }, [], "withheld"],
      ["at the disk, strict grants", { computer: false, env: { AGENTRUN_COMMAND_GRANTS: "strict" } }, [], "withheld"],
      ["at the disk, no 1Password token", { computer: false, handed: undefined }, [], "unset"],
      ["with a computer", {}, keeps ? [RUN_TOKEN_NOTE] : [], "configured"],
    ];
    for (const [what, more, told, credentials] of cases) {
      const run = await mode2Run(t, { harness, disk: new FakeArchilDisk(), processes: true, handed: { onepassword: vault }, body: { tools: ["read", "bash"] }, ...more });
      const policies = [];
      const { spec } = await run.claimNext(build, { run: { sandbox: (policy) => policies.push(policy) } });
      const system = spec.session.system.join("\n");
      for (const note of [DISK_TOKEN_NOTE, RUN_TOKEN_NOTE]) assert.equal(system.split(note).length - 1, told.includes(note) ? 1 : 0, `${what}: ${note}`);
      assert.ok(!system.includes(vault), `${what}: the prompt holds no token`);
      assert.deepEqual(policies.filter((policy) => policy.surface === "runner").map((policy) => policy.command_credentials), [credentials], what);
    }
    // A run that holds both: the whole request to the disk carries GitHub's token and no 1Password token.
    const disk = new FakeArchilDisk();
    const run = await mode2Run(t, { harness, disk, computer: false, handed: { onepassword: vault }, launch: { github: "operator" }, body: { tools: ["read", "bash"] } });
    await writeLearningJudge(run.deps.store.settings, { judged: false, relay: true });
    t.after(besideLearningJudge(run.data, { url: hook.url, secret: mintSecret() }));
    const { spec } = await run.claimNext(build);
    if (spec.hands) await spec.hands.exec("echo at-the-disk", { timeoutS: 10, onOutput: () => {} });
    else await bookedIn({ call: "toolu_disk", pause: async () => {} }, () => spec.session.tools.find((tool) => tool.name === "bash").call({ command: "echo at-the-disk" }, { callId: "toolu_disk", signal: new AbortController().signal }));
    const sent = disk.calls.filter((call) => call.op === "exec").map((call) => JSON.stringify(call));
    const ours = sent.filter((call) => call.includes("at-the-disk"));
    assert.equal(ours.length, 1);
    assert.ok(ours[0].includes(github), "GitHub's token goes with the command as before");
    for (const call of sent) for (const form of [vault, Buffer.from(vault).toString("base64"), Buffer.from(vault).toString("hex"), "OP_SERVICE_ACCOUNT_TOKEN"]) assert.ok(!call.includes(form), "no request to the disk holds the 1Password token");
  });
}

test("a subagent of a run whose bash is at the disk is told that 1Password needs a computer; one of a run with a computer is not", { timeout: 60_000 }, async (t) => {
  const { DISK_TOKEN_NOTE } = await import("../dist/onepassword/run-token.js");
  for (const [computer, times] of [[false, 1], [true, 0]]) {
    const requests = [];
    const route = {
      model: "faux-1", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => `not-a-secret-${"r"}` },
      fetch: scriptedOrigin([{ call: "subagent", args: { prompt: "Say one" } }, { say: "one" }, { say: "done" }], requests), price: () => 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 1_000,
    };
    const run = await mode2Run(t, { disk: new FakeArchilDisk(), computer, handed: { onepassword: `not-a-secret-${"onepassword-run"}` }, body: { tools: ["read", "bash", "subagent"] }, deps: { routeOf: async () => route } });
    const { store } = run.deps;
    const runner = startRunner({ store, name: "runner-a", leaseMs: 30_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30,
      createLoop: createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (_name, given) => createAdapterLoop((claim, own) => adapterRunSpecFromLaunch(given, own, run.deps, claim)) }) });
    try {
      for (const end = Date.now() + 20_000; requests.length < 3; await new Promise((resolve) => setTimeout(resolve, 20))) assert.ok(Date.now() < end, `the parent, its child, the parent: ${requests.length} requests`);
    } finally {
      await runner.close();
      await closeOpenSessions();
    }
    const child = requests.find((request) => JSON.stringify(request.messages).includes("Say one") && !JSON.stringify(request.messages).includes("toolu"));
    assert.ok(child && child !== requests[0], "the child asked its model");
    assert.equal(JSON.stringify(child.system).split(DISK_TOKEN_NOTE).length - 1, times, `computer: ${computer}`);
  }
});
