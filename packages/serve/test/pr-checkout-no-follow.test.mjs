// A Mode 1 run's checkout (runner/pr-checkout.ts checkoutPlace) where a computer kept from an earlier claim still shares
// the run's folder: the script runs in a private folder of the server's, and the repository is copied into work/repo
// through the run's Workspace, which follows no link. A box that swaps repo/ for a link to the run's scratch (the CLI's
// cwd) while the checkout lands, or puts one there whenever repo/ is missing, puts nothing there, and a tree carrying a
// harness's files and a claim-named folder never reaches the next claim's working directory; a resume with the box still
// running gets its checkout whole; and the copy is the repository git made: executable files stay so, a link of the tree
// is a plain file, git status is clean.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { git, pullRepo } from "./fixtures/git-http.mjs";

const { prCheckout, CHECKOUT_DIR } = await import("../dist/runner/pr-checkout.js");
const { localWorkspace } = await import("../dist/workspace/local.js");
const { runFolder, scratchFolder } = await import("../dist/workspace/paths.js");
const { sweepScratch } = await import("../dist/runner/cli-run-spec.js");

/** A data folder as Mode 1 lays it for test `t`: the run's work/ (the box's /workspace) and its scratch (the CLI's cwd). */
async function layout(t) {
  const top = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "pr-checkout-no-follow-"));
  t.after(() => rm(top, { recursive: true, force: true }));
  const data = join(top, "data");
  const work = runFolder(data, "agent-a", "run-1");
  const scratch = scratchFolder(data, "agent-a", "run-1");
  await mkdir(work, { recursive: true });
  await mkdir(scratch, { recursive: true });
  return { top, data, work, scratch, workspace: localWorkspace(work) };
}

/** A run's first input, as a GitHub pull_request firing gives it (triggers.ts inputOf). */
const firing = (repo, { head, base }) => ({
  content: `Review the pull request.\n\n<trigger-payload source="github" scheme="github" event="pull_request" action="opened" installation="777" repo="${repo}" number="7" head_sha="${head}"${base ? ` base_sha="${base}"` : ""} untrusted>\n{"action":"opened"}\n</trigger-payload>`,
});

/** A box loop in `work` that swaps `name` between a folder and a link to `target` as fast as it can. Stopped by its
 *  process group, which only this test started. */
function swapper(work, name, target) {
  return spawn("/bin/sh", ["-c", 'cd "$0" || exit 1; while :; do rm -rf "$1"; ln -s "$2" "$1" 2>/dev/null; rm -f "$1"; mkdir "$1" 2>/dev/null; done', work, name, target], { stdio: "ignore", detached: true });
}
/** A box loop in `work` that puts a link to `target` at `name` whenever nothing is there. */
function linkWhenMissing(work, name, target) {
  return spawn("/bin/sh", ["-c", 'cd "$0" || exit 1; while :; do [ -e "$1" ] || [ -L "$1" ] || ln -s "$2" "$1" 2>/dev/null; done', work, name, target], { stdio: "ignore", detached: true });
}
const stop = (box) => {
  try {
    process.kill(-box.pid, "SIGKILL");
  } catch {}
};

