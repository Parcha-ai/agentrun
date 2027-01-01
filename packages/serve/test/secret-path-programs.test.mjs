// On the secrets' way from the launcher to the server and its runner, no program but node and sh is started holding a
// pipe that carries one, nor with one in its environment or command line. In the image node, sh and tini are root's
// and 0711, so another process of their uid reads none of their descriptors (docker/dumpable-check.mjs). Every other
// program (env, rm, head, base64, dirname, ...) is readable there, and so is each process that runs one: another process
// of the server's user can open its /proc/<pid>/fd/N while it runs and read the pipe the server reads its secrets from.
//
// Run here on the launcher and docker/start.sh as the image starts them, with every program on PATH but node, sh, dash
// and tini replaced by a stand-in that writes down the pipes and FIFOs it was started holding, whether its environment
// holds a secret, and its command line, then runs the real one. A stand-in for dist/cli.js plays the server and the
// runner and writes down the pipe it read its secrets from. Fake canaries only.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, openSync, readdirSync, readFileSync, statSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { freePort } from "./fixtures/ports.mjs";
import { wholeLines } from "./whole-lines.mjs";

const LAUNCHER = fileURLToPath(new URL("../launcher/agentrun-serve", import.meta.url));
const DOCKER = fileURLToPath(new URL("../docker/", import.meta.url));
/** The programs a secret may pass through: the image makes each root's and 0711. */
const UNREAD = new Set(["node", "sh", "dash", "tini"]);
const CANARY = "not-a-secret-canary";
/** The canary as it reads inside base64 (start.sh holds its secrets so), at each of the three byte offsets it may fall
 *  at, less the characters its neighbours change. */
const CANARY_B64 = [0, 1, 2].map((offset) => Buffer.concat([Buffer.alloc(offset), Buffer.from(CANARY)]).toString("base64").slice(4, -4));
const SECRETS = { AGENTRUN_TOKEN: `${CANARY}-1`, OPENAI_API_KEY: `${CANARY}-2`, AGENTRUN_SEAL_KEY: `${CANARY}-3`, AGENTRUN_STORE_URL: `postgres://u:${CANARY}-4@db/x` };
const RUNNER_SECRETS = Object.fromEntries(Object.entries(SECRETS).filter(([name]) => name !== "AGENTRUN_TOKEN"));

// The stand-in for dist/cli.js: reads its secrets as the server does (AGENTRUN_SECRETS_FD, AGENTRUN_SECRETS_LEN bytes),
// writes one line to STUB_LOG, then exits 0, or with STUB_STAY serves /v2/health until SIGTERM.
const STUB = String.raw`
import { appendFileSync, readlinkSync, readSync } from "node:fs";
import { createServer } from "node:http";
const args = process.argv.slice(2);
const role = args[0] === "runner" ? "runner" : "server";
let secrets = null, pipe = null;
if (process.env.AGENTRUN_SECRETS_FD !== undefined) {
  const fd = Number(process.env.AGENTRUN_SECRETS_FD);
  pipe = readlinkSync("/proc/self/fd/" + fd);
  const length = Number(process.env.AGENTRUN_SECRETS_LEN);
  const bytes = Buffer.alloc(length);
  for (let read = 0; read < length; ) {
    const got = readSync(fd, bytes, read, length - read, null);
    if (got === 0) throw new Error("short secrets");
    read += got;
  }
  secrets = bytes.toString("utf8");
}
const forms = ["not-a-secret-canary", ...CANARY_FORMS];
const environ = Object.keys(process.env).filter((name) => forms.some((form) => process.env[name].includes(form)));
if (process.env.STUB_STAY && role === "server") {
  const port = Number(args[args.indexOf("--port") + 1]);
  const server = createServer((req, res) => res.writeHead(req.url === "/v2/health" ? 200 : 404).end()).listen(port, "127.0.0.1");
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
} else if (process.env.STUB_STAY) {
  const keep = setInterval(() => {}, 1000);
  process.on("SIGTERM", () => (clearInterval(keep), process.exit(0)));
}
// Last: the test sends SIGTERM once it reads this line, and a stand-in with no handler yet would die of it.
appendFileSync(process.env.STUB_LOG, JSON.stringify({ role, args, pipe, secrets, argv: process.argv, environ }) + "\n");
`;

/** A stand-in for `real`: writes NAME, each descriptor from 3 to 9 it holds and each pipe or FIFO on its stdio
 *  (fd=target), whether its environment holds a canary, and its arguments, one line to `log`, then runs `real` as it was
 *  asked to (`then`, when given, runs after it). */
const shim = (name, real, log, then = "") => `#!/bin/sh
shim_fds=
for f in /proc/$$/fd/*; do
  case \${f##*/} in
    0 | 1 | 2) [ -p "$f" ] || continue ;;
    3 | 4 | 5 | 6 | 7 | 8 | 9) [ -e "$f" ] || continue ;;
    *) continue ;;
  esac
  shim_fds="$shim_fds \${f##*/}=$(/usr/bin/readlink "$f" 2>/dev/null)"
done
case "$(export -p)" in *${CANARY}*${CANARY_B64.map((form) => ` | *${form}*`).join("")}) environ=canary ;; *) environ=clean ;; esac
printf '%s\\t%s\\t%s\\t%s\\n' '${name}' "$shim_fds" "$environ" "$*" >>'${log}'
${then ? `'${real}' "$@" || exit\n${then}` : `exec '${real}' "$@"`}
`;

