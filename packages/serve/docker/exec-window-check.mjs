// The image's check that no secret is in reach of another process of the server's user while the launcher hands the
// secrets over. dumpable-check.mjs proves that node, sh and tini each refuse their /proc entries once running; this one
// runs the image's own chain (the launcher, tini, then a node that waits before it reads its pipe) with each secret the
// launcher names set to a canary, and reads every process of that chain as fast as it can, from its fork to its exec to
// its end: its environment and each thread's, every pipe or FIFO it holds, opened through /proc/<pid>/fd/N, and every
// FIFO it makes in its TMPDIR (one of this check's own), opened by its name the moment it is seen, each kept open and
// read until the chain ends. One line for each canary read, and it exits 1; else one PASS line.
//
// The Dockerfile runs it as the server's user (node), after dumpable-check.mjs. A reviewer can run any other chain
// with `-- COMMAND...`: it is started in a session of its own, with the canaries in its environment, and is read
// until it exits or WINDOW_MS pass.
//
//   node exec-window-check.mjs [TRIES] [-- COMMAND...]     (default: 10 tries of the image's chain)
import { spawn } from "node:child_process";
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const LAUNCHER = fileURLToPath(new URL("../launcher/agentrun-serve", import.meta.url));
const CANARY = "not-a-secret-canary";
const WINDOW_MS = 3_000;
// The server's stand-in: reads its pipe 300 ms after it starts, as a server still loading its code would.
const READER = 'setTimeout(() => { const fs = require("node:fs"); const n = Number(process.env.AGENTRUN_SECRETS_LEN); const b = Buffer.alloc(n); for (let r = 0; r < n; ) { const g = fs.readSync(Number(process.env.AGENTRUN_SECRETS_FD), b, r, n - r, null); if (!g) process.exit(3); r += g; } process.exit(0); }, 300)';
const IMAGE = [LAUNCHER, "--", "/usr/bin/tini", "-s", "--", "/usr/local/bin/node", "-e", READER];

const split = process.argv.indexOf("--");
const tries = Number((split < 0 ? process.argv.slice(2) : process.argv.slice(2, split))[0] ?? 10);
const command = split < 0 ? IMAGE : process.argv.slice(split + 1);
const names = /^SECRETS='([A-Z0-9_ ]+)'$/m.exec(readFileSync(LAUNCHER, "utf8"))?.[1].split(" ").filter(Boolean) ?? [];
if (!names.length) throw new Error(`${LAUNCHER} names no SECRETS`);

/** The session's processes: each pid whose session is `leader`'s. */
function session(leader) {
  const pids = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "latin1");
      if (Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[3]) === leader) pids.push(Number(entry));
    } catch {}
  }
  return pids;
}

const comm = (pid) => {
  try {
    return readFileSync(`/proc/${pid}/comm`, "latin1").trim();
  } catch {
    return "?";
  }
};

/** Each FIFO in `dir` and in each directory in it (as mktemp -d, then mkfifo, makes one). */
function fifos(dir, depth = 2) {
  const found = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (entry.isFIFO()) found.push(join(dir, entry.name));
    else if (entry.isDirectory() && depth > 1) found.push(...fifos(join(dir, entry.name), depth - 1));
  }
  return found;
}

