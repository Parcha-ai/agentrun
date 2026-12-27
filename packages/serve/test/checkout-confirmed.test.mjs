// What the server puts in a run's folder on a disk counts as whole only once the command that wrote it has answered: a
// repository's checkout (runner/pr-checkout.ts repoCheckout, its completion marker) and an agent's own clone
// (runner/agent-repo.ts cloneAgentRepo, its .git). Each row cuts one of them at a point and starts again on the same
// folder. The folder is this machine's, behind a Workspace not known as a local one, as a disk's is (Mode 2); a folder of
// bare repositories stands in for GitHub.
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { git, pullRepo } from "./fixtures/git-http.mjs";

const { repoCheckout, CHECKOUT_DIR } = await import("../dist/runner/pr-checkout.js");
const { cloneAgentRepo } = await import("../dist/runner/agent-repo.js");
const { localWorkspace } = await import("../dist/workspace/local.js");
const { WorkspaceError } = await import("../dist/workspace/workspace.js");

const MARKER = `${CHECKOUT_DIR}/.git/agentrun-complete`;
const CALLS = ["read", "write", "append", "stat", "list", "mkdir", "grep", "remove", "exec", "mountSpec", "attach"];

async function setup(t) {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "confirmed-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const gh = join(dir, "gh");
  const { base, bare } = pullRepo(gh, "acme/widgets");
  git(bare, "config", "uploadpack.allowFilter", "true");
  git(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
  const folder = join(dir, "run");
  await mkdir(folder);
  const web = `file://${gh}`;
  return {
    dir, folder, base,
    checkout: (more = {}) => repoCheckout({ workspace: disk(folder), repo: "acme/widgets", input: { content: "x" }, web, ...more }),
    clone: (more = {}) => cloneAgentRepo({ workspace: disk(folder), repo: "acme/widgets", web, ...more }),
  };
}

/** The Workspace of the disk's folder, `over` replacing its calls (each given the real ones). */
function disk(folder, over = {}) {
  const local = localWorkspace(folder);
  const real = Object.fromEntries(CALLS.map((name) => [name, (...args) => local[name](...args)]));
  return { ...real, ...Object.fromEntries(Object.entries(over).map(([name, make]) => [name, make(real)])) };
}

/** The server gone the moment its first command has ended: no answer, and no call of its after it reaches the disk. */
function killedAfterCommand(folder) {
  let gone = false;
  const dead = async () => { throw new WorkspaceError("UNAVAILABLE", "the server is gone"); };
  const over = Object.fromEntries(CALLS.map((name) => [name, (real) => (...args) => (gone ? dead() : real[name](...args))]));
  over.exec = (real) => async (...args) => {
    if (gone) return dead();
    const ran = await real.exec(...args);
    assert.equal(ran.code, 0, "the command itself ended well");
    gone = true;
    return dead();
  };
  return disk(folder, over);
}

/** Every command runs to its end, and the first one's sync then fails: the call throws. `seen` counts the commands. */
function syncFails(folder, seen) {
  return disk(folder, {
    exec: (real) => async (argv, options) => {
      const ran = await real.exec(argv, options);
      seen.push(ran.code);
      if (seen.length === 1) throw new WorkspaceError("UNAVAILABLE", "the command ran, but the folder could not be made durable");
      return ran;
    },
  });
}

const asides = async (folder) => (await readdir(folder)).filter((name) => name.startsWith(`${CHECKOUT_DIR}.kept-`));
const rests = async (folder) => (await readdir(folder)).filter((name) => name.startsWith(".git.agentrun-")).sort();
const KEPT = /as an earlier claim of this run checked it out/;
const UNCONFIRMED = /could not be confirmed as saved/;
const PRESENT = /It holds a git repository \(\.git\)/;

test("checkout: a server gone between the files and the marker leaves no marker, and the next start makes the checkout anew", { timeout: 60_000 }, async (t) => {
  const { folder, base, checkout } = await setup(t);
  await checkout({ workspace: killedAfterCommand(folder) });
  assert.equal(existsSync(join(folder, CHECKOUT_DIR, "main.txt")), true, "the files are there");
  assert.equal(existsSync(join(folder, MARKER)), false, "and nothing the next start believes says they are whole");
  writeFileSync(join(folder, CHECKOUT_DIR, "main.txt"), "other\n");
  const next = await checkout();
  assert.doesNotMatch(next.note, KEPT);
  assert.equal((await asides(folder)).length, 1);
  assert.equal(readFileSync(join(folder, CHECKOUT_DIR, "main.txt"), "utf8"), "base 1\n");
  assert.equal(git(join(folder, CHECKOUT_DIR), "rev-parse", "HEAD"), base);
  assert.equal(existsSync(join(folder, MARKER)), true);
});

test("checkout: a command whose sync fails is not confirmed: no marker, nothing removed (by the claim's end either), no second try, and the run is told what to do; the next start finds the run's own work whole in the folder it names", { timeout: 60_000 }, async (t) => {
  const { folder, checkout } = await setup(t);
  for (const push of [true, false]) {
    const seen = [];
    let held;
    const made = await checkout({ workspace: syncFails(folder, seen), push, branch: "agentrun/r1", held: (part) => { held = part; } });
    await held.end();
    await made.end();
    assert.deepEqual(seen, [0], "one command: no second try and no removal");
    assert.match(made.note, UNCONFIRMED);
    assert.match(made.note, push ? /push what must last/ : /keep a copy of what must last outside repo\//);
    assert.match(made.note, /may move it aside whole/);
    assert.equal(existsSync(join(folder, MARKER)), false);
    assert.equal(readFileSync(join(folder, CHECKOUT_DIR, "main.txt"), "utf8"), "base 1\n", "left as it is");
    if (push) await rm(join(folder, CHECKOUT_DIR), { recursive: true });
  }
  const repo = join(folder, CHECKOUT_DIR);
  writeFileSync(join(repo, "mine.txt"), "mine\n");
  git(repo, "add", "mine.txt");
  git(repo, "-c", "user.name=agent", "-c", "user.email=agent@example.com", "commit", "-q", "-m", "local work");
  const commit = git(repo, "rev-parse", "HEAD");
  const next = await checkout();
  const [aside] = await asides(folder);
  assert.ok(next.note.includes(`is in ${aside}/, as it was left`), next.note);
  assert.equal(readFileSync(join(folder, aside, "mine.txt"), "utf8"), "mine\n");
  assert.equal(git(join(folder, aside), "rev-parse", "HEAD"), commit);
  assert.equal(existsSync(join(repo, "mine.txt")), false, "the new checkout is its own");
});

test("checkout: a command that answers with its time run out before the tree was whole is removed, as one that was never laid", { timeout: 60_000 }, async (t) => {
  const { folder, checkout } = await setup(t);
  let calls = 0;
  const made = await checkout({
    workspace: disk(folder, {
      exec: (real) => async (...args) => {
        const ran = await real.exec(...args);
        if (++calls > 1) return ran;
        await rm(join(folder, CHECKOUT_DIR, ".git", "agentrun-laid"));
        return { ...ran, stdout: Buffer.alloc(0), code: null, signal: "SIGKILL", timedOut: true };
      },
    }),
  });
  assert.match(made.note, /could not be checked out \(the fetch took more than/);
  assert.deepEqual(await readdir(folder), [], "nothing is left");
});

test("checkout: the marker's own write failing, or losing its answer, is not confirmed and removes nothing; the next start believes what it finds", { timeout: 60_000 }, async (t) => {
  for (const landed of [false, true]) {
    const { folder, checkout } = await setup(t);
    let held;
    const workspace = disk(folder, {
      write: (real) => async (path, ...rest) => {
        if (path !== MARKER) return real.write(path, ...rest);
        if (landed) await real.write(path, ...rest);
        throw new WorkspaceError("UNAVAILABLE", "no answer");
      },
    });
    const made = await checkout({ workspace, held: (part) => { held = part; } });
    await held.end();
    assert.match(made.note, UNCONFIRMED);
    assert.equal(existsSync(join(folder, CHECKOUT_DIR, "main.txt")), true);
    const next = await checkout();
    if (landed) assert.match(next.note, KEPT);
    else assert.doesNotMatch(next.note, KEPT);
    assert.equal((await asides(folder)).length, landed ? 0 : 1);
  }
});

test("checkout: all well, the marker comes after the command, and the next start keeps the checkout and runs nothing; one marked by the command itself, as before, is kept too", { timeout: 60_000 }, async (t) => {
  const { folder, checkout } = await setup(t);
  const marked = [];
  await checkout({ workspace: disk(folder, { exec: (real) => async (...args) => { const ran = await real.exec(...args); marked.push(existsSync(join(folder, MARKER))); return ran; } }) });
  assert.deepEqual(marked, [false], "not by the command");
  assert.equal(readFileSync(join(folder, MARKER), "utf8"), readFileSync(join(folder, CHECKOUT_DIR, ".git", "agentrun-claim"), "utf8"), "it names the claim that made it");
  const quiet = disk(folder, { exec: () => async () => assert.fail("nothing is fetched") });
  assert.match((await checkout({ workspace: quiet })).note, KEPT);
  writeFileSync(join(folder, MARKER), "11111111-1111-4111-8111-111111111111\n");
  assert.match((await checkout({ workspace: quiet })).note, KEPT);
});

test("clone: a server gone before the command answers leaves no .git, and the next start clones anew; a file there with other contents is told as such", { timeout: 60_000 }, async (t) => {
  for (const changed of [false, true]) {
    const { folder, base, clone } = await setup(t);
    await clone({ workspace: killedAfterCommand(folder) }).catch(() => {});
    assert.equal(existsSync(join(folder, "main.txt")), true, "the files are there");
    assert.equal(existsSync(join(folder, ".git")), false, "and no .git");
    assert.equal((await rests(folder)).length, 1);
    if (changed) writeFileSync(join(folder, "main.txt"), "other\n");
    const next = await clone();
    assert.equal(next.cloned, !changed, next.note);
    if (changed) {
      assert.match(next.note, /already holds main\.txt/);
      assert.equal(existsSync(join(folder, ".git")), false);
    } else {
      assert.equal(git(folder, "rev-parse", "HEAD"), base);
      assert.deepEqual(await rests(folder), [], "what the cut one left is gone");
    }
  }
});

test("clone: a command whose sync fails leaves no .git and is told; the next start clones; what a cut clone left goes only once .git stands, and a name not a clone's own stays", { timeout: 60_000 }, async (t) => {
  const { folder, base, clone } = await setup(t);
  const old = ".git.agentrun-11111111-1111-4111-8111-111111111111";
  const foreign = [".git.agentrun-mine", ".git.agentrun-11111111-1111-4111-8111-111111111111.bak"];
  for (const name of [old, ...foreign]) mkdirSync(join(folder, name));
  const seen = [];
  const made = await clone({ workspace: syncFails(folder, seen) });
  assert.equal(made.cloned, false);
  assert.match(made.note, /could not be cloned into it \(the clone could not run: .*could not be made durable/);
  assert.deepEqual(seen, [0], "no second command");
  assert.equal(existsSync(join(folder, ".git")), false);
  assert.ok((await rests(folder)).includes(old), "nothing is cleared before a .git stands");
  const next = await clone();
  assert.equal(next.cloned, true, next.note);
  assert.equal(git(folder, "rev-parse", "HEAD"), base);
  assert.deepEqual(await rests(folder), [...foreign].sort());
  const quiet = disk(folder, { exec: () => async () => assert.fail("nothing is cloned") });
  assert.match((await clone({ workspace: quiet })).note, PRESENT, "kept, not cloned again");
});

test("clone: two starts in step make one .git with nothing of the other's inside it, and each is told the truth", { timeout: 60_000 }, async (t) => {
  const { folder, base, clone } = await setup(t);
  // Both clones' commands answer before either's .git takes its name.
  let waiting = 0;
  let open;
  const both = new Promise((resolve) => { open = resolve; });
  const inStep = () => {
    let first = true;
    return disk(folder, {
      exec: (real) => async (...args) => {
        const ran = await real.exec(...args);
        if (!first) return ran;
        first = false;
        if (++waiting === 2) open();
        await both;
        return ran;
      },
    });
  };
  const made = await Promise.all([clone({ workspace: inStep() }), clone({ workspace: inStep() })]);
  assert.deepEqual(made.map((one) => one.cloned).sort(), [false, true], made.map((one) => one.note).join("\n"));
  assert.match(made.find((one) => !one.cloned).note, PRESENT);
  assert.equal(git(folder, "rev-parse", "HEAD"), base);
  assert.equal(git(folder, "status", "--porcelain", "--untracked-files=no"), "");
  assert.deepEqual(await rests(folder), []);
  assert.deepEqual((await readdir(join(folder, ".git"))).filter((name) => name.startsWith(".git")), []);
});

test("clone: a .git that comes between the look and the rename is never moved into, and is told as there", { timeout: 60_000 }, async (t) => {
  const { dir, folder, clone } = await setup(t);
  // An mv in front of the machine's that lets another's .git come first, once.
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "mv"), `#!/bin/sh\nfor last; do :; done\nif [ "$last" = .git ] && [ ! -e .git ]; then mkdir .git && printf 'theirs\\n' > .git/HEAD; fi\nPATH=/usr/bin:/bin exec mv "$@"\n`);
  chmodSync(join(bin, "mv"), 0o755);
  const made = await clone({ workspace: disk(folder, { exec: (real) => (argv, options) => real.exec(argv, { ...options, env: { ...options.env, PATH: `${bin}:${options.env.PATH}` } }) }) });
  assert.equal(made.cloned, false, made.note);
  assert.match(made.note, PRESENT);
  assert.deepEqual(await readdir(join(folder, ".git")), ["HEAD"], "theirs, as it was");
  assert.deepEqual(await rests(folder), []);
});

test("clone: a step that fails because another start's .git came and cleared its copy is told as there, not as a failure; so is a rename whose answer is lost", { timeout: 60_000 }, async (t) => {
  const failing = [
    ["a failed copy", (real, clone) => async () => { await clone(); return { stdout: Buffer.alloc(0), stderr: "cp: cannot create", code: 10, signal: null, timedOut: false, truncated: false }; }],
    ["a file the other laid", (real, clone) => async () => { await clone(); return { stdout: Buffer.from("conflict main.txt\n"), stderr: "", code: 14, signal: null, timedOut: false, truncated: false }; }],
    ["out of time", (real, clone) => async () => { await clone(); return { stdout: Buffer.alloc(0), stderr: "", code: null, signal: "SIGKILL", timedOut: true, truncated: false }; }],
    ["a lost answer", (real) => { let calls = 0; return async (...args) => { const ran = await real.exec(...args); if (++calls === 2) throw new WorkspaceError("UNAVAILABLE", "no answer"); return ran; }; }],
  ];
  for (const [what, exec] of failing) {
    const { folder, base, clone } = await setup(t);
    const made = await clone({ workspace: disk(folder, { exec: (real) => exec(real, clone) }) });
    assert.equal(made.cloned, false, what);
    assert.match(made.note, PRESENT, what);
    assert.equal(git(folder, "rev-parse", "HEAD"), base, what);
  }
});

// Two starts on one folder, cut or held at every step of the copy. The commands that lay the clone's files (cp, mkdir,
// ln) go through one in front of the machine's, which counts them and does `then` (a shell line) at the `nth`.
const LAYS = ["cp", "mkdir", "ln"];
const AGENTS = "the agent's own text\n";

/** The repository with a folder in a folder, a link and an executable besides, and what a whole clone of it holds. */
async function wide(t) {
  const made = await setup(t);
  const { dir } = made;
  const work = join(dir, "work");
  git(dir, "clone", "-q", join(dir, "gh", "acme", "widgets.git"), work);
  mkdirSync(join(work, "docs", "deep"), { recursive: true });
  writeFileSync(join(work, "docs", "a.md"), "a\n");
  writeFileSync(join(work, "docs", "deep", "b.md"), "b\n");
  writeFileSync(join(work, "run.sh"), "#!/bin/sh\n");
  chmodSync(join(work, "run.sh"), 0o755);
  symlinkSync("main.txt", join(work, "docs", "link"));
  for (const name of ["one", "two", "three", "four"]) writeFileSync(join(work, `${name}.txt`), `${name}\n`);
  git(work, "add", "-A");
  git(work, "-c", "user.name=a", "-c", "user.email=a@example.com", "commit", "-q", "-m", "wide");
  git(work, "push", "-q", "origin", "HEAD");
  return { ...made, head: git(work, "rev-parse", "HEAD") };
}

/** A Workspace on `folder` whose clone runs `then` at its `nth` laying command; `reached` says whether there was one. */
function at(dir, folder, nth, then) {
  const bin = mkdtempSync(join(dir, "bin-"));
  const hit = join(bin, "hit");
  for (const name of LAYS) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho x >> '${bin}/count'\nif [ "$(wc -l < '${bin}/count')" -eq ${nth} ]; then : > '${hit}'; ${then}; fi\nPATH=/usr/bin:/bin exec ${name} "$@"\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const workspace = disk(folder, { exec: (real) => (argv, options) => real.exec(argv, { ...options, env: { ...options.env, PATH: `${bin}:${options.env.PATH}` } }) });
  return { workspace, bin, reached: () => existsSync(hit) };
}

/** Every path under `folder` but .git, with its kind, mode and bytes (a link's target). */
function tree(folder, rel = "") {
  return readdirSync(join(folder, rel)).sort().filter((name) => name !== ".git").flatMap((name) => {
    const path = join(rel, name);
    const stat = lstatSync(join(folder, path));
    if (stat.isDirectory()) return [`${path}/`, ...tree(folder, path)];
    return [`${path} ${stat.isSymbolicLink() ? `-> ${readlinkSync(join(folder, path))}` : `${(stat.mode & 0o777).toString(8)} ${stat.nlink} ${readFileSync(join(folder, path), "utf8")}`}`];
  });
}

const whole = async (folder, head) => {
  assert.equal(git(folder, "rev-parse", "HEAD"), head);
  assert.equal(git(folder, "status", "--porcelain"), "", "every file as the branch has it, and none besides");
  assert.deepEqual(await rests(folder), []);
};

const until = async (look) => { while (!look()) await new Promise((resolve) => setTimeout(resolve, 10)); };

test("clone: a start held at any step of its copy while another ends and its agent writes changes nothing the agent has, and is told of the .git there", { timeout: 120_000 }, async (t) => {
  const { dir, clone, head } = await wide(t);
  let steps = 0;
  for (let nth = 1; ; nth++) {
    const folder = join(dir, `held-${nth}`);
    mkdirSync(folder);
    const go = join(dir, `go-${nth}`);
    const held = at(dir, folder, nth, `while [ ! -e '${go}' ]; do sleep 0.02; done`);
    let ended = false;
    const late = clone({ workspace: held.workspace }).finally(() => { ended = true; });
    await until(() => ended || held.reached());
    if (!held.reached()) {
      assert.equal((await late).cloned, true);
      break;
    }
    steps++;
    const first = await clone({ workspace: disk(folder) });
    assert.equal(first.cloned, true, first.note);
    await whole(folder, head);
    for (const path of ["main.txt", "docs/a.md", "docs/deep/b.md"]) writeFileSync(join(folder, path), AGENTS);
    const was = tree(folder);
    writeFileSync(go, "");
    const said = await late;
    assert.equal(said.cloned, false, `step ${nth}`);
    assert.match(said.note, PRESENT, `step ${nth}`);
    assert.deepEqual(tree(folder), was, `step ${nth}: the agent's files as it left them`);
    assert.deepEqual(await rests(folder), [], `step ${nth}`);
  }
  assert.ok(steps >= 6, `${steps} steps`);
});

test("clone: a .git the agent makes itself while the files are copied ends the clone: no file of it takes a name", { timeout: 60_000 }, async (t) => {
  const { dir, clone } = await wide(t);
  let steps = 0;
  for (let nth = 1; ; nth++) {
    const folder = mkdtempSync(join(dir, "own-"));
    const own = at(dir, folder, nth, "case $0 in */cp) PATH=/usr/bin:/bin mkdir .git && echo 'ref: refs/heads/own' > .git/HEAD ;; esac");
    const made = await clone({ workspace: own.workspace });
    if (!own.reached()) break;
    if (made.cloned) continue; // Not a cp: nothing was made.
    steps++;
    assert.match(made.note, PRESENT);
    assert.deepEqual(await readdir(folder), [".git"], `step ${nth}`);
    assert.deepEqual(await readdir(join(folder, ".git")), ["HEAD"]);
  }
  assert.ok(steps >= 3, `${steps} steps`);
});

test("clone: a start killed at any step of its copy leaves no half file, and the next one clones whole", { timeout: 120_000 }, async (t) => {
  const { dir, clone, head } = await wide(t);
  // Before the step, and, where it gives files their names, after half of them.
  for (const then of ["kill -9 $PPID; exit 1", 'case $0 in */ln) PATH=/usr/bin:/bin; shift 2; for to; do :; done; half=$(($# / 2)); for f; do [ $half -gt 0 ] || break; ln -P -- "$f" "$to"; half=$((half - 1)); done ;; esac; kill -9 $PPID; exit 1']) {
    let steps = 0;
    for (let nth = 1; ; nth++, steps++) {
      const folder = mkdtempSync(join(dir, "killed-"));
      const cut = at(dir, folder, nth, then);
      const made = await clone({ workspace: cut.workspace });
      if (!cut.reached()) break;
      assert.equal(made.cloned, false, `step ${nth}`);
      assert.equal(existsSync(join(folder, ".git")), false);
      const next = await clone({ workspace: disk(folder) });
      assert.equal(next.cloned, true, `step ${nth}: ${next.note}`);
      await whole(folder, head);
    }
    assert.ok(steps >= 6, `${steps} steps`);
  }
});

test("clone: files take their names by what every ln knows: one with only POSIX's options, as a Mac's, clones whole", { timeout: 60_000 }, async (t) => {
  const { dir, folder, clone, head } = await wide(t);
  const posix = at(dir, folder, 0, ":");
  writeFileSync(join(posix.bin, "ln"), `#!/bin/sh\n: > '${posix.bin}/hit'\nwhile getopts :fLPs o; do [ "$o" != '?' ] || { echo "ln: illegal option -- $OPTARG" >&2; exit 1; }; done\nPATH=/usr/bin:/bin exec ln "$@"\n`);
  const made = await clone({ workspace: posix.workspace });
  assert.equal(made.cloned, true, made.note);
  assert.ok(posix.reached());
  await whole(folder, head);
});

test("clone: a disk that makes no link gets nothing and the run is told; the next start tries again", { timeout: 60_000 }, async (t) => {
  const { dir, folder, clone, head } = await wide(t);
  const no = at(dir, folder, 0, ":");
  writeFileSync(join(no.bin, "ln"), "#!/bin/sh\necho 'ln: Operation not supported' >&2\nexit 1\n");
  const made = await clone({ workspace: no.workspace });
  assert.equal(made.cloned, false);
  assert.match(made.note, /could not give its files their names without the risk of writing over others: ln: Operation not supported/);
  assert.deepEqual(await readdir(folder), []);
  // Nor is a name that is there called taken where the disk says something else.
  writeFileSync(join(no.bin, "ln"), `#!/bin/sh\necho mine > '${folder}/main.txt'\necho 'ln: Operation not supported' >&2\nexit 1\n`);
  assert.match((await clone({ workspace: no.workspace })).note, /could not give its files their names/);
  assert.deepEqual([await readdir(folder), readFileSync(join(folder, "main.txt"), "utf8")], [["main.txt"], "mine\n"]);
  await rm(join(folder, "main.txt"));
  assert.equal((await clone()).cloned, true);
  await whole(folder, head);
});

test("clone: what comes under one of the repository's names after the look is kept, a file, a link or a folder, and is named", { timeout: 60_000 }, async (t) => {
  const { dir, clone } = await wide(t);
  const outside = join(dir, "outside");
  for (const [path, make] of [
    ["main.txt", (at_) => `printf mine > '${at_}'`],
    ["main.txt", (at_) => `printf mine > '${outside}'; PATH=/usr/bin:/bin ln -s '${outside}' '${at_}'`],
    ["main.txt", (at_) => `PATH=/usr/bin:/bin mkdir '${at_}'`],
    ["docs", (at_) => `printf mine > '${at_}'`],
    ["docs", (at_) => `printf mine > '${outside}'; PATH=/usr/bin:/bin ln -s '${dir}' '${at_}'`],
  ]) {
    const folder = mkdtempSync(join(dir, "came-"));
    // The first ln: the files' first names.
    const came = at(dir, folder, 0, ":");
    writeFileSync(join(came.bin, "ln"), `#!/bin/sh\nif [ ! -e '${came.bin}/hit' ]; then : > '${came.bin}/hit'; ${make(join(folder, path))}; fi\nPATH=/usr/bin:/bin exec ln "$@"\n`);
    const beside = readdirSync(dir).filter((name) => !name.startsWith("bin-")).sort();
    const made = await clone({ workspace: came.workspace });
    assert.equal(made.cloned, false, made.note);
    assert.ok(made.note.includes(`${path}, which the repository has too, came into the workspace with other contents`), made.note);
    assert.equal(existsSync(join(folder, ".git")), false);
    assert.deepEqual(await rests(folder), []);
    const stat = lstatSync(join(folder, path));
    if (stat.isDirectory()) assert.deepEqual(readdirSync(join(folder, path)), []);
    else if (stat.isFile()) assert.equal(readFileSync(join(folder, path), "utf8"), "mine");
    else assert.equal(readFileSync(outside, "utf8"), "mine");
    assert.deepEqual(readdirSync(dir).filter((name) => !name.startsWith("bin-") && name !== "outside").sort(), beside.filter((name) => name !== "outside"), "nothing laid through a link");
  }
});

test("clone: other contents while another start is at work wait for its .git, a few seconds at most, and a stop ends the wait", { timeout: 60_000 }, async (t) => {
  const { folder, clone } = await setup(t);
  writeFileSync(join(folder, "main.txt"), "another commit's\n");
  const theirs = join(folder, ".git.agentrun-11111111-1111-4111-8111-111111111111");
  mkdirSync(theirs);
  const stop = new AbortController();
  // The clone's command has answered by the time the folder is listed.
  const listed = (then) => disk(folder, { list: (real) => async (...args) => { setTimeout(then, 300); return real.list(...args); } });
  await assert.rejects(clone({ workspace: listed(() => stop.abort()), signal: stop.signal }), { name: "AbortError" });
  let from = 0;
  const alone = await clone({ workspace: disk(folder, { list: (real) => async (...args) => { from = Date.now(); return real.list(...args); } }) });
  assert.match(alone.note, /already holds main\.txt/);
  assert.ok(Date.now() - from >= 4_900, "it waited");
  assert.match((await clone({ workspace: listed(() => { writeFileSync(join(theirs, "HEAD"), "ref: refs/heads/main\n"); renameSync(theirs, join(folder, ".git")); }) })).note, PRESENT);
  assert.equal(readFileSync(join(folder, "main.txt"), "utf8"), "another commit's\n");
});

test("clone into a folder of this machine: a start held at any file while another ends and its agent writes changes nothing the agent has; one alone is told it cloned", { timeout: 120_000 }, async (t) => {
  const { dir, clone, head } = await wide(t);
  let steps = 0;
  for (let nth = 0; ; nth++) {
    const folder = mkdtempSync(join(dir, "local-"));
    const workspace = localWorkspace(folder);
    let calls = 0;
    let first;
    let was;
    const between = async (path) => {
      if (path === ".git/config" || path.startsWith(".git/") || calls++ !== nth) return;
      first = await clone({ workspace: localWorkspace(folder) });
      for (const name of ["main.txt", "docs/a.md", "docs/deep/b.md"]) writeFileSync(join(folder, name), AGENTS);
      was = tree(folder);
    };
    for (const name of ["write", "writeNew"]) {
      const real = workspace[name].bind(workspace);
      workspace[name] = async (path, ...rest) => { await between(path); return real(path, ...rest); };
    }
    const late = await clone({ workspace });
    if (first === undefined) {
      assert.equal(late.cloned, true, late.note);
      assert.equal(git(folder, "rev-parse", "HEAD"), head);
      assert.equal(git(folder, "status", "--porcelain"), "");
      break;
    }
    steps++;
    assert.deepEqual([first.cloned, late.cloned], [true, false], `file ${nth}`);
    assert.match(late.note, PRESENT);
    assert.deepEqual(tree(folder), was, `file ${nth}: the agent's files as it left them`);
  }
  assert.ok(steps >= 9, `${steps} files`);
  for (let round = 0; round < 8; round++) {
    const folder = mkdtempSync(join(dir, "both-"));
    const made = await Promise.all([1, 2, 3].map(() => clone({ workspace: localWorkspace(folder) })));
    assert.equal(made.filter((one) => one.cloned).length, 1, made.map((one) => one.note).join("\n"));
    for (const one of made) if (!one.cloned) assert.match(one.note, PRESENT);
    assert.equal(git(folder, "rev-parse", "HEAD"), head);
    assert.equal(git(folder, "status", "--porcelain"), "");
  }
});

test("clone into a folder of this machine: a .git whose copy fails is told as half made, with why, never as a repository; once it is removed the next start clones", { timeout: 60_000 }, async (t) => {
  const { dir, clone, head } = await wide(t);
  for (const fails of [".git/config", ".git/description", ".git/HEAD"]) {
    const folder = mkdtempSync(join(dir, "half-"));
    const workspace = localWorkspace(folder);
    let failed = "";
    for (const name of ["write", "writeNew"]) {
      const real = workspace[name].bind(workspace);
      workspace[name] = async (path, ...rest) => {
        if (path === fails || (fails === ".git/description" && path.startsWith(".git/") && path !== ".git/config")) {
          failed = path;
          throw new WorkspaceError("UNAVAILABLE", "no space left on the disk");
        }
        return real(path, ...rest);
      };
    }
    const made = await clone({ workspace });
    assert.notEqual(failed, "");
    assert.equal(made.cloned, false);
    assert.match(made.note, /its \.git could not be copied whole: no space left on the disk\)\. That \.git has no HEAD.*Remove \.git/, fails);
    assert.doesNotMatch(made.note, PRESENT);
    await rm(join(folder, ".git"), { recursive: true });
    assert.equal((await clone({ workspace: localWorkspace(folder) })).cloned, true);
    assert.equal(git(folder, "rev-parse", "HEAD"), head);
    assert.equal(git(folder, "status", "--porcelain"), "");
  }
});

test("clone into a folder of this machine: a start that finds another's .git with no HEAD waits for it, and is told where none comes", { timeout: 60_000 }, async (t) => {
  const { dir, clone, head } = await wide(t);
  // Another start's .git, seen before the first file, or its .git/config made first; its HEAD comes later, or never.
  for (const seen of ["main.txt", ".git/config"]) for (const comes of [true, false]) {
    const folder = mkdtempSync(join(dir, "others-"));
    const workspace = localWorkspace(folder);
    let began = false;
    for (const name of ["mkdir", "writeNew"]) {
      const real = workspace[name].bind(workspace);
      workspace[name] = async (path, ...rest) => {
        if (!began && (path === seen || (seen === "main.txt" && name === "mkdir"))) {
          began = true;
          mkdirSync(join(folder, ".git"), { recursive: true });
          writeFileSync(join(folder, ".git", "config"), "");
          if (comes) setTimeout(() => writeFileSync(join(folder, ".git", "HEAD"), "ref: refs/heads/main\n"), 500);
        }
        return real(path, ...rest);
      };
    }
    const made = await clone({ workspace });
    assert.ok(began, seen);
    assert.equal(made.cloned, false);
    if (comes) assert.match(made.note, PRESENT, seen);
    else assert.match(made.note, /Its \.git has no HEAD.*Remove \.git/, seen);
    if (comes) continue;
    await rm(join(folder, ".git"), { recursive: true });
    assert.equal((await clone({ workspace: localWorkspace(folder) })).cloned, true);
    assert.equal(git(folder, "rev-parse", "HEAD"), head);
  }
});
