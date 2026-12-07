// A runner-shaped process for the OOM kill's choice (runner-oom-victim.test.mjs), run in a cgroup with a memory limit
// of its own: it holds `ballast` MiB (a runner's store, channels and its runs' journals: more than any one process of its
// runs), and starts `runs` runs' processes through the runner's own child loops (run-child-host.ts childLoops, process
// isolation), each a stand-in that takes `grow` MiB, 16 MiB at a time, and holds it. Their sum takes the cgroup past its
// limit, and the kernel's OOM kill takes a process. Each run's process waits to grow until the fixture reads a line on
// its stdin, so what the cgroup holds before any run grows (the runner and its runs' processes as they start: their
// baselines, which differ from host to host) is read first, and the limit can be set from it. It prints one JSON line per
// event: {up} with each run's pid and the cgroup's memory.current in MiB once every run's process is up, {ended, run,
// error} as each run's start settles, and {alive} once every run settled (the runs left are ended after `holdMs`): a
// runner the OOM kill took prints no {alive}, and exits on SIGKILL.
//
//   node oom-runner.mjs <data dir> <runs> <grow MiB> <ballast MiB> <hold ms>
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [data, runsText, growText, ballastText, holdText] = process.argv.slice(2);
const runs = Number(runsText);
const ballast = Buffer.alloc(Number(ballastText) * 1024 * 1024, 1);
const say = (fields) => process.stdout.write(`${JSON.stringify(fields)}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const go = new Promise((resolve) => createInterface({ input: process.stdin }).once("line", resolve));

const { openSqliteStore } = await import("../../dist/store/index.js");
const { childLoops } = await import("../../dist/runner/run-child-host.js");
const { launchBody } = await import("../../dist/run-launch.js");
const { heldRedactor } = await import("../../dist/runner/redact.js");

const store = await openSqliteStore({ file: `${data}/store.sqlite`, role: "server" });
await store.agents.create({ id: "agent", name: "Held" }, { id: "rev", kind: "agentic", body: { instructions: "Work." } });
// A run's process says it is up (a file named for its pid), then grows once the file `grow` is there.
const grow = `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(`${data}/up-`)} + process.pid, ""); const held = []; const step = () => { if (held.length * 16 < ${Number(growText)}) { held.push(Buffer.alloc(16 * 1024 * 1024, 1)); setTimeout(step, 40); } }; const wait = () => (fs.existsSync(${JSON.stringify(`${data}/grow`)}) ? step() : setTimeout(wait, 20)); wait(); setInterval(() => held.length, 60000);`;
const loops = [];
for (let i = 0; i < runs; i++) {
  const id = `run-${i}`;
  await store.runs.create({ id, agentId: "agent", revisionId: "rev" }, { body: launchBody({ input: { content: "Work." }, title: "Work", place: { mode: "runner" }, harness: "pi" }) });
  const claim = await store.claim(id, "oom-runner", { leaseMs: 120_000 });
  const deps = { store, data, sealKey: Buffer.alloc(32, 7), env: {}, computerForClaim: async () => { throw new Error("no computer here"); } };
  const loop = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log: () => {}, argv: [process.execPath, "-e", grow] })({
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
const upFiles = () => readdirSync(data).filter((name) => name.startsWith("up-")).length;
for (let tries = 0; tries < 400 && (loops.some(({ loop }) => !loop.processes()) || upFiles() < runs); tries++) await sleep(25);
// What this cgroup holds with every run's process up and none grown, in MiB.
const cgroup = `/sys/fs/cgroup${readFileSync("/proc/self/cgroup", "utf8").trim().split("::")[1]}`;
const heldMib = Math.round(Number(readFileSync(`${cgroup}/memory.current`, "utf8")) / 2 ** 20);
say({ up: loops.map(({ id, loop }) => ({ run: id, pid: loop.processes()?.root ?? null, oom_score_adj: score(loop.processes()?.root) })), runner: { pid: process.pid, oom_score_adj: score("self") }, heldMib });
await go;
writeFileSync(`${data}/grow`, "");
await sleep(Number(holdText));
for (const { loop } of loops) await loop.endFor("the test is over").catch(() => undefined);
await Promise.all(loops.map(({ started }) => started));
ballast[0]++;
say({ alive: true });
process.exit(0);