/** One run of the chain: every canary read, as "<program>: <where>". */
async function once() {
  // The chain's TMPDIR, this check's own: a FIFO made there is opened by its name.
  const scratch = mkdtempSync(join(tmpdir(), "exec-window-"));
  const env = { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: process.env.HOME ?? "/", TMPDIR: scratch };
  names.forEach((name, i) => (env[name] = `${CANARY}-${i}`));
  const child = spawn(command[0], command.slice(1), { detached: true, stdio: "ignore", env });
  // Its pid is known once spawn() returns: read from then, not from the "spawn" event a turn later.
  const leader = child.pid;
  if (leader === undefined) throw new Error(`${command[0]} did not start`);
  const found = new Set();
  const held = new Map();
  const steal = (bytes, where) => {
    if (bytes.includes(CANARY)) found.add(where);
  };
  const end = Date.now() + WINDOW_MS;
  // The chain's processes: the launcher's pid (the same through each exec), each child named in a known one's
  // /proc/<pid>/task/<tid>/children (which a non-dumpable process gives too), and, every 500 turns, every process of
  // its session, for a fork whose parent has gone (the launcher's writer).
  const known = new Set([leader]);
  const grow = (turn) => {
    for (const pid of [...known]) {
      try {
        for (const tid of readdirSync(`/proc/${pid}/task`)) {
          for (const kid of readFileSync(`/proc/${pid}/task/${tid}/children`, "latin1").split(" ").filter(Boolean)) known.add(Number(kid));
        }
      } catch {}
    }
    if (turn % 500 === 499) for (const pid of session(leader)) known.add(pid);
  };
  // Synchronous, so nothing else runs in this process until the chain ends: the child is never reaped meanwhile, and
  // its pid stays its own (a zombie once it exits).
  for (let turn = 0; ; turn++) {
    let live = false;
    grow(turn);
    for (const pid of known) {
      let state = "";
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, "latin1");
        state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
      } catch {}
      if (state === "Z" || state === "") {
        if (pid !== leader) known.delete(pid);
        continue;
      }
      live = true;
      const name = comm(pid);
      try {
        steal(readFileSync(`/proc/${pid}/environ`, "latin1"), `${name}: its environment`);
      } catch {}
      try {
        for (const tid of readdirSync(`/proc/${pid}/task`)) {
          try {
            steal(readFileSync(`/proc/${pid}/task/${tid}/environ`, "latin1"), `${name}: thread ${tid}'s environment`);
          } catch {}
        }
      } catch {}
      // Descriptors 0 to 9 opened straight through /proc/<pid>/fd/N (a listing first would cost the turn a program as
      // brief as env), each a pipe or FIFO kept open and read below.
      for (let n = 0; n < 10; n++) {
        let fd;
        try {
          fd = openSync(`/proc/${pid}/fd/${n}`, constants.O_RDONLY | constants.O_NONBLOCK);
        } catch {
          continue;
        }
        const stat = fstatSync(fd);
        const key = `${pid}:${n}:${stat.dev}:${stat.ino}`;
        if (!stat.isFIFO() || held.has(key)) closeSync(fd);
        else held.set(key, { fd, where: `${name}: fd ${n}, a pipe it holds` });
      }
    }
    for (const path of fifos(scratch)) {
      if (held.has(path)) continue;
      try {
        held.set(path, { fd: openSync(path, constants.O_RDONLY | constants.O_NONBLOCK), where: `${path.slice(scratch.length + 1)} in its TMPDIR: a FIFO opened by its name` });
      } catch {}
    }
    for (const { fd, where } of held.values()) {
      try {
        const bytes = Buffer.alloc(65_536);
        const n = readSync(fd, bytes, 0, bytes.length, null);
        if (n > 0) steal(bytes.subarray(0, n).toString("latin1"), where);
      } catch {}
    }
    if (!live || Date.now() > end) break;
  }
  for (const { fd } of held.values()) closeSync(fd);
  try {
    process.kill(-leader, "SIGKILL");
  } catch {}
  rmSync(scratch, { recursive: true, force: true });
  const code = await new Promise((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve(child.exitCode ?? child.signalCode) : child.once("exit", (exit, signal) => resolve(exit ?? signal))));
  return { found: [...found], code };
}

const failures = [];
let stolen = 0;
for (let i = 0; i < tries; i++) {
  const { found, code } = await once();
  if (found.length) stolen++;
  for (const where of found) failures.push(`try ${i + 1}: a canary read from ${where}`);
  // The image's chain ends once its server has read every byte: one that ends otherwise proves nothing.
  if (command === IMAGE && code !== 0) failures.push(`try ${i + 1}: the chain exited ${code}, not 0, so its server did not read its secrets`);
}
// Written straight to the descriptors, and no process.exit: the process ends once the last write is done.
for (const why of failures) writeSync(2, `exec window check: FAIL ${why}\n`);
writeSync(1, `exec window check: ${failures.length ? "FAIL" : "PASS"} as uid ${process.getuid()}: a canary read in ${stolen} of ${tries} runs of ${command.slice(0, 7).join(" ")}${command.length > 7 ? " ..." : ""}\n`);
if (failures.length) process.exitCode = 1;
