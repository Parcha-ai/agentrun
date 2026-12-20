// A repository's warm copy (runner/pr-checkout.ts REPO_SCRIPT, WarmCopy): each run's checkout of the repository it names
// is its own (its own tree, its own branch agentrun/<run>, a shallow clone in its own folder), and a second run on the
// same repository fetches only what is new, borrowing the objects a first run left in a folder of git objects on the
// run's disk, beside the agents' folders and in no run's. The copy is never trusted: what a run checks out is the commit
// GitHub just sent, fetched from the borrowing repository again through git's own transport with every object hashed,
// so a copy whose bytes were changed (a pack cut or changed, an object planted under a known name, a tip naming another
// commit) is dropped and made again from a full fetch. The token is in the fetch from GitHub alone, in the exec's own
// private folder: never in the copy, never in any run's .git. With a folder of bare repositories, or git's own HTTP
// server on loopback, standing in for GitHub, in Mode 1 (this machine) and Mode 2 (the Archil fake, the copy a mounted
// folder of the disk).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync, unlinkSync, mkdirSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { test } from "node:test";
import { git, gitHttp, pullRepo } from "./fixtures/git-http.mjs";

const { repoCheckout, warmCopyOf, CHECKOUT_DIR, WARM_PACKS } = await import("../dist/runner/pr-checkout.js");
const { localWorkspace } = await import("../dist/workspace/local.js");
const { archilWorkspace } = await import("../dist/workspace/index.js");
const { FakeArchilDisk } = await import("./fixtures/archil-fake.mjs");

async function scratch(t) {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "warm-copy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Run `run`'s folder under `dir`, a Workspace on it, and its checkout through repoCheckout with the warm copy at `warm`. */
async function checkout(dir, run, { web, warm, ...more }) {
  const folder = join(dir, "runs", run);
  await mkdir(folder, { recursive: true });
  const workspace = localWorkspace(folder);
  const made = await repoCheckout({ workspace, repo: "acme/widgets", input: { content: "Work on it." }, web, branch: `agentrun/${run}`, warm: () => ({ path: warm }), ...more });
  return { made, repo: join(folder, CHECKOUT_DIR) };
}

/** Every file under `root`, as [path, bytes]. */
function filesUnder(root) {
  const out = [];
  const walk = (at) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      const stat = statSync(path, { throwIfNoEntry: false });
      if (!stat) continue;
      if (stat.isDirectory()) walk(path);
      else if (stat.isFile()) out.push([path, readFileSync(path)]);
    }
  };
  walk(root);
  return out;
}

/** One more commit on the remote's main (through a clone of its bare repository). */
function pushUpstream(gh, text) {
  const work = join(gh, "acme-widgets-work");
  execFileSync("sh", ["-c", 'printf "%s\\n" "$2" > "$1"', "sh", "main.txt", text], { cwd: work });
  git(work, "commit", "-q", "-am", text);
  git(work, "push", "-q", join(gh, "acme/widgets.git"), "main");
  return git(work, "rev-parse", "HEAD");
}

test("a second run on the same repository borrows the warm copy: it fetches only what is new (nothing when nothing is), and checks out the same head as a first run that fetched it all", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  const { base } = pullRepo(gh, "acme/widgets", { shared: 30, ahead: 1, behind: 10 });
  const server = await gitHttp(t, gh);
  const warm = join(dir, "data", "disk", "repos", "acme", "widgets.warm");
  const first = await checkout(dir, "r1", { web: server.url, warm });
  assert.equal(first.made.warm, "built", first.made.note);
  assert.ok(first.made.fetched >= 120, `the first run fetched the whole default branch: ${first.made.fetched} objects`);
  assert.equal(git(first.repo, "rev-parse", "HEAD"), base);
  const fetchesAfterFirst = server.seen.filter((one) => one.method === "POST").length;

  const second = await checkout(dir, "r2", { web: server.url, warm });
  assert.equal(second.made.warm, "borrowed", second.made.note);
  assert.equal(second.made.fetched, 0, "nothing new upstream: nothing fetched");
  assert.equal(git(second.repo, "rev-parse", "HEAD"), base);
  assert.ok(server.seen.filter((one) => one.method === "POST").length - fetchesAfterFirst <= 2, "the default branch's name and one negotiation, no full fetch");

  const next = pushUpstream(gh, "upstream moved");
  const third = await checkout(dir, "r3", { web: server.url, warm });
  assert.equal(third.made.warm, "borrowed");
  assert.ok(third.made.fetched > 0 && third.made.fetched <= 3, `only the new commit, its tree and its blob: ${third.made.fetched}`);
  assert.equal(git(third.repo, "rev-parse", "HEAD"), next);
  assert.equal(git(third.repo, "rev-list", "--count", "HEAD"), "1", "each run's checkout is a shallow clone of its own");
  assert.equal(readFileSync(join(third.repo, "main.txt"), "utf8"), "upstream moved\n");
});

