// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): the run's repository kept as a full bare mirror at
// repos/<owner>/<name>.git on its workspace's disk (runner/repo-mirror.ts). Made once, fetched at each keep, branches and
// tags alone, never an object lost (a force-push's old commits and a deleted branch's stay), a token for that one
// repository (contents read) revoked after and in no file; fails closed with nothing run or nothing changed.
// Git's own HTTP server on loopback stands in for GitHub: no network. The mirror's folder stands in for the disk's, its
// exec run at its root as Archil's runs at the mount.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ARCHIL_VIEW } from "@parcha/agentrun-computer";
import { git, gitHttp, pullRepo } from "./fixtures/git-http.mjs";

const { generationKey, keepRepoMirror, mirrorKey } = await import("../dist/runner/repo-mirror.js");
const { localWorkspace } = await import("../dist/workspace/local.js");

async function scratch(t) {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "repo-mirror-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** acme/private behind a git server that takes only the token's header, a mint that gives that token and records each
 *  ask, and the mirror's folder on a disk under `dir` (made, as Archil's exec makes the folder it mounts). */
async function setup(t, dir) {
  const gh = join(dir, "gh");
  const pull = pullRepo(gh, "acme/private");
  const token = `ghs_${"M".repeat(36)}`;
  const authorization = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  const server = await gitHttp(t, gh, { authorization });
  const mints = [];
  const revoked = [];
  const held = [];
  const folder = join(dir, "disk", mirrorKey("acme/private"));
  await mkdir(folder, { recursive: true });
  const execs = [];
  const local = localWorkspace(folder);
  const workspace = { exec: (argv, options) => (execs.push({ argv, options }), local.exec(argv, options)) };
  return {
    server, pull, token, mints, revoked, held, folder, workspace, execs,
    secrets: [token, authorization, authorization.slice("Basic ".length)],
    access: {
      mint: async (target, permissions) => (mints.push({ target, permissions }), { ok: true, token, expires_at: Date.now() + 3600_000 }),
      revoke: async (gone) => void revoked.push(gone),
      hold: (secrets) => held.push(...secrets),
      web: server.url,
    },
  };
}

async function everyFile(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) if (entry.isFile()) out.push(await readFile(join(entry.parentPath, entry.name), "latin1"));
  return out.join("\n");
}

const refs = (bare) => git(bare, "for-each-ref", "--format=%(refname) %(objectname)").split("\n").filter(Boolean).sort();
const has = (bare, sha) => { try { git(bare, "cat-file", "-e", `${sha}^{commit}`); return true; } catch { return false; } };

test("mirrorKey: repos/<owner>/<name>.git for a name GitHub spells, none for any other", () => {
  assert.equal(mirrorKey("acme/private"), "repos/acme/private.git");
  for (const bad of ["acme", "acme/..", "../x/y", "acme/a b", "-acme/x", "a/b/c"]) assert.equal(mirrorKey(bad), undefined, bad);
});

test("every mirror key, each generation's too, is under repos/, one of the folders a pane reads at /ws: a clone's alternates keep resolving", () => {
  assert.ok(ARCHIL_VIEW.includes("for name in desk repos; do"), "the view's folders");
  for (const repo of ["acme/private", "a-b/.github", "Acme/repos"]) {
    for (const key of [mirrorKey(repo), ...[0, 1, 12].map((gen) => generationKey(repo, gen))]) assert.match(key, /^repos\/[^/]+\/[^/]+\.git(@[1-9][0-9]*)?$/, key);
  }
});

