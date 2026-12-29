// The server's checkout of the repository a run names (runner/pr-checkout.ts repoCheckout, the definition's `checkout:
// repository`): the head of its default branch, one commit deep, in repo/ before the first turn, with a folder of bare
// repositories or git's own HTTP server on loopback standing in for GitHub. It reads the repository from the run's start
// (`repo`) or the first https://github.com URL its owner's words name, mints for that one repository with contents read
// alone, keeps no credential, is removed at the end, and tells a run it could not be made for why.
import assert from "node:assert/strict";
import { chmodSync, cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { git, gitHttp, pullRepo } from "./fixtures/git-http.mjs";

const { repoCheckout, CHECKOUT_DIR, KEPT_ASIDE_MAX } = await import("../dist/runner/pr-checkout.js");
const { localWorkspace } = await import("../dist/workspace/local.js");

async function scratch(t) {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "repo-checkout-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function runFolder(dir) {
  const folder = join(dir, "run");
  await mkdir(folder, { recursive: true });
  return { folder, workspace: localWorkspace(folder) };
}

test("the checkout lands in repo/ at the head of the default branch the run's words name, one commit deep, detached; the run is told the branch and the commit; the end keeps it for the run's next claim", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  // main is the default branch: its head is the pull fixture's base, and a feature branch beside it is not fetched.
  const { base, head } = pullRepo(gh, "acme/widgets", { shared: 3, ahead: 1, behind: 2 });
  const { folder, workspace } = await runFolder(dir);
  const made = await repoCheckout({ workspace, input: { content: "Scan https://github.com/acme/widgets for places an agent would help." }, web: `file://${gh}` });
  const repo = join(folder, CHECKOUT_DIR);
  assert.equal(git(repo, "rev-parse", "HEAD"), base, made.note);
  assert.equal(git(repo, "rev-parse", "repo/head"), base);
  assert.throws(() => git(repo, "symbolic-ref", "-q", "HEAD"), "detached: HEAD names no branch");
  assert.equal(git(repo, "rev-list", "--count", "HEAD"), "1", "one commit deep");
  assert.throws(() => git(repo, "cat-file", "-e", head), "the feature branch's head was never fetched");
  assert.equal(await readFile(join(repo, "main.txt"), "utf8"), "base 1\n");
  assert.equal(made.note, `The repository acme/widgets is checked out in repo/ at the head of its default branch main, commit ${base} (ref repo/head), by the server before this run began. Its 1 file is listed in repo/.git/agentrun-files, one path a line. It is a shallow clone (that one commit, no history), and the server put no credential in it. It stays in the run's folder from one claim of the run to the next, with your edits.`);
  assert.equal(await readFile(join(repo, ".git", "agentrun-files"), "utf8"), "main.txt\n", "the file list, for an agent with read and no shell");
  await made.end();
  assert.deepEqual(await readdir(folder), [CHECKOUT_DIR], "the end keeps the checkout: it is the run's work");
});

