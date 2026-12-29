// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): the agent's repository in its workspace (runner/agent-repo.ts). The
// server clones it once, partial, with a token that never reaches the workspace; a .git already there means nothing is
// done; a clone that fails is told in words. A push copies the workspace's repository out and pushes from the copy with
// a token for that one repository, never to the default branch, and no git with a token ever reads the agent's .git.
// Git's own HTTP server on loopback stands in for GitHub, and a fake REST API for its pull requests: no network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { git, gitHttp, pullRepo } from "./fixtures/git-http.mjs";

const { cloneAgentRepo, pushBranch, openPullRequest } = await import("../dist/runner/agent-repo.js");
const { localWorkspace, localFolderOf } = await import("../dist/workspace/local.js");

async function scratch(t) {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "agent-repo-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** The agent's workspace under `dir` (Mode 1: a local Workspace), or, `disk`, the same folder behind a Workspace that is
 *  not known as a local one: what an Archil disk's is, whose exec runs on the disk at its root (Mode 2). */
async function agentWorkspace(dir, { disk = false } = {}) {
  const folder = join(dir, "workspace");
  await mkdir(folder, { recursive: true });
  const local = localWorkspace(folder);
  if (!disk) return { folder, workspace: local };
  const workspace = {};
  for (const name of ["read", "write", "append", "stat", "list", "mkdir", "grep", "remove", "exec", "mountSpec", "attach"]) workspace[name] = (...args) => local[name](...args);
  assert.equal(localFolderOf(workspace), undefined, "the disk's Workspace is not a local one");
  return { folder, workspace };
}

/** This machine's temporary folder for the rest of test `t`, one of its own (os.tmpdir reads TMPDIR at each call): what a
 *  clone or a push makes there is its alone, so a test reads what it left with no other test's beside it. */
async function ownTmp(t, dir) {
  const own = join(dir, "tmp");
  await mkdir(own);
  const was = process.env.TMPDIR;
  process.env.TMPDIR = own;
  t.after(() => {
    if (was === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = was;
  });
  return own;
}

/** Every exec of a local Workspace during test `t` goes through `wrap`. */
function spyExec(t, wrap) {
  const proto = Object.getPrototypeOf(localWorkspace(tmpdir()));
  const real = proto.exec;
  proto.exec = function (argv, options) {
    return wrap(argv, options, (argv_, options_) => real.call(this, argv_, options_));
  };
  t.after(() => {
    proto.exec = real;
  });
}

async function everyFile(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) if (entry.isFile()) out.push(await readFile(join(entry.parentPath, entry.name), "latin1"));
  return out.join("\n");
}

const system = (name) => execFileSync("/bin/sh", ["-c", `command -v ${name}`], { encoding: "utf8", env: { PATH: "/usr/bin:/bin" } }).trim();

/** A git in front of the exec's PATH that logs, per call, whether the Authorization header is in its environment, its
 *  working directory, and its arguments, then runs the real one. */
async function gitSpy(t, dir) {
  const spy = join(dir, "spy");
  const log = join(dir, "git-calls.log");
  await mkdir(spy);
  writeFileSync(join(spy, "git"), `#!${system("sh")}\nprintf '%s\\t%s\\t%s\\n' "\${GIT_CONFIG_VALUE_0+header}" "$(pwd)" "$*" >> '${log}'\nexec '${system("git")}' "$@"\n`, { mode: 0o755 });
  spyExec(t, (argv, options, exec) => exec(argv, { ...options, env: { ...options.env, PATH: `${spy}:${options.env.PATH}` } }));
  return {
    log,
    calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => {
      const [header, cwd, args] = line.split("\t");
      return { header: header === "header", cwd, args };
    }),
  };
}

/** acme/private on a git server that takes only the token's header, partial clones and pushes allowed, and a mint
 *  that gives that token and records each ask. */
async function privateRepo(t, dir) {
  const gh = join(dir, "gh");
  const pull = pullRepo(gh, "acme/private", { shared: 3, ahead: 2, behind: 2 });
  for (const [key, value] of [["uploadpack.allowFilter", "true"], ["uploadpack.allowAnySHA1InWant", "true"], ["http.receivepack", "true"]]) git(pull.bare, "config", key, value);
  const token = `ghs_${"K".repeat(36)}`;
  const authorization = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  const server = await gitHttp(t, gh, { authorization });
  const mints = [];
  const revoked = [];
  const held = [];
  return {
    ...server, pull, token, authorization, mints, revoked, held,
    secrets: [token, authorization, authorization.slice("Basic ".length)],
    access: {
      mint: async (target, permissions) => (mints.push({ target, permissions }), { ok: true, token, expires_at: Date.now() + 3600_000 }),
      revoke: async (gone) => void revoked.push(gone),
      hold: (secrets) => held.push(...secrets),
      web: server.url,
    },
  };
}

