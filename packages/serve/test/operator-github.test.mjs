// A run's GitHub token from its operator (runner/operator-github.ts, RunCreate `github: "operator"`): the hook's
// `github_token` ask (learning-judge.ts), the token's hold, renewal, single ask and quiet minute, its revoke at the
// release, and each shell command's environment: GH_TOKEN, no prompts, and git's credential helper appended after any
// GIT_CONFIG_* entries the command already has. The shell paths: the bash tool and the host's exec on this machine (Mode
// 2, the local Workspace), in a computer (process exec), and Archil's serverless exec over a fake disk; none without the
// opt-in and none under a bash policy.
import assert from "node:assert/strict";
import { keySum, sha256Of } from "../dist/run-keys-ended.js";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { readBackOf } from "@parcha/agentrun-computer";
import { openSqliteStore } from "../dist/store/index.js";
import { archilWorkspace, localWorkspace } from "../dist/workspace/index.js";
import { answerText } from "../dist/workspace/executors.js";
import { runHands } from "../dist/workspace/run-tools.js";
import { POLICY_GIT_CONFIG, policyEnv } from "../dist/bash-read-only.js";
import { startFauxGitHub } from "../dist/github-faux.js";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";
import { hookServer } from "./trigger-support.mjs";
import { agentWithRevision } from "./store-helpers.mjs";

const { GITHUB_CREDENTIAL_HELPER, githubCommandEnv, installationIdentity, operatorGithubTokens, RENEW_UNDER_MS, revokeInstallationToken, runOperatorGithub, UNAVAILABLE_MS } = await import("../dist/runner/operator-github.js");
const { askHost, besideLearningJudge, githubTokenOf, LEARNING_ASK_PREFIX, LEARNING_JUDGE_MS, sealToken, startLearningRelay, writeLearningJudge } = await import("../dist/learning-judge.js");
const { mintSecret, verify } = await import("../dist/standard-webhooks.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { secretRedactor } = await import("../dist/runner/redact.js");

const HELPER_KEY = "credential.https://github.com.helper";
const TOKEN = "not-a-secret-operator-token-0001";
const MINUTE = 60_000;
const QUESTION = { kind: "github_token", agent_id: "builder", run_id: "run_1", labels: { job: "job_1" } };

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function scratch(prefix = "agentrun-operator-github-") {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}
const answerWith = (status, body) => (res) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};

test("githubCommandEnv: GH_TOKEN, no prompts, and the empty helper then the token's helper as git config entries, appended after any the command has", () => {
  const plain = githubCommandEnv({ PATH: "/usr/bin" }, TOKEN);
  assert.deepEqual(plain, {
    PATH: "/usr/bin",
    GH_TOKEN: TOKEN,
    GH_PROMPT_DISABLED: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: HELPER_KEY,
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: HELPER_KEY,
    GIT_CONFIG_VALUE_1: '!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$GH_TOKEN"; }; f',
  });
  assert.equal(GITHUB_CREDENTIAL_HELPER, plain.GIT_CONFIG_VALUE_1);
  // After a policy's entries (the read-only policy's twelve): theirs kept at their indexes, the count raised by two.
  const policy = policyEnv("read-only");
  const n = POLICY_GIT_CONFIG.length;
  const merged = githubCommandEnv(policy, TOKEN);
  assert.equal(merged.GIT_CONFIG_COUNT, String(n + 2));
  for (let i = 0; i < n; i++) {
    assert.equal(merged[`GIT_CONFIG_KEY_${i}`], policy[`GIT_CONFIG_KEY_${i}`], `entry ${i} kept`);
    assert.equal(merged[`GIT_CONFIG_VALUE_${i}`], policy[`GIT_CONFIG_VALUE_${i}`], `entry ${i} kept`);
  }
  assert.deepEqual([merged[`GIT_CONFIG_KEY_${n}`], merged[`GIT_CONFIG_VALUE_${n}`]], [HELPER_KEY, ""]);
  assert.deepEqual([merged[`GIT_CONFIG_KEY_${n + 1}`], merged[`GIT_CONFIG_VALUE_${n + 1}`]], [HELPER_KEY, GITHUB_CREDENTIAL_HELPER]);
  // A count that is no count is read as none.
  assert.equal(githubCommandEnv({ GIT_CONFIG_COUNT: "x" }, TOKEN).GIT_CONFIG_KEY_0, HELPER_KEY);
});

test("git reads the token through the helper alone: an image's own helper for github.com is dropped, and `get` answers x-access-token and $GH_TOKEN", (t) => {
  if (spawnSync("git", ["version"]).status !== 0) return t.skip("no git here");
  const home = scratch();
  // A helper the image set for github.com, which must not answer.
  const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "gitconfig") };
  spawnSync("git", ["config", "--file", env.GIT_CONFIG_GLOBAL, `${HELPER_KEY}`, "!echo password=from-the-image"], { env });
  const filled = spawnSync("git", ["credential", "fill"], { env: githubCommandEnv(env, TOKEN), input: "protocol=https\nhost=github.com\npath=org/repo.git\n\n", encoding: "utf8" });
  assert.equal(filled.status, 0, filled.stderr);
  assert.match(filled.stdout, /^username=x-access-token$/m);
  assert.match(filled.stdout, new RegExp(`^password=${TOKEN}$`, "m"));
  assert.doesNotMatch(filled.stdout, /from-the-image/);
});