// A process of the server's user that opens a FIFO by its name the moment it is made, read-write so it waits for no
// other end: with ATTACK=read it reads what comes through for 3 s, with ATTACK=write it writes a pair of its own into a
// secrets FIFO, or an `ended server 0` line into an events one. One line to the log for each FIFO it opened, with what
// it read.
const ATTACKER = String.raw`
import { appendFileSync, constants, openSync, readSync, writeFileSync, writeSync } from "node:fs";
import { basename } from "node:path";
const [fifo, mode, log, marker] = process.argv.slice(2);
const fd = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK);
if (mode === "write") writeSync(fd, basename(fifo) === "events" ? "ended server 0\n" : "AGENTRUN_TOKEN=not-a-secret-canary-injected\0");
writeFileSync(marker, "");
let read = "";
for (const end = Date.now() + 3000; Date.now() < end; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2)) {
  if (mode !== "read") continue;
  try {
    const bytes = Buffer.alloc(65536);
    const n = readSync(fd, bytes, 0, bytes.length, null);
    if (n > 0) read += bytes.subarray(0, n).toString("latin1");
  } catch {}
}
appendFileSync(log, JSON.stringify({ fifo, mode, read }) + "\n");
`;

/** mkfifo's stand-in, which then starts the attacker on the FIFO it made when its name ends in `on`, and returns once
 *  the attacker has it open. */
const attackShim = (real, log, at, { mode, on }) =>
  shim("mkfifo", real, log, `for fifo do :; done
case $fifo in */${on}) ;; *) exit 0 ;; esac
'${process.execPath}' '${join(at, "attacker.mjs")}' "$fifo" ${mode} '${join(at, "attacks.log")}' '${join(at, "opened")}'.$$ </dev/null >/dev/null 2>&1 3>&- 4>&- 5>&- 6>&- 7>&- 8>&- 9>&- &
until [ -e '${join(at, "opened")}'.$$ ]; do :; done`);

/** A directory of stand-ins for every program on this PATH but node, sh, dash and tini; with `attack`, mkfifo's starts the
 *  attacker. */
async function shims(dir, log, attack) {
  await mkdir(dir);
  const done = new Set(UNREAD);
  for (const from of (process.env.PATH ?? "/usr/bin:/bin").split(delimiter).concat(["/usr/local/bin", "/usr/bin", "/bin"])) {
    let names;
    try {
      names = readdirSync(from);
    } catch {
      continue;
    }
    for (const name of names) {
      if (done.has(name) || !/^[\w.+-]+$/.test(name)) continue;
      const real = join(from, name);
      try {
        const stat = statSync(real);
        if (!stat.isFile() || !(stat.mode & 0o111)) continue;
      } catch {
        continue;
      }
      done.add(name);
      await writeFile(join(dir, name), attack && name === "mkfifo" ? attackShim(real, log, dirname(dir), attack) : shim(name, real, log), { mode: 0o755 });
    }
  }
}

/** The package's layout (launcher/, docker/, dist/cli.js) in a scratch directory, the stand-ins, and their logs. */
async function scratch(t, { attack } = {}) {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "secret-path-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkg = join(dir, "pkg");
  for (const sub of ["launcher", "docker", "dist"]) await mkdir(join(pkg, sub), { recursive: true });
  await copyFile(LAUNCHER, join(pkg, "launcher", "agentrun-serve"));
  await chmod(join(pkg, "launcher", "agentrun-serve"), 0o755);
  for (const name of readdirSync(DOCKER).filter((name) => name === "start.sh" || name.startsWith("secrets-"))) await copyFile(join(DOCKER, name), join(pkg, "docker", name));
  await writeFile(join(pkg, "dist", "cli.js"), STUB.replace("...CANARY_FORMS", CANARY_B64.map((form) => JSON.stringify(form)).join(", ")));
  await writeFile(join(pkg, "package.json"), '{ "type": "module" }\n');
  const programs = join(dir, "programs.log");
  await writeFile(join(dir, "attacker.mjs"), ATTACKER);
  await shims(join(dir, "bin"), programs, attack);
  await mkdir(join(dir, "tmp"));
  return { dir, pkg, programs, stub: join(dir, "stub.log"), path: [join(dir, "bin"), dirname(process.execPath)].join(delimiter) };
}

/** Runs the launcher with `args` and every secret set; with `stay`, until both the server and the runner have read
 *  theirs, then SIGTERM. Answers what the stand-ins wrote down. */
async function launch(at, args, { stay = false, path = at.path, env: given = {} } = {}) {
  const out = openSync(join(at.dir, "out.log"), "w");
  const err = openSync(join(at.dir, "err.log"), "w");
  const env = { ...given, PATH: path, HOME: at.dir, TMPDIR: join(at.dir, "tmp"), STUB_LOG: at.stub, ...SECRETS, ...(stay ? { STUB_STAY: "1" } : {}) };
  const child = spawn(join(at.pkg, "launcher", "agentrun-serve"), args, { env, stdio: ["ignore", out, err] });
  closeSync(out);
  closeSync(err);
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  if (stay) {
    const end = Date.now() + 30_000;
    while (stubs(at).length < 2 && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 50));
    child.kill("SIGTERM");
  }
  const { code } = await exited;
  const said = readFileSync(join(at.dir, "err.log"), "utf8");
  return { code, said, stubs: stubs(at), programs: programs(at) };
}

