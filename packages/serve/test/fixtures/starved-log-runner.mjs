// A runner process whose stdout and stderr are regular files on a disk that has stopped answering in time (a starved
// disk under a busy machine's other writes). Node writes a regular file synchronously, so each line serve writes there
// holds this process's one thread for as long as the disk takes; written from the thread pool instead, the same line is
// answered that much later and the thread goes on.
//
// It claims one run, then writes a serve line (the runner's computer log, computer-intervals.ts stderrLog) every
// LINE_EVERY_MS for SPAN_MS while each write takes STALL_MS, and tells its parent (IPC) what its runner did meanwhile:
// the claims it lost or took back, and the gaps between its renews.
import fs, { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [STALL_MS, SPAN_MS, LEASE_MS, RENEW_EVERY_MS, MARGIN_MS] = process.argv.slice(2).map(Number);
const LINE_EVERY_MS = 50;

const { openSqliteStore } = await import(new URL("../../dist/store/index.js", import.meta.url).href);
const { startRunner } = await import(new URL("../../dist/runner/runner.js", import.meta.url).href);
const { stderrLog } = await import(new URL("../../dist/workspace/computer-intervals.js", import.meta.url).href);

const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-starved-log-"));
const file = join(dir, "store.sqlite");
const server = await openSqliteStore({ file, role: "server" });
const raw = await openSqliteStore({ file, role: "runner" });
await server.agents.create({ id: "agent-1", name: "Agent one" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });

// Each renew the runner sends, when it sends it.
const renews = [];
const store = new Proxy(raw, {
  get(target, property) {
    if (property === "renewMany") {
      return (...args) => {
        renews.push(Date.now());
        return target.renewMany(...args);
      };
    }
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  },
});

// A loop that holds its run until it is told to stop.
const createLoop = (deps) => {
  let stopped;
  const stop = new Promise((resolve) => (stopped = resolve));
  deps.signal.addEventListener("abort", () => stopped(), { once: true });
  return {
    async start() {
      await stop;
      return { state: "interrupted" };
    },
    async command() {
      return { taken: true };
    },
    async stop() {
      stopped();
    },
  };
};

const events = [];
const runner = startRunner({ store, createLoop, name: "runner-a", leaseMs: LEASE_MS, renewEveryMs: RENEW_EVERY_MS, stopMarginMs: MARGIN_MS, pollMs: 20, commandPollMs: 50, onEvent: (event) => events.push(event) });
const claimedBy = Date.now() + 10_000;
while (!events.some((event) => event.type === "claimed")) {
  if (Date.now() > claimedBy) throw new Error("the runner did not claim its run within 10 s");
  await new Promise((resolve) => setTimeout(resolve, 10));
}

// The disk as each write meets it from now: a synchronous one holds the thread STALL_MS; one from the thread pool is
// answered STALL_MS later, the thread free meanwhile.
const writes = { stdout: process.stdout.write, stderr: process.stderr.write, fs: fs.write };
const thread = new Int32Array(new SharedArrayBuffer(4));
const stalled = () => {
  Atomics.wait(thread, 0, 0, STALL_MS);
  return true;
};
process.stdout.write = stalled;
process.stderr.write = stalled;
fs.write = (fd, buffer, offset, length, position, callback) => void setTimeout(() => callback(null, length, buffer), STALL_MS);

const from = Date.now();
const lines = setInterval(() => stderrLog("a line of the runner's log"), LINE_EVERY_MS);
await new Promise((resolve) => setTimeout(resolve, SPAN_MS));
clearInterval(lines);
const to = Date.now();
process.stdout.write = writes.stdout;
process.stderr.write = writes.stderr;
fs.write = writes.fs;

// The gaps between renews over the span, its start and end included.
const sent = [from, ...renews.filter((at) => at > from && at < to), to];
const gaps = sent.slice(1).map((at, i) => at - sent[i]);
process.send({ lost: events.filter((event) => event.type === "claim-lost").map(({ type, why }) => ({ type, why })), revived: events.filter((event) => event.type === "claim-revived").length, maxGapMs: Math.max(...gaps), spanMs: to - from });
await runner.close();
await raw.close();
await server.close();
rmSync(dir, { recursive: true, force: true });
process.disconnect();
