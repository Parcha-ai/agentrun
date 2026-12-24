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
import { firstToolCall, mode2Run } from "./fixtures/mode2-mounted-run.mjs";

const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { FakeArchilDisk } = await import("./fixtures/archil-fake.mjs");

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
  const starts = run.computer.calls.filter(([method, params]) => method === "process.start" && params.argv.includes(command));
  assert.equal(starts.length, 2);
  for (const [, params] of starts) {
    assert.equal(params.env?.OP_SERVICE_ACCOUNT_TOKEN, undefined);
    assert.equal(params.env?.GH_TOKEN, undefined);
  }
  assert.equal(hook.got.some((ask) => ask.sent.kind === "github_token"), false);
  assert.ok(!spec.session.system.join("\n").includes(RUN_TOKEN_NOTE));
});