test("the start's repo comes before the words; a run that names no repository, or a name GitHub would never give, gets a note and no checkout", { timeout: 60_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  const { base } = pullRepo(gh, "acme/widgets");
  pullRepo(gh, "acme/other");
  const { folder, workspace } = await runFolder(dir);
  const named = await repoCheckout({ workspace, repo: "acme/widgets", input: { content: "Look at https://github.com/acme/other too." }, web: `file://${gh}` });
  assert.equal(git(join(folder, CHECKOUT_DIR), "rev-parse", "HEAD"), base, "the start's repo, not the URL in the words");
  await named.end();
  await rm(join(folder, CHECKOUT_DIR), { recursive: true, force: true });
  const none = await repoCheckout({ workspace, input: { content: "Scan my app." }, web: `file://${gh}` });
  assert.match(none.note, /^No checkout was made: this run names no GitHub repository/);
  assert.deepEqual(await readdir(folder), []);
  const odd = await repoCheckout({ workspace, repo: "acme/..", input: { content: "x" }, web: `file://${gh}` });
  assert.match(odd.note, /^No checkout was made/);
  const missing = await repoCheckout({ workspace, input: { content: "Scan https://github.com/acme/nowhere" }, web: `file://${gh}` });
  assert.match(missing.note, /^The repository acme\/nowhere could not be checked out \(.*did not give its default branch/);
  assert.deepEqual(await readdir(folder), [], "what the failed fetch made is gone");
});

test("with the GitHub App, the fetch carries a token minted for the one repository with contents read alone, revoked after, held by the redactor, and kept nowhere in the folder", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  const { base } = pullRepo(gh, "acme/private");
  const token = `ghs_${"R".repeat(36)}`;
  const authorization = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  const server = await gitHttp(t, gh, { authorization });
  const mints = [];
  const held = [];
  const revoked = [];
  const mint = async (target, permissions) => (mints.push({ target, permissions }), { ok: true, token, expires_at: Date.now() + 3600_000 });
  const { folder, workspace } = await runFolder(dir);
  const made = await repoCheckout({ workspace, input: { content: "Scan https://github.com/acme/private." }, mint, revoke: async (gone) => void revoked.push(gone), hold: (secrets) => held.push(...secrets), web: server.url });
  assert.equal(git(join(folder, CHECKOUT_DIR), "rev-parse", "HEAD"), base, made.note);
  assert.deepEqual(mints, [{ target: { repo: "acme/private" }, permissions: { contents: "read" } }]);
  assert.deepEqual(revoked, [token]);
  assert.ok(held.includes(token));
  assert.ok(server.seen.length > 0 && server.seen.every((request) => request.authorization === authorization), "every request carried the token's header");
  const config = await readFile(join(folder, CHECKOUT_DIR, ".git", "config"), "utf8");
  assert.ok(!/extraheader|x-access-token|credential/i.test(config), config);
  await made.end();
  assert.deepEqual(await readdir(folder), [CHECKOUT_DIR], "kept for the run's next claim");
  await rm(join(folder, CHECKOUT_DIR), { recursive: true, force: true });

  // Not installed there: anonymous, which a private repository refuses, and the run is told why.
  const refused = await repoCheckout({ workspace, input: { content: "Scan https://github.com/acme/private." }, mint: async () => ({ ok: false, reason: "not_installed", message: "x" }), web: server.url });
  assert.match(refused.note, /fetched with no token: the GitHub App is not installed on acme\/private/);
  assert.deepEqual(await readdir(folder), []);
});

test("an agent's definition and a template's manifest take checkout repository, and the template sets it on the agent", async (t) => {
  const { definitionIssues } = await import("../dist/validate.js");
  const { bodyOf } = await import("../dist/store/agent-body.js");
  assert.deepEqual(definitionIssues({ name: "a", instructions: "x", checkout: "repository" }), []);
  assert.equal(bodyOf({ kind: "agentic", instructions: "x", checkout: "repository" }).body.checkout, "repository");
  const { compiled, packageView, readPackage } = await import("../dist/templates.js");
  const dir = join(await scratch(t), "code-review");
  cpSync(new URL("../templates/code-review/", import.meta.url).pathname, dir, { recursive: true });
  const manifest = join(dir, "agent.md");
  writeFileSync(manifest, readFileSync(manifest, "utf8").replace(/^checkout: .*$/m, "checkout: repository"));
  const p = readPackage(dir);
  assert.equal(packageView(p).checkout, "repository");
  assert.equal(compiled(p, { owner: "acme", repo: "widgets" }, { mcp: [], defaultTools: [], grants: [] }).agent.definition.checkout, "repository");
});

