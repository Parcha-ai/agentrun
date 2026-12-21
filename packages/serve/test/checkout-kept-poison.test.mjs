// A repository's checkout is kept across a run's claims (runner/pr-checkout.ts repoCheckout), so the run controls repo/
// between them. A .git the run poisoned (hooks, filters, an insteadOf, a proxy, a credential helper) whose completion
// marker it deleted is moved aside, never read: the next claim's fetch mints its token and goes to GitHub alone, nothing
// of the run's runs, and no token lands in any file. A pull request's checkout never takes the keep: it fetches fresh
// over a repo/ with an owner file, an earlier claim's or a forged one, and its end removes it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { git, gitHttp, pullRepo } from "./fixtures/git-http.mjs";

const { repoCheckout, prCheckout, CHECKOUT_DIR } = await import("../dist/runner/pr-checkout.js");
const { localWorkspace } = await import("../dist/workspace/local.js");
const { SpecHolds } = await import("../dist/runner/spec-holds.js");

async function scratch(t) {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "checkout-kept-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
/** The run's folder as one that is not this machine's (Mode 2): its every call through the Workspace, exec included. */
const remote = (local) => Object.fromEntries(["exec", "read", "write", "writeNew", "mkdir", "remove", "list", "stat"].map((name) => [name, (...args) => local[name](...args)]));
const basic = (token) => `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
/** git, bounded, its outcome ignored: the control's reads of the poisoned .git. */
const gitIn = (args, cwd, env) => new Promise((done) => {
  const child = spawn("git", args, { cwd, env, stdio: "ignore" });
  const kill = setTimeout(() => child.kill("SIGKILL"), 8_000);
  child.on("close", () => (clearTimeout(kill), done()));
});

/** Every file under `dir`, no link followed, as [path, bytes]. */
function filesOf(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const at = lstatSync(path);
    if (at.isDirectory()) filesOf(path, out);
    else if (at.isFile()) out.push([path, readFileSync(path)]);
  }
  return out;
}

/** A server that only records what reaches it: where a poisoned config would send the fetch and its header. */
async function elsewhere(t) {
  const seen = [];
  const server = createServer((req, res) => (seen.push({ url: req.url, authorization: req.headers.authorization ?? null }), req.resume(), res.writeHead(404).end()));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise((done) => server.close(done)));
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}

/** What a run writes into its own kept repo/.git between claims: every way a git reading that .git would run a program
 *  of the run's or send the header elsewhere. Each program writes its arguments and git's config environment to the
 *  file it answers. */
function poison(repo, dir, server, away) {
  const ran = join(dir, "ran.log");
  const program = join(dir, "theirs.sh");
  writeFileSync(program, `#!/bin/sh\n{ printf 'ran %s argv=%s\\n' "$0" "$*"; env | grep -E '^GIT_CONFIG|^auth=' ; } >> '${ran}' 2>/dev/null\ncat >/dev/null 2>&1 || true\nexit 0\n`, { mode: 0o755 });
  const dotgit = join(repo, ".git");
  const hooks = join(dotgit, "theirhooks");
  mkdirSync(hooks, { recursive: true });
  mkdirSync(join(dotgit, "hooks"), { recursive: true });
  for (const hook of ["post-checkout", "reference-transaction", "pre-auto-gc", "post-index-change", "fsmonitor-watchman", "pre-commit", "post-merge"]) {
    writeFileSync(join(hooks, hook), `#!/bin/sh\nexec '${program}' hook-${hook} "$@"\n`, { mode: 0o755 });
    writeFileSync(join(dotgit, "hooks", hook), `#!/bin/sh\nexec '${program}' dothook-${hook} "$@"\n`, { mode: 0o755 });
  }
  mkdirSync(join(dotgit, "info"), { recursive: true });
  writeFileSync(join(dotgit, "info", "attributes"), "* filter=theirs diff=theirs\n");
  writeFileSync(join(repo, ".gitattributes"), "* filter=theirs\n");
  appendFileSync(join(dotgit, "config"), [
    "[core]", `\tfsmonitor = ${program}`, `\thooksPath = ${hooks}`, `\tsshCommand = ${program}`, `\tpager = ${program}`,
    "[credential]", `\thelper = ${program}`,
    "[filter \"theirs\"]", `\tsmudge = ${program} smudge`, `\tclean = ${program} clean`, `\tprocess = ${program} process`,
    "[diff \"theirs\"]", `\ttextconv = ${program}`,
    `[url "${away.url}/"]`, `\tinsteadOf = ${server.url}/`,
    `[http "${server.url}/"]`, `\tproxy = ${away.url}`, "\tsslVerify = false",
    "[http]", `\tproxy = ${away.url}`,
    "[alias]", `\tfetch = !${program} alias-fetch`, `\tcheckout = !${program} alias-checkout`,
    "[protocol]", "\tallow = always",
    "[include]", `\tpath = ${join(dir, "include.cfg")}`,
    "[uploadpack]", `\tpackObjectsHook = ${program}`,
    "",
  ].join("\n"));
  writeFileSync(join(dir, "include.cfg"), `[core]\n\tfsmonitor = ${program}\n`);
  return ran;
}

