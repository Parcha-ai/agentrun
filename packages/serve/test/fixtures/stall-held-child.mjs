// A process whose event loop is held for good once it says "holding", as a runner's is held by one long synchronous
// call: `js` in a JavaScript loop (V8's profiler samples it), `native` in one native call that runs no JavaScript and
// takes no interrupt (a spawnSync waiting on a child, as a synchronous call on a mount that hangs waits): the profiler
// never starts. Its stall watch writes a held hold's line itself (heldFd 1); the test kills it with SIGKILL, mid-hold.
import { spawnSync } from "node:child_process";
import { startStallProfile } from "../../dist/stall-profile.js";
import { heldSnapshot, openStep } from "../../dist/open-steps.js";

const kind = process.argv[2];
startStallProfile({ write: (line) => process.stdout.write(`${line}\n`), afterMs: 300, forMs: 1_000, everyMs: 60_000, event: "runner_stall_profile", fields: { runner: "pod-1-r1" }, snapshot: heldSnapshot, heldFd: 1 });
const step = openStep("run_1", "workspace.write");
step.bytes = 4_096;
function cutsForever() {
  let n = 0;
  for (;;) n = (n + JSON.stringify({ n }).length) % 1_000_003;
}
setTimeout(() => {
  process.stdout.write("holding\n");
  // `full`: as `js`, with more on stdout than its reader has taken, so the stream has no room as the hold begins.
  if (kind === "full") process.stdout.write(`${"x".repeat(1_023)}\n`.repeat(8_192));
  if (kind === "native") spawnSync("sleep", ["15"]);
  else cutsForever();
}, 1_000);
