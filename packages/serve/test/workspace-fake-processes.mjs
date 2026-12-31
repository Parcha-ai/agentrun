// Real processes behind a fake computer's process calls (workspace-fake-computer.mjs), as computerd answers them: a
// program started in its own process group, with /workspace/<path> mapped onto the bound host folder (its cwd, and each
// argument that is such a path); stdout and stderr kept whole and read by offset, a read waiting up to waitMs for bytes
// or the end; the end itself only once all the program wrote is in its streams and its log; a signal to the program's
// group. The daemon's guard kills children on exit unless the call explicitly keeps orphans.
// What the attached Workspace's exec calls: start, write (stdin, for a process started with `stdin`), read,
// signal, wait. On a computer with its own folders (fakeComputer's `folders`), a process started with a `log` (a
// background tool's) also writes both its streams there, is read by its "log" stream, and is the only kind process.list
// lists; on any other, `log` is passed by.
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { readBackOf } from "@parcha/agentrun-computer";
import { fakeComputer } from "./workspace-fake-computer.mjs";

/** The minimal environment computerd adds the call's over. */
const BASE_ENV = { PATH: "/usr/local/bin:/usr/bin:/bin" };
const fail = (code, message) => Object.assign(new Error(message), { code });

/** `computer`'s process calls answered by real processes on this machine, its /workspace being `root` (or its own
 *  `folders`, fakeComputer's), and its /tmp `tmp` when given (a sandbox's own, apart from this machine's).
 *  `late`, given the child, answers a promise: none of its output is taken before it, so a test has a program's exit
 *  come before its last bytes. */