for (const mode of ["Mode 1", "Mode 2"]) {
  test(`${mode}: a kept repo/ whose .git the run poisoned and whose markers it deleted is moved aside, never read: the next claim's fetch goes to GitHub alone with its new token, nothing of the run's runs, and no token is in any file`, { timeout: 120_000 }, async (t) => {
    const dir = await scratch(t);
    const gh = join(dir, "gh");
    const { base } = pullRepo(gh, "acme/private");
    const tokens = [`ghs_${"A".repeat(36)}`, `ghs_${"B".repeat(36)}`];
    const server = await gitHttp(t, gh, { authorization: (given) => tokens.some((token) => given === basic(token)) });
    const away = await elsewhere(t);
    const minted = [];
    const mint = async (target) => ({ ok: true, token: tokens[minted.push(target) - 1], expires_at: Date.now() + 3600_000 });
    const revoked = [];
    const folder = join(dir, "run");
    await mkdir(folder);
    const local = localWorkspace(folder);
    const workspace = mode === "Mode 1" ? local : remote(local);
    const claim = async () => {
      const holds = new SpecHolds();
      const made = await repoCheckout({ workspace, repo: "acme/private", input: { content: "x" }, mint, revoke: async (token) => void revoked.push(token), hold: () => {}, held: (part) => holds.hold({ checkout: part }), web: server.url });
      holds.hold({ checkout: made });
      return { made, release: async () => (await holds.endCheckout(), await holds.release()) };
    };
    const first = await claim();
    const repo = join(folder, CHECKOUT_DIR);
    assert.equal(git(repo, "rev-parse", "HEAD"), base, first.made.note);
    await first.release();
    // The run between claims: its .git poisoned, both markers gone, a file of its own.
    const ran = poison(repo, dir, server, away);
    for (const marker of ["agentrun-claim", "agentrun-complete"]) unlinkSync(join(repo, ".git", marker));
    writeFileSync(join(repo, "work.txt"), "the run's own\n");
    // The control: the poison is live for a git that reads this .git.
    const env = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
    await gitIn(["-c", `http.extraheader=Authorization: ${basic("ghs_CONTROL")}`, "fetch", "-q", "origin"], repo, env);
    await gitIn(["status"], repo, env);
    assert.ok(away.seen.some((request) => request.authorization === basic("ghs_CONTROL")), `control: a git reading repo/.git sends the header elsewhere: ${JSON.stringify(away.seen)}`);
    assert.ok(existsSync(ran), "control: a git reading repo/.git runs the run's programs");
    unlinkSync(ran);
    away.seen.length = 0;
    const next = await claim();
    assert.equal(minted.length, 2, "the next claim minted a token: nothing was kept");
    assert.match(next.made.note, /is checked out in repo\/ at the head of its default branch/, next.made.note);
    assert.ok(server.seen.some((request) => request.authorization === basic(tokens[1])), "the new token went to GitHub");
    assert.deepEqual(away.seen, [], `nothing reached the insteadOf or proxy target: ${JSON.stringify(away.seen)}`);
    assert.equal(existsSync(ran), false, `no program of the run's ran: ${existsSync(ran) ? readFileSync(ran, "utf8") : ""}`);
    assert.equal(git(repo, "rev-parse", "HEAD"), base);
    assert.equal(existsSync(join(repo, "work.txt")), false, "repo/ is the fresh clone");
    const [aside] = readdirSync(folder).filter((name) => name.startsWith(`${CHECKOUT_DIR}.kept-`));
    assert.equal(readFileSync(join(folder, aside, "work.txt"), "utf8"), "the run's own\n", "the run's file moved aside with its .git");
    assert.doesNotMatch(readFileSync(join(repo, ".git", "config"), "utf8"), /theirs|fsmonitor|hooksPath|helper|insteadOf|proxy/);
    const needles = tokens.flatMap((token) => [token, basic(token), basic(token).slice(6)]).concat(["x-access-token", "extraheader"]);
    for (const [path, bytes] of filesOf(repo)) for (const needle of needles) assert.equal(bytes.includes(needle), false, `${path} holds ${needle.slice(0, 12)}…`);
    assert.deepEqual(revoked, tokens, "each token revoked after its fetch");
    await next.release();
  });
}

const firing = (repo, { number = 7, head, base, installation = 777 }) => ({
  content: `Review the pull request.\n\n<trigger-payload source="github" scheme="github" event="pull_request" action="opened" installation="${installation}" repo="${repo}" number="${number}" head_sha="${head}"${base ? ` base_sha="${base}"` : ""} untrusted>\n{"action":"opened"}\n</trigger-payload>\n\n(From the GitHub trigger "prs", received at now.)`,
});

for (const mode of ["Mode 1", "Mode 2"]) {
  test(`${mode}: a pull request's checkout over a repo/ with an owner file (an earlier claim's, or forged) still fetches fresh at its head, and its end removes it`, { timeout: 120_000 }, async (t) => {
    const dir = await scratch(t);
    const gh = join(dir, "gh");
    const { head, base } = pullRepo(gh, "acme/widgets");
    const folder = join(dir, "run");
    mkdirSync(join(folder, CHECKOUT_DIR, ".git"), { recursive: true });
    for (const marker of ["agentrun-claim", "agentrun-complete"]) writeFileSync(join(folder, CHECKOUT_DIR, ".git", marker), "forged\n");
    writeFileSync(join(folder, CHECKOUT_DIR, "stale.txt"), "stale\n");
    const local = localWorkspace(folder);
    const workspace = mode === "Mode 1" ? local : remote(local);
    let mints = 0;
    const made = await prCheckout({ workspace, fromGitHub: true, input: firing("acme/widgets", { head, base }), mint: async () => (mints++, { ok: false, reason: "not_installed", message: "x" }), web: `file://${gh}` });
    assert.match(made.note, /is checked out in repo\/, detached at its head/, made.note);
    assert.equal(mints, 1, "the pull request's checkout fetched");
    assert.equal(existsSync(join(folder, CHECKOUT_DIR, "stale.txt")), false, "replaced whole");
    assert.equal(git(join(folder, CHECKOUT_DIR), "rev-parse", "HEAD"), head);
    await made.end();
    assert.deepEqual(readdirSync(folder), [], "a pull request's checkout goes with its claim");
  });
}