/** A claim's tokens over a scripted ask, on a clock the test moves. */
function tokensOver(answers, options = {}) {
  let t = 1_000_000;
  const asked = [], held = [], revoked = [];
  const tokens = operatorGithubTokens({
    ask: async () => {
      asked.push(t);
      const next = answers.shift();
      return typeof next === "function" ? next() : next;
    },
    hold: (token) => held.push(token),
    revoke: async (token) => void revoked.push(token),
    now: () => t,
    ...options,
  });
  return { tokens, asked, held, revoked, move: (ms) => { t += ms; }, at: () => t };
}

test("a token is asked when a command needs one, kept while it has 30 minutes or more left, and asked again once it has less", async () => {
  const first = { token: `${TOKEN}-one`, expiresAt: 1_000_000 + 60 * MINUTE };
  const second = { token: `${TOKEN}-two`, expiresAt: 1_000_000 + 120 * MINUTE };
  const run = tokensOver([first, second]);
  assert.equal(run.asked.length, 0, "nothing asked before a command");
  assert.deepEqual(await run.tokens.current(), first);
  run.move(30 * MINUTE);
  assert.deepEqual(await run.tokens.current(), first, "30 minutes left: kept");
  assert.equal(run.asked.length, 1);
  run.move(1);
  assert.deepEqual(await run.tokens.current(), second, "under 30 minutes left: asked again");
  assert.equal(run.asked.length, 2);
  assert.equal(RENEW_UNDER_MS, 30 * MINUTE);
  assert.deepEqual(run.held, [first.token, second.token], "each token held before a command is handed it");
});

test("commands at once share one ask", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const run = tokensOver([async () => { await gate; return { token: TOKEN, expiresAt: 1_000_000 + 60 * MINUTE }; }]);
  const envs = Promise.all([1, 2, 3, 4].map(() => run.tokens.commandEnv({ PATH: "/bin" })));
  release();
  for (const env of await envs) assert.equal(env.GH_TOKEN, TOKEN);
  assert.equal(run.asked.length, 1);
});

test("no token (none, an unavailable answer, a token too short-lived or not token-shaped): the command runs without GitHub's variables, and nothing is asked again for 60 s", async () => {
  const short = { token: `${TOKEN}-short`, expiresAt: 1_000_000 + 10 * MINUTE };
  for (const [name, answer] of [["none", undefined], ["a throw", () => { throw new Error(`a failure naming ${TOKEN}`); }], ["too short-lived", short], ["not token-shaped", { token: "has a space in it", expiresAt: 1_000_000 + 60 * MINUTE }]]) {
    const run = tokensOver([answer, { token: TOKEN, expiresAt: 1_000_000 + 2 * 60 * MINUTE }]);
    assert.deepEqual(await run.tokens.commandEnv({ PATH: "/bin" }), { PATH: "/bin" }, name);
    run.move(UNAVAILABLE_MS - 1);
    assert.deepEqual(await run.tokens.commandEnv({ PATH: "/bin" }), { PATH: "/bin" }, `${name}: quiet`);
    assert.equal(run.asked.length, 1, `${name}: asked once in the quiet minute`);
    run.move(1);
    assert.equal((await run.tokens.commandEnv({ PATH: "/bin" })).GH_TOKEN, TOKEN, `${name}: asked again after 60 s`);
    assert.equal(run.asked.length, 2);
    if (answer === short) {
      assert.ok(run.held.includes(short.token), "a short-lived token is held all the same");
      await run.tokens.release();
      assert.ok(run.revoked.includes(short.token), "and revoked at the release");
    }
  }
  assert.equal(UNAVAILABLE_MS, MINUTE);
});

