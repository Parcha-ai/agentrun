// A run's GitHub token from its operator (runner/operator-github.ts, RunCreate `github: "operator"`): the hook's
// `github_token` ask (learning-judge.ts), the token's hold, renewal, single ask and quiet minute, its revoke at the
// release, and each shell command's environment: GH_TOKEN, no prompts, and git's credential helper appended after any
// GIT_CONFIG_* entries the command already has. The shell paths: the bash tool and the host's exec on this machine (Mode
// 2, the local Workspace), in a computer (process exec), and Archil's serverless exec over a fake disk; none without the
// opt-in and none under a bash policy.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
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

const { GITHUB_CREDENTIAL_HELPER, githubCommandEnv, operatorGithubTokens, RENEW_UNDER_MS, revokeInstallationToken, runOperatorGithub, UNAVAILABLE_MS } = await import("../dist/runner/operator-github.js");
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
  await revokeInstallationToken(minted.token, "http://127.0.0.1:9");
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
