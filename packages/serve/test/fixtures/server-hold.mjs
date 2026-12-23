// Preloaded into a server (node --import): on SIGUSR2 its event loop is held until the test kills it. `js`: a JavaScript
// loop, which V8's profiler samples. `asleep`: a wait that uses no CPU and that V8 can interrupt. `native`: a call V8 can't
// interrupt, which uses no CPU and doesn't come back, as a deadlock inside native code.
import { spawnSync } from "node:child_process";

function cutsForever() {
  for (let n = 0; ; ) n = (n + JSON.stringify({ n }).length) % 1_000_003;
}
// The process the native call waits for: it ends within 200 ms of this one's end, so none outlives the test.
const WAITS = `setInterval(() => { if (process.ppid !== ${process.pid}) process.exit(); }, 200)`;
process.on("SIGUSR2", () => {
  if (process.env.HOLD_KIND === "native") spawnSync(process.execPath, ["-e", WAITS]);
  else if (process.env.HOLD_KIND === "asleep") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  else cutsForever();
});
