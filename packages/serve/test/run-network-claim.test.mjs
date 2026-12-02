// A run's network (RunCreate `network`, the operator's: run-launch.ts) reaching the computer the runner makes at its
// claim, both ways a runner runs a claim: in its own process, and each run in a process of its own (run-child-host.ts
// childLoops), as the CLI's start and the runner subcommand run them. A run's process may read its launch over the
// channel but holds no computer of its own: its computer is made on the runner (run-child-deps.ts computerForClaim,
// heldFor), which reads the run's network from the launch row there (computer-deps.ts claimComputer). An operator's
// none is the desktop's none, its open the desktop's open; a launch that names none on a server of its own keeps
// box_allow's (the default list, its hosts). The desktop is a fake (no vendor, no network).
import assert from "node:assert/strict";
import { test } from "node:test";
import { fakeDesktopProvider } from "./computer-live-support.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

const FAUX = new URL("./fixtures/faux-desktop-look.mjs", import.meta.url).pathname;

for (const apart of [false, true]) {
  const where = apart ? "each run in a process of its own" : "in the runner's own process";
  test(`the operator's network reaches the desktop the runner makes at the claim, none as none and open as open, and a launch that names none keeps box_allow's: ${where}`, { timeout: 180_000 }, async (t) => {
    withEnv(t, { E2B_API_KEY: "fake-test-key" }, ["E2B_API_KEY", "AGENTRUN_BOX_ALLOW", "AGENTRUN_API_ONLY", "AGENTRUN_WORKSPACE_TOKENS"]);
    const desktop = fakeDesktopProvider();
    const lines = [];
    const log = (line) => void lines.push(line);
    // Apart, the run's process's lines (a store call refused among them, run-child-host.ts storeCall) are childRuns.log's.
    const server = await serve(t, { faux: FAUX, computers: { load: desktop.load }, log, ...(apart ? { childRuns: { log } } : {}) });
    assert.equal((await server.api("POST", "/agents", agent("desk", { computer: { kind: "desktop", provider: "e2b" } }))).status, 201);
    const networks = [];
    for (const sent of [{ network: "none" }, { network: "open" }, {}]) {
      const started = await server.api("POST", "/agents/desk/runs", { input: { content: "Look at the desktop." }, ...sent });
      assert.equal(started.status, 202, JSON.stringify(started.body));
      await follow(server.api, started.body.run_id, ["completed"], { deadlineMs: 60_000 });
      networks.push(desktop.record.created.at(-1)?.network);
    }
    assert.equal(desktop.record.created.length, 3, "one desktop a run");
    assert.deepEqual(networks.slice(0, 2), ["none", "open"], "the operator's none and open");
    assert.ok(Array.isArray(networks[2]?.allow) && networks[2].allow.length > 0, `box_allow's default list for a launch that names none: ${JSON.stringify(networks[2])}`);
    assert.deepEqual(lines.filter((line) => /asked the store for|may not call the store/.test(line)), [], "nothing the run's process asked of the store was refused");
  });
}