/** What the attacker opened and read, one entry for each FIFO. */
const attacks = (at) => (existsSync(join(at.dir, "attacks.log")) ? readFileSync(join(at.dir, "attacks.log"), "utf8") : "").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const stubs = (at) => wholeLines(existsSync(at.stub) ? readFileSync(at.stub, "utf8") : "").map((line) => JSON.parse(line));
const programs = (at) =>
  (existsSync(at.programs) ? readFileSync(at.programs, "utf8") : "").split("\n").filter(Boolean).map((line) => {
    const [name, held, environ, args] = line.split("\t");
    const fds = held.trim() ? held.trim().split(" ").map((pair) => ({ fd: Number(pair.slice(0, pair.indexOf("="))), target: pair.slice(pair.indexOf("=") + 1) })) : [];
    return { name, fds, environ, args };
  });

/** Every way a readable program was started on the secrets' way: any descriptor above stderr, a pipe or FIFO on its
 *  stdin, or on its stdout or stderr when that is the pipe a server or a runner read its secrets from; a canary in its
 *  environment or on its command line. */
function exposed(run) {
  const secretPipes = new Set(run.stubs.map((stub) => stub.pipe).filter(Boolean));
  const found = [];
  for (const program of run.programs) {
    const named = `${program.name} (${program.args.length > 60 ? `${program.args.slice(0, 60)}...` : program.args})`;
    for (const { fd, target } of program.fds) {
      if (fd === 0 || fd > 2 || secretPipes.has(target)) found.push(`${named} held fd ${fd}, ${target}`);
    }
    if (program.environ !== "clean") found.push(`${named} had a secret in its environment`);
    if (program.args.includes(CANARY)) found.push(`${program.name} had a secret on its command line`);
  }
  return found;
}

/** The PATH an unreadable sh's launcher takes: those of root's directories this user can't write, nor any directory
 *  above one (a CI runner's user may write /usr/local/bin). */
const ROOTS = ["/usr/local/bin", "/usr/bin", "/bin"]
  .filter((dir) => {
    for (let at = dir; ; at = dirname(at)) {
      try {
        accessSync(at, constants.W_OK);
        return false;
      } catch {}
      if (at === "/") return true;
    }
  })
  .join(delimiter);
const pairs = (secrets) => Object.entries(secrets).map(([name, value]) => `${name}=${value}\0`).sort().join("");
const sorted = (bytes) => bytes.split("\0").filter(Boolean).map((pair) => `${pair}\0`).sort().join("");

test("the launcher starts the server with its secrets on a pipe that no readable program held, and no secret on any program's command line or in its environment", { skip: process.platform !== "linux" && "/proc is Linux's", timeout: 60_000 }, async (t) => {
  const at = await scratch(t);
  const run = await launch(at, ["--data", join(at.dir, "data"), "--port", "0"]);
  assert.equal(run.code, 0, run.said);
  assert.equal(run.stubs.length, 1, run.said);
  assert.equal(sorted(run.stubs[0].secrets), pairs(SECRETS), "the server got every secret");
  assert.ok(!run.stubs[0].argv.join(" ").includes(CANARY), "and none on its command line");
  assert.deepEqual(run.programs.map((program) => program.name), [], "no program but node and sh ran on the launcher's way");
  assert.deepEqual(exposed(run), []);
});

test("the image's command (the launcher, then start.sh server-and-runner) starts the server and its runner with their secrets on pipes no readable program held", { skip: process.platform !== "linux" && "/proc is Linux's", timeout: 60_000 }, async (t) => {
  const at = await scratch(t);
  const port = await freePort();
  const run = await launch(at, ["--", "/bin/sh", join(at.pkg, "docker", "start.sh"), "server-and-runner", "--data", join(at.dir, "data"), "--port", String(port)], { stay: true });
  const server = run.stubs.find((stub) => stub.role === "server");
  const runner = run.stubs.find((stub) => stub.role === "runner");
  assert.ok(server && runner, `both started: ${run.said}`);
  assert.equal(sorted(server.secrets), pairs(SECRETS), "the server got every secret");
  assert.equal(sorted(runner.secrets), pairs(RUNNER_SECRETS), "the runner every one but the server's own");
  for (const stub of [server, runner]) assert.ok(!stub.argv.join(" ").includes(CANARY), `none on the ${stub.role}'s command line`);
  assert.deepEqual(run.programs.map((program) => program.name).filter((name) => name !== "sleep"), [], "no program but node and sh, and the health wait's sleep, ran on the image's way");
  assert.deepEqual(exposed(run), []);
});

test("start.sh's other commands, run by the launcher, hand the launcher's pipe to node and no readable program before it", { skip: process.platform !== "linux" && "/proc is Linux's", timeout: 60_000 }, async (t) => {
  const at = await scratch(t);
  for (const args of [["runner", "--data", join(at.dir, "data")], ["server-and-runner", "--data", join(at.dir, "data"), "--port", "7340", "--no-runner"]]) {
    await rm(at.stub, { force: true });
    await rm(at.programs, { force: true });
    const run = await launch(at, ["--", "/bin/sh", join(at.pkg, "docker", "start.sh"), ...args]);
    assert.equal(run.code, 0, run.said);
    assert.equal(run.stubs.length, 1, run.said);
    assert.equal(sorted(run.stubs[0].secrets), pairs(SECRETS), `${args[0]} got every secret`);
    assert.deepEqual(exposed(run), [], args.join(" "));
  }
});

