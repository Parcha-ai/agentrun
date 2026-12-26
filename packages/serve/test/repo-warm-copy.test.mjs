// A repository's warm copy (runner/pr-checkout.ts REPO_SCRIPT, WARM_SCRIPT, WarmCopy): each run's checkout of the
// repository it names is its own (its own tree, its own branch agentrun/<run>, a one-deep clone in its own folder), and
// lands first, one commit deep, whatever becomes of the copy; then the copy, a folder of git objects on the run's disk
// beside the agents' folders and in no run's, is built or refreshed, bounded, so a later run on the same repository
// borrows it and fetches only what is new. The copy is never trusted: a run borrows it through a private folder of
// links to its packs alone, checks out the commit GitHub just sent, and takes it through git's own transport into a
// repository of its own; a copy whose bytes were changed is not used, and is made again. The token is in the fetches from
// GitHub alone, in the exec's own private folder: never in the copy, never in any run's .git. With a folder of bare
// repositories, or git's own HTTP server on loopback, standing in for GitHub. The server keeps a copy on Archil alone
// (Mode 2, the Archil fake's rows, the copy a mounted folder of the disk); most rows run the same scripts on this
// machine through a copy at a path of the test's (WarmCopy's `path`), where files, links and FIFOs can be planted.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { test } from "node:test";
import { git, gitHttp, pullRepo } from "./fixtures/git-http.mjs";

const { repoCheckout, warmCopyOf, checkoutEnv, CHECKOUT_DIR, COPY_SCRIPT, BORROW_SHARE, BORROW_WAIT_MS, COPY_WAIT_MS, WARM_PACKS } = await import("../dist/runner/pr-checkout.js");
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

const tipOf = (warm) => readFileSync(join(warm, "agentrun-tip"), "utf8").trim();

const TOKEN = `ghs_${"W".repeat(36)}`;
const AUTHORIZATION = `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`;
const MINT = async () => ({ ok: true, token: TOKEN, expires_at: Date.now() + 3600_000 });

/** The private folders a checkout of claim `claim` makes in /tmp (its script's $P, its copy step's $T) that are still
 *  there: none once it is over. */
const claimFolders = (claim) => [`/tmp/agentrun-checkout-${claim}`, `/tmp/agentrun-warm-${claim}`].filter((path) => existsSync(path));

/** The claim of a landed checkout in `repo` (its .git/agentrun-complete). */
const claimOf = (repo) => readFileSync(join(repo, ".git", "agentrun-complete"), "utf8").trim();

/** `fn` with this process's temporary folder (os.tmpdir(): every mkdtemp of the checkout and its copy step) a folder of
 *  the row's own, so what is left there is the row's alone; that folder's entries after. The rows of a file run one at
 *  a time. */
async function inOwnTmp(dir, fn) {
  const own = join(dir, "tmp");
  mkdirSync(own, { recursive: true });
  const was = process.env.TMPDIR;
  process.env.TMPDIR = own;
  try {
    return { value: await fn(), left: () => readdirSync(own) };
  } finally {
    if (was === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = was;
  }
}

/** The claim of the checkout whose git is waiting on `url` now: its private folder ($P, /tmp/agentrun-checkout-<claim>) is
 *  the waiting git's working folder. */
function claimWaitingOn(url) {
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    let line = "";
    let cwd = "";
    try {
      line = readFileSync(`/proc/${pid}/cmdline`, "latin1");
      cwd = readlinkSync(`/proc/${pid}/cwd`);
    } catch { continue; }
    const claim = /^\/tmp\/agentrun-checkout-([0-9a-f-]{36})$/.exec(cwd)?.[1];
    if (claim && line.includes(url)) return claim;
  }
  return undefined;
}

/** The most of ps's listing read: a busy box's whole process list runs past exec's default 1 MiB, which throws ENOBUFS. */
const PS_MAX_BUFFER = 256 * 1024 * 1024;

/** Processes whose command line names `text`. */
const procsNaming = (text) => execFileSync("ps", ["-eo", "args="], { encoding: "utf8", maxBuffer: PS_MAX_BUFFER }).split("\n").filter((line) => line.includes(text) && !line.includes("ps -eo"));

/** Copy-step processes (`git`, `git-remote-http`, `sh`, `sleep`) whose command line names `text`. */
const copyProcsNaming = (text) => execFileSync("ps", ["-eo", "comm=,args="], { encoding: "utf8", maxBuffer: PS_MAX_BUFFER }).split("\n").filter((line) => /^(git|git-remote-http|sh|sleep)\b/.test(line) && line.includes(text));

/** A fetch with no depth and no "have" lines: a copy's build, never a run's one-deep checkout. */
const isFullFetch = (req, body) => req.method === "POST" && body.includes("command=fetch") && !body.includes("deepen");

/** A proxy over `upstream` that holds each request `stall(req, body)` picks unanswered until `release()`, and answers
 *  each other one after `delay(req, body)` ms. */
async function stallingProxy(t, upstream, stall, delay = () => 0) {
  const { createServer, request } = await import("node:http");
  const stalled = [];
  const held = [];
  const proxy = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (stall(req, body)) { stalled.push(req.url); held.push(res); return; }
      setTimeout(() => {
        const out = request(`${upstream}${req.url}`, { method: req.method, headers: req.headers }, (back) => { res.writeHead(back.statusCode, back.headers); back.pipe(res); });
        out.end(body);
      }, delay(req, body));
    });
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const release = () => { for (const res of held.splice(0)) res.destroy(); };
  t.after(() => new Promise((resolve) => { release(); proxy.closeAllConnections(); proxy.close(resolve); }));
  return { url: `http://127.0.0.1:${proxy.address().port}`, stalled, release };
}

test("the first run checks out one commit deep and then builds the copy; a second run borrows it and fetches nothing; after an upstream commit a third fetches only that, and refreshes the copy", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  const { base } = pullRepo(gh, "acme/widgets", { shared: 30, ahead: 1, behind: 10 });
  const server = await gitHttp(t, gh);
  const warm = join(dir, "data", "disk", "repos", "acme", "widgets.warm");
  const first = await checkout(dir, "r1", { web: server.url, warm });
  assert.deepEqual([first.made.warm, first.made.copy], ["none", "built"], first.made.note);
  assert.ok(first.made.fetched <= 3, `the run's own checkout is one commit deep, as with no copy: ${first.made.fetched} objects`);
  assert.equal(git(first.repo, "rev-parse", "HEAD"), base);
  assert.equal(tipOf(warm), base, "the copy holds the head");

  const second = await checkout(dir, "r2", { web: server.url, warm });
  assert.deepEqual([second.made.warm, second.made.copy], ["borrowed", "refreshed"], second.made.note);
  assert.equal(second.made.fetched, 0, "nothing new upstream: nothing fetched");
  assert.equal(git(second.repo, "rev-parse", "HEAD"), base);

  const next = pushUpstream(gh, "upstream moved");
  const third = await checkout(dir, "r3", { web: server.url, warm });
  assert.equal(third.made.warm, "borrowed");
  assert.ok(third.made.fetched > 0 && third.made.fetched <= 3, `only the new commit, its tree and its blob: ${third.made.fetched}`);
  assert.equal(git(third.repo, "rev-parse", "HEAD"), next);
  assert.equal(git(third.repo, "rev-list", "--count", "HEAD"), "1", "each run's checkout is one commit deep, its own");
  assert.equal(readFileSync(join(third.repo, "main.txt"), "utf8"), "upstream moved\n");
  assert.equal(tipOf(warm), next, "refreshed to the new head");
});