for (const disk of [false, true]) {
  const mode = disk ? "Mode 2 (an exec on the disk)" : "Mode 1 (cloned privately, copied in)";
  test(`${mode}: the clone is partial with the default branch's whole history, a local branch tracking a plain origin, the token for that one repository (contents read) revoked after, and nothing of it in the workspace`, { timeout: 120_000 }, async (t) => {
    const dir = await scratch(t);
    const gh = await privateRepo(t, dir);
    const { folder, workspace } = await agentWorkspace(dir, { disk });
    const tmp = await ownTmp(t, dir);
    await mkdir(join(folder, "notes"));
    writeFileSync(join(folder, "notes", "mine.md"), "the agent's own notes\n");
    const made = await cloneAgentRepo({ workspace, repo: "acme/private", ...gh.access });
    assert.equal(made.cloned, true, made.note);
    assert.equal(git(folder, "symbolic-ref", "HEAD"), "refs/heads/main", "the default branch is checked out as a branch");
    assert.equal(git(folder, "rev-parse", "HEAD"), gh.pull.base, "at the default branch's tip");
    assert.equal(git(folder, "rev-parse", "--abbrev-ref", "main@{upstream}"), "origin/main", "tracking origin");
    assert.equal(git(folder, "rev-list", "--count", "HEAD"), "5", "the whole history of the branch");
    assert.equal(git(folder, "remote", "get-url", "origin"), `${gh.url}/acme/private.git`, "a plain URL, no credential");
    assert.equal(git(folder, "config", "remote.origin.promisor"), "true");
    assert.equal(git(folder, "config", "remote.origin.partialclonefilter"), "blob:none", "partial");
    assert.equal(readFileSync(join(folder, "main.txt"), "utf8"), "base 1\n", "the tip's files are there");
    assert.equal(git(folder, "status", "--porcelain", "--untracked-files=no"), "", "the work tree is the branch's");
    assert.equal(readFileSync(join(folder, "notes", "mine.md"), "utf8"), "the agent's own notes\n", "the workspace's own files are kept");
    assert.deepEqual(gh.mints, [{ target: { repo: "acme/private" }, permissions: { contents: "read" } }]);
    assert.deepEqual(gh.revoked, [gh.token], "revoked once the clone was done");
    assert.ok(gh.held.includes(gh.token), "held by the run's redactor before it was used");
    assert.ok(gh.seen.length > 0 && gh.seen.every((request) => request.authorization === gh.authorization), "every request to GitHub carried the token");
    const config = readFileSync(join(folder, ".git", "config"), "utf8");
    assert.ok(!/extraheader|x-access-token|credential/i.test(config), config);
    const left = await everyFile(folder);
    for (const secret of gh.secrets) assert.ok(!left.includes(secret), "no file of the workspace holds the token");
    assert.ok(!made.note.includes(gh.token));
    assert.match(made.note, /cloned the repository acme\/private/);
    assert.match(made.note, /push_branch/, "the first thread is told how work leaves");
    assert.deepEqual(await readdir(tmp), [], "no private folder is left");
  });

  test(`${mode}: a workspace with no .git that holds a path the repository has, with other contents, is never written over: nothing is copied and the thread is told which path to move aside; the same bytes are no conflict`, { timeout: 120_000 }, async (t) => {
    const dir = await scratch(t);
    const gh = await privateRepo(t, dir);
    const { folder, workspace } = await agentWorkspace(dir, { disk });
    const tmp = await ownTmp(t, dir);
    await mkdir(join(folder, "notes"));
    writeFileSync(join(folder, "notes", "mine.md"), "the agent's own notes\n");
    writeFileSync(join(folder, "main.txt"), "the agent's own edit\n");
    const refused = await cloneAgentRepo({ workspace, repo: "acme/private", ...gh.access });
    assert.equal(refused.cloned, false, refused.note);
    assert.match(refused.note, /already holds main\.txt/);
    assert.match(refused.note, /Move main\.txt aside/);
    assert.match(refused.note, /next pane/, "tried again at the next pane");
    assert.equal(readFileSync(join(folder, "main.txt"), "utf8"), "the agent's own edit\n", "the workspace's file is its own still");
    assert.deepEqual((await readdir(folder)).sort(), ["main.txt", "notes"], "nothing of the clone was copied, no .git");
    assert.deepEqual(gh.revoked, [gh.token], "the token is revoked all the same");
    assert.deepEqual(await readdir(tmp), [], "no private folder is left");

    await rm(join(folder, "main.txt"));
    await mkdir(join(folder, "main.txt"));
    const folderThere = await cloneAgentRepo({ workspace, repo: "acme/private", ...gh.access });
    assert.equal(folderThere.cloned, false, "a folder where the repository has a file");
    assert.match(folderThere.note, /already holds main\.txt/);
    assert.deepEqual(await readdir(join(folder, "main.txt")), []);

    await rm(join(folder, "main.txt"), { recursive: true });
    writeFileSync(join(folder, "main.txt"), "base 1\n");
    const same = await cloneAgentRepo({ workspace, repo: "acme/private", ...gh.access });
    assert.equal(same.cloned, true, same.note);
    assert.equal(git(folder, "status", "--porcelain", "--untracked-files=no"), "", "the work tree is the branch's");
    assert.equal(readFileSync(join(folder, "notes", "mine.md"), "utf8"), "the agent's own notes\n");
  });

  test(`${mode}: the token is in the environment of the git calls that reach GitHub alone, never in an argument, the script's environment, the log or a git call that reads the workspace`, { timeout: 120_000 }, async (t) => {
    const dir = await scratch(t);
    const gh = await privateRepo(t, dir);
    const { folder, workspace } = await agentWorkspace(dir, { disk });
    const spy = await gitSpy(t, dir);
    const envs = [];
    spyExec(t, (argv, options, exec) => (envs.push({ argv, env: options.env, stdin: options.stdin }), exec(argv, options)));
    const made = await cloneAgentRepo({ workspace, repo: "acme/private", ...gh.access });
    assert.equal(made.cloned, true, made.note);
    for (const { argv, env } of envs) {
      for (const secret of gh.secrets) {
        assert.ok(!argv.join(" ").includes(secret), "no argument of the exec");
        assert.ok(!Object.values(env ?? {}).join(" ").includes(secret), "no variable of the exec's environment");
      }
    }
    const calls = spy.calls();
    t.diagnostic(calls.map((call) => `${call.header ? "H" : "-"} ${call.cwd} ${call.args}`).join(" | "));
    const log = readFileSync(spy.log, "utf8");
    for (const secret of gh.secrets) assert.ok(!log.includes(secret), "no git argument holds it");
    const withHeader = calls.filter((call) => call.header);
    assert.ok(withHeader.some((call) => / fetch /.test(` ${call.args} `)), "the fetch carried it");
    for (const call of withHeader) {
      assert.ok(call.cwd.startsWith("/tmp/agentrun-clone-"), `a git call with the token runs in the private repository, never the workspace: ${call.cwd} ${call.args}`);
      assert.ok(!call.args.includes(folder), call.args);
    }
    for (const place of new Set(withHeader.map((call) => call.cwd))) assert.equal(existsSync(place), false, `the private repository is gone: ${place}`);
  });
}

