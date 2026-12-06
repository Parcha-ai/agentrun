// image-custody.sh's scan of every process in the container for a secret, run inside it while image-custody-check.mjs
// holds a run's turn (`docker exec --privileged -u 0 ... node --input-type=module -`). It runs as root with CAP_SYS_PTRACE
// because the server's user can no longer read these entries: its programs start non-dumpable (docker/dumpable-check.mjs).
// It fails, one line for each, when:
//   - PID 1 is not tini;
//   - any process has a canary in its environment, its command line, or a pipe it holds (unread);
//   - any process but PID 1 holds the launcher's pipe;
//   - it cannot read a process's environment, or reads no run's process: then the scan proves nothing.
// Its environment: CANARY (the prefix of every canary but the seal key's), SEAL (the seal key's canary; empty when the key
// is the one in seal/seal.key), CHECK_PID (the check's own process, which holds the canaries it looks for), FIRST_RUN_ID
// and SLOTS (the slots' uids). It writes /tmp/image-custody-scanned at its end, which tells the check to let its turn go.
import { closeSync, constants, openSync, readdirSync, readFileSync, readlinkSync, readSync, writeFileSync } from "node:fs";

const failed = [];
const fail = (why) => void failed.push(why);
const FIRST_RUN_ID = Number(process.env.FIRST_RUN_ID);
const SLOTS = Number(process.env.SLOTS);
const sealFile = (() => {
  try {
    return readFileSync("/data/seal/seal.key", "utf8").trim();
  } catch {
    return "";
  }
})();
if (!process.env.SEAL && !sealFile) fail("no seal key was handed and the server made none in seal/seal.key");
const canaries = [process.env.CANARY, process.env.SEAL || sealFile].filter(Boolean);
const holds = (bytes) => canaries.some((canary) => bytes.includes(canary));
const read = (path) => {
  try {
    return readFileSync(path);
  } catch {
    return Buffer.alloc(0);
  }
};
const skip = new Set([String(process.pid), String(process.env.CHECK_PID)]);
const pids = readdirSync("/proc").filter((p) => /^\d+$/.test(p) && !skip.has(p));
if (read("/proc/1/comm").toString().trim() !== "tini") fail(`PID 1 is ${read("/proc/1/comm").toString().trim()}, not tini`);
let checked = 0;
let runs = 0;
let pid1Pipe = false;
// The launcher's pipe as the server (PID 1) holds it on fd 3: an anonymous pipe (pipe:[inode]) on the launcher's usual
// path, a FIFO under agentrun-serve.*/secrets on its fallback. Another process holding the same pipe is a leak.
const launcherTarget = (() => {
  try {
    const target = readlinkSync("/proc/1/fd/3");
    return target.startsWith("pipe:") || /agentrun-serve\.[^/]+\/secrets/.test(target) ? target : undefined;
  } catch {
    return undefined;
  }
})();
for (const pid of pids) {
  let status;
  try {
    status = readFileSync(`/proc/${pid}/status`, "utf8");
  } catch {
    continue; // gone
  }
  const what = read(`/proc/${pid}/cmdline`).toString().replaceAll("\0", " ").slice(0, 100);
  let environ;
  try {
    environ = readFileSync(`/proc/${pid}/environ`);
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ESRCH") fail(`the scan cannot read pid ${pid} (${what})'s environment (${error.code}): it proves nothing for it`);
    continue;
  }
  const uid = Number(/^Uid:\s+(\d+)/m.exec(status)?.[1]);
  if (uid >= FIRST_RUN_ID && uid < FIRST_RUN_ID + SLOTS) runs++;
  if (holds(environ)) fail(`pid ${pid} (${what}) has a secret in its environment`);
  if (holds(read(`/proc/${pid}/cmdline`))) fail(`pid ${pid} (${what}) has a secret on its command line`);
  let fds = [];
  try {
    fds = readdirSync(`/proc/${pid}/fd`);
  } catch {}
  const targets = new Map();
  for (const fd of fds) {
    try {
      targets.set(fd, readlinkSync(`/proc/${pid}/fd/${fd}`));
    } catch {}
  }
  const ends = new Map();
  for (const target of targets.values()) ends.set(target, (ends.get(target) ?? 0) + 1);
  for (const [fd, target] of targets) {
    const launcherPipe = /agentrun-serve\.[^/]+\/secrets/.test(target) || (launcherTarget !== undefined && target === launcherTarget);
    if (launcherPipe && pid !== "1") fail(`pid ${pid} (${what}) holds the launcher's pipe on fd ${fd}`);
    if (launcherPipe) pid1Pipe = true;
    if (!target.startsWith("pipe:") && !target.endsWith(" (deleted)")) continue;
    // A pipe whose both ends the process holds is its own (Node's event loop keeps its signal lock as one byte in such
    // a pipe): read, it would lose that byte and never take the lock again. Nothing it hands another process is there.
    if (target.startsWith("pipe:") && ends.get(target) > 1) continue;
    try {
      const own = openSync(`/proc/${pid}/fd/${fd}`, constants.O_RDONLY | constants.O_NONBLOCK);
      const chunk = Buffer.alloc(65_536);
      // What it holds now, at most 4 MiB: a pipe a live process keeps writing (a server's log) never runs dry.
      for (let got, reads = 0; reads < 64 && (got = (() => { try { return readSync(own, chunk, 0, chunk.length, null); } catch { return 0; } })()) > 0; reads++) {
        if (holds(chunk.subarray(0, got))) fail(`pid ${pid} (${what})'s fd ${fd} has a secret unread`);
      }
      closeSync(own);
    } catch {}
  }
  checked++;
}
if (runs === 0) fail("the scan read no run's process (a slot's uid): it reads nothing of a turn");
for (const why of failed) console.error(`image custody: FAIL ${why}`);
const caps = /^CapEff:\s+([0-9a-f]+)/m.exec(readFileSync("/proc/self/status", "utf8"))?.[1] ?? "0";
const ptrace = (BigInt(`0x${caps}`) >> 19n) & 1n ? " with CAP_SYS_PTRACE" : " without CAP_SYS_PTRACE";
console.log(`SCAN no secret in ${checked} processes (${runs} of a run's slot), read as uid ${process.getuid()}${ptrace}; PID 1 ${pid1Pipe ? "holds the launcher's pipe, read empty" : "holds no launcher pipe"}`);
writeFileSync("/tmp/image-custody-scanned", failed.length ? "failed\n" : "passed\n", { mode: 0o644 });
process.exit(failed.length ? 1 : 0);
