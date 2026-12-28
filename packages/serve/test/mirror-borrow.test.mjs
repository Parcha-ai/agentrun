// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): a workspace's clone borrows from the repository's mirror on its
// workspace disk (runner/agent-repo.ts, alternates at /ws/<key>/objects), a push from it carries the borrowed objects
// through the server's own mount of the mirror, and the mirror is bounded in generations (runner/repo-mirror.ts
// keepMirrors): a fresh one past MIRROR_GROWTH times its size when made, an old one removed only when no workspace names
// it, so a pane that borrows from an old one keeps working.
// The disk is a folder: an exec runs at its folder as Archil's runs at the mount, and the two paths an exec on Archil and
// a pane see the mirror at (/mnt/archil/mirror, /ws/<key>) are this folder's own here. Git's HTTP server stands in for
// GitHub: no network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { git, gitHttp, pullRepo } from "./fixtures/git-http.mjs";

const { cloneAgentRepo, pushBranch, borrowedMirror } = await import("../dist/runner/agent-repo.js");
const { keepMirrors, keepRepoMirror, generationKey, MIRROR_GROWTH } = await import("../dist/runner/repo-mirror.js");
const { localWorkspace } = await import("../dist/workspace/local.js");

async function scratch(t) {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "mirror-borrow-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** acme/private behind a token-checking git server, a mint for it, and a disk folder whose folders open as Workspaces
 *  that are not local ones (an Archil disk's): an exec's mounts land at their folders on this disk, and each mention of
 *  /mnt/archil/<name> or /ws in its argv is this disk's path, as the exec and the pane would read it. */
async function setup(t, dir) {
  const gh = join(dir, "gh");
  const pull = pullRepo(gh, "acme/private");
  for (const [key, value] of [["http.receivepack", "true"], ["uploadpack.allowFilter", "true"], ["uploadpack.allowAnySHA1InWant", "true"]]) git(pull.bare, "config", key, value);
  const token = `ghs_${"B".repeat(36)}`;
  const authorization = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  const server = await gitHttp(t, gh, { authorization });
  const disk = join(dir, "disk");
  const execs = [];
  const open = (key) => {
    const folder = join(disk, key);
    mkdirSync(folder, { recursive: true });
    const local = localWorkspace(folder);
    const workspace = {};
    for (const name of ["read", "write", "stat", "list", "mkdir", "remove"]) workspace[name] = (...args) => local[name](...args);
    workspace.exec = (argv, options) => {
      execs.push({ key, argv, options });
      const at = (path) => Object.entries(options.mounts ?? {}).reduce((p, [name, to]) => p.replace(`/mnt/archil/${name}`, join(disk, to)), path).replace(/^\/ws\//, `${disk}/`);
      const { mounts, ...rest } = options;
      return local.exec(argv.map(at), rest);
    };
    return workspace;
  };
  return {
    pull, server, disk, open, execs,
    access: {
      mint: async () => ({ ok: true, token, expires_at: Date.now() + 3600_000 }),
      revoke: async () => {},
      hold: () => {},
      web: server.url,
    },
  };
}

test("a clone borrows from the workspace's mirror: alternates at /ws/<key>/objects, the mirror's default branch, no token, the whole history", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const s = await setup(t, dir);
  const kept = await keepMirrors({ ...s.access, repo: "acme/private", open: s.open });
  assert.equal(kept.current, "repos/acme/private.git", kept.said.join("; "));
  let minted = 0;
  const workspace = s.open("agents/a/workspace");
  const made = await cloneAgentRepo({ ...s.access, mint: async (...a) => (minted++, s.access.mint(...a)), workspace, repo: "acme/private", mirror: kept.current });
  assert.equal(made.cloned, true, made.note);
  assert.match(made.note, /borrows every object from the workspace's mirror of the repository at \/ws\/repos\/acme\/private\.git/);
  assert.equal(minted, 0, "no token: nothing is fetched from GitHub");
  const [clone, land] = s.execs.slice(-2);
  assert.equal(land.options.mounts, undefined, "the rename that puts its .git in place borrows nothing");
  assert.deepEqual(clone.options.mounts, { mirror: "repos/acme/private.git" });
  assert.deepEqual(clone.argv.slice(-2), ["/mnt/archil/mirror", "/ws/repos/acme/private.git"], "the exec reads its own mount, the pane /ws");
  const folder = join(s.disk, "agents/a/workspace");
  assert.equal(readFileSync(join(folder, ".git/objects/info/alternates"), "utf8").trim(), `${s.disk}/repos/acme/private.git/objects`, "alternates name the mirror as the pane reads it");
  assert.equal(git(folder, "rev-parse", "HEAD"), s.pull.base);
  assert.equal(git(folder, "rev-list", "--count", "HEAD"), "5", "the whole history");
  assert.throws(() => git(folder, "config", "--get", "remote.origin.promisor"), "no partial clone: no promisor remote");
  git(folder, "fsck", "--connectivity-only", "--no-dangling");
});

test("with no mirror (none yet, or a keep that failed), the clone is today's partial clone from GitHub", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const s = await setup(t, dir);
  const none = await keepMirrors({ repo: "acme/private", open: s.open, web: s.server.url });
  assert.equal(none.current, undefined, "no App: no mirror");
  const made = await cloneAgentRepo({ ...s.access, workspace: s.open("agents/a/workspace"), repo: "acme/private", ...(none.current ? { mirror: none.current } : {}) });
  assert.equal(made.cloned, true, made.note);
  assert.match(made.note, /partial clone/);
  assert.equal(git(join(s.disk, "agents/a/workspace"), "config", "remote.origin.partialclonefilter"), "blob:none");
});

/** `workspace` with a git first in its exec's PATH that takes every folder for another user's (git's own switch), its
 *  caller's repository named outright, as a repository git is told of is never asked whose it is. */
function othersMirror(dir, workspace) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\n[ -d .git ] && export GIT_DIR="$PWD/.git" GIT_WORK_TREE="$PWD"\nGIT_TEST_ASSUME_DIFFERENT_OWNER=1 exec ${real} "$@"\n`, { mode: 0o755 });
  return { ...workspace, exec: (argv, options) => workspace.exec(argv, { ...options, env: { ...options.env, PATH: `${bin}:${options.env.PATH}` } }) };
}

/** The clones among `s.execs` (their scripts' own words), and access that counts its tokens and lines. */
const clonesOf = (s) => s.execs.filter(({ argv }) => /mirror=\$\{6:-\} borrow=/.test(argv[2]));
function counted(s) {
  const seen = { minted: 0, held: [], revoked: [], said: [], order: [] };
  return {
    seen,
    access: {
      ...s.access,
      mint: async (...a) => (seen.minted++, s.access.mint(...a)),
      hold: (secrets) => { seen.held.push(...secrets); seen.order.push("hold"); },
      revoke: async (token) => { seen.revoked.push(token); seen.order.push("revoke"); },
      say: (line) => seen.said.push(line),
    },
  };
}
const nothingLeft = (folder) => assert.deepEqual(readdirSync(folder).filter((name) => name.startsWith(".git")), [], "nothing of a clone is left");

test("a clone borrows from a mirror whose folder is another user's", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const s = await setup(t, dir);
  const kept = await keepMirrors({ ...s.access, repo: "acme/private", open: s.open });
  const { seen, access } = counted(s);
  const made = await cloneAgentRepo({ ...access, workspace: othersMirror(dir, s.open("agents/a/workspace")), repo: "acme/private", mirror: kept.current });
  assert.match(made.note, /borrows every object from the workspace's mirror/);
  assert.equal(made.cloned, true);
  assert.deepEqual([seen.minted, seen.said, clonesOf(s).length], [0, [], 1], "one clone, no token");
  const folder = join(s.disk, "agents/a/workspace");
  assert.equal(git(folder, "rev-parse", "HEAD"), s.pull.base);
  assert.equal(git(folder, "rev-parse", "refs/remotes/origin/main"), s.pull.base);
  assert.equal(git(folder, "rev-list", "--count", "HEAD"), "5", "the whole history");
  assert.equal(git(folder, "status", "--porcelain"), "");
});

/** How a borrow fails: what is done to the mirror, or to the workspace's exec. */
const FAILS = {
  "no HEAD": (mirror) => rmSync(join(mirror, "HEAD")),
  "a branch with no commit": (mirror) => { rmSync(join(mirror, "packed-refs"), { force: true }); rmSync(join(mirror, "refs/heads"), { recursive: true }); mkdirSync(join(mirror, "refs/heads")); },
  "a commit the mirror has not": (mirror) => { rmSync(join(mirror, "packed-refs"), { force: true }); mkdirSync(join(mirror, "refs/heads"), { recursive: true }); writeFileSync(join(mirror, "refs/heads/main"), `${"1".repeat(40)}\n`); },
  "no objects": (mirror) => { renameSync(join(mirror, "objects"), join(mirror, "gone")); mkdirSync(join(mirror, "objects")); },
};
for (const [what, spoil] of Object.entries(FAILS)) {
  test(`a clone that cannot borrow from the mirror (${what}) is made from GitHub, once: its token held before it is used and revoked`, { timeout: 120_000 }, async (t) => {
    const dir = await scratch(t);
    const s = await setup(t, dir);
    const kept = await keepMirrors({ ...s.access, repo: "acme/private", open: s.open });
    spoil(join(s.disk, kept.current));
    const { seen, access } = counted(s);
    const made = await cloneAgentRepo({ ...access, workspace: s.open("agents/a/workspace"), repo: "acme/private", mirror: kept.current });
    assert.equal(made.cloned, true, made.note);
    assert.match(made.note, /partial clone/);
    assert.deepEqual([seen.minted, seen.revoked.length, clonesOf(s).length], [1, 1, 2]);
    assert.deepEqual(seen.order, ["hold", "revoke"]);
    assert.equal(seen.said.length, 1, seen.said.join("; "));
    assert.match(seen.said[0], /did not borrow from the workspace's mirror, so it is made from GitHub: exit 1[0-3]/);
    const folder = join(s.disk, "agents/a/workspace");
    assert.equal(git(folder, "rev-parse", "HEAD"), s.pull.base);
    assert.equal(existsSync(join(folder, ".git/objects/info/alternates")), false, "it borrows nothing");
  });
}

test("a borrowing clone whose command could not run: what it left in the workspace goes before GitHub is asked", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const s = await setup(t, dir);
  const kept = await keepMirrors({ ...s.access, repo: "acme/private", open: s.open });
  const { seen, access } = counted(s);
  const open = s.open("agents/a/workspace");
  const folder = join(s.disk, "agents/a/workspace");
  let atSecond;
  const workspace = { ...open, exec: async (argv, options) => {
    if (options.mounts) {
      mkdirSync(join(folder, `.git.agentrun-${argv[6]}/objects`), { recursive: true });
      throw new Error("the exec was lost");
    }
    atSecond ??= readdirSync(folder);
    return open.exec(argv, options);
  } };
  const made = await cloneAgentRepo({ ...access, workspace, repo: "acme/private", mirror: kept.current });
  assert.equal(made.cloned, true, made.note);
  assert.deepEqual(atSecond, [], "the first try's folder is gone");
  assert.match(seen.said[0], /its command could not run: the exec was lost/);

  const other = s.open("agents/b/workspace");
  const stuck = { ...other, exec: async () => { throw new Error("the exec was lost"); }, remove: async () => { throw new Error("busy"); } };
  const before = seen.minted;
  const none = await cloneAgentRepo({ ...access, workspace: stuck, repo: "acme/private", mirror: kept.current });
  assert.equal(none.cloned, false);
  assert.match(none.note, /could not be removed: busy/);
  assert.equal(seen.minted, before, "no second try over what could not be removed");
});

test("neither the mirror nor GitHub gives the repository (GitHub refuses, or the run has no token): two tries, no third, nothing of it in the workspace, and GitHub is what is named", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const s = await setup(t, dir);
  const kept = await keepMirrors({ ...s.access, repo: "acme/private", open: s.open });
  rmSync(join(s.disk, kept.current, "HEAD"));
  for (const [name, mint] of [["refused", async () => ({ ok: true, token: "ghs_wrong", expires_at: Date.now() + 3600_000 })], ["none", async () => ({ ok: false, reason: "no_token", message: "the hook gave no token" })]]) {
    const { access } = counted(s);
    const before = clonesOf(s).length;
    const made = await cloneAgentRepo({ ...access, mint, workspace: s.open(`agents/${name}/workspace`), repo: "acme/private", mirror: kept.current });
    assert.equal(made.cloned, false, made.note);
    assert.ok(made.note.includes(`${s.server.url}/acme/private named no default branch`), made.note);
    assert.equal(clonesOf(s).length - before, 2);
    const folder = join(s.disk, `agents/${name}/workspace`);
    assert.deepEqual(readdirSync(folder), [], "none of its files");
    nothingLeft(folder);
  }
});

test("a borrowing clone the workspace's own file is in the way of, one cut by its time, and one that finds a .git: no second try", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const s = await setup(t, dir);
  const kept = await keepMirrors({ ...s.access, repo: "acme/private", open: s.open });
  const { seen, access } = counted(s);
  const file = git(s.pull.bare, "ls-tree", "--name-only", "-r", "main").split("\n")[0];
  const held = s.open("agents/held/workspace");
  mkdirSync(join(s.disk, "agents/held/workspace", file, ".."), { recursive: true });
  writeFileSync(join(s.disk, "agents/held/workspace", file), "the agent's own\n");
  const clash = await cloneAgentRepo({ ...access, workspace: held, repo: "acme/private", mirror: kept.current });
  assert.match(clash.note, /the workspace already holds/);
  assert.equal(readFileSync(join(s.disk, "agents/held/workspace", file), "utf8"), "the agent's own\n");

  const ended = (code, more = {}) => ({ code, signal: undefined, timedOut: false, stdout: new Uint8Array(), stderr: "", ...more });
  let execs = 0;
  const answers = (name, answer, before = () => {}) => ({ ...s.open(`agents/${name}/workspace`), exec: async () => (execs++, before(join(s.disk, `agents/${name}/workspace`)), answer) });
  const slow = await cloneAgentRepo({ ...access, workspace: answers("slow", ended(undefined, { timedOut: true })), repo: "acme/private", mirror: kept.current });
  assert.match(slow.note, /it took more than/);
  for (const [code, words] of [[15, /came into the workspace/], [16, /could not give its files their names/]]) {
    const got = await cloneAgentRepo({ ...access, workspace: answers(`own-${code}`, ended(code)), repo: "acme/private", mirror: kept.current });
    assert.match(got.note, words);
  }
  const stands = await cloneAgentRepo({ ...access, workspace: answers("stands", ended(11), (folder) => { mkdirSync(join(folder, ".git"), { recursive: true }); writeFileSync(join(folder, ".git/HEAD"), "ref: refs/heads/main\n"); }), repo: "acme/private", mirror: kept.current });
  assert.match(stands.note, /It holds a git repository/);
  assert.equal(execs, 4, "one command each");
  assert.deepEqual([seen.minted, seen.said], [0, []]);
});

test("a stop during a borrowing clone, or between it and the clone from GitHub, ends both: a token made by then is held and revoked, and no command gets it", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const s = await setup(t, dir);
  const kept = await keepMirrors({ ...s.access, repo: "acme/private", open: s.open });
  rmSync(join(s.disk, kept.current, "HEAD"));
  const { seen, access } = counted(s);
  const during = new AbortController();
  const first = s.open("agents/a/workspace");
  await assert.rejects(cloneAgentRepo({ ...access, signal: during.signal, workspace: { ...first, exec: async (...a) => { const got = await first.exec(...a); during.abort(new Error("stopped")); return got; } }, repo: "acme/private", mirror: kept.current }), /stopped/);
  assert.deepEqual([seen.minted, seen.order], [0, []], "no token is made after a stop");
  const between = new AbortController();
  const before = clonesOf(s).length;
  await assert.rejects(cloneAgentRepo({ ...access, signal: between.signal, mint: async (...a) => { const got = await access.mint(...a); between.abort(new Error("stopped")); return got; }, workspace: s.open("agents/b/workspace"), repo: "acme/private", mirror: kept.current }), /stopped/);
  assert.equal(clonesOf(s).length - before, 1, "the second command never went out");
  assert.deepEqual([seen.minted, seen.order], [1, ["hold", "revoke"]]);
  for (const name of ["a", "b"]) nothingLeft(join(s.disk, `agents/${name}/workspace`));
});

test("a push from a borrowing workspace carries the borrowed objects through the server's own mount of its mirror, never a path the agent wrote", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const s = await setup(t, dir);
  const kept = await keepMirrors({ ...s.access, repo: "acme/private", open: s.open });
  const workspace = s.open("agents/a/workspace");
  assert.equal((await cloneAgentRepo({ ...s.access, workspace, repo: "acme/private", mirror: kept.current })).cloned, true);
  const folder = join(s.disk, "agents/a/workspace");
  // The pane sees the mirror at /ws; the file names that path. Here, its own folder's path as written by the clone above.
  writeFileSync(join(folder, ".git/objects/info/alternates"), "/ws/repos/acme/private.git/objects\n");
  assert.equal(await borrowedMirror(workspace, "acme/private"), "repos/acme/private.git");
  writeFileSync(join(folder, "work.txt"), "the agent's\n");
  // git in the pane, as the pane runs it: its alternates at the mirror's real path here.
  writeFileSync(join(folder, ".git/objects/info/alternates"), `${s.disk}/repos/acme/private.git/objects\n`);
  git(folder, "checkout", "-q", "-b", "feature-x");
  git(folder, "add", "work.txt");
  git(folder, "commit", "-q", "-m", "work");
  writeFileSync(join(folder, ".git/objects/info/alternates"), "/ws/repos/acme/private.git/objects\n");
  const asked = s.server.seen.length;
  const pushed = await pushBranch({ ...s.access, workspace, repo: "acme/private", where: "disk" });
  assert.equal(pushed.ok, true, pushed.text);
  // One upload-pack request, the default branch's ls-refs; an object the copy lacked would be a second, a fetch. (Without
  // the mirror's alternates the copy lacks the base's objects and the push fails.)
  assert.equal(s.server.seen.slice(asked).filter((request) => request.method === "POST" && request.url.includes("git-upload-pack")).length, 1, "nothing fetched from GitHub: the copy borrowed from the mirror");
  const push = s.execs.at(-1);
  assert.deepEqual(push.options.mounts, { mirror: "repos/acme/private.git" }, "the server's own mount of the mirror the workspace names");
  assert.equal(git(s.pull.bare, "rev-parse", "refs/heads/feature-x"), git(folder, "rev-parse", "HEAD"));

  for (const named of ["/tmp/elsewhere/objects", "/ws/repos/other/repo.git/objects", "/ws/repos/acme/private.git/../../other.git/objects", "/ws/repos/acme/private.gitx/objects", "/ws/repos/acme/private.git@0/objects"]) {
    writeFileSync(join(folder, ".git/objects/info/alternates"), `${named}\n`);
    assert.equal(await borrowedMirror(workspace, "acme/private"), undefined, named);
  }
  writeFileSync(join(folder, ".git/objects/info/alternates"), "/ws/repos/acme/private.git@3/objects\n");
  assert.equal(await borrowedMirror(workspace, "acme/private"), "repos/acme/private.git@3");
});

test("a push copied out to this machine (the pane's sandbox holds the folder) from a borrowing workspace fetches what it lacks from origin with the push's token: a branch with no commit of its own, HEAD a borrowed commit", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const s = await setup(t, dir);
  const kept = await keepMirrors({ ...s.access, repo: "acme/private", open: s.open });
  const workspace = s.open("agents/a/workspace");
  assert.equal((await cloneAgentRepo({ ...s.access, workspace, repo: "acme/private", mirror: kept.current })).cloned, true);
  const folder = join(s.disk, "agents/a/workspace");
  git(folder, "checkout", "-q", "-b", "feature-y");
  writeFileSync(join(folder, ".git/objects/info/alternates"), "/ws/repos/acme/private.git/objects\n");
  const pushed = await pushBranch({ ...s.access, workspace, repo: "acme/private", where: "copy" });
  assert.equal(pushed.ok, true, pushed.text);
  assert.equal(git(s.pull.bare, "rev-parse", "refs/heads/feature-y"), s.pull.base, "the borrowed HEAD, pushed");
});

test(`past ${MIRROR_GROWTH} times its size when made, a keep makes the next generation; an old one a pane borrows from is kept and the pane keeps working; once none does, it is removed`, { timeout: 180_000 }, async (t) => {
  const dir = await scratch(t);
  const s = await setup(t, dir);
  const work = join(dir, "work");
  git(dir, "clone", "-q", s.pull.bare, work);
  const grow = (mib) => {
    writeFileSync(join(work, `blob-${mib}.bin`), randomBytes(mib * 1024 * 1024));
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", `grow ${mib}`);
    git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
  };
  const keep = async () => {
    const kept = await keepMirrors({ ...s.access, repo: "acme/private", open: s.open });
    assert.ok(kept.current, kept.said.join("; "));
    return kept;
  };
  assert.equal((await keep()).current, generationKey("acme/private", 0));
  // A pane borrows from generation 0.
  const workspace = s.open("agents/a/workspace");
  assert.equal((await cloneAgentRepo({ ...s.access, workspace, repo: "acme/private", mirror: generationKey("acme/private", 0) })).cloned, true);
  const pane = join(s.disk, "agents/a/workspace");
  const paneAlternates = join(pane, ".git/objects/info/alternates");
  const asPane = () => writeFileSync(paneAlternates, `${s.disk}/repos/acme/private.git/objects\n`);
  const asWritten = () => writeFileSync(paneAlternates, "/ws/repos/acme/private.git/objects\n");
  // On the disk the file names /ws (what keepMirrors reads); git here reads the folder's own path (asPane).
  asWritten();

  grow(2);
  assert.equal((await keep()).current, generationKey("acme/private", 1), "generation 1 made past the growth bound");
  grow(8);
  const third = await keep();
  assert.equal(third.current, generationKey("acme/private", 2), third.said.join("; "));
  assert.ok(third.said.some((line) => /repos\/acme\/private\.git kept: a workspace borrows from it/.test(line)), third.said.join("; "));
  assert.ok(readFileSync(join(s.disk, "repos/acme/private.git/HEAD"), "utf8").length > 0, "generation 0 is still there");
  asPane();
  assert.equal(git(pane, "rev-list", "--count", "HEAD"), "5", "the pane's history still reads through generation 0");
  git(pane, "fsck", "--connectivity-only", "--no-dangling");
  git(pane, "status", "--porcelain");

  // The pane stops borrowing (its objects copied in): generation 0 goes at the next keep; generation 1 stays (one behind).
  git(pane, "repack", "-q", "-a", "-d");
  rmSync(paneAlternates);
  const fifth = await keep();
  assert.ok(fifth.said.some((line) => /removed repos\/acme\/private\.git: no workspace borrows from it/.test(line)), fifth.said.join("; "));
  assert.throws(() => readFileSync(join(s.disk, "repos/acme/private.git/HEAD")), "generation 0 is gone");
  assert.ok(readFileSync(join(s.disk, "repos/acme/private.git@1/HEAD"), "utf8").length > 0, "generation 1 is kept: one behind the newest");
  git(pane, "fsck", "--connectivity-only", "--no-dangling");
});

test("a mirror keep opens no disk folder until the run has a repository token", async () => {
  for (const mint of [undefined, async () => ({ ok: false, reason: "withheld", message: "unavailable" }), async () => { throw new Error("offline"); }]) {
    const opened = [];
    const open = (key) => {
      opened.push(key);
      return { list: async () => [] };
    };
    const kept = await keepMirrors({ repo: "acme/widgets", mint, open });
    assert.equal(kept.current, undefined);
    assert.deepEqual(opened, []);
  }
});

test("the mirror token is revoked even when the disk cannot be opened", async () => {
  const revoked = [];
  const kept = await keepMirrors({
    repo: "acme/widgets",
    mint: async () => ({ ok: true, token: "example", expires_at: Date.now() + 3600_000 }),
    revoke: async (token) => void revoked.push(token),
    open: () => { throw new Error("disk unavailable"); },
  });
  assert.equal(kept.current, undefined);
  assert.deepEqual(revoked, ["example"]);
});

test("a private repository's mirror in two generations: a later run with no usable token (none, or a mint that gives none) borrows no generation, so its workspace holds none of the repository; a run with a token still borrows the one it fetched", { timeout: 180_000 }, async (t) => {
  const dir = await scratch(t);
  const s = await setup(t, dir);
  const work = join(dir, "work");
  git(dir, "clone", "-q", s.pull.bare, work);
  writeFileSync(join(work, "blob.bin"), randomBytes(2 * 1024 * 1024));
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "grow");
  git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
  const tip = git(work, "rev-parse", "HEAD");
  // A run with the token keeps generation 0, then (past the growth bound) generation 1: two whole generations on the disk.
  assert.equal((await keepMirrors({ ...s.access, repo: "acme/private", open: s.open })).current, generationKey("acme/private", 0));
  writeFileSync(join(work, "blob2.bin"), randomBytes(4 * 1024 * 1024));
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", "grow more");
  git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
  const second = await keepMirrors({ ...s.access, repo: "acme/private", open: s.open });
  assert.equal(second.current, generationKey("acme/private", 1), second.said.join("; "));
  assert.ok(readFileSync(join(s.disk, "repos/acme/private.git/HEAD"), "utf8").length > 0, "generation 0 is still on the disk");

  // Later runs that can't reach the repository themselves: no mint at all, and a mint that gives no token.
  const noToken = [
    ["no mint", {}],
    ["a mint that gives no token", { mint: async () => ({ ok: false, reason: "no_token", message: "the hook gave no token" }) }],
  ];
  for (const [i, [what, access]] of noToken.entries()) {
    const kept = await keepMirrors({ ...access, web: s.server.url, repo: "acme/private", open: s.open });
    assert.equal(kept.current, undefined, `${what}: the failed keep falls back to no older generation (${kept.said.join("; ")})`);
    const at = `agents/none-${i}/workspace`;
    const made = await cloneAgentRepo({ ...access, web: s.server.url, workspace: s.open(at), repo: "acme/private", ...(kept.current ? { mirror: kept.current } : {}) });
    assert.equal(made.cloned, false, `${what}: nothing cloned (${made.note})`);
    const folder = join(s.disk, at);
    assert.throws(() => readFileSync(join(folder, ".git/objects/info/alternates")), `${what}: no alternates to any mirror`);
    assert.throws(() => git(folder, "cat-file", "-e", tip), `${what}: none of the repository's objects in the workspace`);
    assert.throws(() => readFileSync(join(folder, "blob.bin")), `${what}: none of its files`);
  }

  // A run with the token still borrows: the generation its own keep fetched.
  const kept = await keepMirrors({ ...s.access, repo: "acme/private", open: s.open });
  assert.equal(kept.current, generationKey("acme/private", 1), kept.said.join("; "));
  const made = await cloneAgentRepo({ ...s.access, workspace: s.open("agents/with/workspace"), repo: "acme/private", mirror: kept.current });
  assert.equal(made.cloned, true, made.note);
  assert.match(made.note, /borrows every object from the workspace's mirror/);
  const folder = join(s.disk, "agents/with/workspace");
  assert.equal(readFileSync(join(folder, ".git/objects/info/alternates"), "utf8").trim(), `${s.disk}/repos/acme/private.git@1/objects`);
  assert.equal(git(folder, "rev-parse", "HEAD"), git(work, "rev-parse", "HEAD"));
});

test("a mirror made before generations (no size when made) takes its size at the next keep as its baseline", { timeout: 60_000 }, async (t) => {
  const dir = await scratch(t);
  const s = await setup(t, dir);
  const first = await keepRepoMirror({ ...s.access, workspace: s.open("repos/acme/private.git"), repo: "acme/private" });
  assert.equal(first.ok, true);
  git(join(s.disk, "repos/acme/private.git"), "config", "--unset", "agentrun.madekib");
  const again = await keepRepoMirror({ ...s.access, workspace: s.open("repos/acme/private.git"), repo: "acme/private" });
  assert.equal(again.madeKib, again.kib);
});