test("the mirror is made, then fetched: branches and tags alone, HEAD on the default branch, no object ever lost, auto gc off, a token for the one repository (contents read) revoked after each keep and in no file", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const s = await setup(t, dir);
  const first = await keepRepoMirror({ workspace: s.workspace, repo: "acme/private", ...s.access });
  assert.equal(first.ok, true, first.why);
  assert.equal(first.made, true);
  assert.equal(first.branch, "main");
  assert.ok(first.kib > 0 && first.packs >= 1, JSON.stringify(first));
  assert.equal(git(s.folder, "rev-parse", "--is-bare-repository"), "true");
  assert.equal(git(s.folder, "symbolic-ref", "HEAD"), "refs/heads/main");
  assert.deepEqual(refs(s.folder), refs(s.pull.bare), "every branch and tag of origin's, nothing else");
  assert.equal(git(s.folder, "config", "gc.auto"), "0");
  assert.equal(git(s.folder, "config", "gc.pruneExpire"), "never");
  assert.equal(git(s.folder, "remote", "get-url", "origin"), `${s.server.url}/acme/private.git`, "a plain URL, no credential");
  assert.deepEqual(s.mints, [{ target: { repo: "acme/private" }, permissions: { contents: "read" } }]);
  assert.deepEqual(s.revoked, [s.token]);
  assert.ok(s.held.includes(s.token), "held by the redactor before it was used");
  assert.equal(s.execs[0].options.secretStdin, true, "its stdin marked secret: an Archil exec carries it in its line, never staged on the disk");
  const left = await everyFile(s.folder);
  for (const secret of s.secrets) assert.ok(!left.includes(secret), "no file of the mirror holds the token");

  // GitHub moves on: main gains a commit, feature is force-pushed back one, a branch is deleted, a tag and a pull ref are made.
  const work = join(dir, "work");
  git(dir, "clone", "-q", s.pull.bare, work);
  git(work, "commit", "-q", "--allow-empty", "-m", "later");
  git(work, "push", "-q", "origin", "main");
  git(s.pull.bare, "update-ref", "refs/heads/feature", `${s.pull.head}~1`);
  git(s.pull.bare, "branch", "gone", s.pull.mergeBase);
  git(s.pull.bare, "tag", "v1", s.pull.base);
  git(s.pull.bare, "update-ref", "refs/pull/1/head", s.pull.head);
  const again = await keepRepoMirror({ workspace: s.workspace, repo: "acme/private", ...s.access });
  assert.equal(again.ok, true, again.why);
  assert.equal(again.made, false, "fetched, not made");
  git(s.pull.bare, "branch", "-D", "gone");
  const third = await keepRepoMirror({ workspace: s.workspace, repo: "acme/private", ...s.access });
  assert.equal(third.ok, true, third.why);
  assert.equal(git(s.folder, "rev-parse", "refs/heads/main"), git(work, "rev-parse", "HEAD"), "main's new tip");
  assert.equal(git(s.folder, "rev-parse", "refs/heads/feature"), git(s.pull.bare, "rev-parse", "feature"), "the force-push taken");
  assert.equal(git(s.folder, "rev-parse", "refs/tags/v1"), s.pull.base);
  assert.ok(!refs(s.folder).some((line) => line.startsWith("refs/pull/")), "never GitHub's pull refs");
  assert.ok(!refs(s.folder).some((line) => line.startsWith("refs/heads/gone ")), "a deleted branch's ref leaves");
  assert.ok(has(s.folder, s.pull.head), "the force-push's old tip is still there");
  assert.equal(s.revoked.length, 3, "each keep's token revoked");

  // What the mirror is for (4b-2): a clone that borrows its objects.
  const pane = join(dir, "pane");
  git(dir, "clone", "-q", "--shared", s.folder, pane);
  assert.equal(git(pane, "rev-parse", "HEAD"), git(work, "rev-parse", "HEAD"));
  assert.ok(readFileSync(join(pane, ".git", "objects", "info", "alternates"), "utf8").includes(s.folder));
});