test("a repository's checkout outlives its claim: edits and a local commit survive the claim's release through the real removal path, the next claim keeps them and fetches nothing, and no token is kept in the clone", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  const { base } = pullRepo(gh, "acme/private");
  const token = `ghs_${"K".repeat(36)}`;
  const authorization = `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
  const server = await gitHttp(t, gh, { authorization });
  const mints = [];
  const mint = async (target) => (mints.push(target), { ok: true, token, expires_at: Date.now() + 3600_000 });
  const { folder, workspace } = await runFolder(dir);
  // The first claim: its checkout, its removal held as the spec holds it (spec-holds.ts SpecHolds), released for real.
  const { SpecHolds } = await import("../dist/runner/spec-holds.js");
  const holds = new SpecHolds();
  const first = await repoCheckout({ workspace, repo: "acme/private", input: { content: "x" }, mint, revoke: async () => {}, held: (part) => holds.hold({ checkout: part }), web: server.url });
  holds.hold({ checkout: first });
  const repo = join(folder, CHECKOUT_DIR);
  assert.equal(git(repo, "rev-parse", "HEAD"), base, first.note);
  for (const file of ["config", "FETCH_HEAD"]) {
    const text = await readFile(join(repo, ".git", file), "utf8").catch(() => "");
    assert.ok(!text.includes(token) && !/extraheader|x-access-token/i.test(text), `.git/${file} holds no token: ${text}`);
  }
  assert.doesNotMatch(git(repo, "remote", "-v"), new RegExp(token), "the remote's URL holds no token");
  // The agent's work: an edit, and a local commit.
  writeFileSync(join(repo, "main.txt"), "edited\n");
  writeFileSync(join(repo, "notes.txt"), "mine\n");
  git(repo, "add", "notes.txt");
  git(repo, "-c", "user.name=agent", "-c", "user.email=agent@example.com", "commit", "-q", "-m", "local work");
  const local = git(repo, "rev-parse", "HEAD");
  await holds.endCheckout();
  await holds.release();
  assert.equal(await readFile(join(repo, "main.txt"), "utf8").catch(() => "(gone)"), "edited\n", "the edit survived the release");
  assert.equal(git(repo, "rev-parse", "HEAD"), local, "the local commit survived the release");
  // The next claim of the same run: it finds the checkout as it was left, and fetches nothing over it.
  const next = await repoCheckout({ workspace, repo: "acme/private", input: { content: "x" }, mint, web: server.url });
  assert.equal(next.note, "The repository acme/private is in repo/ as an earlier claim of this run checked it out and left it, with its edits and local commits: the server fetched nothing over it, and put no credential in it.");
  assert.equal(mints.length, 1, "no token minted for the next claim");
  assert.equal(await readFile(join(repo, "main.txt"), "utf8"), "edited\n");
  assert.equal(git(repo, "rev-parse", "HEAD"), local);
  await next.end();
  assert.equal(git(repo, "rev-parse", "HEAD"), local, "and kept past that claim too");
});

// What the next claim does with a repo/ that is not a whole checkout of the server's: moved aside whole, never fetched into
// or deleted; and where it can't be moved aside safely, nothing is fetched.

/** A run folder holding a whole checkout of acme/widgets (the first claim's), and the next claim's checkout of it. */
async function checkedOut(t, more = {}) {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  const { base } = pullRepo(gh, "acme/widgets");
  const { folder, workspace } = await runFolder(dir);
  const first = await repoCheckout({ workspace, repo: "acme/widgets", input: { content: "x" }, web: `file://${gh}` });
  await first.end();
  const repo = join(folder, CHECKOUT_DIR);
  const again = (options = {}) => repoCheckout({ workspace: options.workspace ?? workspace, repo: "acme/widgets", input: { content: "x" }, web: `file://${gh}`, ...more, ...options });
  return { dir, gh, base, folder, workspace, repo, again };
}
const asidesOf = async (folder) => (await readdir(folder)).filter((name) => name.startsWith(`${CHECKOUT_DIR}.kept-`));

/** The run's Workspace as one whose folder is not this machine's: its every call through the Workspace, exec included. */
const remote = (workspace) => Object.fromEntries(["read", "write", "append", "stat", "list", "mkdir", "grep", "remove", "exec", "mountSpec", "attach"].map((name) => [name, workspace[name].bind(workspace)]).concat([["process", workspace.process]]));