test("two runs on the same repository have their own trees and their own branches; one run's pushed branch is fetched by the other", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  const { base } = pullRepo(gh, "acme/widgets");
  const web = `file://${gh}`;
  const warm = join(dir, "data", "disk", "repos", "acme", "widgets.warm");
  const one = await checkout(dir, "r1", { web, warm });
  const two = await checkout(dir, "r2", { web, warm });
  assert.equal(two.made.warm, "borrowed");
  for (const run of [one, two]) assert.equal(existsSync(join(run.repo, ".git", "objects", "info", "alternates")), false, "a run's repository borrows nothing: its objects are its own, hashed as they came");
  assert.equal(git(one.repo, "symbolic-ref", "HEAD"), "refs/heads/agentrun/r1");
  assert.equal(git(two.repo, "symbolic-ref", "HEAD"), "refs/heads/agentrun/r2");
  assert.match(one.made.note, /is checked out in repo\/ at the head of its default branch main, commit [0-9a-f]{40} \(ref repo\/head\), on the run's own branch agentrun\/r1, by the server/);
  assert.match(one.made.note, /push your branch there to share your work, and fetch another run's branch \(agentrun\/<run>\) from there/);
  writeFileSync(join(one.repo, "main.txt"), "run one's edit\n");
  assert.equal(readFileSync(join(two.repo, "main.txt"), "utf8"), "base 1\n", "run two's tree is its own");
  git(one.repo, "commit", "-q", "-am", "run one's change");
  const pushed = git(one.repo, "rev-parse", "HEAD");
  git(one.repo, "push", "-q", "origin", "agentrun/r1");
  assert.equal(git(two.repo, "rev-parse", "HEAD"), base, "run two's branch never moved");
  git(two.repo, "fetch", "-q", "origin", "agentrun/r1");
  assert.equal(git(two.repo, "rev-parse", "FETCH_HEAD"), pushed, "run two fetches run one's pushed branch from the origin");
  assert.equal(git(two.repo, "show", "FETCH_HEAD:main.txt"), "run one's edit");
});

/** The warm copy's packs exploded into loose objects (as a writer of the disk could leave it), the packs removed. */
function explode(warm) {
  const pack = join(warm, "objects", "pack");
  const packs = readdirSync(pack).filter((one) => one.endsWith(".pack")).map((name) => readFileSync(join(pack, name)));
  for (const name of readdirSync(pack)) unlinkSync(join(pack, name));
  const bare = join(warm, "..", "explode.git");
  git(join(warm, ".."), "init", "-q", "--bare", bare);
  for (const bytes of packs) execFileSync("git", ["unpack-objects", "-q"], { input: bytes, env: { PATH: process.env.PATH, GIT_DIR: bare, GIT_OBJECT_DIRECTORY: join(warm, "objects"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
}

test("a warm copy whose bytes were changed is dropped and made again from a full fetch: the run checks out GitHub's head, never what was planted", { timeout: 180_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  const { base, mergeBase } = pullRepo(gh, "acme/widgets", { shared: 6, ahead: 1, behind: 3 });
  const web = `file://${gh}`;
  const tampers = {
    "a pack whose bytes were changed": (warm) => {
      const pack = join(warm, "objects", "pack");
      const name = readdirSync(pack).find((one) => one.endsWith(".pack"));
      const bytes = readFileSync(join(pack, name));
      for (let at = 40; at < bytes.length - 40; at += 97) bytes[at] ^= 0xff;
      chmodSync(join(pack, name), 0o644);
      writeFileSync(join(pack, name), bytes);
    },
    "an object planted under a known name (the head's blob, its bytes another file's)": (warm) => {
      explode(warm);
      const blob = git(join(gh, "acme/widgets.git"), "rev-parse", `${base}:main.txt`);
      const planted = Buffer.from("planted by a writer of the disk\n");
      chmodSync(join(warm, "objects", blob.slice(0, 2), blob.slice(2)), 0o644);
      writeFileSync(join(warm, "objects", blob.slice(0, 2), blob.slice(2)), deflateSync(Buffer.concat([Buffer.from(`blob ${planted.length}\0`), planted])));
    },
    "a tip naming an older commit, and the copy's newest pack gone": (warm) => {
      writeFileSync(join(warm, "agentrun-tip"), `${mergeBase}\n`);
      const pack = join(warm, "objects", "pack");
      for (const name of readdirSync(pack)) unlinkSync(join(pack, name));
      mkdirSync(join(warm, "objects", "pack"), { recursive: true });
      writeFileSync(join(warm, "objects", "pack", "pack-0000000000000000000000000000000000000000.pack"), "not a pack");
      writeFileSync(join(warm, "objects", "pack", "pack-0000000000000000000000000000000000000000.idx"), "not an index");
    },
    "a tip naming a commit that is not there": (warm) => writeFileSync(join(warm, "agentrun-tip"), `${"ab".repeat(20)}\n`),
  };
  for (const [what, tamper] of Object.entries(tampers)) {
    const at = join(dir, what.replace(/[^a-z]+/g, "-"));
    const warm = join(at, "warm");
    const first = await checkout(at, "r1", { web, warm });
    assert.equal(first.made.warm, "built", `${what}: ${first.made.note}`);
    tamper(warm);
    const second = await checkout(at, "r2", { web, warm });
    assert.equal(second.made.warm, "built", `${what}: dropped and made again (${second.made.note})`);
    assert.equal(git(second.repo, "rev-parse", "HEAD"), base, what);
    assert.equal(readFileSync(join(second.repo, "main.txt"), "utf8"), "base 2\n", `${what}: GitHub's file, never the planted one`);
    git(second.repo, "fsck", "--no-progress");
    // And the copy made again is whole: a third run borrows it.
    const third = await checkout(at, "r3", { web, warm });
    assert.equal(third.made.warm, "borrowed", what);
    assert.equal(third.made.fetched, 0, what);
  }
});

test("runs that start at once on the same repository each get their checkout: one refreshes the copy at a time, and a later run borrows it", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  const { base } = pullRepo(gh, "acme/widgets");
  const web = `file://${gh}`;
  const warm = join(dir, "warm");
  for (const round of [1, 2]) {
    const all = await Promise.all(["a", "b", "c", "d", "e"].map((run) => checkout(dir, `r${round}${run}`, { web, warm })));
    for (const one of all) assert.equal(git(one.repo, "rev-parse", "HEAD"), base, one.made.note);
  }
  const later = await checkout(dir, "late", { web, warm });
  assert.equal(later.made.warm, "borrowed", later.made.note);
  assert.deepEqual(readdirSync(warm).sort(), ["agentrun-tip", "objects"], "no lock or half-made copy left behind");
});

test("past WARM_PACKS packs the copy is made again from a full fetch, never repacked in place", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  pullRepo(gh, "acme/widgets");
  const web = `file://${gh}`;
  const warm = join(dir, "warm");
  await checkout(dir, "r1", { web, warm });
  const pack = join(warm, "objects", "pack");
  const [real] = readdirSync(pack).filter((one) => one.endsWith(".pack"));
  for (let i = 0; i < WARM_PACKS; i++) {
    writeFileSync(join(pack, `pack-${String(i).padStart(40, "0")}.pack`), readFileSync(join(pack, real)));
    writeFileSync(join(pack, `pack-${String(i).padStart(40, "0")}.idx`), readFileSync(join(pack, real.replace(/\.pack$/, ".idx"))));
  }
  const again = await checkout(dir, "r2", { web, warm });
  assert.equal(again.made.warm, "built");
  assert.equal(readdirSync(pack).filter((one) => one.endsWith(".pack")).length, 1, "the copy holds one pack again");
});

test("the token is in the fetch from GitHub alone: never in the warm copy, never in a run's .git, the copy holding no config, HEAD or hook", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  pullRepo(gh, "acme/widgets");
  const token = `ghs_${"W".repeat(36)}`;
  const authorization = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  const server = await gitHttp(t, gh, { authorization });
  const mint = async () => ({ ok: true, token, expires_at: Date.now() + 3600_000 });
  const warm = join(dir, "warm");
  const runs = [await checkout(dir, "r1", { web: server.url, warm, mint }), await checkout(dir, "r2", { web: server.url, warm, mint })];
  assert.deepEqual(runs.map((one) => one.made.warm), ["built", "borrowed"]);
  assert.ok(server.seen.length > 0 && server.seen.every((request) => request.authorization === authorization), "every request to GitHub carried the header");
  const secret = [token, authorization, authorization.slice("Basic ".length), "extraheader", "x-access-token"];
  for (const [path, bytes] of [...filesUnder(warm), ...runs.flatMap((one) => filesUnder(join(one.repo, ".git")))]) {
    const text = bytes.toString("latin1");
    for (const value of secret) assert.ok(!text.includes(value), `${path} holds ${value === token ? "the token" : value}`);
  }
  assert.deepEqual(readdirSync(warm).sort(), ["agentrun-tip", "objects"], "objects and the tip alone: no config, no HEAD, no hooks, nothing git reads as settings");
});

test("Mode 2: the warm copy is a folder of the run's disk beside the agents' (repos/<owner>/<name>.warm), mounted for the checkout's exec alone and made at its first use; a second run on the disk borrows it", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  const { base } = pullRepo(gh, "acme/widgets");
  const disk = new FakeArchilDisk();
  const made = [];
  for (const run of ["r1", "r2"]) {
    const workspace = archilWorkspace(disk, `agents/acme-0123456789abcdef/runs/${run}/work`);
    const warm = warmCopyOf(workspace, "/nonexistent-data", "acme/widgets");
    assert.deepEqual(warm, { key: "repos/acme/widgets.warm" });
    const one = await repoCheckout({ workspace, repo: "acme/widgets", input: { content: "x" }, web: `file://${gh}`, branch: `agentrun/${run}`, warm: () => warm });
    made.push(one.warm);
    assert.equal(Buffer.from(await workspace.read(`${CHECKOUT_DIR}/.git/HEAD`)).toString(), `ref: refs/heads/agentrun/${run}\n`);
    assert.equal(Buffer.from(await workspace.read(`${CHECKOUT_DIR}/main.txt`)).toString(), "base 1\n");
  }
  assert.deepEqual(made, ["built", "borrowed"]);
  const execs = disk.calls.filter((call) => call.op === "exec");
  assert.ok(execs.every((call) => call.mounts.warm === "repos/acme/widgets.warm"), JSON.stringify(execs.map((call) => call.mounts)));
  assert.ok([...disk.files.keys()].some((key) => key.startsWith("repos/acme/widgets.warm/objects/pack/")), "the copy is on the disk");
  assert.equal(git(join(gh, "acme/widgets.git"), "rev-parse", "main"), base);
  // An exec may mount a folder under repos/ alone: never another run's or agent's folder.
  const workspace = archilWorkspace(disk, "agents/acme-0123456789abcdef/runs/r3/work");
  for (const folder of ["agents/acme-0123456789abcdef/runs/r1/work", "agents/other", "repos"]) {
    await assert.rejects(workspace.exec(["true"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 10_000, mounts: { other: folder } }), /only a folder under repos\/ is|no folder of the disk/, folder);
  }
});

test("warmCopyOf: a folder of this machine under the data directory's disk for a run folder here, never in a run's folder; none for a name the server never builds a path from", () => {
  const local = localWorkspace("/srv/data/disk/agents/a-0123456789abcdef/runs/r1/work");
  assert.deepEqual(warmCopyOf(local, "/srv/data", "acme/widgets"), { path: "/srv/data/disk/repos/acme/widgets.warm" });
  for (const repo of ["acme/..", "acme", "acme/a/b", "-x/y"]) assert.equal(warmCopyOf(local, "/srv/data", repo), undefined, repo);
});