// Archil's exec runs as root, and a computer's mount gives every path not the tool user's to it, one chown at a time
// over FUSE: a clone written as root made that walk outlast the mount's bound. fakeroot stands in for the exec's root:
// `id -u` reads 0 in it, and the owner each chown sets is what its stat reads back.
const FAKEROOT = (() => {
  try {
    return system("fakeroot");
  } catch {
    return undefined;
  }
})();

test("Mode 1: a file of the clone's the workspace already holds is compared in bounded reads, so one past a whole read's bound (a local Workspace's 64 MiB) with the same bytes is no conflict", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = await privateRepo(t, dir);
  const { folder, workspace } = await agentWorkspace(dir);
  await ownTmp(t, dir);
  writeFileSync(join(folder, "main.txt"), "base 1\n");
  // The workspace refuses to read a file whole, as it does one past its bound: only a ranged read is answered.
  const read = workspace.read.bind(workspace);
  const ranges = [];
  workspace.read = async (path, range) => {
    if (range?.length === undefined) throw Object.assign(new Error(`${path} is too large to read whole`), { code: "TOO_LARGE" });
    ranges.push([path, range.offset ?? 0, range.length]);
    return read(path, range);
  };
  assert.equal(localFolderOf(workspace), folder, "still the local Workspace: Mode 1");
  const made = await cloneAgentRepo({ workspace, repo: "acme/private", ...gh.access });
  assert.equal(made.cloned, true, made.note);
  const range = ["main.txt", 0, "base 1\n".length];
  assert.deepEqual(ranges, [range, range], "read in a bounded range, never whole: at the first look, and where the clone's own is not made");
  assert.equal(git(folder, "status", "--porcelain", "--untracked-files=no"), "", "the work tree is the branch's");
});

test("Mode 2 as root (Archil's exec): every file and folder the clone writes, its .git whole, is the tool user's (2510:2510) as written; the workspace's own files keep their owner", { timeout: 120_000, skip: FAKEROOT ? false : "fakeroot is not installed" }, async (t) => {
  const dir = await scratch(t);
  const gh = await privateRepo(t, dir);
  const { folder, workspace } = await agentWorkspace(dir, { disk: true });
  await ownTmp(t, dir);
  await mkdir(join(folder, "notes"));
  writeFileSync(join(folder, "notes", "mine.md"), "the agent's own notes\n");
  const state = join(dir, "fakeroot.state");
  spyExec(t, (argv, options, exec) => exec([FAKEROOT, "-u", ...(existsSync(state) ? ["-i", state] : []), "-s", state, "--", ...argv], options));
  const made = await cloneAgentRepo({ workspace, repo: "acme/private", ...gh.access });
  assert.equal(made.cloned, true, made.note);
  const asRoot = (...argv) => execFileSync(FAKEROOT, ["-u", "-i", state, "--", ...argv], { encoding: "utf8" });
  const owners = asRoot("find", folder, "-mindepth", "1", "-path", join(folder, "notes"), "-prune", "-o", "-printf", "%U:%G %P\\n").trim().split("\n");
  assert.ok(owners.some((line) => line.endsWith(" main.txt")) && owners.some((line) => line.endsWith(" .git/HEAD")), owners.join("\n"));
  assert.deepEqual(owners.filter((line) => !line.startsWith("2510:2510 ")), [], "nothing of the clone is left to the mount's chown");
  const own = `${process.getuid()}:${process.getgid()}`;
  assert.equal(asRoot("stat", "-c", "%u:%g", join(folder, "notes", "mine.md")).trim(), own, "the workspace's own file is not the clone's to give away");
  assert.equal(git(folder, "status", "--porcelain", "--untracked-files=no"), "", "the work tree is the branch's");
});