test("the release revokes every token handed, asks nothing after, and revokes a token that answers after it", async () => {
  const run = tokensOver([{ token: `${TOKEN}-a`, expiresAt: 1_000_000 + 40 * MINUTE }, { token: `${TOKEN}-b`, expiresAt: 1_000_000 + 120 * MINUTE }]);
  await run.tokens.current();
  run.move(11 * MINUTE);
  await run.tokens.current();
  await run.tokens.release();
  assert.deepEqual(run.revoked.sort(), [`${TOKEN}-a`, `${TOKEN}-b`]);
  assert.equal(await run.tokens.current(), undefined);
  assert.deepEqual(await run.tokens.commandEnv({}), {});
  assert.equal(run.asked.length, 2, "nothing asked after the release");
  // An ask in flight at the release: the release waits it out, revokes its token before it resolves, and hands it to no
  // command.
  let land;
  const late = tokensOver([() => new Promise((resolve) => { land = resolve; })]);
  const pending = late.tokens.current();
  await new Promise((resolve) => setImmediate(resolve));
  let done = false;
  const releasing = late.tokens.release().then(() => { done = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(done, false, "the release waits on the ask under way");
  land({ token: `${TOKEN}-late`, expiresAt: 1_000_000 + 60 * MINUTE });
  await releasing;
  assert.equal(await pending, undefined);
  assert.deepEqual(late.revoked, [`${TOKEN}-late`], "revoked before the release resolved");
});

test("the hook's github_token ask: signed with the hook's secret, its event id the webhook-id, the body as sent; a token answer is the token, any other none, in words that hold nothing of the answer", async (t) => {
  const expires = "2026-12-16T12:00:00Z";
  const cases = [
    { name: "a token", status: 200, body: { token: TOKEN, expires_at: expires }, want: { keep: true, token: TOKEN, expires_at: Date.parse(expires) } },
    { name: "unavailable", status: 200, body: { unavailable: "not_connected" }, want: /has no GitHub token/ },
    { name: "a token with no expiry", status: 200, body: { token: TOKEN }, want: /names no GitHub token/ },
    { name: "a token with an expiry that is no time", status: 200, body: { token: TOKEN, expires_at: "soon" }, want: /names no GitHub token/ },
    { name: "not JSON", status: 200, body: `token=${TOKEN}`, want: /not JSON/ },
    { name: "an outage", status: 503, body: { token: TOKEN, expires_at: expires }, want: /answered 503/ },
    { name: "a token on 201, not 200", status: 201, body: { token: TOKEN, expires_at: expires }, want: /answered 201/ },
    { name: "a token on 202, not 200", status: 202, body: { token: TOKEN, expires_at: expires }, want: /answered 202/ },
  ];
  for (const one of cases) {
    const secret = mintSecret();
    const hook = await hookServer(t, answerWith(one.status, one.body));
    const eventId = crypto.randomUUID();
    const verdict = await askHost({ url: hook.url, secret }, { ...QUESTION, event_id: eventId }, Date.now() + LEARNING_JUDGE_MS);
    if (one.want instanceof RegExp) {
      assert.match(verdict.unjudged ?? "", one.want, `${one.name}: ${JSON.stringify(verdict)}`);
      assert.ok(!JSON.stringify(verdict).includes(TOKEN), `${one.name}: the words hold no part of the answer`);
    } else assert.deepEqual(verdict, one.want, one.name);
    const [{ headers, body, sent }] = hook.got;
    assert.equal(verify(secret, headers, body, Date.now()), undefined, `${one.name}: signed`);
    assert.equal(headers["webhook-id"], eventId);
    assert.deepEqual(sent, { kind: "github_token", event_id: eventId, run_id: "run_1", agent_id: "builder", labels: { job: "job_1" } });
  }
  // No answer in time: none.
  const slow = await hookServer(t, () => new Promise(() => {}));
  const verdict = await askHost({ url: slow.url, secret: mintSecret(), bound: () => AbortSignal.timeout(50) }, { ...QUESTION, event_id: crypto.randomUUID() }, Date.now() + LEARNING_JUDGE_MS);
  assert.ok("unjudged" in verdict, JSON.stringify(verdict));
});

/** A SQLite store in a directory of its own (server role), and a runner's handle on the same data. */
async function stores(t) {
  const dir = scratch("agentrun-operator-store-");
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const runner = await openSqliteStore({ dataDir: dir, role: "runner" });
  t.after(async () => {
    await runner.close().catch(() => {});
    await server.close().catch(() => {});
  });
  return { dir, server, runner };
}

test("githubTokenOf: nothing asked on a server with no hook; a runner apart asks through the store, the token sealed in the row and opened with the seal key; a runner beside asks in its process", async (t) => {
  const { dir, server, runner } = await stores(t);
  const expires = new Date(Date.now() + 60 * MINUTE).toISOString();
  const hook = await hookServer(t, answerWith(200, { token: TOKEN, expires_at: expires }));
  const sealKey = Buffer.alloc(32, 7);
  const ask = githubTokenOf(runner.settings, dir, { sealKey, pollMs: 10 });
  assert.equal(await ask(QUESTION), undefined, "no row: no hook, nothing asked");
  await writeLearningJudge(server.settings, { judged: false, relay: false });
  assert.equal(await ask(QUESTION), undefined);
  assert.equal(hook.got.length, 0);
  // Through the store: every row the relay writes is recorded, and none holds the token in the clear.
  await writeLearningJudge(server.settings, { judged: false, relay: true });
  const written = [];
  const settings = { all: (o) => server.settings.all(o), removeIf: (k, v) => server.settings.removeIf(k, v), replaceIf: (k, before, value) => { written.push(JSON.stringify(value)); return server.settings.replaceIf(k, before, value); } };
  const seen = [];
  const relay = startLearningRelay({ settings, hook: { url: hook.url, secret: mintSecret() }, pollMs: 10, sealKey, seen: (token, at) => seen.push([token, at]) });
  t.after(() => relay.close());
  assert.deepEqual(await ask(QUESTION), { token: TOKEN, expiresAt: Date.parse(expires) });
  assert.equal(hook.got.length, 1);
  assert.match(hook.got[0].sent.event_id, /^[0-9a-f-]{36}$/, "a new UUID");
  assert.ok(written.some((row) => row.includes("sealed_token")), "the answer was written sealed");
  assert.ok(written.every((row) => !row.includes(TOKEN)), "no row holds the token in the clear");
  assert.deepEqual(seen, [[TOKEN, Date.parse(expires)]], "the server's secret stores were told");
  assert.equal((await server.settings.all({ prefix: LEARNING_ASK_PREFIX })).length, 0, "the ask's row is gone");
  // A runner with another seal key opens nothing.
  assert.equal(await githubTokenOf(runner.settings, dir, { sealKey: Buffer.alloc(32, 8), pollMs: 10 })(QUESTION), undefined);
  await relay.close();
  // Beside: in the process, nothing written.
  const unset = besideLearningJudge(dir, { url: hook.url, secret: mintSecret() });
  t.after(unset);
  let wrote = 0;
  const quiet = { get: (key) => server.settings.get(key), putIfAbsent: async () => void wrote++, removeIf: async () => true };
  assert.deepEqual(await githubTokenOf(quiet, dir)(QUESTION), { token: TOKEN, expiresAt: Date.parse(expires) });
  assert.equal(wrote, 0);
  // sealToken with no key writes no token at all.
  assert.ok("unjudged" in sealToken({ keep: true, token: TOKEN, expires_at: 1 }, "e", undefined));
});

test("the hook's unavailable, an outage and no answer in time each give a run's commands no token; each is asked once in a minute", async (t) => {
  for (const [name, answer] of [["unavailable", answerWith(200, { unavailable: "not_connected" })], ["an outage", answerWith(502, {})]]) {
    const { dir, server } = await stores(t);
    const hook = await hookServer(t, answer);
    await writeLearningJudge(server.settings, { judged: false, relay: true });
    const unset = besideLearningJudge(dir, { url: hook.url, secret: mintSecret() });
    t.after(unset);
    const redact = heldRedactor(secretRedactor([]));
    const tokens = runOperatorGithub({ store: server, sealKey: Buffer.alloc(32, 1), data: dir }, { runId: "run_1", agentId: "builder", labels: {} }, (token) => redact.carry("run_1", [token]));
    assert.deepEqual(await tokens.commandEnv({ PATH: "/bin" }), { PATH: "/bin" }, name);
    assert.deepEqual(await tokens.commandEnv({ PATH: "/bin" }), { PATH: "/bin" }, name);
    assert.equal(hook.got.length, 1, `${name}: one ask`);
  }
});

test("revokeInstallationToken revokes at GitHub's API with `Authorization: token`: the fake GitHub's token stops working; an unreachable API never throws", async (t) => {
  const github = await startFauxGitHub();
  t.after(() => github.close());
  const minted = await (await fetch(`${github.url}/app/installations/1/access_tokens`, { method: "POST", body: "{}" })).json();
  const reads = () => fetch(`${github.url}/installation/repositories`, { headers: { authorization: `token ${minted.token}` } }).then((res) => res.status);
  assert.equal(await reads(), 200);
  await revokeInstallationToken(minted.token, github.url);
  assert.equal(await reads(), 401, "revoked");
  assert.equal((await (await fetch(`${github.url}/_faux/revoked`)).json()).revoked, 1);
  assert.match(await revokeInstallationToken(minted.token, "http://127.0.0.1:9", { againMs: 1 }), /^no answer$/);
});

/** A GitHub that answers each revoke with the next of `statuses`, the last one for good; `null` answers nothing. */
async function revoking(t, ...statuses) {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push([req.method, req.url]);
    const status = statuses.length > 1 ? statuses.shift() : statuses[0];
    if (status !== null) res.writeHead(status).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (server.close(resolve), server.closeAllConnections())));
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}

