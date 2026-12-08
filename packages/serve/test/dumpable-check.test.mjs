// The image starts node, sh (dash), tini and perl (a run's subreaper shim) non-dumpable: each is root's and 0711, so its
// user may execute it and not read it, and the kernel refuses another process of that uid its environment, descriptors,
// maps and memory. The Dockerfile sets that as its last change to the four files, then runs docker/dumpable-check.mjs as node, and the build
// fails unless each one refuses it. Here the check is run against a program its user can read (this Node), which it must
// refuse, and the Dockerfile is read for the change and the check's place.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const CHECK = fileURLToPath(new URL("../docker/dumpable-check.mjs", import.meta.url));
const DOCKERFILE = new URL("../docker/Dockerfile", import.meta.url);
const PROGRAMS = ["/usr/local/bin/node", "/usr/bin/dash", "/usr/bin/tini", "/usr/bin/perl"];

test("the dumpable check fails a program its user can read, naming each entry another process of its uid reads, and reads its control", { skip: process.platform !== "linux" && "/proc is Linux's", timeout: 60_000 }, () => {
  const run = spawnSync(process.execPath, [CHECK, process.execPath], { encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
  assert.equal(run.status, 1, `${run.stdout}${run.stderr}`);
  const lines = run.stderr.trim().split("\n");
  assert.ok(lines.includes(`dumpable check: FAIL ${process.execPath} is readable by uid ${process.getuid()}, so a process of that uid starts it dumpable`), run.stderr);
  for (const entry of ["environ", "task/<tid>/environ", "fd", "fd/1", "fdinfo", "maps", "cwd", "root", "exe", "io"]) {
    assert.ok(lines.includes(`dumpable check: FAIL ${process.execPath}'s process gives its ${entry} to another process of its uid (read)`), `${entry}: ${run.stderr}`);
  }
  assert.ok(!run.stderr.includes("the control"), `the control, a readable program, is read: ${run.stderr}`);
});

// What a non-dumpable process refuses its uid (probed on a process that called prctl(PR_SET_DUMPABLE, 0): each answers
// EACCES to its own uid, as under a 0711 binary). The check must name each one, and its /proc/<pid>/task/<tid> twin;
// map_files has none (the kernel makes no task/<tid>/map_files).
const NEW_CLASSES = ["auxv", "syscall", "smaps", "smaps_rollup", "map_files", "pagemap", "ns/cgroup", "ns/ipc", "ns/mnt", "ns/net", "ns/pid", "ns/time", "ns/user", "ns/uts", "numa_maps", "personality"];
const OLD_CLASSES = ["environ", "fd", "fd/1", "fdinfo", "maps", "mem", "cwd", "root", "exe", "io"];
const wanted = (classes) => classes.flatMap((name) => (name === "map_files" ? [name] : [name, `task/<tid>/${name}`]));
const failLine = (program, entry) => `dumpable check: FAIL ${program}'s process gives its ${entry} to another process of its uid (read)`;
/** The entries the check did not name for the readable program. */
const unnamed = (source, entries) => {
  const lines = new Set(source.trim().split("\n"));
  return entries.filter((entry) => !lines.has(failLine(process.execPath, entry)));
};
const runCheck = (check) => spawnSync(process.execPath, [check, process.execPath], { encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });

test("the dumpable check names every gated entry of a readable program, auxv, syscall, smaps, smaps_rollup, map_files, pagemap, ns/*, numa_maps and personality included, each with its task/<tid> twin", { skip: process.platform !== "linux" && "/proc is Linux's", timeout: 60_000 }, () => {
  const run = runCheck(CHECK);
  assert.equal(run.status, 1, `${run.stdout}${run.stderr}`);
  assert.deepEqual(unnamed(run.stderr, wanted([...OLD_CLASSES, ...NEW_CLASSES])), []);
  assert.ok(!run.stderr.includes("the control"), `the control, a readable program, is read: ${run.stderr}`);
});

// A mutant drops one class from the check: its /proc/<pid> entry, or only its task/<tid> twin. The check above must then
// miss it, so that dropping a class is a failing test and not a quiet gap in the image's check.
for (const [how, change] of [
  ["its /proc/<pid> entry", (name, line) => ""],
  ["its task/<tid> twin", (name, line) => line.replace(/\]\),?$|\],$/, ", { twin: false }],")],
]) {
  test(`dropping a class from the dumpable check, ${how}, is caught`, { skip: process.platform !== "linux" && "/proc is Linux's", timeout: 120_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "dumpable-mutant-"));
    try {
      const source = await readFile(CHECK, "utf8");
      for (const name of NEW_CLASSES) {
        const twinless = how.startsWith("its task") && name === "map_files";
        const line = source.split("\n").find((candidate) => candidate.startsWith(`  ["${name}", `));
        assert.ok(line, `${name} is one line of the check's list`);
        const mutated = source.replace(line, change(name, line));
        assert.notEqual(mutated, source, `${name}: the mutant changes the check`);
        const path = join(dir, "check.mjs");
        await writeFile(path, mutated);
        const run = runCheck(path);
        const entry = how.startsWith("its task") ? `task/<tid>/${name}` : name;
        if (twinless) continue; // map_files has no twin to drop
        assert.deepEqual(unnamed(run.stderr, [entry]), [entry], `${how} of ${name} dropped: the check still names it\n${run.stderr.slice(0, 400)}`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("the image makes node, sh, tini and perl root's and 0711 after its last change to them, and its build runs the dumpable check on those four as node, the exec-only probe on node and perl, and the exec window's on the image's chain and on a run's start", async () => {
  const dockerfile = await readFile(DOCKERFILE, "utf8");
  const final = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
  const at = final.indexOf("RUN chown root:root /usr/local/bin/node /usr/bin/dash /usr/bin/tini /usr/bin/perl");
  assert.ok(at > 0, "the final stage gives node, dash, tini and perl to root");
  // The whole RUN: its lines up to the first that does not continue.
  const lines = final.slice(at).split("\n");
  const run = lines.slice(0, lines.findIndex((line) => !line.endsWith("\\")) + 1).join("\n");
  assert.match(run, /&& chmod 0711 \/usr\/local\/bin\/node \/usr\/bin\/dash \/usr\/bin\/tini \/usr\/bin\/perl \\/, "and makes each 0711");
  assert.match(run, /&& \[ "\$\(readlink -f \/bin\/sh\)" = \/usr\/bin\/dash \]/, "sh is dash");
  assert.match(run, /&& \[ "\$\(readlink -f \/usr\/bin\/perl\)" = \/usr\/bin\/perl \]/, "perl is the file itself, no link");
  assert.match(run, /&& setpriv --reuid=node --regid=node --init-groups node \/opt\/agentrun\/packages\/serve\/docker\/exec-only-probe\.mjs \/usr\/bin\/perl -e 'sleep 15' \\\n/, "the exec-only probe on perl, as node");
  assert.match(run, /&& setpriv --reuid=node --regid=node --init-groups node \/opt\/agentrun\/packages\/serve\/docker\/dumpable-check\.mjs \\\n/, "the check runs as node, on its own list");
  assert.match(run, /\n && setpriv --reuid=node --regid=node --init-groups node \/opt\/agentrun\/packages\/serve\/docker\/exec-window-check\.mjs \\\n/, "then the exec window's, as node, on the image's own chain");
  assert.match(run, /\n && setpriv --reuid=node --regid=node --init-groups node \/opt\/agentrun\/packages\/serve\/docker\/exec-window-check\.mjs --run$/, "and last on a run's start under the subreaper shim");
  const { SUBREAPER_PERL } = await import("../dist/runner/subreaper.js");
  assert.equal(SUBREAPER_PERL, "/usr/bin/perl", "the perl made 0711 is the one the shim runs");
  // Nothing after it writes one of the three: no COPY into /usr/local or /usr/bin, no apt-get, no other chmod or chown.
  const after = final.slice(at + run.length);
  for (const line of after.split("\n").filter((l) => /^(COPY|ADD|RUN)\b/.test(l))) {
    assert.doesNotMatch(line, /\/usr\/local\/?( |$)|\/usr\/local\/bin|\/usr\/bin|apt-get|chmod|chown/, `a later line may change the three: ${line}`);
  }
  // The check's own list is the three the Dockerfile changes.
  const source = await readFile(CHECK, "utf8");
  assert.ok(source.includes(`: ${JSON.stringify(PROGRAMS).replaceAll(",", ", ")};`), "dumpable-check.mjs checks node, dash, tini and perl by default");
});

const WINDOW = fileURLToPath(new URL("../docker/exec-window-check.mjs", import.meta.url));

// The exec window's check reads every process of a chain the launcher's way, as it forks and execs, for a canary: run
// here on chains of programs this user can read, which it must catch.
test("the exec window's check reads a canary from a readable chain's environment, and from a pipe a readable program holds while the canary goes through it", { skip: process.platform !== "linux" && "/proc is Linux's", timeout: 60_000 }, () => {
  const sh = spawnSync(process.execPath, [WINDOW, "1", "--", "/bin/sh", "-c", "sleep 1"], { encoding: "utf8" });
  assert.equal(sh.status, 1, `${sh.stdout}${sh.stderr}`);
  assert.match(sh.stderr, /^exec window check: FAIL try 1: a canary read from sh: its environment$/m);
  assert.match(sh.stdout, /^exec window check: FAIL as uid \d+: a canary read in 1 of 1 runs of \/bin\/sh -c sleep 1$/m);
  // env -i: no canary in any environment past env's own. The canary waits half a second in a pipe that the shell's
  // readable programs hold: the first sleep as its stdout, the second sleep, then cat, as their stdin.
  const piped = spawnSync(process.execPath, [WINDOW, "1", "--", "/usr/bin/env", "-i", "/bin/sh", "-c", "sleep 0.2; { printf not-a-secret-canary-x; sleep 0.5; } | { sleep 0.5; cat >/dev/null; }"], { encoding: "utf8" });
  assert.equal(piped.status, 1, `${piped.stdout}${piped.stderr}`);
  assert.match(piped.stderr, /a canary read from (sh|sleep|cat): fd \d, a pipe it holds/);
  // A FIFO by its name: the chain writes the canary into one it made in its TMPDIR, once a reader has opened it. No
  // $(mktemp -d): the check reads the pipe of a command substitution too, and could take the directory's name from it.
  const named = spawnSync(process.execPath, [WINDOW, "1", "--", "/bin/sh", "-c", 'd="${TMPDIR:?}/tmp.fifo"; mkdir "$d"; mkfifo "$d/f"; printf not-a-secret-canary-x >"$d/f"'], { encoding: "utf8" });
  assert.equal(named.status, 1, `${named.stdout}${named.stderr}`);
  assert.match(named.stderr, /^exec window check: FAIL try 1: a canary read from tmp\.\w+\/f in its TMPDIR: a FIFO opened by its name$/m);
});

// A run's start where runs share the runner's uid (exec-window-check.mjs --run): the subreaper shim (perl), then node,
// the run's keys on fd 3. With a readable perl, the check reads them from the shim before its exec. With exec-only copies
// of perl and node (0111, as the image's 0711 are to its user), it reads nothing, and it saw the shim, held, in each try.
test("the exec window's check of a run's start reads the run's keys from a readable subreaper shim, and none from an exec-only one", { skip: (process.platform !== "linux" && "/proc is Linux's") || (process.getuid?.() === 0 && "root reads anywhere") || (!existsSync("/usr/bin/perl") && "no perl"), timeout: 180_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "exec-window-run-"));
  try {
    const node = join(dir, "node");
    const perl = join(dir, "perl");
    await copyFile(process.execPath, node);
    await copyFile("/usr/bin/perl", perl);
    await chmod(node, 0o111);
    await chmod(perl, 0o111);
    const readable = spawnSync(process.execPath, [WINDOW, "--run", "--perl=/usr/bin/perl", `--node=${node}`, "5"], { encoding: "utf8" });
    assert.equal(readable.status, 1, `${readable.stdout}${readable.stderr}`);
    assert.match(readable.stderr, /^exec window check: FAIL try \d+: a canary read from perl: fd 3, a pipe it holds$/m);
    assert.match(readable.stdout, /^exec window check: FAIL as uid \d+: a canary read in 5 of 5 runs of a run's process \(.+; the shim seen in 5\)$/m, "each try, the shim held");
    const exec = spawnSync(process.execPath, [WINDOW, "--run", `--perl=${perl}`, `--node=${node}`, "10"], { encoding: "utf8" });
    assert.equal(exec.status, 0, `${exec.stdout}${exec.stderr}`);
    assert.match(exec.stdout, /^exec window check: PASS as uid \d+: a canary read in 0 of 10 runs of a run's process \(.+; the shim seen in 10\)$/m);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
