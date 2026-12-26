// What the server puts in a run's folder on a disk counts as whole only once the command that wrote it has answered: a
// repository's checkout (runner/pr-checkout.ts repoCheckout, its completion marker) and an agent's own clone
// (runner/agent-repo.ts cloneAgentRepo, its .git). Each row cuts one of them at a point and starts again on the same
// folder. The folder is this machine's, behind a Workspace not known as a local one, as a disk's is (Mode 2); a folder of
// bare repositories stands in for GitHub.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
