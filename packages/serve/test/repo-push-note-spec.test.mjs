// What a run on a repository checkout is told of pushing, through both spec builders (pi's and the CLI's), over the
// Archil fake: only a run its operator hands a GitHub token (`github: "operator"`) and that runs under no bash policy is
// told it can push its branch (runner/cli-run-spec.ts and adapter-run-spec.ts `pushing`, pr-checkout.ts
// RepoCheckoutOptions.push). A read-only run (a bash policy, as the scout's) and a run with no push credential are not.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pullRepo } from "./fixtures/git-http.mjs";
import { mode2Run } from "./fixtures/mode2-mounted-run.mjs";

const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { FakeArchilDisk } = await import("./fixtures/archil-fake.mjs");

const PUSH = /push your branch there to share your work/;

for (const [name, harness, build] of [["pi's spec", undefined, adapterRunSpecFromLaunch], ["the CLI spec (opencode)", "opencode", cliRunSpecFromLaunch]]) {
  test(`${name}: only a run with its operator's GitHub token and no bash policy is told it can push its checkout's branch`, { timeout: 180_000 }, async (t) => {
    const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "push-note-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const gh = join(dir, "gh");
    pullRepo(gh, "acme/widgets");
    const input = { content: "Work on https://github.com/acme/widgets." };
    const cases = [
      ["operator token, no bash policy", { github: "operator" }, {}, true],
      ["operator token, a read-only bash policy", { github: "operator" }, { toolSettings: { bash: { policy: "read-only" } } }, false],
      ["no push credential", {}, {}, false],
    ];
    for (const [what, launch, body, told] of cases) {
      const run = await mode2Run(t, { harness, disk: new FakeArchilDisk(), processes: true, body: { checkout: "repository", ...body }, launch: { input, ...launch }, deps: { githubWeb: `file://${gh}` } });
      const { spec } = await run.claimNext(build);
      const line = spec.session.system.find((one) => / checked out in repo\//.test(one));
      assert.ok(line, `${what}: the checkout is named (${spec.session.system.join(" | ").slice(0, 400)})`);
      assert.match(line, /on the run's own branch agentrun\//, what);
      if (told) assert.match(line, PUSH, what);
      else assert.doesNotMatch(line, PUSH, what);
    }
  });
}