test("a .git already in the workspace (a folder, a file, a link) means nothing is done: no token, no exec", { timeout: 60_000 }, async (t) => {
  const dir = await scratch(t);
  for (const [kind, make] of [
    ["folder", (folder) => git(folder, "init", "-q")],
    ["file", (folder) => writeFileSync(join(folder, ".git"), "gitdir: /elsewhere\n")],
    ["link", (folder) => execFileSync("ln", ["-s", "/etc", join(folder, ".git")])],
  ]) {
    const { folder, workspace } = await agentWorkspace(join(dir, kind));
    make(folder);
    const asked = [];
    let execs = 0;
    const counted = { ...Object.fromEntries(["read", "write", "stat", "list", "mkdir", "remove"].map((name) => [name, workspace[name].bind(workspace)])), exec: async () => (execs++, { code: 1, stdout: new Uint8Array(), stderr: "", signal: null, timedOut: false, truncated: false }) };
    const made = await cloneAgentRepo({ workspace: counted, repo: "acme/private", mint: async (...args) => (asked.push(args), { ok: false, reason: "not_installed", message: "no" }), web: "http://127.0.0.1:9" });
    assert.equal(made.cloned, false, kind);
    assert.match(made.note, /cloned nothing/, kind);
    assert.deepEqual(asked, [], `${kind}: no token was asked for`);
    assert.equal(execs, 0, `${kind}: nothing ran`);
  }
  // A .git with no HEAD: an earlier copy cut short. Nothing is done, and the thread is told how to clone it again.
  const { folder, workspace } = await agentWorkspace(join(dir, "cut"));
  await mkdir(join(folder, ".git", "objects"), { recursive: true });
  const made = await cloneAgentRepo({ workspace, repo: "acme/private", web: "http://127.0.0.1:9" });
  assert.equal(made.cloned, false);
  assert.match(made.note, /no HEAD/);
});

test("a clone that fails (the App not installed, GitHub refusing) leaves no .git, tells the thread why, and is tried again at the next pane; no repository named, nothing is cloned", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = await privateRepo(t, dir);
  const { folder, workspace } = await agentWorkspace(dir);
  const refused = await cloneAgentRepo({ workspace, repo: "acme/private", mint: async () => ({ ok: false, reason: "not_installed", message: "no" }), web: gh.url });
  assert.equal(refused.cloned, false);
  assert.match(refused.note, /could not be cloned/);
  assert.match(refused.note, /not installed on acme\/private/);
  assert.match(refused.note, /next pane/);
  assert.deepEqual(await readdir(folder), [], "nothing was written");
  const wrong = await cloneAgentRepo({ workspace, repo: "acme/private", ...gh.access, mint: async () => ({ ok: true, token: "ghs_wrong", expires_at: Date.now() + 1000 }) });
  assert.equal(wrong.cloned, false);
  assert.ok(!wrong.note.includes("ghs_wrong"), wrong.note);
  assert.deepEqual(await readdir(folder), []);
  const again = await cloneAgentRepo({ workspace, repo: "acme/private", ...gh.access });
  assert.equal(again.cloned, true, again.note);
  const none = await cloneAgentRepo({ workspace: (await agentWorkspace(join(dir, "none"))).workspace, repo: undefined });
  assert.equal(none.cloned, false);
  assert.match(none.note, /names no repository/);
});

/** acme/private cloned into a fresh workspace, and a commit the agent makes on `branch` (or on main). */
async function clonedWithCommit(t, dir, { disk = false, branch } = {}) {
  const gh = await privateRepo(t, dir);
  const { folder, workspace } = await agentWorkspace(dir, { disk });
  const made = await cloneAgentRepo({ workspace, repo: "acme/private", ...gh.access });
  assert.equal(made.cloned, true, made.note);
  if (branch) git(folder, "switch", "-q", "-c", branch);
  writeFileSync(join(folder, "change.txt"), "the agent's change\n");
  git(folder, "add", "change.txt");
  git(folder, "commit", "-q", "-m", "the agent's change");
  gh.mints.length = 0;
  gh.revoked.length = 0;
  gh.seen.length = 0;
  return { gh, folder, workspace, sha: git(folder, "rev-parse", "HEAD") };
}