for (const [what, statuses, tries, why] of [
  ["a 204", [204], 1, undefined],
  ["a 503, then a 204", [503, 204], 2, undefined],
  ["a 429, then a 204", [429, 204], 2, undefined],
  ["no answer, then a 401: the first try reached it", [null, 401], 2, undefined],
  ["a 404: gone already", [404], 1, undefined],
  ["two 503s", [503], 2, "HTTP 503"],
  ["no answer twice", [null], 2, "no answer"],
  ["a 403, which a second try can't change", [403], 1, "HTTP 403"],
]) test(`a revoke GitHub answers with ${what}: ${tries === 1 ? "one try" : "two tries"}, ${why ? "not confirmed" : "revoked"}`, async (t) => {
  const github = await revoking(t, ...statuses);
  assert.equal(await revokeInstallationToken(TOKEN, github.url, { tryMs: 300, againMs: 1 }), why);
  assert.deepEqual(github.seen, Array(tries).fill(["DELETE", "/installation/token"]));
});

test("a release says in one line how many tokens GitHub did not confirm revoked, without a token, and ends", async (t) => {
  const said = t.mock.method(console, "warn", () => undefined);
  const lines = () => said.mock.calls.map((call) => call.arguments.join(" "));
  const answers = () => ["one", "two", "three"].map((name, n) => ({ token: `${TOKEN}-${name}`, expiresAt: 1_000_000 + (n + 1) * 60 * MINUTE }));
  const spent = async (revoke) => {
    const run = tokensOver(answers(), { run: "run_1", revoke });
    for (let n = 0; n < 3; n++) (await run.tokens.current(), run.move(46 * MINUTE));
    await run.tokens.release();
  };
  await spent(async () => undefined);
  assert.deepEqual(lines(), [], "all revoked: nothing said");
  await spent(async (token) => { if (token.endsWith("two")) return "HTTP 503"; if (token.endsWith("three")) throw new Error(`no ${token}`); });
  assert.equal(lines().length, 1);
  assert.match(lines()[0], /run run_1: GitHub did not confirm that 2 of the run's 3 GitHub tokens are revoked \(HTTP 503; the revoke failed\)/);
  assert.ok(!lines()[0].includes(TOKEN));
});

/** A run's hands over `workspace` (and a computer when given), each command handed `token` by a claim's tokens. */
async function handsWith(workspace, { computer, bashPolicy, optIn = true, mode = 2 } = {}) {
  const redact = heldRedactor(secretRedactor([]));
  const tokens = !optIn ? undefined : operatorGithubTokens({ ask: async () => ({ token: TOKEN, expiresAt: Date.now() + 60 * MINUTE }), hold: (one) => redact.carry("run_1", [one]) });
  const hands = await runHands(workspace, computer, { mode, noExec: undefined, context: ctx, ...(tokens ? { commandEnv: tokens.commandEnv } : {}), ...(bashPolicy === undefined ? {} : { bashPolicy }) });
  return { hands, redact, tokens };
}
const bash = async (hands, command) => answerText(await hands.executors.bash({ command }, {}));
const PRINT = 'echo "token=$GH_TOKEN prompt=$GH_PROMPT_DISABLED/$GIT_TERMINAL_PROMPT count=${GIT_CONFIG_COUNT:-none}"';

test("the bash tool and the host's exec on this machine (Mode 2): each command gets the token's variables; the run's redactor cuts the token", async () => {
  const root = join(scratch(), "work");
  mkdirSync(root);
  const { hands, redact } = await handsWith(localWorkspace(root));
  const out = await bash(hands, PRINT);
  assert.match(out, new RegExp(`token=${TOKEN} prompt=1/0 count=2`), out);
  const execd = [];
  const result = await hands.hands.exec(PRINT, { timeoutS: 30, onOutput: ({ data }) => execd.push(data) });
  assert.equal(result.exitCode, 0, JSON.stringify(result));
  assert.match(execd.join(""), new RegExp(`token=${TOKEN}`));
  // What the timeline and the journal are written through cuts it.
  assert.ok(!redact(out).includes(TOKEN), redact(out));
  assert.ok(!redact.carried("run_1")(out).includes(TOKEN));
});

test("in a computer: the bash tool's process gets the token's variables", async () => {
  const root = join(scratch(), "work");
  mkdirSync(root);
  const computer = { kind: "sandbox", computer: realProcesses(fakeComputer(root), root), check: { readBackOf } };
  const { hands } = await handsWith(localWorkspace(root), { computer, mode: 1 });
  assert.match(await bash(hands, PRINT), new RegExp(`token=${TOKEN} prompt=1/0 count=2`));
});

test("Archil's serverless exec (env -i): the command gets the token's variables, and the disk holds nothing of it", async () => {
  const disk = new FakeArchilDisk();
  const { hands } = await handsWith(archilWorkspace(disk, "agents/acme-0123456789abcdef/runs/r1/work"));
  const out = await bash(hands, PRINT);
  assert.match(out, new RegExp(`token=${TOKEN} prompt=1/0 count=2`), out);
  for (const [key, bytes] of disk.files) assert.ok(!Buffer.from(bytes).toString("latin1").includes(TOKEN), `${key} holds the token`);
});

test("no opt-in, or a bash policy: no command gets the token, and nothing is asked", async () => {
  const root = join(scratch(), "work");
  mkdirSync(root);
  const none = await handsWith(localWorkspace(root), { optIn: false });
  assert.match(await bash(none.hands, PRINT), /token= prompt=\/ count=none/);
  let asked = 0;
  const tokens = operatorGithubTokens({ ask: async () => { asked++; return { token: TOKEN, expiresAt: Date.now() + 60 * MINUTE }; }, hold: () => {} });
  // In a computer, as a read-only shell runs (on this machine it could not deny its network, and runs nothing).
  const computer = { kind: "sandbox", computer: realProcesses(fakeComputer(root), root), check: { readBackOf } };
  const hands = await runHands(localWorkspace(root), computer, { mode: 1, noExec: undefined, context: ctx, commandEnv: tokens.commandEnv, bashPolicy: "read-only" });
  const out = await bash(hands, PRINT);
  assert.doesNotMatch(out, new RegExp(TOKEN));
  assert.match(out, new RegExp(`count=${POLICY_GIT_CONFIG.length}`), "the policy's own git config, no helper added");
  assert.equal(asked, 0);
});

test("a pane's tool bridge: each command it runs gets the token's variables in its own environment, and what the CLI is shown is cut of the token", async (t) => {
  const { startPaneBridge } = await import("../dist/runner/pane-bridge.js");
  const { runInBox } = await import("../dist/runner/pane-sh.js");
  const { sharedBox } = await import("../dist/runner/codex-attach.js");
  const { activityClock } = await import("../dist/runner/activity-clock.js");
  const root = scratch("pane-bridge-op-");
  const dir = scratch("pane-bridge-op-private-");
  const computer = realProcesses(fakeComputer(root), root);
  const clock = activityClock();
  const box = sharedBox(async () => ({ client: computer.client, release: async () => undefined }), 60_000, clock);
  const tokens = operatorGithubTokens({ ask: async () => ({ token: TOKEN, expiresAt: Date.now() + 60 * MINUTE }), hold: () => {} });
  const bridge = await startPaneBridge({ box, dir, clock, github: { commandEnv: tokens.commandEnv, shown: () => tokens.shown() } });
  t.after(async () => (await bridge.close(), await box.drop("the test's end")));
  const out = [];
  const code = await runInBox(`${PRINT}; test "$GH_TOKEN" = ${TOKEN} && echo same`, bridge.env, (data) => out.push(data), () => undefined, new AbortController().signal);
  const text = Buffer.concat(out).toString("utf8");
  assert.equal(code, 0, text);
  assert.match(text, /prompt=1\/0 count=2/);
  assert.match(text, /^same$/m, "the command's environment holds the token");
  assert.ok(!text.includes(TOKEN), `the CLI is shown no token: ${text}`);
});

const APP = { name: "agentrun-faux[bot]", email: "4242+agentrun-faux[bot]@users.noreply.github.com" };
const VIEWER = { data: { viewer: { login: "agentrun-faux[bot]", databaseId: 4242 } } };
const identityVars = (env) => Object.fromEntries(Object.entries(env).filter(([name]) => /^GIT_(AUTHOR|COMMITTER)_/.test(name)));
const ALL_VARS = { GIT_AUTHOR_NAME: APP.name, GIT_AUTHOR_EMAIL: APP.email, GIT_COMMITTER_NAME: APP.name, GIT_COMMITTER_EMAIL: APP.email };

/** A fake GitHub API's POST /graphql, answering with `answer`: the requests it got. */
async function graphqlServer(t, answer, revoke = 404) {
  const got = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method === "DELETE" && req.url === "/installation/token") return void res.writeHead(revoke).end();
    if (req.method !== "POST" || req.url !== "/graphql") return void res.writeHead(404).end();
    got.push({ headers: req.headers, sent: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
    answer(res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => (server.closeAllConnections(), server.close()));
  return { url: `http://127.0.0.1:${server.address().port}`, got };
}

test("installationIdentity: GraphQL's viewer is the App's bot at its noreply address; any other answer, or none in time, is no identity", async (t) => {
  const good = await graphqlServer(t, answerWith(200, VIEWER));
  assert.deepEqual(await installationIdentity(TOKEN, good.url), APP);
  assert.equal(good.got[0].headers.authorization, `token ${TOKEN}`);
  assert.deepEqual(good.got[0].sent, { query: "{viewer{login databaseId}}" });
  const viewer = (login, databaseId) => ({ data: { viewer: { login, databaseId } } });
  for (const [name, answer] of [
    ["a person's login", answerWith(200, viewer("octocat", 1))],
    ["no id", answerWith(200, viewer("some-app[bot]", undefined))],
    ["an id that is no number", answerWith(200, viewer("some-app[bot]", "4242"))],
    ["a login with a line break", answerWith(200, viewer("a\nb[bot]", 1))],
    ["errors alone", answerWith(200, { errors: [{ message: "no" }] })],
    ["null", answerWith(200, "null")],
    ["not JSON", answerWith(200, "<html>")],
    ["401", answerWith(401, VIEWER)],
  ]) {
    const api = await graphqlServer(t, answer);
    assert.equal(await installationIdentity(TOKEN, api.url), undefined, name);
  }
  const slow = await graphqlServer(t, () => {});
  assert.equal(await installationIdentity(TOKEN, slow.url, 50), undefined, "no answer in time");
  assert.equal(await installationIdentity(TOKEN, "http://127.0.0.1:9"), undefined, "unreachable");
});

test("githubCommandEnv: the App's identity as git's author and committer, each only where the command's environment names none", () => {
  assert.deepEqual(identityVars(githubCommandEnv({}, TOKEN, APP)), ALL_VARS);
  assert.deepEqual(identityVars(githubCommandEnv({}, TOKEN)), {});
  const own = { GIT_AUTHOR_NAME: "Own Author", GIT_AUTHOR_EMAIL: "own@example.invalid" };
  assert.deepEqual(identityVars(githubCommandEnv(own, TOKEN, APP)), { ...own, GIT_COMMITTER_NAME: APP.name, GIT_COMMITTER_EMAIL: APP.email });
});

test("the App is asked once for a claim's many commands and renewed tokens, and one failed ask is tried again at once", async (t) => {
  const warn = t.mock.method(console, "warn", () => undefined);
  const fails = [["answers at once", []], ["not named once", [async () => undefined]], ["a throw once", [async () => { throw new Error("no"); }]]];
  for (const [name, first] of fails) {
    let asks = 0;
    const wanted = first.length + 1;
    const run = tokensOver([{ token: `${TOKEN}-one`, expiresAt: 1_000_000 + 60 * MINUTE }, { token: `${TOKEN}-two`, expiresAt: 1_000_000 + 180 * MINUTE }], { identify: async () => (asks++, first.length ? first.shift()() : APP) });
    for (const env of await Promise.all([1, 2, 3].map(() => run.tokens.commandEnv({})))) assert.deepEqual(identityVars(env), ALL_VARS, name);
    run.move(45 * MINUTE);
    const renewed = await run.tokens.commandEnv({});
    assert.equal(renewed.GH_TOKEN, `${TOKEN}-two`);
    assert.deepEqual(identityVars(renewed), ALL_VARS, `${name}: renewed`);
    assert.equal(asks, wanted, `${name}: the named App is kept`);
  }
  assert.equal(warn.mock.callCount(), 0);
});

test("two failed asks: the command runs with its token and no identity, one line is logged without the token, and the next token asks again", async (t) => {
  const warn = t.mock.method(console, "warn", () => undefined);
  let asks = 0;
  const run = tokensOver([{ token: `${TOKEN}-one`, expiresAt: 1_000_000 + 60 * MINUTE }, { token: `${TOKEN}-two`, expiresAt: 1_000_000 + 180 * MINUTE }], { identify: async () => (++asks <= 2 ? undefined : APP) });
  for (const env of await Promise.all([1, 2, 3].map(() => run.tokens.commandEnv({})))) {
    assert.equal(env.GH_TOKEN, `${TOKEN}-one`);
    assert.deepEqual(identityVars(env), {});
  }
  assert.deepEqual(identityVars(await run.tokens.commandEnv({})), {}, "the held token stays as it was handed");
  assert.equal(asks, 2);
  assert.equal(warn.mock.callCount(), 1);
  const line = warn.mock.calls[0].arguments.join(" ");
  assert.match(line, /did not name the App/);
  assert.ok(!line.includes(TOKEN), line);
  run.move(45 * MINUTE);
  const renewed = await run.tokens.commandEnv({});
  assert.equal(renewed.GH_TOKEN, `${TOKEN}-two`);
  assert.deepEqual(identityVars(renewed), ALL_VARS);
  assert.equal(asks, 3);
  assert.equal(warn.mock.callCount(), 1);
});

test("a run's own process asks GitHub nothing: its runner's token carries the App", async () => {
  // A run's own process asks nothing: its runner's token carries the App.
  const child = tokensOver([{ token: TOKEN, expiresAt: 1_000_000 + 60 * MINUTE, identity: APP }]);
  assert.deepEqual(identityVars(await child.tokens.commandEnv({})), ALL_VARS);
});

/** A repository under `root` whose own config names another author, as a model might set it. */
function repoIn(root) {
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" };
  for (const args of [["init", "-q", "repo"], ["-C", "repo", "config", "user.name", "Codex"], ["-C", "repo", "config", "user.email", "codex@example.invalid"]]) assert.equal(spawnSync("git", args, { cwd: root, env }).status, 0);
}
const WHO = "git log --format='%an <%ae>|%cn <%ce>|%(trailers:key=Co-Authored-By,separator=;)' -1";
const APP_WHO = `${APP.name} <${APP.email}>|${APP.name} <${APP.email}>|`;
const TRAILER = "Co-Authored-By: A Person <person@example.invalid>";
/** The ways a tool or a model names an author by itself: the repository's `git config` (repoIn), `-c`, and `--author`.
 *  Then a commit with a trailer someone asked for. Each line WHO prints is one commit. */
const COMMITS = [
  `cd repo && git commit -q --allow-empty -m default && ${WHO}`,
  `git -c user.name=codex -c user.email=codex@example.invalid commit -q --allow-empty -m one -m '${TRAILER}' && ${WHO}`,
  `git -c user.name=codex commit -q --amend --allow-empty --no-edit && ${WHO}`,
  `git commit -q --allow-empty --author='Codex <codex@example.invalid>' -m flagged && ${WHO}`,
].join(" && ");
/** The App is author and committer, over git config and `-c`; a commit carries no trailer but one asked for, which stays
 *  as written; `--author` still names the author, and the committer stays the App. */
const assertCommits = (text) => assert.deepEqual(text.trim().split("\n").filter((line) => line.includes("|")), [
  APP_WHO,
  `${APP_WHO}${TRAILER}`,
  `${APP_WHO}${TRAILER}`,
  `Codex <codex@example.invalid>|${APP.name} <${APP.email}>|`,
], text);

/** A claim's tokens as a runner makes them: asked of the launch hook, the App of GitHub's API. */
async function claimTokens(t, graphql = answerWith(200, VIEWER), revoke = undefined) {
  const { dir, server } = await stores(t);
  await agentWithRevision(server, "builder", "rev_1");
  await server.runs.create({ id: "run_1", agentId: "builder", revisionId: "rev_1" }, { body: { input: { content: "Go." } } });
  const claim = await server.claim("run_1", "runner-a", { leaseMs: 60 * MINUTE });
  const hook = await hookServer(t, answerWith(200, { token: TOKEN, expires_at: new Date(Date.now() + 60 * MINUTE).toISOString() }));
  const api = await graphqlServer(t, graphql, revoke);
  await writeLearningJudge(server.settings, { judged: false, relay: true });
  t.after(besideLearningJudge(dir, { url: hook.url, secret: mintSecret() }));
  const tokens = runOperatorGithub({ store: server, sealKey: Buffer.alloc(32, 1), data: dir, githubApi: api.url }, { runId: "run_1", epoch: claim.epoch, agentId: "builder", labels: {} }, () => {});
  return { tokens, api, hook, server };
}

test("a regular run's shell (bash and exec, Codex's and Claude's alike) commits and amends as the App, over the repository's and the command line's names", async (t) => {
  const root = scratch();
  repoIn(root);
  const { tokens, api } = await claimTokens(t);
  const hands = await runHands(localWorkspace(root), undefined, { mode: 2, noExec: undefined, context: ctx, commandEnv: tokens.commandEnv });
  assertCommits(await bash(hands, COMMITS));
  const execd = [];
  const result = await hands.hands.exec(`cd repo && git commit -q --allow-empty -m exec && ${WHO}`, { timeoutS: 30, onOutput: ({ data }) => execd.push(data) });
  assert.equal(result.exitCode, 0);
  assert.equal(execd.join("").trim(), APP_WHO);
  assert.equal(api.got.length, 1, "one lookup for every command");
});

test("keys ended, 8", async (t) => {
  for (const [status, noted] of [[204, true], [403, false]]) await t.test(String(status), async (t) => {
    const { tokens, server } = await claimTokens(t, answerWith(200, VIEWER), status);
    assert.equal((await tokens.commandEnv({ PATH: "/bin" })).GH_TOKEN, TOKEN);
    await tokens.release();
    const row = await server.settings.get("run-keys-ended:run_1");
    assert.deepEqual(row?.sums, noted ? [keySum(Buffer.alloc(32, 1), "run_1", sha256Of(TOKEN))] : undefined);
  });
});

test("with the App not named, a command still gets its token and no identity", async (t) => {
  const { tokens, api } = await claimTokens(t, answerWith(502, {}));
  const env = await tokens.commandEnv({ PATH: "/bin" });
  assert.equal(env.GH_TOKEN, TOKEN);
  assert.deepEqual(identityVars(env), {});
  await tokens.commandEnv({ PATH: "/bin" });
  assert.equal(api.got.length, 2, "asked twice for the one token, not again for its next command");
});

test("a Claude Code terminal's commands (the tool bridge) commit and amend as the App; its start writes includeCoAuthoredBy false and asks for no token", async (t) => {
  const { claudeHomeFiles } = await import("../dist/runner/claude-attach.js");
  const { startPaneBridge } = await import("../dist/runner/pane-bridge.js");
  const { runInBox } = await import("../dist/runner/pane-sh.js");
  const { sharedBox } = await import("../dist/runner/codex-attach.js");
  const { activityClock } = await import("../dist/runner/activity-clock.js");
  const root = scratch("pane-bridge-id-");
  repoIn(root);
  const clock = activityClock();
  const computer = realProcesses(fakeComputer(root), root);
  const box = sharedBox(async () => ({ client: computer.client, release: async () => undefined }), 60_000, clock);
  const { tokens, api, hook } = await claimTokens(t);
  const bridge = await startPaneBridge({ box, dir: scratch("pane-bridge-id-private-"), clock, github: { commandEnv: tokens.commandEnv, shown: () => tokens.shown() } });
  t.after(async () => (await bridge.close(), await box.drop("the test's end")));
  const home = scratch("pane-bridge-id-home-");
  await claudeHomeFiles(home, root, []);
  assert.equal(JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8")).includeCoAuthoredBy, false);
  assert.deepEqual([hook.got.length, api.got.length], [0, 0], "no token and no App asked before a command");
  const out = [];
  const code = await runInBox(`cd ${root} && ${COMMITS}`, bridge.env, (data) => out.push(data), () => undefined, new AbortController().signal);
  const text = Buffer.concat(out).toString("utf8");
  assert.equal(code, 0, text);
  assertCommits(text);
  assert.ok(hook.got.length >= 1, "the commands asked for the token");
});

test("a Codex terminal's commands (the exec-server relay and a person's !command) commit and amend as the App", async (t) => {
  const { codexRelay, secretRun } = await import("../dist/onepassword/codex-secrets.js");
  const root = scratch();
  repoIn(root);
  const { tokens } = await claimTokens(t);
  const github = { commandEnv: tokens.commandEnv, shown: () => tokens.shown() };
  const run = (argv, env) => spawnSync(argv[0], argv.slice(1), { cwd: root, env: { PATH: process.env.PATH, HOME: root, ...env }, encoding: "utf8" });
  const start = { id: 1, method: "process/start", params: { argv: ["/bin/sh", "-c", COMMITS], env: {} } };
  const { params } = JSON.parse(await codexRelay(undefined, undefined, github).inbound(JSON.stringify(start)));
  const relayed = run(params.argv, params.env);
  assert.equal(relayed.status, 0, relayed.stderr);
  assertCommits(relayed.stdout);
  const typed = await secretRun(async (command) => {
    const ran = run(command.argv, command.env);
    return { exitCode: ran.status, stdout: ran.stdout, stderr: ran.stderr, timedOut: false };
  }, undefined, github)({ argv: ["/bin/sh", "-c", COMMITS] });
  assert.equal(typed.exitCode, 0, typed.stderr);
  assertCommits(typed.stdout);
});
