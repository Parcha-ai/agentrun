// Design D3a, Mode 2 behaves the same: the Workspace conformance suite (workspace-conformance.mjs), the one every backend
// passes, run over an ArchilWorkspace whose disk is a runner in remote mode's (runner/remote-archil.ts): every file call
// and exec goes through the runner API's claim routes to the server, which calls the claim's disk with its key. The fake
// disk and the skips are workspace-archil.test.mjs's, so a case that passes there and fails here is the proxy's.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before } from "node:test";
import { apiOver } from "./runner-api-support.mjs";
import { stores } from "./runner-support.mjs";
import { archilOn, claimedVia, portOf } from "./runner-api-proxies-support.mjs";
import { suite } from "./workspace-conformance.mjs";

const { remoteArchilClaim } = await import("../dist/runner/remote-archil.js");
const { archilWorkspace } = await import("../dist/workspace/index.js");

/** What the helpers' `t` stands for here: one API for the whole file, closed after it. */
const afters = [];
const t = { after: (fn) => afters.push(fn) };
let disk;
before(async () => {
  const { server } = await stores({ runners: 0 });
  await server.agents.create({ id: "agent-c", name: "Agent C" }, { id: "rev-c", kind: "agentic", body: { instructions: "Answer." } });
  const archil = await archilOn(t, server);
  const api = await apiOver(t, server, { leaseMs: 10 * 3_600_000, opens: archil.opens, proxies: archil.proxies });
  const port = portOf(t, api);
  const claim = await claimedVia(server, port, "run-c", { agentId: "agent-c", revisionId: "rev-c" });
  disk = (await remoteArchilClaim(port, claim, () => {})).disk;
});
after(async () => {
  for (const fn of afters.reverse()) await fn();
});

let made = 0;
const dirs = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

suite("ArchilWorkspace over the runner API's Archil proxy", async () => {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-archil-proxy-")));
  dirs.push(dir);
  for (const sub of ["root", "outside"]) mkdirSync(join(dir, sub));
  // A folder of its own on the claim's disk for each case, as each run has its own.
  return { workspace: archilWorkspace(disk, `agents/agent-c/runs/r${++made}/work`), root: join(dir, "root"), outside: join(dir, "outside") };
}, {
  skip: {
    symlinks: "as workspace-archil.test.mjs: links are planted on this machine's filesystem, which is not the disk",
    linksListed: "as workspace-archil.test.mjs: Archil's file API lists a link as a file",
    abortKills: "as workspace-archil.test.mjs: Archil's serverless exec cannot be stopped once sent",
    noStreaming: "as workspace-archil.test.mjs: Archil's serverless exec answers once, at its end",
  },
});