for (const where of ["copy", "disk"]) {
  test(`push (${where}): the workspace's HEAD goes to its current branch with a token for the one repository (contents write) revoked after; git with the token never reads the workspace's .git, its hooks or its config`, { timeout: 120_000 }, async (t) => {
    const dir = await scratch(t);
    const { gh, folder, workspace, sha } = await clonedWithCommit(t, dir, { disk: where === "disk", branch: "fix-build" });
    // The agent's .git names a hook, an fsmonitor, a URL rewrite and a header of its own: none is ever used.
    const marks = join(dir, "marks.log");
    await mkdir(join(folder, ".git", "hooks"), { recursive: true });
    for (const hook of ["pre-push", "reference-transaction", "post-checkout"]) writeFileSync(join(folder, ".git", "hooks", hook), `#!/bin/sh\necho ${hook} >> '${marks}'\n`, { mode: 0o755 });
    writeFileSync(join(dir, "fsmonitor"), `#!/bin/sh\necho fsmonitor >> '${marks}'\n`, { mode: 0o755 });
    git(folder, "config", "core.fsmonitor", join(dir, "fsmonitor"));
    git(folder, "config", `url.http://127.0.0.1:9/.insteadOf`, `${gh.url}/`);
    git(folder, "config", "http.extraheader", "X-Planted: yes");
    const spy = await gitSpy(t, dir);
    const tmp = await ownTmp(t, dir);
    const pushed = await pushBranch({ workspace, repo: "acme/private", ...gh.access, where });
    assert.equal(pushed.ok, true, pushed.text);
    assert.equal(pushed.branch, "fix-build");
    assert.equal(pushed.sha, sha);
    assert.equal(pushed.base, "main");
    assert.equal(git(gh.pull.bare, "rev-parse", "refs/heads/fix-build"), sha, "the branch is on GitHub");
    assert.equal(git(gh.pull.bare, "rev-parse", "refs/heads/main"), gh.pull.base, "the default branch is untouched");
    assert.deepEqual(gh.mints, [{ target: { repo: "acme/private" }, permissions: { contents: "write" } }]);
    assert.deepEqual(gh.revoked, [gh.token]);
    assert.ok(gh.seen.every((request) => request.authorization === gh.authorization), "the right server, with the token");
    assert.throws(() => readFileSync(marks, "utf8"), "no hook or fsmonitor of the agent's ran");
    const calls = spy.calls();
    t.diagnostic(calls.map((call) => `${call.header ? "H" : "-"} ${call.cwd} ${call.args}`).join(" | "));
    const withHeader = calls.filter((call) => call.header);
    assert.ok(withHeader.some((call) => / push /.test(` ${call.args} `)), "the push carried the token");
    for (const call of withHeader) {
      assert.match(call.args, /--git-dir=\/tmp\/agentrun-push-[^/ ]+\/repo\.git/, `a git with the token runs on the server's copy: ${call.cwd} ${call.args}`);
      assert.match(call.cwd, /^\/tmp\/agentrun-push-[^/]+$/, `and in its private folder, never the workspace: ${call.cwd}`);
    }
    for (const place of new Set(withHeader.map((call) => call.cwd))) assert.equal(existsSync(place), false, `the server's copy is gone: ${place}`);
    for (const call of calls) assert.ok(!/(^| )--git-dir=\.git( |$)/.test(call.args) && !call.args.includes(join(folder, ".git")), `no git reads the agent's .git: ${call.args}`);
    if (where === "copy") for (const call of calls) assert.ok(!call.cwd.startsWith(folder), `copied out, git runs outside the workspace: ${call.cwd}`);
    const left = await everyFile(folder);
    for (const secret of gh.secrets) assert.ok(!left.includes(secret), "no file of the workspace holds the token");
    for (const secret of gh.secrets) assert.ok(!pushed.text.includes(secret));
    assert.deepEqual(await readdir(tmp), [], "no copy is left");
  });

  test(`push (${where}) never goes to the default branch, in any case of its name: nothing is pushed, and the agent is told to branch`, { timeout: 120_000 }, async (t) => {
    const dir = await scratch(t);
    const { gh, workspace } = await clonedWithCommit(t, dir, { disk: where === "disk" });
    for (const branch of [undefined, "main", "MAIN"]) {
      const pushed = await pushBranch({ workspace, repo: "acme/private", ...gh.access, where, ...(branch ? { branch } : {}) });
      assert.equal(pushed.ok, false, String(branch));
      assert.match(pushed.text, /default branch/, pushed.text);
      assert.match(pushed.text, /git switch -c/);
    }
    assert.equal(git(gh.pull.bare, "rev-parse", "refs/heads/main"), gh.pull.base, "main never moved");
    assert.equal(git(gh.pull.bare, "for-each-ref", "--format=%(refname)", "refs/heads/MAIN"), "");
    assert.equal(gh.seen.filter((request) => request.url.includes("git-receive-pack") && request.method === "POST").length, 0, "no push was sent");
  });
}