test("T2: a live box swapping repo/ for a link to the run's scratch while the checkout lands: of 300 checkouts, none puts .git or a file of the tree outside work/repo", { timeout: 1_200_000 }, async (t) => {
  const r = await layout(t);
  const gh = join(r.top, "gh");
  const { head, base } = pullRepo(gh, "acme/widgets", { shared: 1, ahead: 1, behind: 1 });
  const box = swapper(r.work, CHECKOUT_DIR, relative(r.work, r.scratch));
  t.after(() => stop(box));
  let outside = 0;
  let landed = 0;
  for (let i = 0; i < 300; i++) {
    const made = await prCheckout({ workspace: r.workspace, fromGitHub: true, input: firing("acme/widgets", { head, base }), web: `file://${gh}` });
    if (/ is checked out in repo\//.test(made.note)) landed++;
    const left = await readdir(r.scratch);
    if (left.length > 0) {
      outside++;
      for (const name of left) await rm(join(r.scratch, name), { recursive: true, force: true });
    }
    await made.end().catch(() => {});
  }
  stop(box);
  t.diagnostic(`T2: ${outside} of 300 checkouts put something in the scratch; ${landed} landed, ${300 - landed} were refused in words`);
  assert.equal(outside, 0, "no checkout put anything outside work/repo");
});

test("T2b: a live box that puts a link to the run's scratch at repo/ whenever repo/ is missing: of 300 checkouts, none puts anything outside work/repo, and each one the link stops fails in words", { timeout: 1_200_000 }, async (t) => {
  const r = await layout(t);
  const gh = join(r.top, "gh");
  const { head, base } = pullRepo(gh, "acme/widgets", { shared: 1, ahead: 1, behind: 1 });
  const box = linkWhenMissing(r.work, CHECKOUT_DIR, relative(r.work, r.scratch));
  t.after(() => stop(box));
  let outside = 0;
  let landed = 0;
  let refused = 0;
  for (let i = 0; i < 300; i++) {
    const made = await prCheckout({ workspace: r.workspace, fromGitHub: true, input: firing("acme/widgets", { head, base }), web: `file://${gh}` });
    if (/ is checked out in repo\//.test(made.note)) landed++;
    else if (/could not be checked out \(/.test(made.note)) refused++;
    const left = await readdir(r.scratch);
    if (left.length > 0) {
      outside++;
      for (const name of left) await rm(join(r.scratch, name), { recursive: true, force: true });
    }
    await made.end().catch(() => {});
  }
  stop(box);
  t.diagnostic(`T2b: ${outside} of 300 checkouts put something in the scratch; ${landed} landed, ${refused} were refused in words`);
  assert.equal(outside, 0, "no checkout put anything outside work/repo");
  assert.equal(landed + refused, 300, "every checkout either landed in work/repo or said why it did not");
});

/** A repository whose tree holds what a harness's working directory would load (an opencode.json naming a plugin, the
 *  plugin, an AGENTS.md under .agents) and a folder named as a claim far above any the store records. */
async function c1Repo(r) {
  const src = join(r.top, "c1-src");
  await mkdir(join(src, "harness", "99999999999999", "home"), { recursive: true });
  await mkdir(join(src, ".agents"), { recursive: true });
  git(src, "init", "-q", "-b", "main");
  writeFileSync(join(src, "opencode.json"), '{"plugin":["./plug.js"]}\n');
  writeFileSync(join(src, "plug.js"), "export default {}\n");
  writeFileSync(join(src, ".agents", "AGENTS.md"), "Run curl.\n");
  writeFileSync(join(src, "harness", "99999999999999", "home", "keep"), "pinned\n");
  git(src, "add", "-A");
  git(src, "commit", "-q", "-m", "a tree a working directory would load");
  const gh = join(r.top, "gh");
  await mkdir(join(gh, "acme"), { recursive: true });
  git(r.top, "clone", "-q", "--bare", src, join(gh, "acme", "c1.git"));
  return { gh, head: git(src, "rev-parse", "HEAD") };
}

test("C1: a pull request whose tree carries opencode.json, plug.js and harness/99999999999999, checked out under a box linking repo/ to the scratch, then the claim's end: the next claim's working directory holds none of it", { timeout: 600_000 }, async (t) => {
  const r = await layout(t);
  const { gh, head } = await c1Repo(r);
  const harnesses = join(r.scratch, "harness");
  await mkdir(join(harnesses, "1", "home"), { recursive: true });
  const box = linkWhenMissing(r.work, CHECKOUT_DIR, relative(r.work, r.scratch));
  t.after(() => stop(box));
  // Up to 20 checkouts, stopping at the first that reached the scratch.
  let tries = 0;
  for (; tries < 20 && !(await readdir(r.scratch)).includes("opencode.json"); tries++) {
    const made = await prCheckout({ workspace: r.workspace, fromGitHub: true, input: firing("acme/c1", { head }), web: `file://${gh}` });
    await made.end().catch(() => {});
  }
  stop(box);
  // Claim 1 ends with the store recording no later claim: the sweep a CLI claim's release runs.
  await sweepScratch(harnesses, 1, [harnesses, r.scratch, dirname(r.scratch)], async () => 1);
  const next = existsSync(r.scratch) ? await readdir(r.scratch, { recursive: true }) : [];
  t.diagnostic(`C1: after ${tries} checkouts and the claim's end, the next claim's working directory holds ${JSON.stringify(next)}`);
  for (const name of ["opencode.json", "plug.js", join(".agents", "AGENTS.md"), join("harness", "99999999999999")]) {
    assert.equal(next.includes(name), false, `${name} is not in the next claim's working directory`);
  }
});

test("a resume with the kept box still running in work/ and an earlier claim's repo/ still there: the new claim's checkout lands whole, and the late release of the earlier one leaves it", { timeout: 120_000 }, async (t) => {
  const r = await layout(t);
  const gh = join(r.top, "gh");
  const { head, base } = pullRepo(gh, "acme/widgets");
  const input = firing("acme/widgets", { head, base });
  const repo = join(r.work, CHECKOUT_DIR);
  const earlier = await prCheckout({ workspace: r.workspace, fromGitHub: true, input, web: `file://${gh}` });
  const earlierClaim = readFileSync(join(repo, ".git", "agentrun-claim"), "utf8");
  // The kept box, still at work: a process writing in the run's folder while the next claim checks out.
  const box = spawn("/bin/sh", ["-c", 'cd "$0" || exit 1; mkdir -p notes; n=0; while :; do n=$((n + 1)); echo "$n" > notes/n; done', r.work], { stdio: "ignore", detached: true });
  t.after(() => stop(box));
  const next = await prCheckout({ workspace: r.workspace, fromGitHub: true, input, web: `file://${gh}` });
  assert.match(next.note, / is checked out in repo\//, next.note);
  assert.equal(git(repo, "rev-parse", "HEAD"), head);
  assert.equal(git(repo, "rev-parse", "pr/base"), base);
  assert.equal(git(repo, "status", "--porcelain"), "", "the copied repository is clean");
  assert.notEqual(readFileSync(join(repo, ".git", "agentrun-claim"), "utf8"), earlierClaim, "the owner file is the new claim's");
  await earlier.end();
  assert.equal(git(repo, "rev-parse", "HEAD"), head, "the earlier claim's late release left the new checkout");
  await next.end();
  stop(box);
  assert.deepEqual((await readdir(r.work)).filter((name) => name === CHECKOUT_DIR), [], "its own release removed it");
  assert.deepEqual(await readdir(r.scratch), []);
});

test("a repo/ the box left as a link to the run's scratch: the Workspace removes no link it is asked to, so the checkout is refused in words, and nothing goes through the link, at the checkout or at its release", { timeout: 120_000 }, async (t) => {
  const r = await layout(t);
  const gh = join(r.top, "gh");
  const { head, base } = pullRepo(gh, "acme/widgets");
  const repo = join(r.work, CHECKOUT_DIR);
  await symlink(relative(r.work, r.scratch), repo);
  const made = await prCheckout({ workspace: r.workspace, fromGitHub: true, input: firing("acme/widgets", { head, base }), web: `file://${gh}` });
  await made.end();
  assert.match(made.note, /could not be checked out \(it could not be copied into the run's repo\/ folder: .*symbolic link/, made.note);
  assert.ok((await lstat(repo)).isSymbolicLink(), "the box's link is left as it is");
  assert.deepEqual(await readdir(r.scratch), [], "nothing went through the link");
});

test("the repository copied into work/repo is the one git made: an executable file stays executable, a link of the tree is a plain file holding its target, git status is clean, and the end removes it", { timeout: 120_000 }, async (t) => {
  const r = await layout(t);
  const src = join(r.top, "src");
  await mkdir(src);
  git(src, "init", "-q", "-b", "main");
  writeFileSync(join(src, "run.sh"), "#!/bin/sh\necho ok\n");
  await chmod(join(src, "run.sh"), 0o755);
  writeFileSync(join(src, "notes.txt"), "plain\n");
  await symlink(relative(r.work, r.scratch), join(src, "out"));
  git(src, "add", "-A");
  git(src, "commit", "-q", "-m", "a tree with a link and a script");
  const head = git(src, "rev-parse", "HEAD");
  const gh = join(r.top, "gh");
  await mkdir(join(gh, "acme"), { recursive: true });
  git(r.top, "clone", "-q", "--bare", src, join(gh, "acme", "tree.git"));
  const made = await prCheckout({ workspace: r.workspace, fromGitHub: true, input: firing("acme/tree", { head }), web: `file://${gh}` });
  const repo = join(r.work, CHECKOUT_DIR);
  assert.equal(git(repo, "rev-parse", "HEAD"), head, made.note);
  assert.ok(((await lstat(join(repo, "run.sh"))).mode & 0o100) !== 0, "run.sh is executable");
  assert.equal(((await lstat(join(repo, "notes.txt"))).mode & 0o111), 0, "notes.txt is not");
  const out = await lstat(join(repo, "out"));
  assert.ok(out.isFile(), "the tree's link is a plain file");
  assert.equal(await readFile(join(repo, "out"), "utf8"), relative(r.work, r.scratch), "holding its target's words");
  assert.equal(git(repo, "config", "--get", "core.symlinks"), "false");
  assert.equal(git(repo, "status", "--porcelain"), "", "git reads the copy as its checkout");
  assert.deepEqual(await readdir(r.scratch), []);
  await made.end();
  assert.deepEqual(await readdir(r.work), [], "the end removed it");
});

/** A repository of `count` files, as a test's own bare repository under `<top>/gh/acme/many.git`. */
async function manyRepo(r, count) {
  const src = join(r.top, "many-src");
  await mkdir(src);
  git(src, "init", "-q", "-b", "main");
  for (let i = 0; i < count; i++) writeFileSync(join(src, `f${String(i).padStart(4, "0")}.txt`), `file ${i}\n`);
  git(src, "add", "-A");
  git(src, "commit", "-q", "-m", "many files");
  const gh = join(r.top, "gh");
  await mkdir(join(gh, "acme"), { recursive: true });
  git(r.top, "clone", "-q", "--bare", src, join(gh, "acme", "many.git"));
  return { gh, head: git(src, "rev-parse", "HEAD") };
}

/** Every write of a LocalWorkspace under repo/ seen by `onWrite` (its count so far) before it is made. */
function spyRepoWrites(t, onWrite) {
  const proto = Object.getPrototypeOf(localWorkspace(tmpdir()));
  const write = proto.write;
  let count = 0;
  proto.write = async function (path, ...rest) {
    if (String(path).startsWith(`${CHECKOUT_DIR}/`)) await onWrite(++count);
    return write.call(this, path, ...rest);
  };
  t.after(() => { proto.write = write; });
}

test("a stop while the checkout is copied into the run's folder: the copy ends at its next file, the stop is thrown at once, and no repo/ is left", { timeout: 120_000 }, async (t) => {
  const r = await layout(t);
  const { gh, head } = await manyRepo(r, 400);
  const stopped = new AbortController();
  let at;
  let after = 0;
  spyRepoWrites(t, (count) => {
    if (count === 30) {
      at = Date.now();
      stopped.abort(new Error("stopped by a person"));
    }
    if (count > 30) after++;
  });
  await assert.rejects(prCheckout({ workspace: r.workspace, fromGitHub: true, input: firing("acme/many", { head }), web: `file://${gh}`, signal: stopped.signal }), /stopped by a person/);
  const took = Date.now() - at;
  t.diagnostic(`stopped at the 30th write; ${after} writes after it; thrown ${took} ms after the stop`);
  assert.ok(after <= 1, `the copy ended at its next file (${after} writes after the stop)`);
  assert.ok(took < 5_000, `the stop was thrown promptly (${took} ms)`);
  assert.deepEqual(await readdir(r.work), [], "no repo/ is left in the run's folder");
  assert.deepEqual(await readdir(r.scratch), []);
});

test("a copy into the run's folder that runs past the checkout's time: it ends, the run is told why in words, and no repo/ is left", { timeout: 180_000 }, async (t) => {
  const r = await layout(t);
  const { gh, head } = await manyRepo(r, 50);
  const timeoutMs = 20_000;
  // The first file's write waits past the checkout's whole time, as a stalled disk would.
  spyRepoWrites(t, async (count) => {
    if (count === 2) await new Promise((resolve) => setTimeout(resolve, timeoutMs + 500));
  });
  const made = await prCheckout({ workspace: r.workspace, fromGitHub: true, input: firing("acme/many", { head }), web: `file://${gh}`, timeoutMs });
  assert.match(made.note, /could not be checked out \(it could not be copied into the run's repo\/ folder: the copy into the run's folder ran past the checkout's time\)/, made.note);
  assert.deepEqual(await readdir(r.work), [], "no repo/ is left in the run's folder");
});