test("a checkout cut between its copy and its last marker (an owner file, a tree, no completion) is never kept: the next claim moves it aside and fetches fresh", { timeout: 120_000 }, async (t) => {
  const { base, folder, repo, again } = await checkedOut(t);
  // As a runner gone mid-copy leaves it: the owner file there, part of the tree, no completion marker.
  await rm(join(repo, ".git", "agentrun-complete"));
  await rm(join(repo, "main.txt"));
  const next = await again();
  assert.doesNotMatch(next.note, /as an earlier claim of this run checked it out/, next.note);
  assert.equal(git(repo, "rev-parse", "HEAD"), base, "fetched fresh");
  assert.equal(await readFile(join(repo, "main.txt"), "utf8"), "base 1\n");
  const [aside] = await asidesOf(folder);
  assert.ok(aside, "the unfinished one moved aside");
  assert.match(next.note, new RegExp(`is in ${aside.replace(/[.]/g, "\\.")}/, as it was left`));
});

for (const [where, through] of [["this machine's folder", (w) => w], ["a folder reached through exec", remote]]) {
  test(`edits under repo/ whose completion marker is gone survive in the folder it is moved aside to, and the fresh clone is clean (${where})`, { timeout: 120_000 }, async (t) => {
    const { base, folder, repo, workspace, again } = await checkedOut(t);
    writeFileSync(join(repo, "main.txt"), "edited\n");
    writeFileSync(join(repo, "notes.txt"), "mine\n");
    await rm(join(repo, ".git", "agentrun-complete"));
    const next = await again({ workspace: through(workspace) });
    const [aside] = await asidesOf(folder);
    assert.ok(aside, next.note);
    assert.equal(await readFile(join(folder, aside, "main.txt"), "utf8"), "edited\n", "the edit, moved aside");
    assert.equal(await readFile(join(folder, aside, "notes.txt"), "utf8"), "mine\n");
    assert.equal(git(repo, "rev-parse", "HEAD"), base);
    assert.equal(git(repo, "status", "--porcelain"), "", "the fresh clone is clean");
    assert.match(next.note, new RegExp(aside.replace(/[.]/g, "\\.")));
  });
}

test("when repo/ was moved aside and the fetch then fails, the note still names where its files went", { timeout: 120_000 }, async (t) => {
  const { folder, repo, again } = await checkedOut(t);
  writeFileSync(join(repo, "main.txt"), "edited\n");
  await rm(join(repo, ".git", "agentrun-complete"));
  const next = await again({ repo: "acme/nowhere" });
  const [aside] = await asidesOf(folder);
  assert.ok(aside, next.note);
  assert.match(next.note, /^The repository acme\/nowhere could not be checked out/);
  assert.ok(next.note.endsWith(`What was in repo/ before (an unfinished checkout, or one whose .git changed) is in ${aside}/, as it was left.`), next.note);
  assert.equal(await readFile(join(folder, aside, "main.txt"), "utf8"), "edited\n");
});