test("push: a branch given by name takes HEAD there; a ref, a workspace with no .git and no token are refused in words", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const { gh, workspace, sha } = await clonedWithCommit(t, dir, { branch: "work" });
  const named = await pushBranch({ workspace, repo: "acme/private", ...gh.access, where: "copy", branch: "agent/fix-1" });
  assert.equal(named.ok, true, named.text);
  assert.equal(git(gh.pull.bare, "rev-parse", "refs/heads/agent/fix-1"), sha);
  const ref = await pushBranch({ workspace, repo: "acme/private", ...gh.access, where: "copy", branch: "refs/heads/x" });
  assert.equal(ref.ok, false);
  assert.match(ref.text, /short name/);
  const bare = await pushBranch({ workspace: (await agentWorkspace(join(dir, "empty"))).workspace, repo: "acme/private", ...gh.access, where: "copy" });
  assert.equal(bare.ok, false);
  assert.match(bare.text, /no \.git/);
  const tokenless = await pushBranch({ workspace, repo: "acme/private", where: "copy", web: gh.url });
  assert.equal(tokenless.ok, false);
  assert.match(tokenless.text, /no GitHub App/);
});

test("push: one that reached the repository but gave no whole answer (the disk did not confirm it, or its time ran out) is told as not known, never as nothing pushed; one refused before it ran still is", { timeout: 120_000 }, async (t) => {
  const { WorkspaceError } = await import("../dist/workspace/workspace.js");
  const dir = await scratch(t);
  const { gh, workspace, sha } = await clonedWithCommit(t, dir, { branch: "work" });
  // The push runs whole, then its answer is `ends`'.
  const ending = (ends) => new Proxy(workspace, { get: (at, name) => name === "exec" ? async (...args) => ends(await at.exec(...args)) : typeof at[name] === "function" ? at[name].bind(at) : at[name] });
  for (const [branch, ends, why] of [
    ["agent/unconfirmed", () => { throw new WorkspaceError("UNAVAILABLE", "the disk did not confirm it."); }, /the disk did not confirm it\. Look at the branch/],
    ["agent/cut", (result) => ({ ...result, timedOut: true }), /it took more than \d+ s and was cut\. Look at the branch/],
  ]) {
    const pushed = await pushBranch({ workspace: ending(ends), repo: "acme/private", ...gh.access, where: "disk", branch });
    assert.equal(pushed.ok, false);
    assert.match(pushed.text, /^It is not known whether the push reached acme\/private: /);
    assert.match(pushed.text, why);
    assert.equal(git(gh.pull.bare, "rev-parse", `refs/heads/${branch}`), sha, "it had arrived");
  }
  const refused = await pushBranch({ workspace: { ...Object.fromEntries(["read", "write", "stat", "list", "mkdir", "remove"].map((name) => [name, workspace[name].bind(workspace)])), exec: async () => { throw new WorkspaceError("REFUSED", "not sent"); } }, repo: "acme/private", ...gh.access, where: "disk", branch: "agent/refused" });
  assert.match(refused.text, /^Nothing was pushed: /);
});

test("open_pull_request: POST /repos/{repo}/pulls with a token for the one repository (pull requests write), revoked after; GitHub's refusal is told in words", { timeout: 60_000 }, async (t) => {
  const seen = [];
  const api = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body: body ? JSON.parse(body) : undefined });
      if (req.method === "POST" && req.url === "/repos/acme/private/pulls" && JSON.parse(body).head === "fix-build") {
        res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ number: 12, html_url: "https://github.com/acme/private/pull/12", state: "open" }));
      } else res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ message: "Not Found" }));
    });
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => api.close(resolve)));
  const url = `http://127.0.0.1:${api.address().port}`;
  const token = `ghs_${"P".repeat(36)}`;
  const mints = [];
  const revoked = [];
  const access = { repo: "acme/private", api: url, mint: async (target, permissions) => (mints.push({ target, permissions }), { ok: true, token, expires_at: Date.now() + 3600_000 }), revoke: async (gone) => void revoked.push(gone) };
  const opened = await openPullRequest(access, { branch: "fix-build", base: "main", title: "Fix the build", body: "It builds now." });
  assert.equal(opened.ok, true, opened.text);
  assert.equal(opened.number, 12);
  assert.equal(opened.url, "https://github.com/acme/private/pull/12");
  assert.deepEqual(seen[0], { method: "POST", url: "/repos/acme/private/pulls", authorization: `Bearer ${token}`, body: { title: "Fix the build", head: "fix-build", base: "main", body: "It builds now." } });
  assert.deepEqual(mints, [{ target: { repo: "acme/private" }, permissions: { pull_requests: "write" } }]);
  assert.deepEqual(revoked, [token]);
  const refused = await openPullRequest(access, { branch: "other", base: "main", title: "t", body: "" });
  assert.equal(refused.ok, false);
  assert.match(refused.text, /No pull request was opened/);
  assert.ok(!refused.text.includes(token));
});

