// The image's check that no process of the server's user, nor of a run, can be read by another process of its uid. The
// Dockerfile runs it as the server's user (node), after the image's last change to the programs below.
//
// Each program a secret is held in is one its user may execute and not read (root:root 0711):
//   - node: the server, its runner and a run's process;
//   - sh (dash): the launcher, while it hands the secrets over, and docker/start.sh;
//   - tini: PID 1, which keeps the launcher's pipe;
//   - perl: the subreaper shim a run's process starts under where runs share the server's uid (AGENTRUN_RUN_USER=same,
//     src/runner/subreaper.ts), which holds the run's keys and its channel to the runner until it execs node.
// The kernel starts a program its user cannot read non-dumpable (fs.suid_dumpable). A non-dumpable process's environment,
// descriptors, maps and memory are refused to every other process of its uid, at any ptrace_scope. Only a reader with
// CAP_SYS_PTRACE can still open them. Without this, any process of the uid could read them: a run's own tool reading its
// run's process, or a program of the server's user reading the server's.
//
// Each program is started as a child of this check and read by it, while it runs: its environment and its thread's, its
// descriptors (listed, and one opened), their fdinfo, its maps, memory, cwd, root, exe and io must each be refused
// (EACCES). exec-window-check.mjs then reads the launcher's whole chain as it starts, forks and execs included. A readable program (/bin/sleep) is read the same way, as the
// control: this check must read that one, so a refusal comes from the program and not from how this reader is set up.
// One line for each failure; it exits 1 after the last.
//
//   node dumpable-check.mjs [program...]   (default: /usr/local/bin/node /usr/bin/dash /usr/bin/tini /usr/bin/perl)
import { spawn } from "node:child_process";
import { accessSync, closeSync, constants, openSync, readdirSync, readlinkSync, readSync, statSync } from "node:fs";
import { basename } from "node:path";

const PROGRAMS = process.argv.length > 2 ? process.argv.slice(2) : ["/usr/local/bin/node", "/usr/bin/dash", "/usr/bin/tini", "/usr/bin/perl"];
const CONTROL = "/bin/sleep";

/** How each program is kept running while it is read. */
const argsOf = (program) => {
  const name = basename(program);
  if (name === "node") return ["-e", "setTimeout(() => {}, 30_000)"];
  if (name === "dash" || name === "sh") return ["-c", "read line"];
  if (name === "tini") return ["-s", "--", CONTROL, "30"];
  if (name === "sleep") return ["30"];
  if (/^perl/.test(name)) return ["-e", "sleep 30"];
  if (/^python3(\.\d+)?$/.test(name)) return ["-c", "import time; time.sleep(30)"];
  throw new Error(`no way to keep ${program} running`);
};

const failed = [];
const fail = (why) => void failed.push(why);

/** What a non-dumpable process refuses its uid, one line each. [name, how it is tried]: "file" opens it and reads a few
 * bytes, "dir" lists it, "link" reads the link, "fd" opens /proc/<pid>/fd/1. Each is tried under /proc/<pid> and under
 * /proc/<pid>/task/<tid> (a thread's twin, named "task/<tid>/<name>"), as the kernel gates both the same way. map_files
 * has no task twin: the kernel does not make one. */
const GATED = [
  ["environ", "file"],
  ["auxv", "file"],
  ["syscall", "file"],
  ["smaps", "file"],
  ["smaps_rollup", "file"],
  ["map_files", "dir", { twin: false }],
  ["pagemap", "file"],
  ["ns/cgroup", "link"],
  ["ns/ipc", "link"],
  ["ns/mnt", "link"],
  ["ns/net", "link"],
  ["ns/pid", "link"],
  ["ns/time", "link"],
  ["ns/user", "link"],
  ["ns/uts", "link"],
  ["numa_maps", "file"],
  ["personality", "file"],
  ["fd", "dir"],
  ["fd/1", "fd"],
  ["fdinfo", "file", { path: "fdinfo/0" }],
  ["maps", "file"],
  ["mem", "fd", { path: "mem" }],
  ["cwd", "dir"],
  ["root", "link"],
  ["exe", "link"],
  ["io", "file"],
];
const TASK_TWINS = true;

const tried = (act) => {
  try {
    act();
    return "read";
  } catch (error) {
    return error.code;
  }
};
const HOW = {
  file: (path) => {
    const fd = openSync(path, "r");
    try {
      readSync(fd, Buffer.alloc(16), 0, 16, null);
    } finally {
      closeSync(fd);
    }
  },
  fd: (path) => closeSync(openSync(path, "r")),
  dir: (path) => readdirSync(path),
  link: (path) => readlinkSync(path),
};

/** Each of the process's /proc entries: "read", or the error's code. */
const reach = (pid) => {
  const seen = {};
  for (const [name, how, options = {}] of GATED) {
    const under = options.path ?? name;
    seen[name] = tried(() => HOW[how](`/proc/${pid}/${under}`));
    if (TASK_TWINS && options.twin !== false) seen[`task/<tid>/${name}`] = tried(() => HOW[how](`/proc/${pid}/task/${pid}/${under}`));
  }
  return seen;
};

/** Start the program, read it while it runs, end it. */
const readWhileRunning = async (program) => {
  const child = spawn(program, argsOf(program), { stdio: ["pipe", "ignore", "ignore"], env: { PATH: "/usr/local/bin:/usr/bin:/bin" } });
  await new Promise((resolve, reject) => child.once("spawn", resolve).once("error", reject));
  try {
    return reach(child.pid);
  } finally {
    child.kill("SIGKILL");
  }
};

const control = await readWhileRunning(CONTROL);
// mem aside: opening it is ptrace's attach, which a ptrace_scope above 1 refuses even a parent.
// A kernel without an entry (numa_maps without CONFIG_NUMA) answers ENOENT to the control: that entry is not there to refuse.
for (const what of Object.keys(control).filter((what) => !/(^|\/)mem$/.test(what) && control[what] !== "ENOENT")) {
  if (control[what] !== "read") fail(`the control, ${CONTROL} (readable), refuses its ${what} to its parent (${control[what]}): this reader reads no process of its uid, so the refusals below prove nothing`);
}
for (const program of PROGRAMS) {
  const stat = statSync(program);
  if (stat.uid !== 0 || (stat.mode & 0o7777) !== 0o711) fail(`${program} is ${stat.uid}:${stat.gid} ${(stat.mode & 0o7777).toString(8)}, not root's and 0711`);
  try {
    accessSync(program, constants.R_OK);
    fail(`${program} is readable by uid ${process.getuid()}, so a process of that uid starts it dumpable`);
  } catch {}
  const seen = await readWhileRunning(program);
  for (const [what, how] of Object.entries(seen)) {
    if (how !== "EACCES" && !(how === "ENOENT" && control[what] === "ENOENT")) fail(`${program}'s process gives its ${what} to another process of its uid (${how})`);
  }
}
for (const why of failed) console.error(`dumpable check: FAIL ${why}`);
if (failed.length) process.exit(1);
console.log(`dumpable check: PASS as uid ${process.getuid()}: ${PROGRAMS.join(", ")} each root's and 0711; a process of each refuses ${Object.keys(control).join(", ")} to another process of its uid, which reads ${CONTROL}'s`);
