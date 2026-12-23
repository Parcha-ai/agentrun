// The shop's side of the demo, in git: what an agent starts from, and what becomes of the commits it hands back.
// An agent's work arrives as a git bundle, so nothing in its sandbox ever needs a way to push.
import { execFile, spawnSync } from "node:child_process";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
// Another repository's hooks, filters and settings never run here.
const settings = ["user.name=Backlog", "user.email=backlog@example.com", "commit.gpgsign=false", "core.hooksPath=/dev/null", "core.symlinks=false", "fetch.fsckObjects=true", "core.attributesFile=/dev/null", "core.quotePath=false"].flatMap((s) => ["-c", s]);
function tried(shop, ...args) { return spawnSync("git", ["-C", shop, ...settings, ...args], { encoding: "utf8", maxBuffer: 64e6, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" } }); }
export function git(shop, ...args) {
  const { status, stdout, stderr } = tried(shop, ...args);
  if (status !== 0) throw new Error(`git ${args[0]}: ${stderr.trim()}`);
  return stdout;
}

/** A copy of the shop at `to`, bugs included, as a git repository of its own. */
export function openShop(from, to) {
  cpSync(from, to, { recursive: true });
  git(to, "init", "-q", "-b", "main");
  git(to, "add", "-A");
  git(to, "commit", "-q", "-m", "The shop");
  mark(to);
}

/** Remembers main as it is now: the tests it has are what every fix is held to. */
const START = "refs/backlog/start";
export const mark = (shop) => git(shop, "update-ref", START, "main");
const isTest = (path) => /(^|\/)tests?\/|\.test\.\w+$/.test(path);

/** The shop with its history as one file, for an agent to clone. */
export function pack(shop) {
  const file = join(shop, ".git", "shop.bundle");
  git(shop, "bundle", "create", "-q", file, "HEAD", "main");
  return readFileSync(file);
}

/** Runs the tests of the code in `dir`. It is an agent's code, so it may read that folder and nothing else. */
export async function check(dir) {
  const said = await run(process.execPath, ["--permission", `--allow-fs-read=${dir}`, "--test-isolation=none", "--test-reporter=tap", "--test"], { cwd: dir, encoding: "utf8", timeout: 30_000, maxBuffer: 16e6, env: {} }).then((r) => ({ ok: true, out: r.stdout }), (error) => ({ ok: false, out: error.stdout ?? "" }));
  const passed = Number(/^# pass (\d+)/m.exec(said.out)?.[1] ?? 0), failed = [...said.out.matchAll(/^\s*not ok \d+ - (.*)$/gm)].map((m) => m[1]);
  if (said.ok && passed) return { ok: true, line: `${passed} tests pass`, passed };
  return { ok: false, line: failed.length ? `${failed.length} failing: ${failed.slice(0, 3).join("; ")}` : "the tests did not run to their end" };
}

const branch = (t) => `ticket-${t.id}`;

/** The files a branch and main both changed and git cannot join, or none. */
export function conflicts(shop, t) {
  const { status, stdout, stderr } = tried(shop, "merge-tree", "--write-tree", "--name-only", "--no-messages", "main", branch(t));
  if (status === 0) return [];
  if (status !== 1) throw new Error(`git merge-tree: ${stderr.trim()}`);
  return stdout.trim().split("\n").slice(1);
}

/** What a branch changes: its commits and its files, each file with its patch as GitHub gives it. */
export function changes(shop, t) {
  const from = git(shop, "merge-base", "main", branch(t)).trim(), range = `${from}..${branch(t)}`;
  const commits = git(shop, "log", "--reverse", "--no-merges", "--format=%h%x09%an%x09%s", range).trim().split("\n").filter(Boolean).map((l) => { const [sha, by, title] = l.split("\t"); return { sha, by, title }; });
  const files = git(shop, "diff", "--no-renames", "--numstat", from, branch(t)).trim().split("\n").filter(Boolean).map((l) => {
    const [plus, minus, path] = l.split("\t"), text = git(shop, "diff", "--no-renames", "--no-ext-diff", from, branch(t), "--", path), at = text.indexOf("\n@@");
    return { path, plus: Number(plus) || 0, minus: Number(minus) || 0, patch: at < 0 ? "" : text.slice(at + 1).trimEnd() };
  });
  return { commits, files };
}
export const count = (files) => files.reduce((n, f) => ({ plus: n.plus + f.plus, minus: n.minus + f.minus }), { plus: 0, minus: 0 });

/** Takes an agent's commits to the ticket's branch, and tests them together with what main has by now. Main is not touched. */
export async function propose(shop, t, bundle) {
  const file = join(shop, ".git", `${branch(t)}.bundle`);
  writeFileSync(file, bundle);
  try { git(shop, "fetch", "-q", "--no-tags", file, `+HEAD:refs/heads/${branch(t)}`); }
  catch { return { ok: false, line: "its bundle has no commits git can read" }; }
  finally { rmSync(file, { force: true }); }
  if (tried(shop, "merge-base", "main", branch(t)).status !== 0) return { ok: false, line: "its commits do not start from the shop's main" };
  for (const told of t.joins ?? []) joined(shop, t, told);
  const { commits, files } = changes(shop, t);
  if (!files.length) return { ok: false, line: "nothing is committed" };
  // The project's checks are what the fix is held to, so a fix does not change them.
  const off = files.find((f) => f.path.startsWith(".github/") || f.path === ".gitattributes");
  if (off) return { ok: false, line: `${off.path} is not part of a ticket: take it out` };
  const own = new Set(git(shop, "ls-tree", "-r", "--name-only", START).split("\n").filter(isTest)), held = files.find((f) => own.has(f.path));
  if (held) return { ok: false, line: `${held.path} is one of the shop's own tests: put it back as it was, and test your fix in a file of your own` };
  const result = await tested(shop, t), { plus, minus } = count(files);
  return result.ok ? { ok: true, line: `+${plus} −${minus}, ${result.line}`, tests: result.passed, commits, files } : result;
}

/** Without GitHub an agent has no way to fetch main. It joins the files it was told of by hand, and this makes the merge commit it could not: its own version of those files, and main's other changes. */
function joined(shop, t, { main, files }) {
  const room = `${shop}-${branch(t)}`;
  git(shop, "worktree", "add", "-q", "--force", "--detach", room, branch(t));
  try {
    tried(room, "merge", "-q", "--no-commit", "--no-ff", main);
    const clash = git(room, "diff", "--name-only", "--diff-filter=U").trim().split("\n").filter(Boolean);
    if (clash.some((f) => !files.includes(f)) || (clash.length && tried(room, "checkout", "-q", "--ours", "--", ...clash).status !== 0)) return; // it conflicts again, and its agent hears of it
    git(room, "add", "-A");
    git(room, "commit", "-q", "--allow-empty", "-m", "Join main");
    git(shop, "update-ref", `refs/heads/${branch(t)}`, git(room, "rev-parse", "HEAD").trim());
  } finally { git(shop, "worktree", "remove", "--force", room); }
}

/** The tests of a ticket's branch joined with what main has now, in a folder of its own. */
export async function tested(shop, t) {
  const clash = conflicts(shop, t), room = `${shop}-${branch(t)}`;
  if (clash.length) return { ok: false, conflict: clash, line: `conflicts with main in ${clash.join(", ")}` };
  git(shop, "worktree", "add", "-q", "--force", "--detach", room, "main");
  try {
    git(room, "merge", "-q", "--no-edit", branch(t));
    return await check(room);
  } finally { git(shop, "worktree", "remove", "--force", room); }
}

export const merge = (shop, t) => git(shop, "merge", "-q", "--no-ff", "-m", `Merge ticket ${t.id}: ${t.title}`, branch(t));

/** What main got since the branch left it, in the files both changed. */
export const since = (shop, t, files) => git(shop, "diff", "--no-ext-diff", git(shop, "merge-base", "main", branch(t)).trim(), "main", "--", ...files).slice(0, 12_000);

const HAND = "git bundle create -q /workspace/fix.bundle HEAD";
export const prompt = (t, repo) => `You have issue #${t.id} of the Mug Shop: ${t.title}

${t.about}

Get the code: git clone -q ${repo ? `https://github.com/${repo}.git` : "inputs/shop.bundle"} shop && cd shop && git checkout -q -b ${t.branch}
Commit as yourself: git config user.name "${t.who?.name ?? "Agent"}" && git config user.email "${t.who?.handle ?? "agent"}@example.com"
1. Read README.md and the code the issue is about. See the problem for yourself before you change anything.
2. Do what the issue asks and nothing else. Teammates are changing other parts of the shop at the same time, so keep your change small.
3. Add tests for it in a test file of your own, then run npm test. Leave the tests that are there and .github alone and add no dependencies.
4. Commit in one to three commits with short, plain messages.
5. Write the pull request's description in /workspace/pr.md: what was wrong, what you changed, how you tested it. Under 120 words.
6. Hand it in: ${HAND}
The board opens the pull request from that file, so you need not push. Whenever you change something later, commit it and run step 6 again.
If the issue leaves a decision to the person, ask them with ask_person before you build. Before each step say in under ten words what you are doing. End with one short sentence on what the shop does better now, with no file names.`;

/** What an agent is told when main has moved under its branch. */
export const moved = (shop, t, files, repo) => `Teammates' fixes were merged while you worked, and yours now conflicts with main in ${files.join(", ")}.
${repo ? "In your clone run: git pull -q --no-rebase origin main" : `Bring this change of theirs into your clone by hand:\n${since(shop, t, files)}`}
Keep both changes working, run npm test, commit, and hand it in again: ${HAND}`;
