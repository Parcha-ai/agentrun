// A runner-shaped process for the OOM kill's choice (runner-oom-victim.test.mjs), run in a cgroup with a memory limit
// of its own: it holds `ballast` MiB (a runner's store, channels and its runs' journals: more than any one process of its
// runs), and starts `runs` runs' processes through the runner's own child loops (run-child-host.ts childLoops, process
// isolation), each a stand-in that takes `grow` MiB, 16 MiB at a time, and holds it. Their sum takes the cgroup past its
// limit, and the kernel's OOM kill takes a process. It prints one JSON line per event: {up} with each run's pid once
// started, {ended, run, error} as each run's start settles, and {alive} once every run settled (the runs left are ended
// after `holdMs`): a runner the OOM kill took prints no {alive}, and exits on SIGKILL. Its child loops resume no run whose
// process died (deathResumes 0): no runner here claims a run again, so the OOM kill's death is past the turn's budget at
// once and its run ends in the machine's words (run-child-death.test.mjs proves the budget's hand-back first).
//
//   node oom-runner.mjs <data dir> <runs> <grow MiB> <ballast MiB> <hold ms>
import { readFileSync } from "node:fs";

const [data, runsText, growText, ballastText, holdText] = process.argv.slice(2);
const runs = Number(runsText);
const ballast = Buffer.alloc(Number(ballastText) * 1024 * 1024, 1);
const say = (fields) => process.stdout.write(`${JSON.stringify(fields)}\n`);

const { openSqliteStore } = await import("../../dist/store/index.js");
const { childLoops } = await import("../../dist/runner/run-child-host.js");
const { launchBody } = await import("../../dist/run-launch.js");
const { heldRedactor } = await import("../../dist/runner/redact.js");

const store = await openSqliteStore({ file: `${data}/store.sqlite`, role: "server" });
await store.agents.create({ id: "agent", name: "Held" }, { id: "rev", kind: "agentic", body: { instructions: "Work." } });
const grow = `const held = []; const step = () => { if (held.length * 16 < ${Number(growText)}) { held.push(Buffer.alloc(16 * 1024 * 1024, 1)); setTimeout(step, 40); } }; step(); setInterval(() => held[0][0]++, 60000);`;
const loops = [];
for (let i = 0; i < runs; i++) {
  const id = `run-${i}`;
  await store.runs.create({ id, agentId: "agent", revisionId: "rev" }, { body: launchBody({ input: { content: "Work." }, title: "Work", place: { mode: "runner" }, harness: "pi" }) });
  const claim = await store.claim(id, "oom-runner", { leaseMs: 120_000 });
  const deps = { store, data, sealKey: Buffer.alloc(32, 7), env: {}, computerForClaim: async () => { throw new Error("no computer here"); } };
  const loop = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log: () => {}, deathResumes: 0, argv: [process.execPath, "-e", grow] })({
    signal: new AbortController().signal, journal: (c) => store.journal(c), flush: async () => {}, delivered: Promise.resolve(), redact: heldRedactor((text) => text),
  });
  const started = loop.start(claim).then(
    () => say({ ended: true, run: id, error: null }),
    (error) => say({ ended: true, run: id, error: `${error?.name}: ${error?.message}` }),
  );
  loops.push({ id, loop, started });
}
// Each run's process up: its pid and its score for the OOM kill beside this process's.
const score = (pid) => {
  try {
    return Number(readFileSync(`/proc/${pid}/oom_score_adj`, "utf8"));
  } catch {
    return null;
  }
};
for (let tries = 0; tries < 200 && loops.some(({ loop }) => !loop.processes()); tries++) await new Promise((resolve) => setTimeout(resolve, 25));
say({ up: loops.map(({ id, loop }) => ({ run: id, pid: loop.processes()?.root ?? null, oom_score_adj: score(loop.processes()?.root) })), runner: { pid: process.pid, oom_score_adj: score("self") } });
await new Promise((resolve) => setTimeout(resolve, Number(holdText)));
for (const { loop } of loops) await loop.endFor("the test is over").catch(() => undefined);
await Promise.all(loops.map(({ started }) => started));
ballast[0]++;
say({ alive: true });
process.exit(0);