test("two runs on the same repository have their own trees and their own branches; one run's pushed branch is fetched by the other; only a run that can push is told to", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  const { base } = pullRepo(gh, "acme/widgets");
  const web = `file://${gh}`;
  const warm = join(dir, "data", "disk", "repos", "acme", "widgets.warm");
  const one = await checkout(dir, "r1", { web, warm, push: true });
  const two = await checkout(dir, "r2", { web, warm });
  assert.equal(two.made.warm, "borrowed");
  for (const run of [one, two]) assert.equal(existsSync(join(run.repo, ".git", "objects", "info", "alternates")), false, "a run's repository borrows nothing: its objects are its own");
  assert.equal(git(one.repo, "symbolic-ref", "HEAD"), "refs/heads/agentrun/r1");
  assert.equal(git(two.repo, "symbolic-ref", "HEAD"), "refs/heads/agentrun/r2");
  assert.match(one.made.note, /is checked out in repo\/ at the head of its default branch main, commit [0-9a-f]{40} \(ref repo\/head\), on the run's own branch agentrun\/r1, by the server/);
  assert.match(one.made.note, /push your branch there to share your work, and fetch another run's branch \(agentrun\/<run>\) from there/);
  assert.doesNotMatch(two.made.note, /push your branch/, "a run with no push credential, or held to read-only commands, is not told to push");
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

test("a warm copy whose bytes were changed is not used: the run checks out GitHub's head, never what was planted, and the copy is made again for the next run", { timeout: 180_000 }, async (t) => {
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
    "a tip naming an older commit, and the packs replaced": (warm) => {
      writeFileSync(join(warm, "agentrun-tip"), `${mergeBase}\n`);
      const pack = join(warm, "objects", "pack");
      for (const name of readdirSync(pack)) unlinkSync(join(pack, name));
      writeFileSync(join(pack, "pack-0000000000000000000000000000000000000000.pack"), "not a pack");
      writeFileSync(join(pack, "pack-0000000000000000000000000000000000000000.idx"), "not an index");
    },
    "a tip naming a commit that is not there": (warm) => writeFileSync(join(warm, "agentrun-tip"), `${"ab".repeat(20)}\n`),
  };
  for (const [what, tamper] of Object.entries(tampers)) {
    const at = join(dir, what.replace(/[^a-z]+/g, "-"));
    const warm = join(at, "warm");
    const first = await checkout(at, "r1", { web, warm });
    assert.equal(first.made.copy, "built", `${what}: ${first.made.note}`);
    tamper(warm);
    const second = await checkout(at, "r2", { web, warm });
    assert.deepEqual([second.made.warm, second.made.copy], ["none", "built"], `${what}: not borrowed, made again (${second.made.note})`);
    assert.equal(git(second.repo, "rev-parse", "HEAD"), base, what);
    assert.equal(readFileSync(join(second.repo, "main.txt"), "utf8"), "base 2\n", `${what}: GitHub's file, never the planted one`);
    git(second.repo, "fsck", "--no-progress");
    const third = await checkout(at, "r3", { web, warm });
    assert.deepEqual([third.made.warm, third.made.fetched], ["borrowed", 0], what);
  }
});

test("a copy is borrowed through its packs and their indexes alone: one holding objects/info (alternates, a commit-graph) or a loose object's folder is not borrowed; a multi-pack index, bitmap or reverse index beside its packs is never read", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  const { base } = pullRepo(gh, "acme/widgets");
  const web = `file://${gh}`;
  const cases = {
    "objects/info/alternates naming another folder": (warm) => { mkdirSync(join(warm, "objects", "info"), { recursive: true }); writeFileSync(join(warm, "objects", "info", "alternates"), "/elsewhere/objects\n"); },
    "a commit-graph in objects/info": (warm) => { mkdirSync(join(warm, "objects", "info"), { recursive: true }); writeFileSync(join(warm, "objects", "info", "commit-graph"), "junk"); },
    "a loose object's folder": (warm) => { mkdirSync(join(warm, "objects", "ab"), { recursive: true }); writeFileSync(join(warm, "objects", "ab", "c".repeat(38)), "junk"); },
  };
  let n = 0;
  for (const [what, plant] of Object.entries(cases)) {
    const warm = join(dir, `case${++n}`);
    await checkout(dir, `c${n}a`, { web, warm });
    plant(warm);
    const run = await checkout(dir, `c${n}b`, { web, warm });
    assert.deepEqual([run.made.warm, run.made.copy], ["none", "built"], `${what}: not borrowed (${run.made.note})`);
    assert.equal(git(run.repo, "rev-parse", "HEAD"), base, what);
    assert.equal(existsSync(join(warm, "objects", "info")) || existsSync(join(warm, "objects", "ab")), false, `${what}: gone with the copy made again`);
  }
  // Junk a reader would choke on, beside the packs: never linked, never read.
  const warm = join(dir, "beside");
  await checkout(dir, "j1", { web, warm });
  const pack = join(warm, "objects", "pack");
  for (const name of ["multi-pack-index", "pack-x.bitmap", "pack-x.rev"]) writeFileSync(join(pack, name), "junk");
  const run = await checkout(dir, "j2", { web, warm });
  assert.deepEqual([run.made.warm, run.made.fetched], ["borrowed", 0], run.made.note);
  assert.equal(git(run.repo, "rev-parse", "HEAD"), base);
});

test("a warm copy path that is a link, or under a linked repos/<owner>, is never used or written: the link's target is untouched, and the run still gets its checkout", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  const { base } = pullRepo(gh, "acme/widgets");
  const web = `file://${gh}`;
  const victim = join(dir, "victim");
  mkdirSync(victim, { recursive: true });
  git(victim, "init", "-q", "-b", "main");
  writeFileSync(join(victim, "v.txt"), "victim\n");
  git(victim, "add", "v.txt");
  git(victim, "commit", "-q", "-m", "victim");
  git(victim, "gc", "-q");
  const victimHead = git(victim, "rev-parse", "HEAD");
  const before = readdirSync(join(victim, ".git", "objects", "pack")).sort();
  const repos = join(dir, "data", "disk", "repos");
  mkdirSync(join(repos, "acme"), { recursive: true });
  // The copy itself a link to another repository's .git.
  const warm = join(repos, "acme", "widgets.warm");
  symlinkSync(join(victim, ".git"), warm);
  const one = await checkout(dir, "r1", { web, warm });
  assert.deepEqual([one.made.warm, one.made.copy], ["none", "refused"], one.made.note);
  assert.equal(git(one.repo, "rev-parse", "HEAD"), base);
  assert.equal(git(victim, "cat-file", "-t", victimHead), "commit", "the link's target keeps its objects");
  assert.deepEqual(readdirSync(join(victim, ".git", "objects", "pack")).sort(), before, "nothing written there");
  // repos/<owner> a link.
  const elsewhere = join(dir, "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(repos, "evil"));
  const two = await checkout(dir, "r2", { web, warm: join(repos, "evil", "widgets.warm") });
  assert.deepEqual([two.made.warm, two.made.copy], ["none", "refused"], two.made.note);
  assert.deepEqual(readdirSync(elsewhere), [], "nothing made behind the link");
});

test("a held lock leaves the copy as it is: the run lands GitHub's new head and the copy keeps its tip; a stale one is let go, and the next run refreshes the copy", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  const { base } = pullRepo(gh, "acme/widgets");
  const web = `file://${gh}`;
  const warm = join(dir, "warm");
  await checkout(dir, "r1", { web, warm });
  assert.equal(tipOf(warm), base);
  const moved = pushUpstream(gh, "moved");
  mkdirSync(join(warm, ".lock"));
  const held = await checkout(dir, "r2", { web, warm });
  assert.equal(git(held.repo, "rev-parse", "HEAD"), moved);
  assert.equal(held.made.copy, "busy");
  assert.equal(tipOf(warm), base, "another checkout holds the copy: this one leaves it as it is");
  // A lock a run cut short in its copy step left, older than the longest a copy step takes: let go.
  const old = new Date(Date.now() - 3600_000);
  utimesSync(join(warm, ".lock"), old, old);
  const free = await checkout(dir, "r3", { web, warm });
  assert.equal(free.made.copy, "refreshed");
  assert.equal(tipOf(warm), moved);
  assert.equal(existsSync(join(warm, ".lock")), false);
});

test("runs that start at once on the same repository each get their checkout: one builds or refreshes the copy at a time, and a later run borrows it", { timeout: 120_000 }, async (t) => {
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

test("a repository whose history does not fit the checkout's time: a tight budget still gets its checkout at once, the copy is left for a run with time to build it, and later runs borrow it", { timeout: 300_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  const { base } = pullRepo(gh, "acme/widgets");
  const upstream = await gitHttp(t, gh);
  // A GitHub that answers the run's own one-deep fetch at once and the copy's full fetch never: a history that does not
  // fit any copy step's time, with no race against the machine's speed.
  const slow = await stallingProxy(t, upstream.url, isFullFetch);
  const warm = join(dir, "warm");
  // The copy step's time is half of what is left, so a run with half the time of an earlier one that ran out is skipped.
  const at = Date.now();
  const one = await checkout(dir, "r1", { web: slow.url, warm, timeoutMs: 20_000 });
  const oneMs = Date.now() - at;
  assert.ok(existsSync(join(one.repo, ".git")), `the checkout landed: ${one.made.note}`);
  assert.equal(git(one.repo, "rev-parse", "HEAD"), base, one.made.note);
  assert.deepEqual([one.made.warm, one.made.copy], ["none", "slow"], one.made.note);
  assert.ok(existsSync(join(warm, "agentrun-slow")), "the build that ran out of its time is marked");
  assert.ok(oneMs < 20_000, `the run's checkout and copy step stayed within its time: ${oneMs} ms`);
  const two = await checkout(dir, "r2", { web: slow.url, warm, timeoutMs: 8_000 });
  assert.equal(git(two.repo, "rev-parse", "HEAD"), base);
  assert.deepEqual([two.made.warm, two.made.copy], ["none", "skipped"], "a run with no more time never builds it");
  // A run with time to spare and a GitHub that answers builds it, after its own checkout.
  const roomy = await checkout(dir, "r3", { web: upstream.url, warm, timeoutMs: 120_000 });
  assert.equal(git(roomy.repo, "rev-parse", "HEAD"), base);
  assert.equal(roomy.made.copy, "built", roomy.made.note);
  assert.ok(!existsSync(join(warm, "agentrun-slow")), "a built copy drops the mark");
  // And a tight run after it borrows, fetching nothing.
  const four = await checkout(dir, "r4", { web: slow.url, warm, timeoutMs: 8_000 });
  assert.equal(git(four.repo, "rev-parse", "HEAD"), base);
  assert.deepEqual([four.made.warm, four.made.fetched], ["borrowed", 0], four.made.note);
});

test("a copy whose fetch fails (git's own exit 128: refused, unreachable) is failed, never slow: no slow mark, and the next run with the same time builds it", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  pullRepo(gh, "acme/widgets");
  const upstream = await gitHttp(t, gh);
  const { createServer, request } = await import("node:http");
  // A GitHub that refuses the copy's full fetch (500) and answers everything else.
  const refusing = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (isFullFetch(req, body)) { res.writeHead(500); res.end("no"); return; }
      const out = request(`${upstream.url}${req.url}`, { method: req.method, headers: req.headers }, (back) => { res.writeHead(back.statusCode, back.headers); back.pipe(res); });
      out.end(body);
    });
  });
  await new Promise((resolve) => refusing.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { refusing.closeAllConnections(); refusing.close(resolve); }));
  const warm = join(dir, "warm");
  const one = await checkout(dir, "r1", { web: `http://127.0.0.1:${refusing.address().port}`, warm, timeoutMs: 20_000 });
  assert.deepEqual([one.made.warm, one.made.copy], ["none", "failed"], one.made.note);
  assert.ok(!existsSync(join(warm, "agentrun-slow")), "no slow mark for a fetch that failed");
  const two = await checkout(dir, "r2", { web: upstream.url, warm, timeoutMs: 20_000 });
  assert.equal(two.made.copy, "built", two.made.note);
});