export function realProcesses(computer, root, { tmp, late } = {}) {
  const table = new Map();
  let next = 1;
  const placed = computer.placed ?? ((path) => (path === "/workspace" || path.startsWith("/workspace/") ? join(root, path.slice("/workspace".length)) : undefined));
  const host = (path) => {
    const at = placed(path);
    if (at === undefined) throw fail("denied", `the fake computer's processes were asked for ${path}, outside its folders`);
    return at;
  };
  const waiters = new Set();
  const wake = () => { for (const waiter of [...waiters]) waiter(); };
  const until = (ready, ms) => new Promise((resolve) => {
    if (ready() || ms <= 0) return resolve();
    const done = () => { if (!ready()) return; clearTimeout(timer); waiters.delete(done); resolve(); };
    const timer = setTimeout(() => { waiters.delete(done); resolve(); }, ms);
    waiters.add(done);
  });

  // An argument that is a path in /workspace (a pi pane's file tool names its file so) is the same path on the bound folder.
  const inBox = (arg) => placed(arg) ?? (tmp && (arg === "/tmp" || arg.startsWith("/tmp/")) ? join(tmp, arg.slice("/tmp".length)) : arg);
  computer.overrides["process.start"] = ({ argv, cwd = "/workspace", env = {}, stdin = false, log, orphans }) => new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1).map(inBox), { cwd: host(cwd), env: { ...BASE_ENV, ...env }, detached: true, stdio: [stdin ? "pipe" : "ignore", "pipe", "pipe"] });
    child.stdin?.on("error", () => {});
    const id = `p${next++}`;
    const entry = { child, argv, startedAt: Date.now(), out: { stdout: [], stderr: [], log: [] }, size: { stdout: 0, stderr: 0, log: 0 }, exit: undefined, closed: false, ...(log === undefined || !computer.placed ? {} : { log: host(log) }) };
    if (entry.log) { mkdirSync(dirname(entry.log), { recursive: true }); appendFileSync(entry.log, ""); }
    const held = late?.(child);
    const taken = (step) => (held ? void held.then(step) : step());
    for (const each of ["stdout", "stderr"]) child[each].on("data", (chunk) => taken(() => {
      const stream = entry.log ? "log" : each;
      if (entry.log) appendFileSync(entry.log, chunk);
      entry.out[stream].push(chunk);
      entry.size[stream] += chunk.length;
      wake();
    }));
    child.on("error", (error) => reject(error.code === "ENOENT" ? fail("ENOENT", `${argv[0]}: not found`) : error));
    child.on("spawn", () => { table.set(id, entry); resolve({ id, pid: child.pid }); });
    child.on("exit", () => {
      if (orphans === "keep") return;
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* the group is gone */ }
    });
    // The end, as computerd's: once the streams are read to theirs, never at the exit, which may come before the last bytes.
    child.on("close", (code, signal) => taken(() => {
      entry.exit = { exitCode: code, signal: signal ? signal.replace(/^SIG/, "") : null };
      entry.endedAt = Date.now();
      entry.closed = true;
      wake();
    }));
  });

  computer.overrides["process.read"] = async ({ id, stream, offset, maxBytes = 512 * 1024, waitMs = 0 }) => {
    const entry = table.get(id);
    if (!entry) throw fail("ENOENT", `no process ${id}`);
    await until(() => entry.size[stream] > offset || entry.closed, waitMs);
    const all = Buffer.concat(entry.out[stream]);
    const data = all.subarray(offset, offset + maxBytes);
    const nextOffset = offset + data.length;
    return { data: data.toString("base64"), nextOffset, dropped: 0, exited: entry.closed && nextOffset >= all.length, size: all.length };
  };

  // As computerd's: a process started without stdin is refused; `close` closes its stdin after the data.
  computer.overrides["process.write"] = async ({ id, data = "", close = false }) => {
    const entry = table.get(id);
    if (!entry) throw fail("ENOENT", `no process ${id}`);
    const input = entry.child.stdin;
    if (!input) throw fail("invalid", `process ${id} was started without stdin`);
    const bytes = Buffer.from(data, "base64");
    if (bytes.length > 0) await new Promise((resolve) => input.write(bytes, () => resolve()));
    if (close) input.end();
    return {};
  };

  computer.overrides["process.signal"] = ({ id, signal }) => {
    const entry = table.get(id);
    if (!entry) throw fail("ENOENT", `no process ${id}`);
    if (entry.exit === undefined) try { process.kill(-entry.child.pid, `SIG${signal}`); } catch { /* ended */ }
    return {};
  };

  computer.overrides["process.wait"] = async ({ id, timeoutMs }) => {
    const entry = table.get(id);
    if (!entry) throw fail("ENOENT", `no process ${id}`);
    await until(() => entry.exit !== undefined, timeoutMs);
    return entry.exit === undefined ? { running: true, exitCode: null, signal: null } : { running: false, ...entry.exit };
  };

  if (computer.placed) computer.overrides["process.list"] = () => ({
    processes: [...table].filter(([, entry]) => entry.log).map(([id, entry]) => ({ id, pid: entry.child.pid, argv: entry.argv, running: entry.exit === undefined, exitCode: null, signal: null, ...entry.exit, startedAt: entry.startedAt, endedAt: entry.endedAt ?? null, pty: false })),
    truncated: false, next: 0,
  });

  return computer;
}

/** A runner's computerForClaim(launch, store, deps) stand-in that gives the run a sandbox: the fake computer over the
 *  run's own folder (Mode 1, a bind of it, as Docker's mount is), its process calls run for real (realProcesses), its
 *  mount checked with the computer module's readBackOf, its /tmp `tmp` when given. `made` gets each computer,
 *  `released` counts the releases. */
export function sandboxForClaim({ tmp } = {}) {
  const made = [];
  // What each claim was given to tell when its provider is found to have lost the sandbox (computer-for-claim.ts onLost).
  const lost = [];
  let released = 0;
  return {
    made,
    lost,
    released: () => released,
    forClaim: async (_launch, _store, deps) => {
      const spec = await deps.workspace.mountSpec();
      if (spec?.kind !== "bind") throw new Error(`the fake sandbox binds a folder of this machine (Mode 1), not ${JSON.stringify(spec)}`);
      const computer = realProcesses(fakeComputer(spec.path), spec.path, { tmp });
      made.push(computer);
      lost.push(deps.onLost);
      return { computer: { kind: "sandbox", computer, check: { readBackOf } }, release: async () => void (released += 1) };
    },
  };
}
