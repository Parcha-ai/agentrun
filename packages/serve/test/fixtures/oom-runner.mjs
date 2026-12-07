// A runner-shaped process for the OOM kill's choice (runner-oom-victim.test.mjs), run in a cgroup with a memory limit
// of its own: it holds `ballast` MiB (a runner's store, channels and its runs' journals: more than any one process of its
// runs), and starts `runs` runs' processes through the runner's own child loops (run-child-host.ts childLoops, process
// isolation), each a stand-in that, once told, takes some MiB, 16 MiB at a time, and holds it. Their sum takes the cgroup
// past its limit, and the kernel's OOM kill takes a process. The runs' processes wait to grow until a line on this
// process's stdin says how many MiB each takes, so what the cgroup holds before any grows (the runner and its runs'
// processes as they start: Node baselines, which differ from host to host) is read first, and the sizes set from it.
// The runs grow one at a time, each once the one before it has its whole size or is gone, and a growing run waits for
// room before each 16 MiB: the process the kill takes is then one that holds still, and no allocation goes past the limit
// again before its memory is freed. Four growing at once (or a run growing on into memory not yet freed) let one kill's
// victim, still unfreed on a busy host, make the next allocation kill one more.
// It prints one JSON line per event: {up} with each run's pid, this process's RSS (rssMib) and the cgroup's
// memory.current (heldMib) once every run's process is up, {ended, run, error} as each run's start settles, and {alive}
// once every run settled (the runs left are ended `holdMs` after the last one grew and every run the OOM kill took
// ended), with the cgroup's count of OOM kills (oomKills): a runner the OOM kill took prints no {alive}, and exits on
// SIGKILL. Its child loops resume no run whose process died (deathResumes 0): no runner here claims a run again, so the
// OOM kill's death is past the turn's budget at once and its run ends in the machine's words (run-child-death.test.mjs
// proves the budget's hand-back first).
//
//   node oom-runner.mjs <data dir> <runs> <ballast MiB> <hold ms>    stdin: <MiB each run grows>
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [data, runsText, ballastText, holdText] = process.argv.slice(2);
const runs = Number(runsText);
const ballast = Buffer.alloc(Number(ballastText) * 1024 * 1024, 1);
const say = (fields) => process.stdout.write(`${JSON.stringify(fields)}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const told = new Promise((resolve) => createInterface({ input: process.stdin }).once("line", resolve));

const { openSqliteStore } = await import("../../dist/store/index.js");
const { childLoops } = await import("../../dist/runner/run-child-host.js");
const { launchBody } = await import("../../dist/run-launch.js");
const { heldRedactor } = await import("../../dist/runner/redact.js");

const store = await openSqliteStore({ file: `${data}/store.sqlite`, role: "server" });
await store.agents.create({ id: "agent", name: "Held" }, { id: "rev", kind: "agentic", body: { instructions: "Work." } });
// A run's process says it is up (a file named for its pid), then, once the file `grow-<its pid>` is there, takes the MiB
// it names and says it has them (`grown-<its pid>`). It takes each 16 MiB once the cgroup has room for it, or once it has
// waited ROOM_WAIT_MS for room: a process the kill took frees its memory in that while, and the next 16 MiB goes into
// it, never past the limit again before then (which would kill one more); with no process being freed, the wait runs out
// and the 16 MiB takes the cgroup past its limit, for the kill.
const at = (name) => `${JSON.stringify(`${data}/${name}-`)} + process.pid`;
const ROOM_WAIT_MS = 2_000;
const grow = `const fs = require("node:fs"); fs.writeFileSync(${at("up")}, ""); const cgroup = "/sys/fs/cgroup" + fs.readFileSync("/proc/self/cgroup", "utf8").trim().split("::")[1]; const room = () => { try { const max = fs.readFileSync(cgroup + "/memory.max", "utf8").trim(); return max === "max" ? Infinity : Number(max) - Number(fs.readFileSync(cgroup + "/memory.current", "utf8")); } catch { return Infinity; } }; const held = []; let mib; let waited = 0; const step = () => { if (held.length * 16 >= mib) return fs.writeFileSync(${at("grown")}, ""); if (room() < 32 * 1024 * 1024 && waited < ${ROOM_WAIT_MS}) { waited += 20; return setTimeout(step, 20); } waited = 0; held.push(Buffer.alloc(16 * 1024 * 1024, 1)); setTimeout(step, 40); }; const wait = () => { try { mib = Number(fs.readFileSync(${at("grow")}, "utf8")); step(); } catch { setTimeout(wait, 20); } }; wait(); setInterval(() => held.length, 60000);`;
const loops = [];
let settled = 0;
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
  ).finally(() => settled++);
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
const cgroup = `/sys/fs/cgroup${readFileSync("/proc/self/cgroup", "utf8").trim().split("::")[1]}`;
const mib = (bytes) => Math.round(bytes / 2 ** 20);
const oomKills = () => Number(/^oom_kill (\d+)$/m.exec(readFileSync(`${cgroup}/memory.events`, "utf8"))?.[1] ?? 0);
const pids = loops.map(({ loop }) => loop.processes()?.root ?? null);
say({
  up: loops.map(({ id }, i) => ({ run: id, pid: pids[i], oom_score_adj: score(pids[i]) })),
  runner: { pid: process.pid, oom_score_adj: score("self"), rssMib: mib(process.memoryUsage().rss) },
  heldMib: mib(Number(readFileSync(`${cgroup}/memory.current`, "utf8"))),
});
const each = String(Number(await told));
// One at a time: a run grows once the one before it has its whole size or its process is gone.
for (const [i, { loop }] of loops.entries()) {
  if (pids[i] === null) continue;
  // Written whole, then named: a run's process never reads it half written.
  writeFileSync(`${data}/grow.next`, each);
  renameSync(`${data}/grow.next`, `${data}/grow-${pids[i]}`);
  while (loop.processes() && !existsSync(`${data}/grown-${pids[i]}`)) await sleep(20);
}
// Every run the OOM kill took ended in its own words before the rest are ended in the test's.
for (let tries = 0; tries < 1000 && settled < oomKills(); tries++) await sleep(20);
await sleep(Number(holdText));
for (const { loop } of loops) await loop.endFor("the test is over").catch(() => undefined);
await Promise.all(loops.map(({ started }) => started));
ballast[0]++;
say({ alive: true, oomKills: oomKills() });
process.exit(0);
