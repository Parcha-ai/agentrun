// The image's check that no process of the server's user, nor of a run, can be read by another process of its uid. The
// Dockerfile runs it as the server's user (node), after the image's last change to the programs below.
//
// Each program a secret is held in is one its user may execute and not read (root:root 0711):
//   - node: the server, its runner and a run's process;
//   - sh (dash): the launcher, while it hands the secrets over, and docker/start.sh;
//   - tini: PID 1, which keeps the launcher's pipe.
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
//   node dumpable-check.mjs [program...]   (default: /usr/local/bin/node /usr/bin/dash /usr/bin/tini)
import { spawn } from "node:child_process";
import { accessSync, closeSync, constants, openSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { basename } from "node:path";

const PROGRAMS = process.argv.length > 2 ? process.argv.slice(2) : ["/usr/local/bin/node", "/usr/bin/dash", "/usr/bin/tini"];
const CONTROL = "/bin/sleep";

/** How each program is kept running while it is read. */
const argsOf = (program) => {
  const name = basename(program);
  if (name === "node") return ["-e", "setTimeout(() => {}, 30_000)"];
  if (name === "dash" || name === "sh") return ["-c", "read line"];
  if (name === "tini") return ["-s", "--", CONTROL, "30"];
  if (name === "sleep") return ["30"];
  if (/^python3(\.\d+)?$/.test(name)) return ["-c", "import time; time.sleep(30)"];
  throw new Error(`no way to keep ${program} running`);
};

const failed = [];
const fail = (why) => void failed.push(why);

/** Each of the process's /proc entries: "read", or the error's code. */
const reach = (pid) => {
  const tried = (act) => {
    try {
      act();
      return "read";
    } catch (error) {
      return error.code;
    }
  };
  return {
    environ: tried(() => readFileSync(`/proc/${pid}/environ`)),
    "task/<tid>/environ": tried(() => readFileSync(`/proc/${pid}/task/${pid}/environ`)),
    fd: tried(() => readdirSync(`/proc/${pid}/fd`)),
    "fd/1": tried(() => closeSync(openSync(`/proc/${pid}/fd/1`, "r"))),
    fdinfo: tried(() => readFileSync(`/proc/${pid}/fdinfo/0`)),
    maps: tried(() => readFileSync(`/proc/${pid}/maps`)),
    mem: tried(() => closeSync(openSync(`/proc/${pid}/mem`, "r"))),
    cwd: tried(() => readdirSync(`/proc/${pid}/cwd`)),
    root: tried(() => readlinkSync(`/proc/${pid}/root`)),
    exe: tried(() => readlinkSync(`/proc/${pid}/exe`)),
    io: tried(() => readFileSync(`/proc/${pid}/io`)),
  };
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
for (const what of Object.keys(control).filter((what) => what !== "mem")) {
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
    if (how !== "EACCES") fail(`${program}'s process gives its ${what} to another process of its uid (${how})`);
  }
}
for (const why of failed) console.error(`dumpable check: FAIL ${why}`);
if (failed.length) process.exit(1);
console.log(`dumpable check: PASS as uid ${process.getuid()}: ${PROGRAMS.join(", ")} each root's and 0711; a process of each refuses ${Object.keys(control).join(", ")} to another process of its uid, which reads ${CONTROL}'s`);