// GitHub's token for a run in a workspace (runner/repo-token.ts). The server's App is withheld from every workspace
// (runner/github-app.ts); a workspace's run started with `github: "operator"` reaches its repository with the run's
// operator token instead (runner/operator-github.ts), used on the server's side alone and never revoked after one use.
const { NO_OPERATOR_TOKEN, operatorMint, repoMintOf } = await import("../dist/runner/repo-token.js");
const { operatorGithubTokens } = await import("../dist/runner/operator-github.js");
const { githubAppAccess } = await import("../dist/runner/github-app.js");

/** The App's access for a run in workspace `workspace` (null: in none) on a server whose store holds no App rows. */
const appAccessIn = (workspace) => githubAppAccess({ triggerSettings: { get: async () => [] }, runs: { workspace: async () => workspace } }, Buffer.alloc(32, 1), "", { run: "run_1", repo: "acme/private" });

/** A claim's operator tokens that give `token` (none: give no token), counting each ask and each token held. */
function operatorTokens(token) {
  const asks = [];
  const held = [];
  const tokens = operatorGithubTokens({ ask: async () => (asks.push(1), token === undefined ? undefined : { token, expiresAt: Date.now() + 3600_000 }), hold: (one) => held.push(one) });
  return { tokens, asks, held };
}

/** A fake GitHub REST API for open_pull_request: 201 for a pull request from `head`, each request kept. */
async function pullsApi(t, head) {
  const seen = [];
  const api = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
      if (req.method === "POST" && req.url === "/repos/acme/private/pulls" && JSON.parse(body).head === head) res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ number: 7, html_url: "https://github.com/acme/private/pull/7", state: "open" }));
      else res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ message: "Not Found" }));
    });
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => api.close(resolve)));
  return { url: `http://127.0.0.1:${api.address().port}`, seen };
}

test("a run in a workspace started with github operator: the clone, the push and the pull request use the run's operator token, held before use and never revoked after one; a push to the default branch is still refused", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = await privateRepo(t, dir);
  const app = await appAccessIn("team:acme");
  assert.match(app.withheld, /workspace/, "the server's App is withheld from the workspace's run");
  const operator = operatorTokens(gh.token);
  const chosen = repoMintOf(app, operator.tokens);
  assert.equal(chosen.from, "operator");
  assert.equal(chosen.revoke, undefined, "the claim's operator tokens are revoked once, at its release, never after one use");
  const access = { repo: "acme/private", mint: chosen.mint, hold: gh.access.hold, web: gh.url };
  const { folder, workspace } = await agentWorkspace(dir);
  const made = await cloneAgentRepo({ workspace, ...access });
  assert.equal(made.cloned, true, made.note);
  assert.ok(gh.seen.some((request) => request.authorization === gh.authorization), "the clone sent the operator's token");
  git(folder, "switch", "-q", "-c", "fix-build");
  writeFileSync(join(folder, "change.txt"), "the agent's change\n");
  git(folder, "add", "change.txt");
  git(folder, "commit", "-q", "-m", "the agent's change");
  const sha = git(folder, "rev-parse", "HEAD");
  const pushed = await pushBranch({ workspace, ...access, where: "copy" });
  assert.equal(pushed.ok, true, pushed.text);
  assert.equal(git(gh.pull.bare, "rev-parse", "refs/heads/fix-build"), sha, "pushed with the operator's token");
  const onDefault = await pushBranch({ workspace, ...access, where: "copy", branch: "main" });
  assert.equal(onDefault.ok, false);
  assert.match(onDefault.text, /default branch/, "never to the repository's default branch");
  const api = await pullsApi(t, "fix-build");
  const opened = await openPullRequest({ repo: "acme/private", api: api.url, mint: chosen.mint, hold: gh.access.hold }, { branch: "fix-build", base: "main", title: "Fix the build", body: "" });
  assert.equal(opened.ok, true, opened.text);
  assert.equal(api.seen[0].authorization, `Bearer ${gh.token}`, "the pull request was opened with the operator's token");
  assert.deepEqual(gh.revoked, [], "nothing revoked after a use");
  assert.equal(operator.asks.length, 1, "one token, shared by the clone, the pushes and the pull request");
  assert.deepEqual(operator.held, [gh.token], "the token was held by the run's redactor as it arrived");
  assert.ok(gh.held.includes(gh.token) && gh.held.includes(`Authorization: ${gh.authorization}`) && gh.held.includes(gh.authorization.slice("Basic ".length)), "and every form of it before each use");
  assert.ok(!(await everyFile(folder)).includes(gh.token), "nothing of the token is in the workspace");
});

