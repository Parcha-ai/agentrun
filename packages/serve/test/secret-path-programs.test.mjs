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
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, statSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { freePort } from "./fixtures/ports.mjs";

const LAUNCHER = fileURLToPath(new URL("../launcher/agentrun-serve", import.meta.url));
const DOCKER = fileURLToPath(new URL("../docker/", import.meta.url));
/** The programs a secret may pass through: the image makes each root's and 0711. */
const UNREAD = new Set(["node", "sh", "dash", "tini"]);
const CANARY = "not-a-secret-canary";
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
appendFileSync(process.env.STUB_LOG, JSON.stringify({ role, args, pipe, secrets, argv: process.argv }) + "\n");
if (process.env.STUB_STAY && role === "server") {
  const port = Number(args[args.indexOf("--port") + 1]);
  const server = createServer((req, res) => res.writeHead(req.url === "/v2/health" ? 200 : 404).end()).listen(port, "127.0.0.1");
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
} else if (process.env.STUB_STAY) {
  const keep = setInterval(() => {}, 1000);
  process.on("SIGTERM", () => (clearInterval(keep), process.exit(0)));
}
`;

/** A stand-in for `real`: writes NAME, the pipes and FIFOs it holds (fd=target), whether its environment holds a
 *  canary, and its arguments, one line to `log`, then runs `real` as it was asked to. */
const shim = (name, real, log) => `#!/bin/sh
held=
for f in /proc/$$/fd/*; do
  [ -p "$f" ] || continue
  held="$held \${f##*/}=$(/usr/bin/readlink "$f" 2>/dev/null)"
done
case "$(export -p)" in *${CANARY}*) environ=canary ;; *) environ=clean ;; esac
printf '%s\\t%s\\t%s\\t%s\\n' '${name}' "$held" "$environ" "$*" >>'${log}'
exec '${real}' "$@"
`;

/** A directory of stand-ins for every program on this PATH but node, sh, dash and tini. */
async function shims(dir, log) {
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
      await writeFile(join(dir, name), shim(name, real, log), { mode: 0o755 });
    }
  }
}

/** The package's layout (launcher/, docker/, dist/cli.js) in a scratch directory, the stand-ins, and their logs. */
async function scratch(t) {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "secret-path-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkg = join(dir, "pkg");
  for (const sub of ["launcher", "docker", "dist"]) await mkdir(join(pkg, sub), { recursive: true });
  await copyFile(LAUNCHER, join(pkg, "launcher", "agentrun-serve"));
  await chmod(join(pkg, "launcher", "agentrun-serve"), 0o755);
  for (const name of readdirSync(DOCKER).filter((name) => name === "start.sh" || name.startsWith("secrets-"))) await copyFile(join(DOCKER, name), join(pkg, "docker", name));
  await writeFile(join(pkg, "dist", "cli.js"), STUB);
  await writeFile(join(pkg, "package.json"), '{ "type": "module" }\n');
  const programs = join(dir, "programs.log");
  await shims(join(dir, "bin"), programs);
  await mkdir(join(dir, "tmp"));
  return { dir, pkg, programs, stub: join(dir, "stub.log"), path: [join(dir, "bin"), dirname(process.execPath)].join(delimiter) };
}

/** Runs the launcher with `args` and every secret set; with `stay`, until both the server and the runner have read
 *  theirs, then SIGTERM. Answers what the stand-ins wrote down. */
async function launch(at, args, { stay = false } = {}) {
  const out = openSync(join(at.dir, "out.log"), "w");
  const err = openSync(join(at.dir, "err.log"), "w");
  const env = { PATH: at.path, HOME: at.dir, TMPDIR: join(at.dir, "tmp"), STUB_LOG: at.stub, ...SECRETS, ...(stay ? { STUB_STAY: "1" } : {}) };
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

const stubs = (at) => (existsSync(at.stub) ? readFileSync(at.stub, "utf8") : "").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const programs = (at) =>
  (existsSync(at.programs) ? readFileSync(at.programs, "utf8") : "").split("\n").filter(Boolean).map((line) => {
    const [name, held, environ, args] = line.split("\t");
    const fds = held.trim() ? held.trim().split(" ").map((pair) => ({ fd: Number(pair.slice(0, pair.indexOf("="))), target: pair.slice(pair.indexOf("=") + 1) })) : [];
    return { name, fds, environ, args };
  });

/** Every way a readable program was started on the secrets' way: a pipe or FIFO on its stdin or on a descriptor above
 *  stderr, or on its stdout or stderr when that is the pipe a server or a runner read its secrets from; a canary in its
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

const pairs = (secrets) => Object.entries(secrets).map(([name, value]) => `${name}=${value}\0`).sort().join("");
const sorted = (bytes) => bytes.split("\0").filter(Boolean).map((pair) => `${pair}\0`).sort().join("");

test("the launcher starts the server with its secrets on a pipe that no readable program held, and no secret on any program's command line or in its environment", { skip: process.platform !== "linux" && "/proc is Linux's", timeout: 60_000 }, async (t) => {
  const at = await scratch(t);
  const run = await launch(at, ["--data", join(at.dir, "data"), "--port", "0"]);
  assert.equal(run.code, 0, run.said);
  assert.equal(run.stubs.length, 1, run.said);
  assert.equal(sorted(run.stubs[0].secrets), pairs(SECRETS), "the server got every secret");
  assert.ok(!run.stubs[0].argv.join(" ").includes(CANARY), "and none on its command line");
  assert.ok(run.programs.some((program) => program.name === "mktemp"), "the stand-ins ran in the launcher's place: its FIFO's directory was made by one");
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
  assert.ok(run.programs.some((program) => program.name === "mktemp" && program.args.includes("agentrun-start")), "the stand-ins ran in start.sh's place");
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
  await writeFile(sh, "");
  const copy = join(at.pkg, "launcher", "agentrun-serve");
  await writeFile(copy, source.replace("\ndumpable_setting=/proc/sys/fs/suid_dumpable\nthis_sh=/bin/sh\n", `\ndumpable_setting=${setting}\nthis_sh=${sh}\n`), { mode: 0o755 });
  const refusal = (value) => `agentrun-serve: fs.suid_dumpable is ${value}, not 0 or 2, so another process of this user could read the server's environment, descriptors and memory, secrets and all: the launcher refuses to start (set it to 2 on the host: sysctl -w fs.suid_dumpable=2)\n`;
  for (const [readable, value, starts] of [[false, "0", true], [false, "2", true], [false, "1", false], [false, "3", false], [false, null, false], [true, "1", true], [true, null, true]]) {
    await chmod(sh, readable ? 0o755 : 0o311);
    await rm(setting, { force: true });
    if (value !== null) await writeFile(setting, `${value}\n`);
    await rm(at.stub, { force: true });
    await rm(at.programs, { force: true });
    const run = await launch(at, ["--data", join(at.dir, "data"), "--port", "0"]);
    const how = `sh ${readable ? "readable" : "unreadable"}, suid_dumpable ${value ?? "unreadable"}`;
    if (starts) {
      assert.equal(run.code, 0, `${how}: ${run.said}`);
      assert.equal(run.stubs.length, 1, `${how}: the server started`);
    } else {
      assert.equal(run.code, 1, how);
      assert.equal(run.said, refusal(value ?? "unreadable"), how);
      assert.equal(run.stubs.length, 0, `${how}: nothing started`);
      assert.ok(!run.programs.some((program) => program.name === "mktemp"), `${how}: before the launcher ran any program`);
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