test("a fetch cut short leaves a half-written pack, which the next keep removes; a folder holding anything that is no bare repository is left as it is", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const s = await setup(t, dir);
  assert.equal((await keepRepoMirror({ workspace: s.workspace, repo: "acme/private", ...s.access })).ok, true);
  writeFileSync(join(s.folder, "objects", "pack", "tmp_pack_cut"), "half");
  assert.equal((await keepRepoMirror({ workspace: s.workspace, repo: "acme/private", ...s.access })).ok, true);
  assert.ok(!readdirSync(join(s.folder, "objects", "pack")).includes("tmp_pack_cut"));

  const other = join(dir, "disk", "repos", "acme", "other.git");
  await mkdir(other, { recursive: true });
  writeFileSync(join(other, "notes.md"), "someone's\n");
  const kept = await keepRepoMirror({ workspace: localWorkspace(other), repo: "acme/private", ...s.access });
  assert.equal(kept.ok, false);
  assert.match(kept.why, /holds notes\.md, which is no mirror of the server's/);
  assert.deepEqual(readdirSync(other), ["notes.md"], "nothing written");
});

test("fails closed: no App or no token, nothing runs; GitHub refusing the fetch updates no ref and says why without the token", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const s = await setup(t, dir);
  const none = await keepRepoMirror({ workspace: s.workspace, repo: "acme/private", web: s.server.url });
  assert.equal(none.ok, false);
  assert.match(none.why, /no GitHub App/);
  const refused = await keepRepoMirror({ workspace: s.workspace, repo: "acme/private", web: s.server.url, mint: async () => ({ ok: false, reason: "not_installed" }) });
  assert.equal(refused.ok, false);
  assert.match(refused.why, /not installed on acme\/private/);
  assert.equal(s.execs.length, 0, "no exec without a token");

  const wrong = `ghs_${"W".repeat(36)}`;
  const failed = await keepRepoMirror({ workspace: s.workspace, repo: "acme/private", ...s.access, mint: async () => ({ ok: true, token: wrong, expires_at: Date.now() + 3600_000 }) });
  assert.equal(failed.ok, false);
  assert.match(failed.why, /named no default branch|could not be fetched/);
  assert.ok(!failed.why.includes(wrong));
  assert.deepEqual(readdirSync(join(s.folder, "refs", "heads")), [], "no ref");
});

test("past MIRROR_PACKS packs, a keep rolls the small ones together and loses no object: a commit only a force-push left behind is still there", { timeout: 180_000 }, async (t) => {
  const { MIRROR_PACKS } = await import("../dist/runner/repo-mirror.js");
  const dir = await scratch(t);
  const s = await setup(t, dir);
  const keep = async () => {
    const kept = await keepRepoMirror({ workspace: s.workspace, repo: "acme/private", ...s.access });
    assert.equal(kept.ok, true, kept.why);
    return kept;
  };
  await keep();
  const work = join(dir, "work");
  git(dir, "clone", "-q", s.pull.bare, work);
  git(work, "commit", "-q", "--allow-empty", "-m", "only a force-push keeps this");
  const orphan = git(work, "rev-parse", "HEAD");
  git(work, "push", "-q", "origin", "HEAD:refs/heads/tmp");
  await keep();
  git(s.pull.bare, "branch", "-D", "tmp");
  // The later history leaves the orphan out: main moves on from where it was before it.
  git(work, "reset", "-q", "--hard", "HEAD~1");
  let last;
  for (let i = 0; i <= MIRROR_PACKS; i++) {
    git(work, "commit", "-q", "--allow-empty", "-m", `later ${i}`);
    git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
    if (i === MIRROR_PACKS - 1) assert.equal(git(s.folder, "for-each-ref", "--contains", orphan), "", "no ref of the mirror reaches the orphan before the repack");
    last = await keep();
  }
  assert.ok(last.packs <= MIRROR_PACKS, `rolled together: ${last.packs} packs`);
  assert.equal(readdirSync(join(s.folder, "objects", "pack")).filter((name) => name.endsWith(".pack")).length, last.packs);
  assert.ok(has(s.folder, orphan), "the force-push's commit survived the repack");
  assert.ok(has(s.folder, s.pull.head), "and the first fetch's");
  git(s.folder, "fsck", "--no-dangling", "--connectivity-only");
});