test("a build that ran out of time is skipped by a run with no more time, tried by one with more, and the mark goes with a built copy", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  const { base } = pullRepo(gh, "acme/widgets");
  const web = `file://${gh}`;
  const warm = join(dir, "warm");
  mkdirSync(warm, { recursive: true });
  const now = Math.floor(Date.now() / 1000);
  writeFileSync(join(warm, "agentrun-slow"), `9999 ${now}\n`);
  const skipped = await checkout(dir, "r1", { web, warm });
  assert.equal(git(skipped.repo, "rev-parse", "HEAD"), base);
  assert.equal(skipped.made.copy, "skipped");
  writeFileSync(join(warm, "agentrun-slow"), `1 ${now}\n`);
  const tried = await checkout(dir, "r2", { web, warm });
  assert.equal(tried.made.copy, "built");
  assert.equal(existsSync(join(warm, "agentrun-slow")), false, "a built copy drops the mark");
  writeFileSync(join(warm, "agentrun-slow"), `9999 ${now - 8 * 24 * 3600}\n`);
  writeFileSync(join(warm, "agentrun-tip"), "not a commit\n");
  const stale = await checkout(dir, "r3", { web, warm });
  assert.equal(stale.made.copy, "built", "a mark older than a week is not kept to");
});

test("the copy swapped for a link to another repository's .git once its lock is taken moves nothing there: the copy step works inside the folder it entered", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  const { base } = pullRepo(gh, "acme/widgets", { shared: 40, ahead: 1, behind: 40 });
  const web = `file://${gh}`;
  const victim = join(dir, "victim");
  mkdirSync(victim, { recursive: true });
  git(victim, "init", "-q", "-b", "main");
  writeFileSync(join(victim, "v.txt"), "victim\n");
  git(victim, "add", "v.txt");
  git(victim, "commit", "-q", "-m", "victim");
  git(victim, "gc", "-q");
  const victimHead = git(victim, "rev-parse", "HEAD");
  const before = readdirSync(join(victim, ".git")).sort();
  const repos = join(dir, "data", "disk", "repos", "acme");
  mkdirSync(repos, { recursive: true });
  const warm = join(repos, "widgets.warm");
  // As soon as the lock is there, the copy moved aside and a link to the victim's .git put at its path.
  const flip = "import os,sys,time\nw=sys.argv[1]\nend=time.time()+60\nwhile time.time()<end:\n  if os.path.isdir(os.path.join(w,'.lock')) and not os.path.islink(w):\n    os.rename(w,w+'.real'); os.symlink(sys.argv[2],w); break\n  time.sleep(0.0005)\n";
  const { spawn } = await import("node:child_process");
  const watcher = spawn("python3", ["-c", flip, warm, join(victim, ".git")], { stdio: "ignore" });
  t.after(() => watcher.kill("SIGKILL"));
  const run = await checkout(dir, "r1", { web, warm });
  await new Promise((resolve) => (watcher.exitCode !== null ? resolve() : watcher.once("exit", resolve)));
  assert.equal(git(run.repo, "rev-parse", "HEAD"), base, run.made.note);
  assert.ok(existsSync(`${warm}.real`), "the watcher swapped the copy for the link");
  assert.doesNotThrow(() => git(victim, "cat-file", "-t", victimHead), "the victim's objects are where they were");
  assert.deepEqual(readdirSync(join(victim, ".git")).sort(), before, "nothing was written in the victim's .git");
});

test("a FIFO at the copy's tip or its slow mark never holds a run: its checkout lands at once", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  const { base } = pullRepo(gh, "acme/widgets");
  const web = `file://${gh}`;
  for (const name of ["agentrun-tip", "agentrun-slow"]) {
    const warm = join(dir, `warm-${name}`);
    await checkout(dir, `${name}-1`, { web, warm });
    if (existsSync(join(warm, name))) unlinkSync(join(warm, name));
    if (name === "agentrun-slow") writeFileSync(join(warm, "agentrun-tip"), "not a commit\n");
    execFileSync("mkfifo", [join(warm, name)]);
    const at = Date.now();
    const run = await checkout(dir, `${name}-2`, { web, warm, timeoutMs: 20_000 });
    assert.ok(existsSync(join(run.repo, ".git")), `${name}: ${run.made.note}`);
    assert.equal(git(run.repo, "rev-parse", "HEAD"), base, name);
    assert.ok(Date.now() - at < 10_000, `${name}: not held by the FIFO (${Date.now() - at} ms)`);
  }
});

test("a stop (a lost claim) during the copy step ends every process of it, nothing keeps fetching or writing the copy after, and the landed checkout stays", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  pullRepo(gh, "acme/widgets");
  const upstream = await gitHttp(t, gh);
  const folder = join(dir, "runs", "r1");
  await mkdir(folder, { recursive: true });
  // A GitHub that answers the run's own checkout at once, and the copy step's fetch (once the checkout is whole) never.
  const { createServer, request } = await import("node:http");
  const stalled = [];
  const proxy = createServer((req, res) => {
    if (req.method === "POST" && existsSync(join(folder, CHECKOUT_DIR, ".git", "agentrun-complete"))) { stalled.push(req.url); return; }
    const out = request(`${upstream.url}${req.url}`, { method: req.method, headers: req.headers }, (back) => { res.writeHead(back.statusCode, back.headers); back.pipe(res); });
    req.pipe(out);
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { proxy.closeAllConnections(); proxy.close(resolve); }));
  const web = `http://127.0.0.1:${proxy.address().port}`;
  const stop = new AbortController();
  const watch = setInterval(() => { if (stalled.length > 0) stop.abort(new Error("stopped")); }, 20);
  t.after(() => clearInterval(watch));
  const revoked = [];
  // The claim's hold on the checkout (the spec's holds): what its end runs when the claim is lost.
  let part;
  const own = await inOwnTmp(dir, () => repoCheckout({ workspace: localWorkspace(folder), repo: "acme/widgets", input: { content: "x" }, web, branch: "agentrun/r1", warm: () => ({ path: join(dir, "warm") }), mint: MINT, revoke: async (token) => { revoked.push(token); }, signal: stop.signal, held: (one) => { part = one; } }).then((value) => ({ value }), (error) => ({ error })));
  const made = own.value;
  assert.ok(stalled.length > 0, "the copy step reached its fetch");
  assert.ok(made.error, "the stop ends the call");
  // The claim lost during the copy step: its end leaves the landed checkout, which the run's next claim keeps.
  await part.end();
  assert.ok(existsSync(join(folder, CHECKOUT_DIR, ".git", "agentrun-complete")), "the landed checkout stays after the lost claim's end");
  assert.equal(readFileSync(join(folder, CHECKOUT_DIR, "main.txt"), "utf8"), "base 1\n");
  assert.deepEqual(revoked, [TOKEN], "the token is revoked once, at the stop");
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const left = copyProcsNaming(web);
  assert.deepEqual(left, [], "no process of the copy step is left");
  // This claim's private folders alone: another run on the machine leaves its own.
  assert.deepEqual(claimFolders(claimOf(join(folder, CHECKOUT_DIR))), [], "the checkout's and the copy step's private folders are gone");
  assert.deepEqual(own.left(), [], "no temporary folder of the checkout or its copy step is left");
});