test("the move-aside fails closed, with nothing fetched and repo/ left as it is: its name already taken (a link, a file, a folder), too many moved aside already, or a run folder it can't write", { timeout: 120_000 }, async (t) => {
  const { dir, folder, repo, again } = await checkedOut(t);
  writeFileSync(join(repo, "main.txt"), "edited\n");
  await rm(join(repo, ".git", "agentrun-complete"));
  const outside = join(dir, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "theirs.txt"), "untouched\n");
  const name = `${CHECKOUT_DIR}.kept-taken`;
  const plants = [
    ["a link", () => symlinkSync(outside, join(folder, name))],
    ["a file", () => writeFileSync(join(folder, name), "x")],
    ["a folder with something in it", () => (mkdirSync(join(folder, name)), writeFileSync(join(folder, name, "f"), "x"))],
  ];
  for (const [what, plant] of plants) {
    plant();
    const next = await again({ asideName: () => name });
    assert.match(next.note, /^No checkout was made: the run's repo\/ is not a whole checkout of the server's/, `${what}: ${next.note}`);
    assert.equal(await readFile(join(repo, "main.txt"), "utf8"), "edited\n", `${what}: repo/ left as it is`);
    assert.deepEqual(await readdir(outside), ["theirs.txt"], `${what}: nothing written through it`);
    await rm(join(folder, name), { recursive: true, force: true });
  }
  // Too many moved aside already: the disk's cap, nothing deleted.
  for (let i = 0; i < KEPT_ASIDE_MAX; i++) mkdirSync(join(folder, `${CHECKOUT_DIR}.kept-old${i}`));
  const capped = await again();
  assert.match(capped.note, /already holds 3 earlier repo\/ folders moved aside/);
  assert.equal((await asidesOf(folder)).length, KEPT_ASIDE_MAX, "none deleted");
  for (let i = 0; i < KEPT_ASIDE_MAX; i++) await rm(join(folder, `${CHECKOUT_DIR}.kept-old${i}`), { recursive: true });
  // A run folder it can't write: the rename can't be made, and nothing is copied or deleted instead.
  chmodSync(folder, 0o555);
  t.after(() => {
    try {
      chmodSync(folder, 0o755);
    } catch {}
  });
  const unwritable = await again();
  chmodSync(folder, 0o755);
  assert.match(unwritable.note, /could not be moved aside/, unwritable.note);
  assert.equal(await readFile(join(repo, "main.txt"), "utf8"), "edited\n");
  assert.deepEqual(await asidesOf(folder), []);
});

test("a repo/ that is a link is never moved aside nor followed: refused as before, its target untouched", { timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const gh = join(dir, "gh");
  pullRepo(gh, "acme/widgets");
  const { folder, workspace } = await runFolder(dir);
  const outside = join(dir, "outside");
  mkdirSync(join(outside, ".git"), { recursive: true });
  writeFileSync(join(outside, "theirs.txt"), "untouched\n");
  symlinkSync(outside, join(folder, CHECKOUT_DIR));
  const next = await repoCheckout({ workspace, repo: "acme/widgets", input: { content: "x" }, web: `file://${gh}` });
  assert.match(next.note, /could not be checked out/, next.note);
  assert.deepEqual(await asidesOf(folder), [], "a link is never moved aside");
  assert.deepEqual((await readdir(outside)).sort(), [".git", "theirs.txt"], "nothing written or removed through it");
});

test("a repo/ that can't be read is left as it is: the run gets a note, not a failed setup", { timeout: 120_000 }, async (t) => {
  const { repo, again } = await checkedOut(t);
  writeFileSync(join(repo, "main.txt"), "edited\n");
  await rm(join(repo, ".git", "agentrun-complete"));
  chmodSync(repo, 0o000);
  t.after(() => {
    try {
      chmodSync(repo, 0o755);
    } catch {}
  });
  const next = await again().catch((error) => ({ failed: error }));
  chmodSync(repo, 0o755);
  assert.equal(next.failed, undefined, `the setup failed: ${next.failed?.message}`);
  assert.match(next.note, /^No checkout was made: the run's repo\/ could not be read to move it aside/, next.note);
  assert.equal(await readFile(join(repo, "main.txt"), "utf8"), "edited\n");
});

for (const [where, through] of [["this machine's folder", (w) => w], ["a folder reached through exec", remote]]) {
  test(`a rename that fails leaves no new repo.kept-* folder behind (${where})`, { timeout: 120_000 }, async (t) => {
    const { folder, repo, workspace, again } = await checkedOut(t);
    // repo/ a file: the folder made for it can't take it.
    await rm(repo, { recursive: true });
    writeFileSync(repo, "a file, not a checkout\n");
    const next = await again({ workspace: through(workspace) });
    assert.match(next.note, /could not be moved aside/, next.note);
    assert.deepEqual(await asidesOf(folder), [], "the folder this attempt made is gone");
    assert.equal(await readFile(repo, "utf8"), "a file, not a checkout\n");
  });
}