test("a --data directory this user can't write stops server-and-runner, and id and stat, which say whose it is, run without the launcher's pipe", { skip: (process.platform !== "linux" && "/proc is Linux's") || (process.getuid?.() === 0 && "root writes anywhere"), timeout: 60_000 }, async (t) => {
  const at = await scratch(t);
  const data = join(at.dir, "data");
  await mkdir(data, { mode: 0o555 }); // empty, so scratch's cleanup removes it
  const run = await launch(at, ["--", "/bin/sh", join(at.pkg, "docker", "start.sh"), "server-and-runner", "--data", data, "--port", "7340"]);
  assert.equal(run.code, 1, run.said);
  assert.match(run.said, /is not writable by uid \d+/);
  assert.equal(run.stubs.length, 0, "nothing started");
  assert.ok(run.programs.some((program) => program.name === "stat"), "stat said whose it is");
  assert.deepEqual(exposed(run), []);
});

test("-- with no COMMAND after it starts nothing, exit 2", async (t) => {
  const at = await scratch(t);
  const run = await launch(at, ["--"]);
  assert.equal(run.code, 2, run.said);
  assert.equal(run.said, "agentrun-serve: -- needs a COMMAND to start\n");
  assert.ok(!run.said.includes(CANARY));
});

// fs.suid_dumpable is the dumpable flag the kernel gives a program its user can't read: at 1, the image's 0711 programs
// are read as if they were readable. The launcher reads it where its sh is one its user can't read, and refuses to start
// unless it is 0 or 2. Here a copy of the launcher reads both from files of the test's.
test("where its sh is one its user can't read, the launcher refuses to start unless fs.suid_dumpable is 0 or 2; where it can, it starts whatever it is", { skip: (process.platform === "win32" && "a POSIX sh") || (process.getuid?.() === 0 && "root reads anywhere"), timeout: 60_000 }, async (t) => {
  const at = await scratch(t);
  const source = readFileSync(LAUNCHER, "utf8");
  assert.ok(source.includes("\ndumpable_setting=/proc/sys/fs/suid_dumpable\nthis_sh=/bin/sh\n"), "the launcher reads the kernel's setting and its own sh");
  const setting = join(at.dir, "suid_dumpable");
  const sh = join(at.dir, "sh");
  await copyFile("/bin/sh", sh);
  const copy = join(at.pkg, "launcher", "agentrun-serve");
  await writeFile(copy, source.replace("\ndumpable_setting=/proc/sys/fs/suid_dumpable\nthis_sh=/bin/sh\n", `\ndumpable_setting=${setting}\nthis_sh=${sh}\n`), { mode: 0o755 });
  const refusal = (value) => `agentrun-serve: fs.suid_dumpable is ${value}, not 0 or 2, so another process of this user could read the server's environment, descriptors and memory, secrets and all: the launcher refuses to start (set it to 2 on the host: sysctl -w fs.suid_dumpable=2)\n`;
  for (const [readable, value, starts] of [[false, "0", true], [false, "2", true], [false, "1", false], [false, "3", false], [false, null, false], [true, "1", true], [true, null, true]]) {
    await chmod(sh, readable ? 0o755 : 0o311);
    await rm(setting, { force: true });
    if (value !== null) await writeFile(setting, `${value}\n`);
    await rm(at.stub, { force: true });
    await rm(at.programs, { force: true });
    // Where its sh is unreadable, the launcher refuses a PATH this user could write (the stand-ins'): there, root's.
    const run = await launch(at, ["--", process.execPath, join(at.pkg, "dist", "cli.js"), "--data", join(at.dir, "data"), "--port", "0"], { path: readable ? at.path : ROOTS });
    const how = `sh ${readable ? "readable" : "unreadable"}, suid_dumpable ${value ?? "unreadable"}`;
    if (starts) {
      assert.equal(run.code, 0, `${how}: ${run.said}`);
      assert.equal(run.stubs.length, 1, `${how}: the server started`);
    } else {
      assert.equal(run.code, 1, how);
      assert.equal(run.said, refusal(value ?? "unreadable"), how);
      assert.equal(run.stubs.length, 0, `${how}: nothing started`);
    }
  }
});