test("the token is revoked exactly once on every way out: a stop during the checkout's exec (Mode 1), an exec Archil refuses, a stop during the copy step on Archil (at once, while that exec runs on), and a run that lands", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  pullRepo(gh, "acme/widgets");
  const upstream = await gitHttp(t, gh, { authorization: AUTHORIZATION });
  const once = () => {
    const revoked = [];
    return { revoked, mint: MINT, revoke: async (token) => { revoked.push(token); } };
  };
  // Mode 1, no copy: GitHub never answers the checkout's fetch, and the run is stopped in it.
  {
    const proxy = await stallingProxy(t, upstream.url, (req) => req.method === "POST");
    const folder = join(dir, "runs", "m1");
    await mkdir(folder, { recursive: true });
    const stop = new AbortController();
    let claim;
    // One timer: the claim is read from the waiting git first, and the stop comes only once it is seen (the git waits on
    // GitHub until the stop, so it is there to be seen).
    const watch = setInterval(() => {
      if (proxy.stalled.length === 0) return;
      claim ??= claimWaitingOn(proxy.url.replace("http://", ""));
      if (claim !== undefined) stop.abort(new Error("stopped"));
    }, 20);
    t.after(() => clearInterval(watch));
    const { revoked, ...keys } = once();
    let part;
    const own = await inOwnTmp(dir, () => assert.rejects(repoCheckout({ workspace: localWorkspace(folder), repo: "acme/widgets", input: { content: "x" }, web: proxy.url, branch: "agentrun/m1", ...keys, signal: stop.signal, held: (one) => { part = one; } }), /stopped/));
    clearInterval(watch);
    assert.deepEqual(revoked, [TOKEN], "a stop during the checkout's exec");
    // The claim's end (its release) takes what the killed exec left: its private folder and its temporary one.
    assert.ok(claim, "the stopped checkout's claim was seen");
    await part.end();
    assert.deepEqual(claimFolders(claim), [], "the stopped checkout's private folder is gone after the claim's end");
    assert.deepEqual(own.left(), [], "no temporary folder of the checkout is left");
  }
  // Mode 2, Archil refuses every exec (no exec in the disk's region): the checkout with the copy, then without it.
  {
    const disk = new FakeArchilDisk();
    disk.noExec = true;
    const workspace = archilWorkspace(disk, "agents/acme-0123456789abcdef/runs/x1/work");
    const { revoked, ...keys } = once();
    const made = await repoCheckout({ workspace, repo: "acme/widgets", input: { content: "x" }, web: upstream.url, branch: "agentrun/x1", warm: (repo, access) => warmCopyOf(workspace, repo, access), ...keys });
    assert.match(made.note, /could not be checked out/);
    assert.deepEqual(disk.calls.filter((call) => call.op === "exec").map((call) => call.mounts.warm ?? "-").slice(0, 2), ["repos/acme/widgets.warm", "-"], "tried with the copy, then with none");
    assert.deepEqual(revoked, [TOKEN], "an exec that throws");
  }
  // Mode 2, the run stopped while its copy step's fetch hangs: revoked at the stop, while Archil's exec runs on.
  {
    const proxy = await stallingProxy(t, upstream.url, (req, body) => req.method === "POST" && body.includes("command=fetch") && !body.includes("deepen"));
    const disk = new FakeArchilDisk();
    const workspace = archilWorkspace(disk, "agents/acme-0123456789abcdef/runs/s1/work");
    const stop = new AbortController();
    const watch = setInterval(() => { if (proxy.stalled.length > 0) stop.abort(new Error("stopped")); }, 20);
    t.after(() => clearInterval(watch));
    const { revoked, ...keys } = once();
    await assert.rejects(repoCheckout({ workspace, repo: "acme/widgets", input: { content: "x" }, web: proxy.url, branch: "agentrun/s1", warm: (repo, access) => warmCopyOf(workspace, repo, access), timeoutMs: 12_000, ...keys, signal: stop.signal }), /stopped/);
    assert.deepEqual(revoked, [TOKEN], "a stop during the copy step");
    assert.ok(procsNaming(proxy.url).length > 0, "the copy step's exec is still running (an Archil exec is not stopped)");
    proxy.release();
    const until = Date.now() + 20_000;
    while (procsNaming(proxy.url).length > 0 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 200));
  }
  // A run that lands, the copy built: once.
  {
    const disk = new FakeArchilDisk();
    const workspace = archilWorkspace(disk, "agents/acme-0123456789abcdef/runs/ok/work");
    const { revoked, ...keys } = once();
    const made = await repoCheckout({ workspace, repo: "acme/widgets", input: { content: "x" }, web: upstream.url, branch: "agentrun/ok", warm: (repo, access) => warmCopyOf(workspace, repo, access), ...keys });
    assert.deepEqual([made.warm, made.copy], ["none", "built"], made.note);
    assert.deepEqual(revoked, [TOKEN], "a run that lands");
  }
});