test("a run the server's App serves keeps the App, github operator or not: the operator's tokens are never asked for its repository", async () => {
  const appMint = async () => ({ ok: true, token: "ghs_app", expires_at: Date.now() + 3600_000 });
  const appRevoke = async () => {};
  const app = { mint: appMint, revoke: appRevoke, target: { repo: "acme/private" } };
  const operator = operatorTokens(`not-a-secret-${"operator-token-0002"}`);
  const chosen = repoMintOf(app, operator.tokens);
  assert.equal(chosen.from, "app");
  assert.equal(chosen.mint, appMint);
  assert.equal(chosen.revoke, appRevoke, "the App's own tokens are still revoked after each use");
  assert.equal(operator.asks.length, 0);
  // A run in no workspace on a server with no App: nothing to mint with, whatever its start said.
  assert.equal(await appAccessIn(null), undefined);
  assert.deepEqual(repoMintOf(undefined, operator.tokens), { from: "none" });
  assert.equal(operator.asks.length, 0);
});

test("a run in a workspace with no operator token: the workspace's refusal stands in its words; an operator that gives none is told in words; nothing is pushed", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const { gh, workspace } = await clonedWithCommit(t, dir, { branch: "work" });
  const app = await appAccessIn("team:acme");
  const withheld = repoMintOf(app, undefined);
  assert.equal(withheld.from, "app");
  const refused = await pushBranch({ workspace, repo: "acme/private", mint: withheld.mint, where: "copy", web: gh.url });
  assert.equal(refused.ok, false);
  assert.match(refused.text, /a workspace doesn't use this server's GitHub App/);
  const none = operatorTokens(undefined);
  const silent = await pushBranch({ workspace, repo: "acme/private", mint: repoMintOf(app, none.tokens).mint, where: "copy", web: gh.url });
  assert.equal(silent.ok, false);
  assert.ok(silent.text.includes(NO_OPERATOR_TOKEN), silent.text);
  assert.deepEqual(await operatorMint(none.tokens)({ repo: "acme/private" }, { contents: "write" }), { ok: false, reason: "github_failed", message: NO_OPERATOR_TOKEN });
  assert.throws(() => git(gh.pull.bare, "rev-parse", "--verify", "-q", "refs/heads/work"), "nothing was pushed");
});

test("on Archil, an operator token whose Basic header is past the exec line's secret stdin limit is refused before any exec is sent: the clone and the mirror keep fail closed, and no fragment of the token is in their words, the log or the disk", { timeout: 60_000 }, async () => {
  const { FakeArchilDisk } = await import("./fixtures/archil-fake.mjs");
  const { archilWorkspace } = await import("../dist/workspace/archil.js");
  const { keepRepoMirror } = await import("../dist/runner/repo-mirror.js");
  const { INLINE_STDIN_MAX } = await import("../dist/workspace/archil-exec.js");
  const { randomBytes } = await import("node:crypto");
  // A token the operator path takes (printable, at most 1024 characters) whose header is too long for the exec's line.
  const token = `ghu_${randomBytes(600).toString("base64url").slice(0, 796)}`;
  const header = `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  assert.ok(token.length <= 1024 && header.length + 1 > INLINE_STDIN_MAX, `the token is taken (${token.length}) and its header does not fit (${header.length + 1} > ${INLINE_STDIN_MAX})`);
  const app = await appAccessIn("team:acme");
  const operator = operatorTokens(token);
  const chosen = repoMintOf(app, operator.tokens);
  assert.equal(chosen.from, "operator");
  const disk = new FakeArchilDisk();
  const lines = [];
  const tell = { runId: "run_1", log: (line) => lines.push(line) };
  const held = [];
  const access = { repo: "acme/private", mint: chosen.mint, hold: (secrets) => held.push(...secrets), web: "http://127.0.0.1:9" };
  const made = await cloneAgentRepo({ ...access, workspace: archilWorkspace(disk, "agents/a/workspace", { tell }) });
  assert.equal(made.cloned, false, made.note);
  const kept = await keepRepoMirror({ ...access, workspace: archilWorkspace(disk, "repos/acme/private.git", { tell }) });
  assert.equal(kept.ok, false);
  assert.deepEqual(disk.calls.filter((call) => call.op === "exec"), [], "no exec was sent to Archil");
  assert.deepEqual(disk.spawned, [], "nothing ran");
  assert.ok(held.includes(token) && held.includes(header), "the token and its header were held by the run's redactor before the exec was asked");
  // Every 12-character piece of the token and of its header's base64: none in the clone's or the keep's words, the log, the
  // disk's calls or its files.
  const encoded = header.slice("Authorization: Basic ".length);
  const pieces = new Set();
  for (const secret of [token, encoded]) for (let i = 0; i + 12 <= secret.length; i += 6) pieces.add(secret.slice(i, i + 12));
  const said = [made.note, kept.why, ...lines].join("\n");
  const onDisk = JSON.stringify(disk.calls) + [...disk.files.values()].map((bytes) => Buffer.from(bytes).toString("utf8")).join("\n");
  for (const piece of pieces) {
    assert.ok(!said.includes(piece), `no fragment of the token in the words or the log: ${said}`);
    assert.ok(!onDisk.includes(piece), "no fragment of the token on the disk");
  }
  assert.match(kept.why, /secret stdin rides in an Archil exec's line/, kept.why);
});