// The stand-ins above replace what PATH finds: a program named by its path would pass them by. Neither script names one,
// but the launcher's own sh, which its check of fs.suid_dumpable reads.
test("the launcher and start.sh name no program by its path, so each one they run is one PATH finds", () => {
  for (const [file, allowed] of [[LAUNCHER, ["this_sh=/bin/sh"]], [join(DOCKER, "start.sh"), []]]) {
    const named = readFileSync(file, "utf8").split("\n").filter((line) => !/^\s*#/.test(line)).flatMap((line) => line.match(/[^\s"'=;|&(]*\/(?:usr\/)?(?:local\/)?s?bin\/[\w.+-]+/g)?.map((path) => ({ line: line.trim(), path })) ?? []);
    assert.deepEqual(named.filter(({ line }) => !allowed.includes(line)), [], file);
  }
});

// A FIFO has a name from its mkfifo to its rm, and any process of the server's user may open it by that name meanwhile,
// readable program or not: neither the launcher nor start.sh makes one. Each of their pipes is one with no name (an
// empty here-document's, its other end opened through the shell's own /proc/self/fd). Here mkfifo's stand-in hands
// any FIFO it makes to a process of the same user the moment it is made.
const IMAGE_CHAIN = (at, port) => ["--", "/bin/sh", join(at.pkg, "docker", "start.sh"), "server-and-runner", "--data", join(at.dir, "data"), "--port", String(port)];
const sansFifo = (run) => assert.deepEqual(run.programs.filter((program) => program.name === "mkfifo" || program.name === "mktemp").map((program) => `${program.name} ${program.args}`), [], "no FIFO is made on the image's way");

test("(a) a process of this user that opens each FIFO on the secrets' way by its name, the moment it is made, and holds its read end, gets no byte of a secret", { skip: process.platform !== "linux" && "/proc is Linux's", timeout: 90_000 }, async (t) => {
  const at = await scratch(t, { attack: { mode: "read", on: "secrets" } });
  const run = await launch(at, IMAGE_CHAIN(at, await freePort()), { stay: true });
  assert.deepEqual(attacks(at).filter((attack) => attack.read.length > 0).map((attack) => `${attack.fifo}: ${attack.read.length} bytes`), [], "the by-name reader got 0 bytes");
  sansFifo(run);
  const server = run.stubs.find((stub) => stub.role === "server");
  const runner = run.stubs.find((stub) => stub.role === "runner");
  assert.ok(server && runner, `both started: ${run.said}`);
  assert.equal(sorted(server.secrets), pairs(SECRETS));
  assert.equal(sorted(runner.secrets), pairs(RUNNER_SECRETS));
});

test("(b) a process of this user that opens each FIFO on the secrets' way by its name, the moment it is made, writes no pair the server or its runner takes", { skip: process.platform !== "linux" && "/proc is Linux's", timeout: 90_000 }, async (t) => {
  const at = await scratch(t, { attack: { mode: "write", on: "secrets" } });
  const run = await launch(at, IMAGE_CHAIN(at, await freePort()), { stay: true });
  const server = run.stubs.find((stub) => stub.role === "server");
  const runner = run.stubs.find((stub) => stub.role === "runner");
  assert.ok(server && runner, `both started: ${run.said}`);
  assert.equal(sorted(server.secrets), pairs(SECRETS), "the server got its secrets and no pair of the by-name writer's");
  assert.equal(sorted(runner.secrets), pairs(RUNNER_SECRETS), "and so did the runner");
  sansFifo(run);
});

test("(c) a process of this user that opens start.sh's events FIFO by its name, the moment it is made, writes no `ended` line it acts on", { skip: process.platform !== "linux" && "/proc is Linux's", timeout: 90_000 }, async (t) => {
  const at = await scratch(t, { attack: { mode: "write", on: "events" } });
  const run = await launch(at, IMAGE_CHAIN(at, await freePort()), { stay: true });
  assert.doesNotMatch(run.said, /exited 0, so the container stops/, "an injected `ended server 0` stopped the container");
  assert.ok(run.stubs.some((stub) => stub.role === "server") && run.stubs.some((stub) => stub.role === "runner"), `both started: ${run.said}`);
  assert.equal(run.code, 0, run.said);
  sansFifo(run);
});

// Where its sh is unreadable, every program the launcher and start.sh run is found on PATH, node the one the secrets go
// to: an entry this user can write, or a directory above one, or one relative to wherever it runs, could hold a node of
// the user's own, readable, and the launcher refuses it. A copy of the launcher reads an unreadable sh and a
// suid_dumpable of 2 from files of the test's, and starts the server by node's own path.
test("where its sh is one its user can't read, the launcher refuses a PATH with an entry this user can write, one under a directory it can, a relative one or an empty one", { skip: (process.platform === "win32" && "a POSIX sh") || (process.getuid?.() === 0 && "root writes anywhere"), timeout: 60_000 }, async (t) => {
  const at = await scratch(t);
  const source = readFileSync(LAUNCHER, "utf8");
  const setting = join(at.dir, "suid_dumpable");
  const sh = join(at.dir, "sh");
  await copyFile("/bin/sh", sh);
  await chmod(sh, 0o311);
  await writeFile(setting, "2\n");
  await writeFile(join(at.pkg, "launcher", "agentrun-serve"), source.replace("\ndumpable_setting=/proc/sys/fs/suid_dumpable\nthis_sh=/bin/sh\n", `\ndumpable_setting=${setting}\nthis_sh=${sh}\n`), { mode: 0o755 });
  const writable = join(at.dir, "writable");
  await mkdir(writable);
  const under = join(at.dir, "under");
  await mkdir(under, { mode: 0o555 });
  const refused = (why) => `agentrun-serve: ${why}: the launcher refuses to start\n`;
  for (const [path, said] of [
    [`${writable}:${ROOTS}`, refused(`PATH's entry ${writable} is one this user can write (${writable}), so a program of its own could run in node's place and be handed the secrets (keep PATH to directories it can't write)`)],
    [`${ROOTS}:${under}`, refused(`PATH's entry ${under} is one this user can write (${at.dir}), so a program of its own could run in node's place and be handed the secrets (keep PATH to directories it can't write)`)],
    [`bin:${ROOTS}`, refused("PATH's entry bin is relative, so a program of this user's own could run in node's place and be handed the secrets (name each directory from /)")],
    [`${ROOTS}::/sbin`, refused(`PATH (${ROOTS}::/sbin) has an empty entry, the working directory, where a program of this user's own could run in node's place and be handed the secrets (name each directory from /)`)],
    [ROOTS, null],
  ]) {
    await rm(at.stub, { force: true });
    const run = await launch(at, ["--", process.execPath, join(at.pkg, "dist", "cli.js"), "--data", join(at.dir, "data"), "--port", "0"], { path });
    if (said === null) {
      assert.equal(run.code, 0, `PATH ${path}: ${run.said}`);
      assert.equal(run.stubs.length, 1, `PATH ${path}: the server started`);
    } else {
      assert.equal(run.said, said, `PATH ${path}`);
      assert.equal(run.code, 1, `PATH ${path}`);
      assert.equal(run.stubs.length, 0, `PATH ${path}: nothing started`);
    }
  }
});

/** The variables each script sets, read from its code (comments left out): what it assigns, and each `for` and `read`. */
function assigned(source) {
  const code = source.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
  const names = new Set();
  for (const match of code.matchAll(/(?:^|[\s;(&|"'])([a-z_][a-z0-9_]*)=/g)) names.add(match[1]);
  for (const match of code.matchAll(/\bfor ([a-z_][a-z0-9_]*)\b/g)) names.add(match[1]);
  for (const match of code.matchAll(/\bread -r ([a-z_ ]+)/g)) for (const name of match[1].trim().split(/\s+/)) names.add(name);
  names.delete("_");
  return names;
}

/** The names a script's first `unset` names. */
const unsetFirst = (source) => new Set(/\nunset ((?:\\\n|[^\n])+)/.exec(source)?.[1].replace(/\\\n/g, " ").trim().split(/\s+/) ?? []);

test("each script starts with its own variables unset: every variable it sets is named in its first unset", () => {
  for (const script of [LAUNCHER, join(DOCKER, "start.sh")]) {
    const source = readFileSync(script, "utf8");
    const first = unsetFirst(source);
    assert.ok(first.size > 5, `${script} starts with an unset`);
    assert.deepEqual([...assigned(source)].filter((name) => !first.has(name)), [], `${script}: variables it sets that its first unset does not name`);
  }
  assert.ok(unsetFirst(readFileSync(LAUNCHER, "utf8")).has("SECRETS"), "the launcher's list of names too");
  assert.match(readFileSync(LAUNCHER, "utf8"), /\nfor name in \$SECRETS; do unset "agentrun_secret_\$name"; done\n/, "and each secret's own variable");
});

test("a variable the caller's environment holds under a name either script sets never comes out of either holding a secret", { skip: process.platform !== "linux" && "/proc is Linux's", timeout: 90_000 }, async (t) => {
  const names = new Set([...assigned(readFileSync(LAUNCHER, "utf8")), ...assigned(readFileSync(join(DOCKER, "start.sh"), "utf8")), ...Object.keys(SECRETS).map((name) => `agentrun_secret_${name}`)]);
  const env = Object.fromEntries([...names].map((name) => [name, "set-by-the-caller"]));
  assert.ok(env.value && env.given && env.held && env.runner_held && env.len, "the scratch names each script uses");
  const at = await scratch(t);
  const alone = await launch(at, ["--data", join(at.dir, "data"), "--port", "0"], { env });
  assert.equal(alone.code, 0, alone.said);
  assert.deepEqual(alone.stubs.map((stub) => stub.environ), [[]], "no variable of the server's holds a secret");
  await rm(at.stub, { force: true });
  await rm(at.programs, { force: true });
  const port = await freePort();
  const run = await launch(at, ["--", "/bin/sh", join(at.pkg, "docker", "start.sh"), "server-and-runner", "--data", join(at.dir, "data"), "--port", String(port)], { stay: true, env });
  const server = run.stubs.find((stub) => stub.role === "server");
  const runner = run.stubs.find((stub) => stub.role === "runner");
  assert.ok(server && runner, `both started: ${run.said}`);
  assert.equal(sorted(server.secrets), pairs(SECRETS), "the server still got every secret on its pipe");
  for (const stub of [server, runner]) assert.deepEqual(stub.environ, [], `no variable of the ${stub.role}'s holds a secret`);
  assert.deepEqual(exposed(run), [], "and none of a readable program's");
});

// Where its sh is unreadable, the launcher tries the kernel's word before it takes a secret: it starts its sh again and,
// once that child has execed, opens its /proc/<pid>/environ, which must refuse it (the kernel keeps its descriptors and
// memory behind the same check). A copy whose child
// is a readable sh stands for a kernel or container that lets them open: it refuses to start. The copy as it is starts.
const PROBE = `"$this_sh" -c 'echo; read -r _' <&6 >&9 6<&- 7>&- 8<&- 9>&- &`;
test("where its sh is one its user can't read, the launcher refuses to start unless a process of that sh refuses its environment to another process of this user", { skip: (process.platform !== "linux" && "a Linux /proc") || (process.getuid?.() === 0 && "root reads anywhere"), timeout: 60_000 }, async (t) => {
  const at = await scratch(t);
  const source = readFileSync(LAUNCHER, "utf8");
  assert.ok(source.includes(`\n  ${PROBE}\n`), "the launcher starts its own sh again, to try it");
  const setting = join(at.dir, "suid_dumpable");
  await writeFile(setting, "2\n");
  const sh = join(at.dir, "sh");
  await copyFile("/bin/sh", sh);
  await chmod(sh, 0o311);
  const copy = join(at.pkg, "launcher", "agentrun-serve");
  const unreadable = source.replace("\ndumpable_setting=/proc/sys/fs/suid_dumpable\nthis_sh=/bin/sh\n", `\ndumpable_setting=${setting}\nthis_sh=${sh}\n`);
  const args = ["--", process.execPath, join(at.pkg, "dist", "cli.js"), "--data", join(at.dir, "data"), "--port", "0"];
  await writeFile(copy, unreadable.replace(PROBE, PROBE.replace('"$this_sh"', "/bin/sh")), { mode: 0o755 });
  const open = await launch(at, args, { path: ROOTS });
  assert.equal(open.said, `agentrun-serve: another process of this user opened /proc/<pid>/environ of a process of ${sh}, a program it can't read, so the server's environment, descriptors and memory would be open to every process of this user, secrets and all (this kernel or container does not keep them from it): the launcher refuses to start\n`);
  assert.equal(open.code, 1);
  assert.equal(open.stubs.length, 0, "nothing started");
  await rm(at.stub, { force: true });
  await writeFile(copy, unreadable, { mode: 0o755 });
  const kept = await launch(at, args, { path: ROOTS });
  assert.equal(kept.code, 0, kept.said);
  assert.equal(kept.stubs.length, 1, "the server started");
});

// Each program but node and sh that the two scripts run goes through bare, which closes every descriptor from 3 to 9:
// dash keeps its own above 9, close-on-exec. And none is run by a path from a directory the script moved to (cd, then
// ./PROGRAM), which PATH, its check and the stand-ins above would never see.
const SCRIPTS = [LAUNCHER, join(DOCKER, "start.sh")];
const BUILTINS = new Set(["[", "test", "echo", "printf", "kill", "true", "false", "pwd", "read", "wait", "command", "type", "ulimit", "umask", "getopts", "trap", "exec", "set", "unset", "shift", "eval", "export", "readonly", "return", "exit", "break", "continue", "local", "alias", "hash", "times", "cd", ".", ":"]);
const KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "do", "done", "case", "esac", "while", "until", "for", "!", "{", "}"]);
/** The script's code, each command (and each $(...) in it, quoted or not) apart: comments and quoted text gone, a
 *  quoted lone expansion ("$@", "$x") left as one word. */
function commands(source) {
  const inner = [];
  /** From `at`, just past `$(`, to its `)`: quotes and parens inside it skipped. */
  const substitution = (text, at) => {
    let depth = 1;
    for (let i = at; i < text.length; i++) {
      const c = text[i];
      if (c === "\\") i++;
      else if (c === "'") i = text.indexOf("'", i + 1);
      else if (c === '"') i = quoted(text, i + 1).end;
      else if (c === "(") depth++;
      else if (c === ")" && --depth === 0) return i;
    }
    return text.length;
  };
  /** From `at`, just past a `"`, to the `"` that ends it: each $(...) in it set apart. */
  const quoted = (text, at) => {
    let body = "";
    let i = at;
    for (; i < text.length && text[i] !== '"'; i++) {
      if (text[i] === "\\") {
        body += text.slice(i, i + 2);
        i++;
      } else if (text.startsWith("$(", i)) {
        const end = substitution(text, i + 2);
        inner.push(text.slice(i + 2, end));
        body += "$SUB";
        i = end;
      } else body += text[i];
    }
    return { end: i, body };
  };
  let out = "";
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === "\\") {
      out += source.slice(i, i + 2);
      i++;
    } else if (c === "#" && (i === 0 || /\s/.test(source[i - 1]))) {
      while (i < source.length && source[i] !== "\n") i++;
      out += "\n";
    } else if (c === "'") {
      i = source.indexOf("'", i + 1);
      out += "''";
    } else if (c === '"') {
      const { end, body } = quoted(source, i + 1);
      out += /^\$[\w@{][^\s]*$/.test(body) ? "$WORD" : '""';
      i = end;
    } else out += c;
  }
  const parts = [out, ...inner.flatMap((text) => commands(text))];
  return parts.join("\n").split(/\n|;;?|&&|\|\||\||&|\(|\)|`/).map((part) => part.trim()).filter(Boolean);
}
/** Each command word an external program names, unless bare runs it. */
function unbare(source) {
  const functions = new Set([...source.matchAll(/^\s*(\w+)\(\) \{/gm)].map((match) => match[1]));
  const programs = new Set();
  for (const dir of ["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]) {
    try {
      for (const name of readdirSync(dir)) programs.add(name);
    } catch {}
  }
  const found = [];
  for (const command of commands(source)) {
    const words = command.split(/\s+/).filter((word) => !/^\w+=/.test(word) && !/^\d*[<>]/.test(word));
    while (words.length && (KEYWORDS.has(words[0]) || words[0] === "exec")) words.shift();
    const word = words[0];
    if (!word || word === "bare" || word === "node" || BUILTINS.has(word) || functions.has(word) || !programs.has(word)) continue;
    found.push(`${word}: ${command}`);
  }
  return [...new Set(found)];
}
test("the launcher and start.sh run no program by a path from a directory they moved to, and each program but node and sh through bare", () => {
  for (const file of SCRIPTS) {
    const source = readFileSync(file, "utf8");
    const code = commands(source);
    assert.deepEqual(code.filter((command) => /(^|\s)cd(\s|$)/.test(command)), [], `${file} changes its directory`);
    assert.deepEqual(code.filter((command) => /(^|[\s=])\.\.?\//.test(command)), [], `${file} runs a program by a relative path`);
    assert.deepEqual(unbare(source), [], `${file} runs a program without bare`);
  }
  // The lint finds each of those it is for.
  assert.deepEqual(unbare("x=1\nif [ -n \"$x\" ]; then sleep 1; fi\n"), ["sleep: then sleep 1"]);
  assert.deepEqual(unbare("v=$(id -u)\n"), ["id: id -u"]);
  assert.deepEqual(unbare("bare sleep 1\nv=$(bare id -u)\nnode -e x\n"), []);
  assert.deepEqual(unbare("say \"it's $(id -u), owner $(stat -c %u \"$data\")\"\n"), ["id: id -u", "stat: stat -c %u $WORD"], "inside a quoted line, past an apostrophe");
  assert.ok(commands("(cd /usr/bin && ./rm -f \"$dir/secrets\")\n").some((command) => /(^|\s)cd(\s|$)/.test(command)));
  assert.ok(commands("(cd /usr/bin && ./rm -f \"$dir/secrets\")\n").some((command) => /(^|[\s=])\.\.?\//.test(command)));
});

test("bare, as each script has it, starts its program with no descriptor from 3 to 9 open", { skip: process.platform !== "linux" && "/proc is Linux's" }, () => {
  for (const file of SCRIPTS) {
    const line = readFileSync(file, "utf8").split("\n").find((text) => text.startsWith("bare() {"));
    assert.ok(line, `${file} has bare`);
    const script = `${line}\nexec 3</dev/null 4</dev/null 5</dev/null 6</dev/null 7</dev/null 8</dev/null 9</dev/null\nbare /bin/sh -c 'for n in 3 4 5 6 7 8 9; do [ -e /proc/self/fd/$n ] && echo $n; done; :'\n`;
    const ran = spawnSync("/bin/sh", ["-c", script], { encoding: "utf8" });
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.stdout, "", `${file}'s bare left these open: ${ran.stdout}`);
  }
});

// A host with no /proc/self/fd (macOS), or whose sh makes a here-document a file, gets no pipe without a name. Where its
// sh is readable, the launcher hands the secrets over a FIFO there, its programs with neither end open: any process of
// its user reads the launcher's own environment there. Where its sh is not, it refuses. A copy of the launcher looks for
// its pipe where there is none.
test("with no /proc/self/fd, the launcher hands the secrets over a FIFO where its sh is readable, and refuses to start where it is not", { skip: (process.platform !== "linux" && "/proc is Linux's") || (process.getuid?.() === 0 && "root reads anywhere"), timeout: 60_000 }, async (t) => {
  const at = await scratch(t);
  const source = readFileSync(LAUNCHER, "utf8");
  assert.equal(source.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n").split("/proc/self/fd/3").length, 3, "the launcher looks for its pipe's other end in /proc/self/fd, twice");
  const setting = join(at.dir, "suid_dumpable");
  const sh = join(at.dir, "sh");
  await copyFile("/bin/sh", sh);
  await writeFile(setting, "2\n");
  const copy = join(at.pkg, "launcher", "agentrun-serve");
  await writeFile(copy, source.replaceAll("/proc/self/fd/3", join(at.dir, "no-proc", "3")).replace("\ndumpable_setting=/proc/sys/fs/suid_dumpable\nthis_sh=/bin/sh\n", `\ndumpable_setting=${setting}\nthis_sh=${sh}\n`), { mode: 0o755 });
  await chmod(sh, 0o755);
  const readable = await launch(at, ["--data", join(at.dir, "data"), "--port", "0"]);
  assert.equal(readable.code, 0, readable.said);
  assert.equal(sorted(readable.stubs[0].secrets), pairs(SECRETS), "a readable sh's server got every secret, over a FIFO");
  assert.ok(readable.programs.some((program) => program.name === "mkfifo"), "made by mkfifo");
  assert.deepEqual(exposed(readable), [], "whose programs held neither end");
  await rm(at.stub, { force: true });
  await chmod(sh, 0o311);
  const unreadable = await launch(at, ["--", process.execPath, join(at.pkg, "dist", "cli.js"), "--data", join(at.dir, "data"), "--port", "0"], { path: ROOTS });
  assert.equal(unreadable.said, "agentrun-serve: this sh made its here-document no pipe, or this host has no /proc/self/fd, so the secrets would go through a name another process of this user could open: the launcher refuses to start\n");
  assert.equal(unreadable.code, 1);
  assert.equal(unreadable.stubs.length, 0, "nothing started");
});