test("Mode 2: a run whose checkout starts while another run's copy step holds the copy's folder (its fetch stalled) still gets its checkout at once, with no copy; a copy step that finds the folder held is busy in a short wait", { timeout: 180_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  pullRepo(gh, "acme/widgets");
  const upstream = await gitHttp(t, gh);
  const proxy = await stallingProxy(t, upstream.url, (req, body) => req.method === "POST" && body.includes("command=fetch") && !body.includes("deepen"));
  const disk = new FakeArchilDisk();
  // Archil queues a held mount for queueMs (the workspace's 60 s unless the exec says less) before refusing it.
  disk.queueMounts = true;
  const run = (name, web, more = {}) => {
    const workspace = more.workspace ?? archilWorkspace(disk, `agents/acme-0123456789abcdef/runs/${name}/work`);
    return repoCheckout({ workspace, repo: "acme/widgets", input: { content: "x" }, web, branch: `agentrun/${name}`, warm: () => ({ key: "repos/acme/widgets.warm" }), ...more });
  };
  // Run A: its checkout lands, then its copy step's fetch hangs for the copy step's whole time (18 s here; 120 s at most).
  let aDone = false;
  const a = run("a", proxy.url, { timeoutMs: 40_000 }).finally(() => { aDone = true; });
  const t0 = Date.now();
  while (proxy.stalled.length === 0 && Date.now() - t0 < 30_000) await new Promise((resolve) => setTimeout(resolve, 20));
  await new Promise((resolve) => setTimeout(resolve, 1000));
  // Run B starts 1 s into A's copy step.
  const at = Date.now();
  const calls = disk.calls.length;
  const b = await run("b", upstream.url);
  const took = Date.now() - at;
  assert.equal(aDone, false, "A's copy step still holds the copy's folder");
  assert.deepEqual([b.warm, b.copy], ["none", "busy"], b.note);
  assert.ok(took < BORROW_WAIT_MS + 5_000, `B's checkout waited ${took} ms`);
  const bWorkspace = archilWorkspace(disk, "agents/acme-0123456789abcdef/runs/b/work");
  assert.equal(Buffer.from(await bWorkspace.read(`${CHECKOUT_DIR}/.git/HEAD`)).toString(), "ref: refs/heads/agentrun/b\n");
  assert.equal(Buffer.from(await bWorkspace.read(`${CHECKOUT_DIR}/main.txt`)).toString(), "base 1\n");
  const bExecs = disk.calls.slice(calls).filter((call) => call.op === "exec").map((call) => [call.mounts.warm ?? "-", call.queues?.warm ?? "-"]);
  assert.deepEqual(bExecs, [["repos/acme/widgets.warm", BORROW_WAIT_MS], ["-", "-"]], "B tried the copy for BORROW_WAIT_MS, then checked out with none, and ran no copy step");
  const aMade = await a;
  assert.deepEqual([aMade.warm, aMade.copy], ["none", "slow"], aMade.note);
  proxy.release();
  // Run C borrows the copy (built by a run in between), and its copy step finds the folder held by another client: busy,
  // in COPY_WAIT_MS, never waiting out the hold.
  assert.deepEqual([(await run("d", upstream.url)).copy], ["built"]);
  const holder = archilWorkspace(disk, "agents/acme-0123456789abcdef/runs/h/work");
  let holding;
  const base = archilWorkspace(disk, "agents/acme-0123456789abcdef/runs/c/work");
  const c = new Proxy(base, {
    get(target, prop) {
      if (prop === "exec") {
        return async (argv, options) => {
          if (argv[2] === COPY_SCRIPT) {
            holding = holder.exec(["sleep", "8"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 20_000, mounts: { warm: "repos/acme/widgets.warm" } });
            const seen = disk.calls.length;
            while (!disk.calls.slice(seen).some((call) => call.op === "exec")) await new Promise((resolve) => setTimeout(resolve, 20));
            await new Promise((resolve) => setTimeout(resolve, 300));
          }
          return target.exec(argv, options);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const started = Date.now();
  const from = disk.calls.length;
  const made = await run("c", upstream.url, { workspace: c });
  assert.deepEqual([made.warm, made.copy], ["borrowed", "busy"], made.note);
  assert.ok(Date.now() - started < COPY_WAIT_MS + 5_000, "the copy step did not wait out the hold");
  const waits = disk.calls.slice(from).filter((call) => call.op === "exec" && call.mounts.warm !== undefined).map((call) => call.queues?.warm ?? "-");
  assert.deepEqual(waits, [BORROW_WAIT_MS, "-", COPY_WAIT_MS], "C's checkout, the holder, C's copy step");
  await holding;
});

test("the borrow gets its share: a short hold on the copy's folder is waited out and the copy borrowed, and the copy step gets the time really left", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  pullRepo(gh, "acme/widgets");
  const web = `file://${gh}`;
  const disk = new FakeArchilDisk();
  disk.queueMounts = true;
  const key = "repos/acme/widgets.warm";
  const ws = (run) => archilWorkspace(disk, `agents/acme-0123456789abcdef/runs/${run}/work`);
  const first = await repoCheckout({ workspace: ws("r1"), repo: "acme/widgets", input: { content: "x" }, web, branch: "agentrun/r1", warm: () => ({ key }) });
  assert.equal(first.copy, "built", first.note);
  // Another exec holds the copy's folder for 1.5 s as run 2 starts.
  const holding = ws("h").exec(["sleep", "1.5"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 20_000, mounts: { warm: key } });
  while (!disk.calls.some((call) => call.op === "exec" && call.command.includes("sleep"))) await new Promise((resolve) => setTimeout(resolve, 20));
  const seen = [];
  const base = ws("r2");
  const workspace = new Proxy(base, {
    get(target, prop) {
      if (prop === "exec") return (argv, options) => { seen.push({ script: argv[2] === COPY_SCRIPT ? "copy" : "checkout", at: Date.now(), timeoutMs: options.timeoutMs, wait: options.mountsQueueMs }); return target.exec(argv, options); };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const budget = 30_000;
  const start = Date.now();
  const two = await repoCheckout({ workspace, repo: "acme/widgets", input: { content: "x" }, web, branch: "agentrun/r2", warm: () => ({ key }), timeoutMs: budget });
  await holding;
  assert.deepEqual([two.warm, two.copy, two.fetched], ["borrowed", "refreshed", 0], two.note);
  const checkouts = seen.filter((one) => one.script === "checkout");
  assert.equal(checkouts.length, 1, "no second checkout");
  assert.deepEqual([checkouts[0].timeoutMs, checkouts[0].wait], [budget, BORROW_WAIT_MS], "the warm command has the checkout's whole time; only the hold's real wait is spent");
  const copy = seen.find((one) => one.script === "copy");
  const left = Math.floor((start + budget - copy.at) / 1000);
  assert.ok(copy.timeoutMs >= (Math.min(120, Math.floor((left - 2) / 2)) + 2) * 1000, `the copy step's time is half of what was really left: ${copy.timeoutMs} ms of ${left} s`);
});

test("a borrow that fails (GitHub never answering the borrowing fetch) costs the checkout nothing: the one-deep fetch with no copy runs in an exec of its own with the checkout's whole time, so one that needs more than the rest of it still lands; one revoke; the copy step only after the landed checkout", { timeout: 180_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  const { base } = pullRepo(gh, "acme/widgets");
  const upstream = await gitHttp(t, gh, { authorization: AUTHORIZATION });
  const disk = new FakeArchilDisk();
  const key = "repos/acme/widgets.warm";
  const ws = (run) => archilWorkspace(disk, `agents/acme-0123456789abcdef/runs/${run}/work`);
  const budget = 20_000;
  /** Run `run`'s checkout through a GitHub that never answers the borrowing fetch (its "have" lines) and answers every
   *  other fetch of objects after `slowMs`, its execs seen: what each was, when, its time and whether the checkout had
   *  landed by then. */
  const borrowFails = async (run, slowMs) => {
    const proxy = await stallingProxy(t, upstream.url, (req, body) => req.method === "POST" && body.includes("have "), (req, body) => (req.method === "POST" && body.includes("command=fetch") ? slowMs : 0));
    const base = ws(run);
    const seen = [];
    const workspace = new Proxy(base, {
      get(target, prop) {
        if (prop === "exec") {
          return async (argv, options) => {
            const landed = await target.read(`${CHECKOUT_DIR}/.git/agentrun-complete`).then(() => true, () => false);
            seen.push({ script: argv[2] === COPY_SCRIPT ? "copy" : "checkout", mounted: options.mounts?.warm !== undefined, timeoutMs: options.timeoutMs, landed });
            return target.exec(argv, options);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const revoked = [];
    const made = await repoCheckout({ workspace, repo: "acme/widgets", input: { content: "x" }, web: proxy.url, branch: `agentrun/${run}`, warm: () => ({ key }), timeoutMs: budget, mint: MINT, revoke: async (token) => { revoked.push(token); } });
    const head = await base.read(`${CHECKOUT_DIR}/.git/HEAD`).then((bytes) => Buffer.from(bytes).toString(), () => undefined);
    const main = await base.read(`${CHECKOUT_DIR}/main.txt`).then((bytes) => Buffer.from(bytes).toString(), () => undefined);
    assert.ok(proxy.stalled.length > 0, "the borrowing fetch was sent");
    proxy.release();
    return { made, seen, revoked, head, main };
  };
  const first = await repoCheckout({ workspace: ws("r1"), repo: "acme/widgets", input: { content: "x" }, web: upstream.url, branch: "agentrun/r1", warm: () => ({ key }), mint: MINT });
  assert.equal(first.copy, "built", first.note);
  // A GitHub so slow the one-deep fetch needs more than three quarters of the checkout's time (BORROW_SHARE's rest): it
  // still lands, with the checkout's whole time again.
  const slowMs = Math.ceil(budget * (1 - BORROW_SHARE)) + 1_000;
  const slow = await borrowFails("r3", slowMs);
  assert.deepEqual([slow.head, slow.main, slow.made.warm], ["ref: refs/heads/agentrun/r3\n", "base 1\n", "none"], slow.made.note);
  assert.deepEqual(slow.seen.filter(({ script }) => script === "checkout").map(({ mounted, timeoutMs }) => [mounted, timeoutMs]), [[true, budget], [false, budget]], "the fallback exec's time is the checkout's whole time");
  assert.deepEqual(slow.revoked, [TOKEN]);
  // GitHub quick once the borrow is dropped: the checkout lands with no copy, then the copy step builds the copy again.
  const quick = await borrowFails("r2", 0);
  assert.deepEqual([quick.head, quick.main, quick.made.warm, quick.made.copy], ["ref: refs/heads/agentrun/r2\n", "base 1\n", "none", "built"], quick.made.note);
  assert.deepEqual(quick.seen.map(({ script, mounted, timeoutMs }) => [script, mounted, script === "checkout" ? timeoutMs : "-"]), [["checkout", true, budget], ["checkout", false, budget], ["copy", true, "-"]], "the borrow, then the fallback in its own exec with the whole time, then the copy step");
  assert.deepEqual(quick.seen.map(({ landed }) => landed), [false, false, true], "the copy step runs only once the checkout has landed");
  assert.deepEqual(quick.revoked, [TOKEN], "one revoke over both checkout execs and the copy step");
});

test("a failed borrow's rerun (Mode 1 path): the first attempt's temporary folder goes, and the rerun fetches with a live token: the revoke comes after both execs", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  const { base } = pullRepo(gh, "acme/widgets");
  // A GitHub that takes the token until it is revoked, and refuses it after, as GitHub does.
  let live = true;
  const upstream = await gitHttp(t, gh, { authorization: (given) => live && given === AUTHORIZATION });
  const warm = join(dir, "warm");
  const first = await checkout(dir, "r1", { web: upstream.url, warm, mint: MINT, revoke: async () => {} });
  assert.equal(first.made.copy, "built", first.made.note);
  // The borrowing fetch (its "have" lines) is never answered: the borrow fails at its share, and the checkout runs again.
  const proxy = await stallingProxy(t, upstream.url, (req, body) => req.method === "POST" && body.includes("have "));
  const revoked = [];
  const own = await inOwnTmp(dir, () => checkout(dir, "r2", { web: proxy.url, warm, timeoutMs: 8_000, mint: MINT, revoke: async (token) => { revoked.push(token); live = false; } }));
  const two = own.value;
  assert.ok(proxy.stalled.length > 0, "the borrowing fetch was sent");
  assert.ok(existsSync(join(two.repo, ".git")), `the rerun lands with the token live: ${two.made.note}`);
  assert.equal(git(two.repo, "rev-parse", "HEAD"), base);
  assert.equal(two.made.warm, "none");
  assert.deepEqual(revoked, [TOKEN], "revoked once, after both execs");
  assert.deepEqual(own.left(), [], "neither attempt's temporary folder is left");
  assert.deepEqual(claimFolders(claimOf(two.repo)), [], "no private folder of the claim is left");
});

test("a link planted at any name the copy step writes (the tip's, a pack's or index's temporary name, the slow mark) moves nothing: its target is untouched, and the run stays on its own branch", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  pullRepo(gh, "acme/widgets");
  const upstream = await gitHttp(t, gh);
  const warm = join(dir, "data", "repos", "acme", "widgets.warm");
  assert.equal((await checkout(dir, "r1", { web: upstream.url, warm })).made.copy, "built");
  const head = pushUpstream(gh, "after");
  // The packs a refresh brings: the same refresh on a twin of the copy names them.
  const twin = join(dir, "twin", "repos", "acme", "widgets.warm");
  mkdirSync(join(twin, ".."), { recursive: true });
  execFileSync("cp", ["-a", warm, twin]);
  const had = new Set(readdirSync(join(warm, "objects", "pack")));
  assert.equal((await checkout(dir, "twin", { web: upstream.url, warm: twin })).made.copy, "refreshed");
  const coming = readdirSync(join(twin, "objects", "pack")).filter((name) => !had.has(name));
  assert.ok(coming.length > 0, "the refresh brings a pack");
  // Links planted by a writer of the disk: the tip's old temporary name at the next run's HEAD, and each coming pack's
  // and index's old temporary name at a victim file.
  const victim = join(dir, "victim");
  writeFileSync(victim, "victim\n");
  const runHead = join(dir, "runs", "r2", CHECKOUT_DIR, ".git", "HEAD");
  symlinkSync(runHead, join(warm, ".agentrun-tip.part"));
  for (const name of coming) symlinkSync(victim, join(warm, "objects", "pack", `.${name}.part`));
  const two = await checkout(dir, "r2", { web: upstream.url, warm });
  assert.deepEqual([two.made.warm, two.made.copy], ["borrowed", "refreshed"], two.made.note);
  assert.equal(readFileSync(runHead, "utf8"), "ref: refs/heads/agentrun/r2\n", "the run stays on its own branch");
  assert.equal(git(two.repo, "rev-parse", "HEAD"), head);
  assert.equal(readFileSync(victim, "utf8"), "victim\n", "nothing written through a planted link");
  for (const name of coming) assert.ok(statSync(join(warm, "objects", "pack", name)).isFile(), `${name} landed as a file of the copy's own`);
  assert.equal(tipOf(warm), head, "the tip is the copy's own file");
  // The slow mark: a build stopped at its time, its mark's name a link planted at a victim.
  const slow = await stallingProxy(t, upstream.url, isFullFetch);
  const other = join(dir, "other", "repos", "acme", "widgets.warm");
  mkdirSync(other, { recursive: true });
  symlinkSync(victim, join(other, "agentrun-slow"));
  const three = await checkout(dir, "r3", { web: slow.url, warm: other, timeoutMs: 12_000 });
  assert.equal(three.made.copy, "slow", three.made.note);
  assert.equal(readFileSync(victim, "utf8"), "victim\n", "the slow mark is not written through a planted link");
  assert.ok(lstatSync(join(other, "agentrun-slow")).isFile(), "the slow mark is the copy's own file");
});

test("the copy step enters the copy's real folder once (cd -P) and checks where it landed; a link at objects or objects/pack refuses a refresh: nothing is written through a link", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  pullRepo(gh, "acme/widgets");
  const web = `file://${gh}`;
  // A path whose lexical form ends in repos/acme/widgets.warm but whose real one, through a link and "..", does not.
  const root = join(dir, "data");
  mkdirSync(join(root, "repos", "acme", "sub"), { recursive: true });
  mkdirSync(join(root, "repos", "acme", "widgets.warm"));
  mkdirSync(join(dir, "elsewhere", "a", "b"), { recursive: true });
  symlinkSync(join(dir, "elsewhere", "a", "b"), join(root, "repos", "acme", "sub", "link"));
  const dotted = `${root}/repos/acme/sub/link/../../widgets.warm`;
  const one = await checkout(dir, "r1", { web, warm: dotted });
  assert.equal(git(one.repo, "rev-parse", "--abbrev-ref", "HEAD"), "agentrun/r1", "the run's checkout lands");
  assert.equal(one.made.copy, "refused", one.made.note);
  assert.deepEqual(readdirSync(join(root, "repos", "acme", "widgets.warm")), [], "nothing in the folder the path names lexically");
  assert.deepEqual(existsSync(join(dir, "elsewhere", "widgets.warm")) ? readdirSync(join(dir, "elsewhere", "widgets.warm")) : [], [], "nothing in the folder it really is");
  // A copy with real packs, then GitHub one commit ahead: a refresh would add a pack.
  const good = join(dir, "good", "repos", "acme", "widgets.warm");
  await checkout(dir, "r2", { web, warm: good });
  pushUpstream(gh, "after");
  const packs = readdirSync(join(good, "objects", "pack"));
  for (const [name, link] of [["objects", "objects"], ["pack", "objects/pack"]]) {
    const victim = join(dir, `victim-${name}`);
    const warm = join(dir, `linked-${name}`, "repos", "acme", "widgets.warm");
    mkdirSync(join(victim, "pack"), { recursive: true });
    for (const pack of packs) writeFileSync(join(victim, "pack", pack), readFileSync(join(good, "objects", "pack", pack)));
    mkdirSync(warm, { recursive: true });
    writeFileSync(join(warm, "agentrun-tip"), readFileSync(join(good, "agentrun-tip")));
    if (link === "objects") symlinkSync(victim, join(warm, "objects"));
    else { mkdirSync(join(warm, "objects")); symlinkSync(join(victim, "pack"), join(warm, "objects", "pack")); }
    const said = execFileSync("sh", ["-c", COPY_SCRIPT, "sh", `${web}/acme/widgets.git`, `${web}/`, warm, "refresh", "20", "repos/acme/widgets.warm", `pin-${name}`], { input: "\n", env: checkoutEnv(), encoding: "utf8" }).trim();
    assert.equal(said, "copy refused", `a link at ${link}`);
    assert.deepEqual(readdirSync(join(victim, "pack")).sort(), [...packs].sort(), `nothing written through the link at ${link}`);
  }
});

test("past WARM_PACKS packs the copy is not borrowed and is made again from a full fetch, never repacked in place", { timeout: 120_000 }, async (t) => {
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
  assert.deepEqual([again.made.warm, again.made.copy], ["none", "built"]);
  assert.equal(readdirSync(pack).filter((one) => one.endsWith(".pack")).length, 1, "the copy holds one pack again");
});

test("the token is in the fetches from GitHub alone: never in the warm copy, never in a run's .git, the copy holding no config, HEAD or hook", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  pullRepo(gh, "acme/widgets");
  const token = `ghs_${"W".repeat(36)}`;
  const authorization = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  const server = await gitHttp(t, gh, { authorization });
  const mint = async () => ({ ok: true, token, expires_at: Date.now() + 3600_000 });
  const warm = join(dir, "warm");
  const runs = [await checkout(dir, "r1", { web: server.url, warm, mint }), await checkout(dir, "r2", { web: server.url, warm, mint })];
  assert.deepEqual(runs.map((one) => [one.made.warm, one.made.copy]), [["none", "built"], ["borrowed", "refreshed"]]);
  assert.ok(server.seen.length > 0 && server.seen.every((request) => request.authorization === authorization), "every request to GitHub carried the header");
  const secret = [token, authorization, authorization.slice("Basic ".length), "extraheader", "x-access-token"];
  for (const [path, bytes] of [...filesUnder(warm), ...runs.flatMap((one) => filesUnder(join(one.repo, ".git")))]) {
    const text = bytes.toString("latin1");
    for (const value of secret) assert.ok(!text.includes(value), `${path} holds ${value === token ? "the token" : value}`);
  }
  assert.deepEqual(readdirSync(warm).sort(), ["agentrun-tip", "objects"], "objects and the tip alone: no config, no HEAD, no hooks");
});

test("a workspace checkout uses only the anonymous warm copy, including when the disk has an older copy", { timeout: 120_000 }, async (t) => {
  const { prCheckoutForClaim } = await import("../dist/runner/pr-checkout.js");
  const gh = join(await scratch(t), "gh");
  const repo = "acme/widgets";
  pullRepo(gh, repo);
  const disk = new FakeArchilDisk();
  const web = `file://${gh}`;
  const folder = (run) => archilWorkspace(disk, `agents/example/runs/${run}/work`);
  const workspace = folder("earlier");
  const earlier = await repoCheckout({ workspace, repo, web, mint: MINT, warm: (name, access) => warmCopyOf(workspace, name, access) });
  assert.equal(earlier.copy, "built", earlier.note);

  const store = { runs: { workspace: async () => "example" } };
  const claim = (run) => prCheckoutForClaim({ store, sealKey: Buffer.alloc(32), githubWeb: web }, run, folder(run), { repo, input: {} }, { hold: () => {} }, undefined, undefined, "repository");
  const before = disk.calls.length;
  const first = await claim("first");
  const next = await claim("next");
  assert.deepEqual([first.warm, first.copy], ["none", "built"], first.note);
  assert.deepEqual([next.warm, next.copy], ["borrowed", "refreshed"], next.note);
  const mounts = disk.calls.slice(before).filter((call) => call.op === "exec").map((call) => call.mounts.warm);
  assert.deepEqual([...new Set(mounts)], ["repos/acme/widgets.warm@public"]);
});

test("Mode 2: the warm copy is a folder of the run's disk beside the agents' (repos/<owner>/<name>.warm@public), mounted for the checkout's exec alone and made at its first use; a second run on the disk borrows it", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  pullRepo(gh, "acme/widgets");
  const disk = new FakeArchilDisk();
  const made = [];
  for (const run of ["r1", "r2"]) {
    const workspace = archilWorkspace(disk, `agents/acme-0123456789abcdef/runs/${run}/work`);
    const warm = warmCopyOf(workspace, "acme/widgets", "anonymous");
    assert.deepEqual(warm, { key: "repos/acme/widgets.warm@public" });
    const one = await repoCheckout({ workspace, repo: "acme/widgets", input: { content: "x" }, web: `file://${gh}`, branch: `agentrun/${run}`, warm: () => warm });
    made.push([one.warm, one.copy]);
    assert.equal(Buffer.from(await workspace.read(`${CHECKOUT_DIR}/.git/HEAD`)).toString(), `ref: refs/heads/agentrun/${run}\n`);
    assert.equal(Buffer.from(await workspace.read(`${CHECKOUT_DIR}/main.txt`)).toString(), "base 1\n");
  }
  assert.deepEqual(made, [["none", "built"], ["borrowed", "refreshed"]]);
  const execs = disk.calls.filter((call) => call.op === "exec");
  assert.ok(execs.every((call) => call.mounts.warm === "repos/acme/widgets.warm@public"), JSON.stringify(execs.map((call) => call.mounts)));
  assert.ok([...disk.files.keys()].some((key) => key.startsWith("repos/acme/widgets.warm@public/objects/pack/")), "the copy is on the disk");
  const workspace = archilWorkspace(disk, "agents/acme-0123456789abcdef/runs/r3/work");
  for (const folder of ["agents/acme-0123456789abcdef/runs/r1/work", "agents/other", "repos"]) {
    await assert.rejects(workspace.exec(["true"], { env: { PATH: "/usr/bin:/bin" }, timeoutMs: 10_000, mounts: { other: folder } }), /only a folder under repos\/ is|no folder of the disk/, folder);
  }
});

test("Mode 2: a stop while the copy's mount folder is looked up sends no command: no checkout or copy step starts after the stop, no repo/ is made, and the token is revoked once", { timeout: 60_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  pullRepo(gh, "acme/widgets");
  const disk = new FakeArchilDisk();
  const key = "repos/acme/widgets.warm";
  // The look-up of the copy's folder (a listing of it) held until the test lets it go.
  let reached;
  const atLookup = new Promise((resolve) => { reached = resolve; });
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const listPage = disk.listPage.bind(disk);
  disk.listPage = async (prefix, options) => {
    if (prefix === key) { reached(); await held; }
    return listPage(prefix, options);
  };
  const workspace = archilWorkspace(disk, "agents/acme-0123456789abcdef/runs/s1/work");
  const stop = new AbortController();
  const revoked = [];
  const made = repoCheckout({ workspace, repo: "acme/widgets", input: { content: "x" }, web: `file://${gh}`, branch: "agentrun/s1", warm: () => ({ key }), mint: MINT, revoke: async (token) => { revoked.push(token); }, signal: stop.signal });
  await atLookup;
  stop.abort(new Error("stopped"));
  await assert.rejects(made, /stopped/);
  release();
  // Time for the queued exec to go on past its awaits, as it would.
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.deepEqual(disk.calls.filter((call) => call.op === "exec"), [], "no command was sent after the stop");
  assert.ok(![...disk.files.keys(), ...disk.dirs].some((path) => path.includes(`/${CHECKOUT_DIR}/`) || path.endsWith(`/${CHECKOUT_DIR}`)), "no repo/ was made");
  assert.deepEqual(revoked, [TOKEN], "revoked once");
});

test("a mounted checkout whose exec output is lost is left as it is, unconfirmed, and not run again", { timeout: 60_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  pullRepo(gh, "acme/widgets");
  const disk = new FakeArchilDisk();
  const base = archilWorkspace(disk, "agents/acme-0123456789abcdef/runs/lost/work");
  let calls = 0;
  let held;
  const workspace = new Proxy(base, {
    get(target, prop) {
      if (prop === "exec") return async (argv, options) => {
        calls++;
        if (calls > 1) throw new Error("unexpected retry");
        await target.exec(argv, options);
        throw new Error("output could not be read back");
      };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const made = await repoCheckout({ workspace, repo: "acme/widgets", web: `file://${gh}`, branch: "agentrun/lost", warm: () => ({ key: "repos/acme/widgets.warm" }), held: (part) => { held = part; } });
  await held.end();
  assert.equal(calls, 1);
  assert.match(made.note, /could not be confirmed as saved/);
  assert.equal(Buffer.from(await base.read("repo/.git/HEAD")).toString(), "ref: refs/heads/agentrun/lost\n");
  assert.equal(Buffer.from(await base.read("repo/main.txt")).toString(), "base 1\n");
});

test("a plain checkout whose output is lost, on the first attempt or on a retry, is left as it is, unconfirmed", { timeout: 60_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  pullRepo(gh, "acme/widgets");
  // A borrowing exec that ran out of time is not run again (its own row below): the retries are after a mount that
  // failed and after a borrow that failed (13).
  for (const mode of ["mount", "borrow", "plain"]) {
    const disk = new FakeArchilDisk();
    const base = archilWorkspace(disk, `agents/acme-0123456789abcdef/runs/${mode}/work`);
    const calls = [];
    let held;
    let outputLost = false;
    const revoked = [];
    const workspace = new Proxy(base, {
      get(target, prop) {
        if (prop === "exec") return async (argv, options) => {
          if (outputLost) { calls.push("cleanup"); return target.exec(argv, options); }
          calls.push(options.mounts?.warm ? "warm" : "plain");
          if (calls.length === 1 && mode === "mount") throw new Error("mount unavailable");
          if (calls.length === 1 && mode === "borrow") {
            return { stdout: Buffer.alloc(0), stderr: "", code: 13, signal: null, timedOut: false, truncated: false };
          }
          const result = await target.exec(argv, options);
          assert.equal(result.code, 0, `${mode}: checkout landed`);
          outputLost = true;
          throw new Error("output could not be read back");
        };
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const made = await repoCheckout({ workspace, repo: "acme/widgets", web: `file://${gh}`, branch: `agentrun/${mode}`, ...(mode === "plain" ? {} : { warm: () => ({ key: "repos/acme/widgets.warm" }) }), held: (part) => { held = part; }, mint: MINT, revoke: async (token) => { revoked.push(token); } });
    await held.end();
    assert.deepEqual(calls, mode === "plain" ? ["plain"] : ["warm", "plain"], mode);
    assert.match(made.note, /could not be confirmed as saved/, mode);
    assert.equal(Buffer.from(await base.read("repo/.git/HEAD")).toString(), `ref: refs/heads/agentrun/${mode}\n`, mode);
    assert.equal(Buffer.from(await base.read("repo/main.txt")).toString(), "base 1\n", mode);
    assert.deepEqual(revoked, [TOKEN], mode);
  }
});

test("an unreadable owner file leaves a possibly completed plain retry alone", { timeout: 60_000 }, async (t) => {
  const { WorkspaceError } = await import("../dist/workspace/workspace.js");
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  pullRepo(gh, "acme/widgets");
  for (const code of ["UNAVAILABLE", "TIMEOUT"]) {
    const disk = new FakeArchilDisk();
    const base = archilWorkspace(disk, `agents/acme-0123456789abcdef/runs/${code.toLowerCase()}/work`);
    let calls = 0;
    let outputLost = false;
    let held;
    const workspace = new Proxy(base, {
      get(target, prop) {
        if (prop === "read") return async (path) => {
          if (outputLost && path === "repo/.git/agentrun-claim") throw new WorkspaceError(code, "unavailable");
          return target.read(path);
        };
        if (prop === "exec") return async (argv, options) => {
          calls++;
          if (calls === 1) throw new Error("mount unavailable");
          const result = await target.exec(argv, options);
          assert.equal(result.code, 0);
          outputLost = true;
          throw new Error("output unavailable");
        };
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const made = await repoCheckout({ workspace, repo: "acme/widgets", web: `file://${gh}`, branch: `agentrun/${code.toLowerCase()}`, warm: () => ({ key: "repos/acme/widgets.warm" }), held: (part) => { held = part; } });
    await held.end();
    assert.equal(calls, 2, code);
    assert.match(made.note, /could not be confirmed/, code);
    assert.equal(Buffer.from(await base.read("repo/.git/HEAD")).toString(), `ref: refs/heads/agentrun/${code.toLowerCase()}\n`, code);
  }
});

test("a stalled check of the borrow is cut at the borrow's share: the plain checkout then runs with the whole time", { timeout: 40_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  pullRepo(gh, "acme/widgets");
  const disk = new FakeArchilDisk();
  const key = "repos/acme/widgets.warm";
  const ws = (run) => archilWorkspace(disk, `agents/acme-0123456789abcdef/runs/${run}/work`);
  const web = `file://${gh}`;
  const first = await repoCheckout({ workspace: ws("first"), repo: "acme/widgets", web, warm: () => ({ key }) });
  assert.equal(first.copy, "built", first.note);
  const base = ws("slow");
  const seen = [];
  const workspace = new Proxy(base, {
    get(target, prop) {
      if (prop === "exec") return (argv, options) => {
        if (argv[2] !== COPY_SCRIPT) {
          seen.push({ at: Date.now(), timeout: options.timeoutMs, mounted: options.mounts?.warm !== undefined });
          if (options.mounts?.warm) {
            const changed = [...argv];
            const check = 'exec git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.attributesFile=/dev/null -c protocol.allow=never --git-dir="$Q/.git"';
            assert.ok(changed[2].includes(check), "the check's fetch is in the script");
            changed[2] = changed[2].replace(check, "exec sleep 30; " + check);
            return target.exec(changed, options);
          }
        }
        return target.exec(argv, options);
      };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const budget = 8_000;
  const made = await repoCheckout({ workspace, repo: "acme/widgets", web, branch: "agentrun/slow", warm: () => ({ key }), timeoutMs: budget });
  assert.ok(seen[1].at - seen[0].at < budget * BORROW_SHARE + 3_000, `plain retry started after ${seen[1].at - seen[0].at} ms`);
  assert.deepEqual(seen.map(({ timeout, mounted }) => [timeout, mounted]), [[budget, true], [budget, false]], made.note);
  assert.equal(made.warm, "none", made.note);
  assert.equal(Buffer.from(await base.read("repo/.git/HEAD")).toString(), "ref: refs/heads/agentrun/slow\n");
});

test("a borrowing exec that runs out of the checkout's time is not run again: a plain one would spend it again", { timeout: 60_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  pullRepo(gh, "acme/widgets");
  const disk = new FakeArchilDisk();
  const base = archilWorkspace(disk, "agents/acme-0123456789abcdef/runs/timeout/work");
  const calls = [];
  const workspace = new Proxy(base, {
    get(target, prop) {
      if (prop === "exec") return async (argv, options) => {
        // The checkout's execs alone (its removal is an exec too).
        if (!String(argv[2]).includes("verified() {")) return target.exec(argv, options);
        calls.push(options.mounts?.warm ?? "plain");
        if (calls.length === 1) return { stdout: Buffer.alloc(0), stderr: "", code: null, signal: "SIGTERM", timedOut: true, truncated: false };
        return target.exec(argv, options);
      };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const made = await repoCheckout({ workspace, repo: "acme/widgets", web: `file://${gh}`, branch: "agentrun/timeout", warm: () => ({ key: "repos/acme/widgets.warm" }) });
  assert.deepEqual(calls, ["repos/acme/widgets.warm"], "no second checkout exec");
  assert.match(made.note, /could not be checked out \(the fetch took more than \d+ s\)/, made.note);
  assert.equal(await base.stat("repo"), undefined, "nothing left in repo/");
});

test("a borrowing exec that lands its checkout and then runs out of time keeps the checkout: it is neither run again nor removed", { timeout: 60_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  pullRepo(gh, "acme/widgets");
  const disk = new FakeArchilDisk();
  const key = "repos/acme/widgets.warm";
  const ws = (run) => archilWorkspace(disk, `agents/acme-0123456789abcdef/runs/${run}/work`);
  const web = `file://${gh}`;
  const first = await repoCheckout({ workspace: ws("first"), repo: "acme/widgets", web, warm: () => ({ key }) });
  assert.equal(first.copy, "built", first.note);
  const base = ws("late");
  const calls = [];
  let held;
  const workspace = new Proxy(base, {
    get(target, prop) {
      if (prop === "exec") return async (argv, options) => {
        // The checkout's execs alone (its removal and the copy step are execs too).
        if (!String(argv[2]).includes("verified() {")) return target.exec(argv, options);
        calls.push(options.mounts?.warm ?? "plain");
        const ran = await target.exec(argv, options);
        // The checkout was laid whole, and then its exec's time ran out before it reported.
        return calls.length === 1 ? { ...ran, stdout: Buffer.alloc(0), code: null, signal: "SIGTERM", timedOut: true } : ran;
      };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const made = await repoCheckout({ workspace, repo: "acme/widgets", web, branch: "agentrun/late", warm: () => ({ key }), held: (part) => { held = part; } });
  await held.end();
  assert.deepEqual(calls, [key], "no second checkout exec");
  assert.match(made.note, /was checked out in repo\/, but its checkout output could not be read/, made.note);
  assert.equal(Buffer.from(await base.read("repo/.git/agentrun-complete")).toString(), Buffer.from(await base.read("repo/.git/agentrun-claim")).toString(), "marked once its command had answered");
  assert.equal(Buffer.from(await base.read("repo/.git/HEAD")).toString(), "ref: refs/heads/agentrun/late\n");
  assert.equal(Buffer.from(await base.read("repo/main.txt")).toString(), "base 1\n");
});

test("a borrow that is quick and a checkout of its tree that is slow land together: the steps after the borrow have the rest of the checkout's time, not a share of it", { timeout: 60_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  pullRepo(gh, "acme/widgets");
  const disk = new FakeArchilDisk();
  const key = "repos/acme/widgets.warm";
  const ws = (run) => archilWorkspace(disk, `agents/acme-0123456789abcdef/runs/${run}/work`);
  const web = `file://${gh}`;
  const first = await repoCheckout({ workspace: ws("first"), repo: "acme/widgets", web, warm: () => ({ key }) });
  assert.equal(first.copy, "built", first.note);
  const base = ws("big");
  const seen = [];
  const workspace = new Proxy(base, {
    get(target, prop) {
      if (prop === "exec") return (argv, options) => {
        if (argv[2] === COPY_SCRIPT) return target.exec(argv, options);
        seen.push({ timeout: options.timeoutMs, mounted: options.mounts?.warm !== undefined });
        // A big tree: its checkout into repo/ takes 3 s, past the borrow's share (2 s of 8), well inside the whole time.
        const changed = [...argv];
        assert.ok(changed[2].includes("place || exit 10"));
        changed[2] = changed[2].replace("place || exit 10", "sleep 3; place || exit 10");
        return target.exec(changed, options);
      };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const budget = 8_000;
  const made = await repoCheckout({ workspace, repo: "acme/widgets", web, branch: "agentrun/big", warm: () => ({ key }), timeoutMs: budget });
  assert.deepEqual(seen, [{ timeout: budget, mounted: true }], made.note);
  assert.deepEqual([made.warm, made.fetched], ["borrowed", 0], made.note);
  assert.equal(Buffer.from(await base.read("repo/.git/HEAD")).toString(), "ref: refs/heads/agentrun/big\n");
});

test("a checkout whose time is too short for a borrow of a second borrows nothing: one plain exec with the whole time, no copy step", { timeout: 60_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  pullRepo(gh, "acme/widgets");
  const disk = new FakeArchilDisk();
  const key = "repos/acme/widgets.warm";
  const ws = (run) => archilWorkspace(disk, `agents/acme-0123456789abcdef/runs/${run}/work`);
  const web = `file://${gh}`;
  const first = await repoCheckout({ workspace: ws("first"), repo: "acme/widgets", web, warm: () => ({ key }) });
  assert.equal(first.copy, "built", first.note);
  const base = ws("tiny");
  const seen = [];
  const workspace = new Proxy(base, {
    get(target, prop) {
      if (prop === "exec") return (argv, options) => {
        seen.push({ script: argv[2] === COPY_SCRIPT ? "copy" : "checkout", timeout: options.timeoutMs, mounted: options.mounts?.warm !== undefined });
        return target.exec(argv, options);
      };
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const budget = Math.floor(1_000 / BORROW_SHARE) - 1;
  const made = await repoCheckout({ workspace, repo: "acme/widgets", web, branch: "agentrun/tiny", warm: () => ({ key }), timeoutMs: budget });
  assert.deepEqual(seen, [{ script: "checkout", timeout: budget, mounted: false }], made.note);
  assert.deepEqual([made.warm, made.copy], ["none", "no-time"], made.note);
  assert.equal(Buffer.from(await base.read("repo/.git/HEAD")).toString(), "ref: refs/heads/agentrun/tiny\n");
});

test("a refresh removes temporary packs from interrupted refreshes", { timeout: 60_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  pullRepo(gh, "acme/widgets");
  const warm = join(dir, "warm");
  const web = `file://${gh}`;
  assert.equal((await checkout(dir, "first", { web, warm })).made.copy, "built");
  const pack = join(warm, "objects", "pack");
  writeFileSync(join(pack, ".pack-123.pack.Abc123"), "partial");
  writeFileSync(join(pack, ".pack-123.idx.Abc123"), "partial");
  writeFileSync(join(pack, "unrelated"), "keep");
  assert.equal((await checkout(dir, "second", { web, warm })).made.copy, "refreshed");
  assert.equal(existsSync(join(pack, ".pack-123.pack.Abc123")), false);
  assert.equal(existsSync(join(pack, ".pack-123.idx.Abc123")), false);
  assert.equal(readFileSync(join(pack, "unrelated"), "utf8"), "keep");
});

test("warmCopyOf: a folder of the run's Archil disk; none for a run folder of this machine (Mode 1), nor for a name the server never builds a path from", () => {
  const disk = new FakeArchilDisk();
  const archil = archilWorkspace(disk, "agents/a-0123456789abcdef/runs/r1/work");
  assert.deepEqual(warmCopyOf(archil, "acme/widgets", "app"), { key: "repos/acme/widgets.warm" });
  for (const repo of ["acme/..", "acme", "acme/a/b", "-x/y"]) assert.equal(warmCopyOf(archil, repo, "anonymous"), undefined, repo);
  assert.equal(warmCopyOf(localWorkspace(tmpdir()), "acme/widgets", "anonymous"), undefined);
});

test("Mode 1: a run's repository checkout through the claim is as it always was: one commit deep on the run's own branch, no copy step, nothing made under repos/", { timeout: 120_000 }, async (t) => {
  const { storeOn } = await import("./store-helpers.mjs");
  const { prCheckoutForClaim } = await import("../dist/runner/pr-checkout.js");
  const { store } = await storeOn(t);
  await store.agents.create({ id: "local", name: "local" }, { id: "rev-local", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id: "run-local", agentId: "local", revisionId: "rev-local" });
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  const { base } = pullRepo(gh, "acme/widgets", { shared: 20, ahead: 1, behind: 5 });
  const server = await gitHttp(t, gh);
  const data = join(dir, "data");
  const folder = join(data, "disk", "agents", "local-0123456789abcdef", "runs", "run-local", "work");
  await mkdir(folder, { recursive: true });
  const made = await prCheckoutForClaim({ store, sealKey: Buffer.alloc(32, 7), githubApi: "http://127.0.0.1:1", githubWeb: server.url, data }, "run-local", localWorkspace(folder), { input: { content: "x" }, repo: "acme/widgets" }, { hold: () => {} }, undefined, undefined, "repository");
  assert.equal(git(join(folder, CHECKOUT_DIR), "rev-parse", "HEAD"), base, made.note);
  assert.equal(git(join(folder, CHECKOUT_DIR), "symbolic-ref", "HEAD"), "refs/heads/agentrun/run-local");
  assert.equal(git(join(folder, CHECKOUT_DIR), "rev-list", "--count", "HEAD"), "1");
  assert.deepEqual([made.warm, made.copy], ["none", undefined], "no copy borrowed and no copy step");
  assert.equal(existsSync(join(data, "disk", "repos")), false, "nothing under repos/");
});

test("process-list checks read a ps listing past exec's 1 MiB default and still find a leftover process", async (t) => {
  const bin = await scratch(t);
  const web = "http://127.0.0.1:42424";
  const filler = `node            node --test-concurrency=8 ${"--some-long-flag=value ".repeat(4)}test/other-lane.test.mjs`;
  const leftoverArgs = `git fetch ${web}/acme/widgets.git`;
  const leftoverCommArgs = `git             ${leftoverArgs}`;
  // 25,000 filler lines (~3.8 MiB, well past Node's 1 MiB default), then a leftover copy-step process at the tail.
  writeFileSync(
    join(bin, "ps"),
    `#!/bin/sh\nyes '${filler}' | head -n 25000\ncase "$*" in\n  *comm=,args=*) printf '%s\\n' '${leftoverCommArgs}' ;;\n  *) printf '%s\\n' '${leftoverArgs}' ;;\nesac\n`,
    { mode: 0o755 },
  );
  const wasPath = process.env.PATH;
  t.after(() => {
    if (wasPath === undefined) delete process.env.PATH;
    else process.env.PATH = wasPath;
  });
  process.env.PATH = `${bin}:${wasPath ?? ""}`;
  assert.deepEqual(procsNaming(web), [leftoverArgs]);
  assert.deepEqual(copyProcsNaming(web), [leftoverCommArgs]);
  assert.deepEqual(procsNaming("http://127.0.0.1:59999"), []);
  assert.deepEqual(copyProcsNaming("http://127.0.0.1:59999"), []);
});
