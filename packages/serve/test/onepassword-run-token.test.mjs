// A run's own 1Password service account token (onepassword_token, runonepassword/1, src/onepassword/run-token.ts): the
// start's intake (taken off the body, sealed with the launch, refused by field without its value, outside the
// Idempotency-Key's fingerprint); each shell command's environment (OP_SERVICE_ACCOUNT_TOKEN, set last, none under a bash
// policy and none at the disk, a pane's commands too, cut from what the pane is shown); the claim's 1Password lease, which reads with the
// run's token over the runner's own; and end to end in Mode 2 with a runner apart, in its process and in a run's own:
// a command at the disk gets neither the run's token nor the runner's, and no request to the disk nor anything the run
// kept (its timeline, every store row, the disk) holds the token, its base64 or its hex. Every token here is made at random.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { readBackOf } from "@parcha/agentrun-computer";
import { agent, client, FAUX, follow, launchOf, linkHarnesses, serve, startInProcessRunner, startServe, whenFree, withEnv, writableTree } from "./support.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { onePasswordFixture } from "./fixtures/onepassword.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";
import { closeOpenSessions, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { streamingSandbox } from "./fixtures/streaming-sandbox.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { KINDS } from "./workspace-kinds-fixture.mjs";

const { localWorkspace } = await import("../dist/workspace/index.js");
const { answerText } = await import("../dist/workspace/executors.js");
const { runHands } = await import("../dist/workspace/run-tools.js");
const { withRunToken, openRunOnePassword } = await import("../dist/onepassword/run-token.js");
const { operatorGithubTokens } = await import("../dist/runner/operator-github.js");
const { VaultLease, NO_RUN_TOKEN, claimRunToken, leaseFor, dropLease } = await import("../dist/onepassword/lease.js");
const { API_ONLY_MCP_ORIGINS_KEY } = await import("../dist/mcp-api-only-origins.js");
const { fakeMaker } = await import("../dist/onepassword/fake.js");
const { openRunLaunch, sealRunLaunch } = await import("../dist/store/seal.js");
const { heldRedactor, processSecretRedactor, secretRedactor } = await import("../dist/runner/redact.js");
const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const { saveArchilSettings } = await import("../dist/archil-settings.js");
const presence = await import("../dist/runner/presence.js");
const { RUNNER_STALE_MS } = await import("../dist/store/store.js");

const token = () => `ops_${randomBytes(48).toString("base64url")}`;
const sha = (text) => createHash("sha256").update(text).digest("hex");
/** The token and the encoded forms a command could print it in. */
const forms = (value) => [value, Buffer.from(value).toString("base64"), Buffer.from(value).toString("base64url"), Buffer.from(value).toString("hex")];

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function scratchDir(prefix = "agentrun-run-op-") {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}
/** Every file under `root`, read as latin1. */
function filesUnder(root) {
  const out = [];
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    if (statSync(path).isDirectory()) out.push(...filesUnder(path));
    else out.push([path, readFileSync(path).toString("latin1")]);
  }
  return out;
}
const bash = async (hands, command) => answerText(await hands.executors.bash({ command }, {}));
/** No row of any table of the store in `data` holds `value`, raw or encoded. */
function noRowHolds(data, value) {
  const db = new DatabaseSync(join(data, "store.sqlite"), { readOnly: true, timeout: 5_000 });
  try {
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
      for (const row of db.prepare(`SELECT * FROM "${name}"`).all()) {
        const text = Object.values(row).map((one) => (one instanceof Uint8Array ? Buffer.from(one).toString("latin1") : String(one))).join("\n");
        for (const form of forms(value)) assert.ok(!text.includes(form), `a row of ${name} holds the token`);
      }
    }
  } finally {
    db.close();
  }
}
const PRINT = 'echo "op=$(printf %s "$OP_SERVICE_ACCOUNT_TOKEN" | sha256sum | cut -c1-64) gh=${GH_TOKEN:-none}"';

/** PRINT, then the token raw, in base64 and in hex. */
const PRINT_ALL = `${PRINT}; echo "raw=$OP_SERVICE_ACCOUNT_TOKEN"; echo "b64=$(printf %s "$OP_SERVICE_ACCOUNT_TOKEN" | base64 -w0)"; echo "hex=$(printf %s "$OP_SERVICE_ACCOUNT_TOKEN" | od -An -tx1 | tr -d ' \\n')"`;

test("the start takes onepassword_token off the body: sealed with the launch, in no read, refused by field without its value, and outside the key's fingerprint", { timeout: 120_000 }, async (t) => {
  const sealKey = randomBytes(32);
  withEnv(t, { AGENTRUN_SEAL_KEY: sealKey.toString("base64") }, ["OP_SERVICE_ACCOUNT_TOKEN"]);
  const server = await serve(t, { runner: false });
  assert.equal((await server.api("GET", "/capabilities")).body.features.run_onepassword, true);
  assert.equal((await server.api("POST", "/agents", agent("builder", { harness: "pi" }))).status, 201);
  for (const wrong of ["x7Kq2v", "~", " ", "has a space in it, so no header", 42, null, { token: "x" }]) {
    const refused = await server.api("POST", "/agents/builder/runs", { input: { content: "hi" }, onepassword_token: wrong });
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.deepEqual(refused.body.error.fields.map((field) => field.field), ["onepassword_token"]);
    if (typeof wrong === "string" && wrong.length > 1) assert.ok(!JSON.stringify(refused.body).includes(wrong), "the refusal never shows the value");
  }
  // Another handed key has no empty value: model_key and each value of keys.
  for (const [field, body] of [["model_key", { model_key: "" }], ["keys.PARALLEL_API_KEY", { keys: { PARALLEL_API_KEY: "" } }]]) {
    const refused = await server.api("POST", "/agents/builder/runs", { input: { content: "hi" }, ...body });
    assert.deepEqual([refused.status, refused.body.error?.fields?.map((one) => one.field)], [422, [field]], JSON.stringify(refused.body));
  }
  const first = token();
  const key = { "idempotency-key": "run-op-1" };
  const started = await server.api("POST", "/agents/builder/runs", { input: { content: "hi" }, onepassword_token: first }, key);
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  const view = await server.api("GET", `/runs/${runId}`);
  for (const one of [started.body, view.body, launchOf(server.data, runId)]) assert.ok(!JSON.stringify(one).includes(first), "no read holds it");
  const store = await openSqliteStore({ dataDir: server.data, role: "runner" });
  t.after(() => store.close());
  assert.equal(openRunLaunch(sealKey, runId, (await store.runs.launch(runId)).sealed)?.onepassword, first, "sealed with the run's launch");
  assert.equal(await openRunOnePassword({ runs: store.runs, sealKey }, runId), first);
  // Another token under the same key is the same request: the token is no part of its fingerprint.
  const again = await server.api("POST", "/agents/builder/runs", { input: { content: "hi" }, onepassword_token: token() }, key);
  assert.equal(again.body.run_id, runId);
  // A run started without it carries none.
  const plain = await server.api("POST", "/agents/builder/runs", { input: { content: "hi" } });
  assert.equal(await openRunOnePassword({ runs: store.runs, sealKey }, plain.body.run_id), undefined);
});

test("withRunToken: each command gets the run's token last, over GitHub's variables and any OP_SERVICE_ACCOUNT_TOKEN it had; no token, the inner environment as it is", async () => {
  const run = token();
  const github = operatorGithubTokens({ ask: async () => ({ token: "not-a-secret-github-token-0001", expiresAt: Date.now() + 3_600_000 }), hold: () => {} });
  const env = await withRunToken(github.commandEnv, run)({ OP_SERVICE_ACCOUNT_TOKEN: "an-install-token-not-this-runs", PATH: "/bin" });
  assert.equal(env.OP_SERVICE_ACCOUNT_TOKEN, run);
  assert.equal(env.GH_TOKEN, "not-a-secret-github-token-0001");
  assert.equal(env.PATH, "/bin");
  assert.equal((await withRunToken(undefined, run)({}))?.OP_SERVICE_ACCOUNT_TOKEN, run);
  assert.equal(withRunToken(github.commandEnv, undefined), github.commandEnv);
  assert.equal(withRunToken(undefined, undefined), undefined);
});

test("a computer's commands get the token in each command's environment, a command at the disk gets GitHub's alone, the folder holds none of it, and a bash policy hands it to none", async () => {
  const run = token();
  const redact = heldRedactor(secretRedactor([]));
  redact.carry("run_1", [run]);
  const root = join(scratchDir(), "work");
  mkdirSync(root);
  const github = operatorGithubTokens({ ask: async () => ({ token: "not-a-secret-github-token-0001", expiresAt: Date.now() + 3_600_000 }), hold: () => {} });
  const local = await runHands(localWorkspace(root), undefined, { mode: 2, noExec: undefined, context: ctx, commandEnv: withRunToken(github.commandEnv, run) });
  assert.match(await bash(local, `${PRINT}; echo "set=[\${OP_SERVICE_ACCOUNT_TOKEN+yes}]"`), new RegExp(`op=${sha("")} gh=not-a-secret-github-token-0001\\s+set=\\[\\]`), "a command at the disk");
  const computer = { kind: "sandbox", computer: realProcesses(fakeComputer(root), root), check: { readBackOf } };
  const boxed = await runHands(localWorkspace(root), computer, { mode: 1, noExec: undefined, context: ctx, commandEnv: withRunToken(undefined, run) });
  // A command uses the token as the 1Password CLI does (read from the environment), and prints it raw and encoded.
  const out = await bash(boxed, `${PRINT}; printf %s "$OP_SERVICE_ACCOUNT_TOKEN"; echo; printf %s "$OP_SERVICE_ACCOUNT_TOKEN" | base64 -w0; echo; printf %s "$OP_SERVICE_ACCOUNT_TOKEN" | od -An -tx1 | tr -d ' \\n'`);
  assert.match(out, new RegExp(`op=${sha(run)} gh=none`), out);
  const cut = redact.carried("run_1")(out);
  for (const form of forms(run)) assert.ok(!cut.includes(form), `the run's cut leaves a form of the token: ${cut}`);
  const policed = await runHands(localWorkspace(root), computer, { mode: 1, noExec: undefined, context: ctx, commandEnv: withRunToken(undefined, run), bashPolicy: "read-only" });
  assert.match(await bash(policed, PRINT), new RegExp(`op=${sha("")}`), "a read-only shell is handed no token");
  for (const [path, text] of filesUnder(root)) for (const form of forms(run)) assert.ok(!text.includes(form), `${path} holds the token`);
});

test("a pane's tool bridge: each command gets the run's token, and what the CLI is shown is cut of it", async (t) => {
  const { startPaneBridge } = await import("../dist/runner/pane-bridge.js");
  const { runInBox } = await import("../dist/runner/pane-sh.js");
  const { sharedBox } = await import("../dist/runner/codex-attach.js");
  const { activityClock } = await import("../dist/runner/activity-clock.js");
  const run = token();
  const root = scratchDir("pane-bridge-run-op-");
  const dir = scratchDir("pane-bridge-run-op-private-");
  const computer = realProcesses(fakeComputer(root), root);
  const clock = activityClock();
  const box = sharedBox(async () => ({ client: computer.client, release: async () => undefined }), 60_000, clock);
  const bridge = await startPaneBridge({ box, dir, clock, github: { commandEnv: withRunToken(undefined, run), shown: () => [run] } });
  t.after(async () => (await bridge.close(), await box.drop("the test's end")));
  const out = [];
  const code = await runInBox(`${PRINT}; printf %s "$OP_SERVICE_ACCOUNT_TOKEN"`, bridge.env, (data) => out.push(data), () => undefined, new AbortController().signal);
  const text = Buffer.concat(out).toString("utf8");
  assert.equal(code, 0, text);
  assert.match(text, new RegExp(`op=${sha(run)}`), text);
  assert.ok(!text.includes(run), `the CLI is shown no token: ${text}`);
  for (const [path, body] of [...filesUnder(root), ...filesUnder(dir)]) assert.ok(!body.includes(run), `${path} holds the token`);
});

test("the claim opens the run's token and carries it into the run's redactor before it hands it on; a run that carries none, or a launch that does not open, hands none", async () => {
  const { claimOnePasswordToken } = await import("../dist/runner/claim-secrets.js");
  const sealKey = randomBytes(32);
  const run = token();
  const events = [];
  const runs = { launch: async (id) => (events.push(["read", id]), { sealed: sealRunLaunch(sealKey, id, { onepassword: run }) }) };
  const got = await claimOnePasswordToken({ store: { runs }, sealKey }, { runId: "run_1", epoch: 1 }, (values) => events.push(["carry", ...values]));
  events.push(["handed", got]);
  assert.deepEqual(events, [["read", "run_1"], ["carry", run], ["handed", run]]);
  const redact = heldRedactor(secretRedactor([]));
  await claimOnePasswordToken({ store: { runs }, sealKey }, { runId: "run_2", epoch: 1 }, (values) => redact.carry("run_2", values));
  const printed = `raw=${run} b64=${Buffer.from(run).toString("base64")} hex=${Buffer.from(run).toString("hex")}`;
  for (const form of forms(run)) assert.ok(!redact.carried("run_2")(printed).includes(form), "the run's cut holds it from its claim, raw and encoded");
  const carried = [];
  assert.equal(await claimOnePasswordToken({ store: { runs: { launch: async () => ({ sealed: null }) } }, sealKey }, { runId: "run_3", epoch: 1 }, (values) => carried.push(...values)), undefined);
  await assert.rejects(claimOnePasswordToken({ store: { runs }, sealKey: randomBytes(32) }, { runId: "run_4", epoch: 1 }, (values) => carried.push(...values)), /do not open/);
  assert.deepEqual(carried, []);
  for (const runId of ["run_1", "run_2", "run_3"]) dropLease({ runId, epoch: 1 });
});

/** A lease over the fake 1Password whose fixture knows the workspace's token (fx.token: Panes and Shared) and an
 *  install's (`install`: Ops alone), the runner's environment setting the install's, and run_1's launch as `sealed`. */
async function leaseWithRun(t, sealed, sealKey) {
  const fx = onePasswordFixture(scratchDir("run-op-lease-"));
  const install = token();
  fx.edit((fixture) => (fixture.tokens[install] = { vaults: ["Ops"], environments: [] }));
  const store = { sealedKeys: { get: async () => undefined }, runs: { launch: async () => ({ sealed: sealed(fx.token) }) } };
  return { fx, install, lease: new VaultLease({ store, sealKey, env: { OP_SERVICE_ACCOUNT_TOKEN: install }, runId: "run_1", maker: fakeMaker(fx.path) }) };
}

test("the claim's lease reads with the run's own token, never the runner's OP_SERVICE_ACCOUNT_TOKEN; a launch that does not open refuses, never falling back to it", async (t) => {
  const sealKey = randomBytes(32);
  const own = await leaseWithRun(t, (ws) => sealRunLaunch(sealKey, "run_1", { onepassword: ws }), sealKey);
  const granted = await own.lease.grant(["op://Panes/Linear/credential", "op://Ops/Deploy Host/credential"]);
  assert.equal(granted.get("op://Panes/Linear/credential").value, own.fx.values.linear, "read with the workspace's token");
  assert.ok("refused" in granted.get("op://Ops/Deploy Host/credential"), "the install's vault is not the workspace's");
  // Sealed under another key: the lease refuses everything, and reads nothing with the runner's token.
  const other = await leaseWithRun(t, (ws) => sealRunLaunch(randomBytes(32), "run_1", { onepassword: ws }), sealKey);
  const refused = await other.lease.grant(["op://Ops/Deploy Host/credential"]);
  assert.ok("refused" in refused.get("op://Ops/Deploy Host/credential"), JSON.stringify([...refused]));
  // A run that carries none reads with the runner's own, as before.
  const none = await leaseWithRun(t, () => null, sealKey);
  assert.equal((await none.lease.grant(["op://Ops/Deploy Host/credential"])).get("op://Ops/Deploy Host/credential").value, none.fx.values.ops);
});

test("a message's replacement token reaches the claim's lease at the run's next claim, as its commands' does: the lease keeps the token its claim first opened, and the launch is opened once", async () => {
  const sealKey = randomBytes(32);
  const fx = onePasswordFixture(scratchDir("run-op-swap-"));
  // Token A reads Panes and Shared (the fixture's); token B, which a message hands mid-claim, reads Ops alone.
  const replacement = token();
  fx.edit((fixture) => (fixture.tokens[replacement] = { vaults: ["Ops"], environments: [] }));
  let held = fx.token;
  let opens = 0;
  const runs = { launch: async () => ((opens += 1), { sealed: sealRunLaunch(sealKey, "run_1", { onepassword: held }) }) };
  const store = { sealedKeys: { get: async () => undefined }, runs, settings: settingsOf(true) };
  const claim = { runId: "run_1", epoch: 1 };
  const clock = { at: 0 };
  const deps = { store, sealKey, env: {}, maker: fakeMaker(fx.path), ttlMs: 1_000, now: () => clock.at };
  const lease = leaseFor(claim, deps);
  const linear = "op://Panes/Linear/credential";
  const deploy = "op://Ops/Deploy Host/credential";
  assert.equal((await lease.grant([linear])).get(linear).value, fx.values.linear, "read with A");
  held = replacement;
  // Past the TTL, every value is read again: still with A, never B, for the rest of this claim.
  clock.at += 2_000;
  const same = await lease.grant([linear, deploy]);
  assert.equal(same.get(linear).value, fx.values.linear, "still A mid-claim");
  assert.ok("refused" in same.get(deploy), "B's vault is not read mid-claim");
  assert.equal(opens, 1, "the launch is opened once per claim");
  // The next claim opens the launch again and reads with B.
  const next = leaseFor({ runId: "run_1", epoch: 2 }, deps);
  const after = await next.grant([deploy, linear]);
  assert.equal(after.get(deploy).value, fx.values.ops, "B from the next claim");
  assert.ok("refused" in after.get(linear), "A's vault is no longer read");
  assert.deepEqual((await lease.grant([linear])).get(linear), { refused: "the run's claim has ended" }, "the earlier claim's lease was dropped");
  dropLease({ runId: "run_1", epoch: 2 });
});

/** A store's settings as an API-only server holds them for its runners (holdApiOnlyMcpOrigins), or a self-hosted one's. */
const settingsOf = (apiOnly) => ({ get: async (key) => (apiOnly && key === API_ONLY_MCP_ORIGINS_KEY ? { origins: [] } : undefined) });

test("a message landing between the claim and the lease's first ask still reads the claim's token", async () => {
  const { claimOnePasswordToken } = await import("../dist/runner/claim-secrets.js");
  const sealKey = randomBytes(32);
  const fx = onePasswordFixture(scratchDir("run-op-between-"));
  // Token A reads Panes and Shared (the fixture's); token B, which a message hands after the claim opened A, reads Ops alone.
  const replacement = token();
  fx.edit((fixture) => (fixture.tokens[replacement] = { vaults: ["Ops"], environments: [] }));
  let sealedNow = fx.token;
  let opens = 0;
  const runs = { launch: async (id) => ((opens += 1), { sealed: sealRunLaunch(sealKey, id, { onepassword: sealedNow }) }) };
  const store = { sealedKeys: { get: async () => undefined }, runs, settings: settingsOf(true) };
  const deps = { store, sealKey, env: {}, maker: fakeMaker(fx.path) };
  const linear = "op://Panes/Linear/credential";
  const deploy = "op://Ops/Deploy Host/credential";
  /** The OP_SERVICE_ACCOUNT_TOKEN a command of `claim` gets: the token its claim opened at its start. */
  const commandOf = async (claim) => (await withRunToken(undefined, await claimOnePasswordToken({ store, sealKey }, claim, () => {}))({})).OP_SERVICE_ACCOUNT_TOKEN;
  const claim = { runId: "run_between", epoch: 1 };
  const command = await commandOf(claim);
  assert.ok(command === fx.token, "the claim's commands get A");
  // A message replaces the token before the lease's first ask: the launch now holds B.
  sealedNow = replacement;
  const granted = await leaseFor(claim, deps).grant([linear, deploy]);
  assert.equal(granted.get(linear).value, fx.values.linear, "the lease reads with A, the token its claim's commands got");
  assert.ok("refused" in granted.get(deploy), "B's vault is not read in this claim");
  assert.equal(opens, 1, "the claim opens the launch once, for its commands and its lease");
  // The next claim: B for both.
  const next = { runId: "run_between", epoch: 2 };
  assert.ok((await commandOf(next)) === replacement, "the next claim's commands get B");
  const after = await leaseFor(next, deps).grant([deploy, linear]);
  assert.equal(after.get(deploy).value, fx.values.ops, "the next claim's lease reads with B");
  assert.ok("refused" in after.get(linear), "A's vault is no longer read");
  dropLease(next);
});

test("a message sealed after the claim's commands opened the run's token and before the lease's first ask: the lease's reader is made with the commands' token, never the message's", async () => {
  const { claimOnePasswordToken } = await import("../dist/runner/claim-secrets.js");
  const fx = onePasswordFixture(scratchDir("run-op-window-"));
  const sealKey = randomBytes(32);
  // The first token reads Panes and Shared (the fixture's); the replacement, which a message seals, reads Ops alone.
  const firstToken = fx.token;
  const replacement = token();
  fx.edit((fixture) => (fixture.tokens[replacement] = { vaults: ["Ops"], environments: [] }));
  let held = firstToken;
  const runs = { launch: async () => ({ sealed: sealRunLaunch(sealKey, "run_window", { onepassword: held }) }) };
  const spy = spyMaker(fx.path);
  const deps = { store: { sealedKeys: { get: async () => undefined }, runs, settings: { get: async () => undefined } }, sealKey, env: {}, maker: spy.maker };
  const claim = { runId: "run_window", epoch: 1 };
  const carried = [];
  const commands = await claimOnePasswordToken({ store: { runs }, sealKey }, claim, (values) => carried.push(...values));
  assert.equal(commands, firstToken, "the claim's commands hold the first token");
  held = replacement; // a message lands during the claim's setup
  await leaseFor(claim, deps).grant(["op://Ops/Deploy Host/credential"]);
  dropLease(claim);
  assert.deepEqual(spy.made, [firstToken], "WINDOW: the lease reads with the token the claim's commands hold, never the message's");
  assert.deepEqual(carried, [firstToken], "the redactor carries the one token the claim holds");
});

test("two stores in one process, each claiming a run of the same id at the same epoch: each claim's commands and lease read its own store's token, never the other's", async () => {
  const { claimOnePasswordToken } = await import("../dist/runner/claim-secrets.js");
  const fx = onePasswordFixture(scratchDir("run-op-stores-"));
  const sealKey = randomBytes(32);
  // The first store's run holds the fixture's token (Panes and Shared); the second store's, under the same id, one that reads Ops alone.
  const theirs = token();
  fx.edit((fixture) => (fixture.tokens[theirs] = { vaults: ["Ops"], environments: [] }));
  const storeHolding = (held) => ({ sealedKeys: { get: async () => undefined }, runs: { launch: async (id) => ({ sealed: sealRunLaunch(sealKey, id, { onepassword: held }) }) }, settings: { get: async () => undefined } });
  const one = storeHolding(fx.token);
  const two = storeHolding(theirs);
  const claim = { runId: "run_shared", epoch: 1 };
  const [first, second] = await Promise.all([claimOnePasswordToken({ store: one, sealKey }, claim, () => {}), claimOnePasswordToken({ store: two, sealKey }, claim, () => {})]);
  assert.equal(first, fx.token, "the first store's claim reads its own token");
  assert.equal(second, theirs, "the second store's claim reads its own token, never the first store's");
  const spy = spyMaker(fx.path);
  const leaseOne = leaseFor(claim, { store: one, sealKey, env: {}, maker: spy.maker });
  const leaseTwo = leaseFor(claim, { store: two, sealKey, env: {}, maker: spy.maker });
  assert.notEqual(leaseOne, leaseTwo, "each store's claim has its own lease");
  assert.equal((await leaseOne.grant(["op://Panes/Linear/credential"])).get("op://Panes/Linear/credential").value, fx.values.linear);
  assert.equal((await leaseTwo.grant(["op://Ops/Deploy Host/credential"])).get("op://Ops/Deploy Host/credential").value, fx.values.ops);
  assert.deepEqual(spy.made, [fx.token, theirs], "each lease's reader is made with its own store's token");
  dropLease(claim);
});

/** A launch reader whose sealed column holds `box.held` at each read, counting its reads. */
function launchHolding(sealKey, box) {
  return { reads: 0, async launch(id) {
    this.reads += 1;
    return { sealed: sealRunLaunch(sealKey, id, { onepassword: box.held }) };
  } };
}

test("a claim's release forgets its run's token and lease in every store that holds them for that run and epoch: each store's next ask opens its launch again, and a later epoch's is kept", async () => {
  const fx = onePasswordFixture(scratchDir("run-op-release-"));
  const sealKey = randomBytes(32);
  const claim = { runId: "run_release_all", epoch: 2 };
  const later = { runId: claim.runId, epoch: 3 };
  const a = { held: token() };
  const b = { held: token() };
  const c = { held: token() };
  const runsA = launchHolding(sealKey, a);
  const runsB = launchHolding(sealKey, b);
  const runsC = launchHolding(sealKey, c);
  await claimRunToken(claim, { runs: runsA, sealKey });
  await claimRunToken(claim, { runs: runsB, sealKey });
  await claimRunToken(later, { runs: runsC, sealKey });
  const storeOf = (runs) => ({ sealedKeys: { get: async () => undefined }, runs, settings: { get: async () => undefined } });
  const leaseA = leaseFor(claim, { store: storeOf(runsA), sealKey, env: {}, maker: fakeMaker(fx.path) });
  const leaseB = leaseFor(claim, { store: storeOf(runsB), sealKey, env: {}, maker: fakeMaker(fx.path) });
  dropLease(claim);
  a.held = token();
  b.held = token();
  assert.equal(await claimRunToken(claim, { runs: runsA, sealKey }), a.held, "the first store's released token is never served again");
  assert.equal(await claimRunToken(claim, { runs: runsB, sealKey }), b.held, "nor the second store's");
  assert.deepEqual([runsA.reads, runsB.reads], [2, 2], "each store opens its launch again");
  for (const dropped of [leaseA, leaseB]) assert.ok("refused" in (await dropped.grant(["op://Panes/Linear/credential"])).get("op://Panes/Linear/credential"), "each store's released lease refuses");
  assert.equal(await claimRunToken(later, { runs: runsC, sealKey }), c.held);
  assert.equal(runsC.reads, 1, "a later epoch's token is not this release's");
  dropLease(claim);
  dropLease(later);
});

test("the token asked at a claim's start, its open failing before the claim awaits it, raises no unhandled rejection in a process with no handler for one, and the await that hands it on gets the failure", () => {
  const module = new URL("../dist/runner/claim-secrets.js", import.meta.url).href;
  const code = `
    const seen = [];
    process.on("unhandledRejection", (reason) => seen.push(String(reason?.message ?? reason)));
    const { claimOnePasswordTokenAtStart } = await import(${JSON.stringify(module)});
    const runs = { launch: async () => { throw new Error("the launch store is down"); } };
    const asked = claimOnePasswordTokenAtStart({ store: { runs }, sealKey: Buffer.alloc(32) }, { runId: "run_unawaited", epoch: 1 }, () => {});
    await new Promise((resolve) => setTimeout(resolve, 50));
    const late = await asked.then(() => "resolved", (error) => "rejected: " + error.message);
    await new Promise((resolve) => setTimeout(resolve, 20));
    process.stdout.write(JSON.stringify({ seen, late }));
  `;
  const ran = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 60_000 });
  assert.equal(ran.status, 0, ran.stderr);
  const { seen, late } = JSON.parse(ran.stdout);
  assert.deepEqual(seen, [], "no unhandled rejection while the claim is set up");
  assert.equal(late, "rejected: the launch store is down");
});

test("across epochs: epoch N+1's open from its claim read is its own, N keeps N's token, a stale epoch's late ask reads its own launch and ignores a handed one, and each release forgets only its epoch", async () => {
  const sealKey = randomBytes(32);
  const runId = "run_across_epochs";
  const N = { runId, epoch: 4 };
  const N1 = { runId, epoch: 5 };
  const box = { held: token() };
  const runs = launchHolding(sealKey, box);
  const first = box.held;
  const atN = claimRunToken(N, { runs, sealKey }, runs.launch(runId));
  assert.equal(await atN, first);
  box.held = token();
  const atN1 = claimRunToken(N1, { runs, sealKey }, runs.launch(runId));
  assert.equal(await atN1, box.held, "N+1's claim read opens N+1's launch, never N's kept token");
  assert.equal(await atN, first, "N's open is N's alone");
  const readsBefore = runs.reads;
  // A late ask of epoch N (its claim lost, a newer one held here): opened unkept from its own read, never from a launch
  // handed to it, and never replacing N+1's.
  assert.equal(await claimRunToken(N, { runs, sealKey }, Promise.resolve({ sealed: sealRunLaunch(sealKey, runId, { onepassword: token() }) })), box.held, "a stale epoch's ask reads its own launch, ignoring a handed one");
  dropLease(N);
  assert.equal(await claimRunToken(N1, { runs, sealKey }), box.held, "N+1's open survives N's release");
  assert.equal(runs.reads, readsBefore + 1, "only the stale ask read again");
  dropLease(N1);
  box.held = token();
  assert.equal(await claimRunToken(N1, { runs, sealKey }), box.held, "after N+1's release its next ask reads again");
  dropLease(N1);
});

test("two runs claimed at once by one runner, each in a process of its own: each run's process is handed its own run's token, never the other's", { timeout: 180_000 }, async (t) => {
  const { startRunner } = await import("../dist/runner/runner.js");
  const { computerForClaim } = await import("../dist/workspace/index.js");
  const { childLoops } = await import("../dist/runner/run-child-host.js");
  const { routeOf } = await import("../dist/runner/model-route.js");
  const { putSealedKey } = await import("../dist/server-keys.js");
  // No host model setting or key reaches the runs: their model is the loopback gateway's.
  withEnv(t, {}, Object.keys(process.env).filter((name) => /^(AGENT_MODEL|ANTHROPIC_|OPENAI_|OPENROUTER_|AWS_)/.test(name)));
  const sealKey = Buffer.alloc(32, 9);
  const dir = scratchDir("run-op-two-claims-");
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  const lines = [];
  const log = (line) => lines.push(String(line));
  const gw = await startFauxGateway({ text: "done" });
  let runner;
  t.after(async () => {
    await runner?.close().catch(() => {});
    await closeOpenSessions();
    await gw.close();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
  });
  await server.agents.create({ id: "agent-1", name: "Two" }, { id: "rev-1", kind: "agentic", body: { instructions: "Work.", tools: [] } });
  await putSealedKey(server, sealKey, "ANTHROPIC_API_KEY", `fake-test-key-two-claims-${"0".repeat(4)}`);
  const ids = ["run-a", "run-b"];
  const tokens = { "run-a": token(), "run-b": token() };
  for (const id of ids) await server.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Say done." }, title: id, place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } } });
  await server.flush?.();
  // run-a's launch read is held until run-b's has been asked, so the two claims' reads are in flight together.
  let bAsked;
  const bSeen = new Promise((resolve) => (bAsked = resolve));
  const launches = [];
  const read = store.runs.launch.bind(store.runs);
  store.runs.launch = async (id) => {
    launches.push(id);
    if (id === "run-b") bAsked();
    if (id === "run-a") await Promise.race([bSeen, new Promise((resolve) => setTimeout(resolve, 5_000))]);
    return { ...(await read(id)), sealed: sealRunLaunch(sealKey, id, { onepassword: tokens[id] }) };
  };
  // The runner's one redactor, its carries counted: what each run's process was handed is carried for that run.
  const redact = heldRedactor(processSecretRedactor());
  const carried = [];
  const carry = redact.carry.bind(redact);
  redact.carry = (runId, values) => (carried.push({ runId, values: [...values] }), carry(runId, values));
  const env = { PATH: process.env.PATH, TMPDIR: dir, ANTHROPIC_BASE_URL: gw.url, AGENTRUN_TELEMETRY: "0", NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT ?? "1" };
  const computerDeps = { kinds: KINDS, providers: {}, spec: () => ({ image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" }), check: { readBackOf }, log };
  const deps = { env, data: dir, journal: (claim) => store.journal(claim), store, sealKey, routeOf, computerForClaim, computerDeps, log };
  const createLoop = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log });
  runner = startRunner({ store, name: "runner-a", leaseMs: 60_000, stopMarginMs: 5_000, createLoop, redact });
  const end = Date.now() + 150_000;
  let rows;
  for (;;) {
    rows = await Promise.all(ids.map((id) => server.runs.get(id)));
    if (rows.every((row) => ["ended", "failed", "stopped", "parked"].includes(row.state) && row.runner === null)) break;
    assert.ok(Date.now() < end, `the runs rest: ${rows.map((row) => row.state)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.deepEqual(rows.map((row) => row.state), ["ended", "ended"], lines.slice(-30).join("\n"));
  const handed = (id) => carried.filter((one) => one.runId === id).flatMap((one) => one.values).filter((value) => value.startsWith("ops_"));
  for (const id of ids) {
    const other = ids.find((one) => one !== id);
    assert.ok(handed(id).includes(tokens[id]), `${id}'s process asked for and was handed its own token: ${handed(id).length} carried`);
    assert.ok(!handed(id).includes(tokens[other]), `${id} is never handed ${other}'s token`);
  }
  assert.deepEqual([...launches.slice(0, 2)].sort(), ids, `both claims' launch reads were in flight together: ${JSON.stringify(launches)}`);
  for (const line of lines) for (const id of ids) assert.ok(!line.includes(tokens[id]), "no runner line holds a token");
  for (const row of rows) for (const id of ids) assert.ok(!JSON.stringify(row).includes(tokens[id]), "no run row holds a token");
});

test("a CLI harness's claim whose run's token is replaced while its computer is set up uses the token it started with; the next claim gets the replacement", { timeout: 120_000 }, async (t) => {
  const { startRunner } = await import("../dist/runner/runner.js");
  const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
  const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
  const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
  const { FAUX_ENV } = await import("../dist/model.js");
  const dir = scratchDir("run-op-cli-setup-");
  await linkHarnesses(dir);
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.close().catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
  });
  const model = { provider: "anthropic", modelId: "claude-sonnet-5.5" };
  await server.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Run it.", harness: "claude-agent", tools: [] } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Go." }, title: "t", place: { mode: "runner" }, harness: "claude-agent", model } });
  const sealKey = randomBytes(32);
  const first = token();
  const replacement = token();
  let held = first;
  const bound = (target, overrides) => new Proxy(target, { get: (object, key) => (key in overrides ? overrides[key] : typeof object[key] === "function" ? object[key].bind(object) : object[key]) });
  const runs = bound(store.runs, { launch: async (id) => {
    const now = held;
    return { ...(await store.runs.launch(id)), sealed: sealRunLaunch(sealKey, id, { onepassword: now }) };
  } });
  const route = { model: "faux-1", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => `not-a-secret-${"r"}` }, fetch: scriptedOrigin([{ say: "done" }], []) };
  // A message lands while the claim's computer is being set up: the launch holds the replacement from here on.
  const computerForClaim = async () => {
    held = replacement;
    return { release: async () => {} };
  };
  const deps = { env: { [FAUX_ENV]: new URL("./fixtures/faux-probe.mjs", import.meta.url).pathname, ANTHROPIC_API_KEY: `not-a-secret-${"k"}` }, data: dir, journal: (claim) => store.journal(claim), store: bound(store, { runs }), sealKey, routeOf: async () => route, computerForClaim, installSettled: async () => "installed" };
  let got;
  const built = new Promise((resolve) => (got = resolve));
  // The claim's token, read from its open while the claim still holds it: the one its commands and its lease share.
  const build = (given, run, claim) => cliRunSpecFromLaunch(given, run, deps, claim).then(
    async (spec) => (got({ claim, token: await claimRunToken(claim, { runs, sealKey }) }), spec),
    (error) => (got({ claim, error }), Promise.reject(error)),
  );
  runner = startRunner({ store, name: "runner-a", leaseMs: 30_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30,
    createLoop: createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (_name, given) => createAdapterLoop((claim, run) => build(given, run, claim)) }) });
  const { claim, token: claimed, error } = await built;
  assert.equal(error, undefined, `the CLI's spec was built: ${error?.message}`);
  assert.equal(held, replacement, "the replacement landed during the claim's setup");
  assert.ok(claimed === first, "SETUP (CLI): the claim's commands and lease hold the token the claim started with, never the replacement");
  const next = { runId: claim.runId, epoch: claim.epoch + 1 };
  assert.ok((await claimRunToken(next, { runs, sealKey })) === replacement, "the next claim opens the replacement");
  dropLease(next);
});

test("a message that replaces the run's token while its claim's computer is set up reaches the next claim: this claim's commands carry the token it started with", { timeout: 60_000 }, async (t) => {
  const { startRunner } = await import("../dist/runner/runner.js");
  const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
  const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
  const { adapterRunSpecFromLaunch } = await import("../dist/runner/adapter-run-spec.js");
  const { runFolder } = await import("../dist/workspace/paths.js");
  const dir = scratchDir("run-op-setup-");
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let runner;
  t.after(async () => {
    await runner?.close().catch(() => {});
    await closeOpenSessions();
    await store.close().catch(() => {});
    await server.close().catch(() => {});
  });
  await server.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Run it.", tools: ["bash"] } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Go." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } } });
  const folder = runFolder(dir, "agent-1", "run-1");
  mkdirSync(folder, { recursive: true });
  const sealKey = randomBytes(32);
  const first = token();
  const replacement = token();
  // The run's launch as the store holds it at each read: its token is the one held when the read is asked.
  let held = first;
  const bound = (target, overrides) => new Proxy(target, { get: (object, key) => (key in overrides ? overrides[key] : typeof object[key] === "function" ? object[key].bind(object) : object[key]) });
  const runs = bound(store.runs, { launch: async (id) => {
    const now = held;
    return { ...(await store.runs.launch(id)), sealed: sealRunLaunch(sealKey, id, { onepassword: now }) };
  } });
  const requests = [];
  const route = {
    model: "faux-1", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => `not-a-secret-${"r"}` },
    fetch: scriptedOrigin([{ call: "bash", args: { command: PRINT_ALL } }, { say: "done" }], requests), price: () => 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 1_000,
  };
  // A message lands while the claim's computer is being set up: the launch holds the replacement from here on.
  const computerForClaim = async () => {
    held = replacement;
    return streamingSandbox(folder);
  };
  const deps = { env: {}, data: dir, journal: (claim) => store.journal(claim), store: bound(store, { runs }), sealKey, routeOf: async () => route, computerForClaim };
  runner = startRunner({ store, name: "runner-a", leaseMs: 30_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 30,
    createLoop: createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (_name, given) => createAdapterLoop((claim, run) => adapterRunSpecFromLaunch(given, run, deps, claim)) }) });
  for (const end = Date.now() + 30_000; requests.length < 2; await new Promise((resolve) => setTimeout(resolve, 20))) {
    assert.ok(Date.now() < end, `the model was answered the bash call's result: ${JSON.stringify(await server.runs.get("run-1"))}`);
  }
  const result = JSON.stringify(requests[1].messages);
  assert.equal(held, replacement, "the replacement landed during the claim's setup");
  assert.ok(!result.includes(`op=${sha(replacement)}`), "SETUP: this claim's command never carries the replacement");
  assert.match(result, new RegExp(`op=${sha(first)}`), "SETUP: this claim's command carries the token its claim started with");
  // The command printed the token raw and encoded: the model was handed none of it, and nothing the run kept holds it.
  assert.match(result, /raw=\S/, result);
  for (const form of forms(first)) assert.ok(!result.includes(form), "the model was never handed the token, raw or encoded");
  for (const end = Date.now() + 20_000; (await server.runs.get("run-1")).state !== "ended"; await sleep(20)) assert.ok(Date.now() < end, "the run ends");
  noRowHolds(dir, first);
  for (const [path, text] of filesUnder(dir)) for (const form of forms(first)) assert.ok(!text.includes(form), `${path} holds the token`);
});

test("a claim's lease never serves another run, an earlier epoch gets a dropped lease, a failed open is not kept, and an ask in flight when the claim ends is refused", async () => {
  const fx = onePasswordFixture(scratchDir("run-op-claims-"));
  const sealKey = randomBytes(32);
  const tokens = { run_open_a: fx.token, run_open_b: token() };
  fx.edit((fixture) => (fixture.tokens[tokens.run_open_b] = { vaults: ["Ops"], environments: [] }));
  let fail = 1;
  let gate;
  const runs = {
    launch: async (runId) => {
      if (gate) await gate;
      if (runId === "run_open_a" && fail-- > 0) throw new Error("store down");
      return { sealed: sealRunLaunch(sealKey, runId, { onepassword: tokens[runId] }) };
    },
  };
  const spy = spyMaker(fx.path);
  const deps = { store: { sealedKeys: { get: async () => undefined }, runs, settings: { get: async () => undefined } }, sealKey, env: {}, maker: spy.maker };
  const linear = "op://Panes/Linear/credential";
  const a = leaseFor({ runId: "run_open_a", epoch: 5 }, deps);
  const b = leaseFor({ runId: "run_open_b", epoch: 5 }, deps);
  assert.notEqual(a, b);
  assert.ok("refused" in (await a.grant([linear])).get(linear), "the open failed: refused");
  assert.equal((await a.grant([linear])).get(linear).value, fx.values.linear, "a failed open is not kept: the next ask opens again");
  assert.ok("refused" in (await b.grant([linear])).get(linear), "run_open_b reads with its own token, never run_open_a's");
  assert.deepEqual(spy.made, [tokens.run_open_a, tokens.run_open_b]);
  const older = leaseFor({ runId: "run_open_a", epoch: 4 }, deps);
  assert.deepEqual((await older.grant([linear])).get(linear), { refused: "the run's claim has ended" });
  assert.equal(leaseFor({ runId: "run_open_a", epoch: 5 }, deps), a, "the live claim keeps its lease");

  // An ask in flight across the claim's end.
  const c = leaseFor({ runId: "run_open_a", epoch: 6 }, deps);
  let open;
  gate = new Promise((resolve) => (open = resolve));
  const pending = c.grant([linear]);
  dropLease({ runId: "run_open_a", epoch: 6 });
  open();
  gate = undefined;
  assert.ok("refused" in (await pending).get(linear), "nothing is served after the claim ended");
  assert.deepEqual((await c.grant([linear])).get(linear), { refused: "the run's claim has ended" });
  dropLease({ runId: "run_open_b", epoch: 5 });

  // A lease made apart from a claim opens the run's token itself: a failed open is not kept there either.
  fail = 1;
  const apart = new VaultLease({ ...deps, runId: "run_open_a" });
  assert.ok("refused" in (await apart.grant([linear])).get(linear), "the open failed: refused");
  assert.equal((await apart.grant([linear])).get(linear).value, fx.values.linear, "a failed open is not kept: the next ask opens again");
});

test("on a server that hosts many workspaces (API-only), a run with no token of its own reads no 1Password: never with the runner's OP_SERVICE_ACCOUNT_TOKEN, and its commands get none", async (t) => {
  const sealKey = randomBytes(32);
  const hosted = await leaseWithRun(t, () => null, sealKey);
  const lease = new VaultLease({ store: { sealedKeys: { get: async () => "sealed" }, runs: { launch: async () => ({ sealed: null }) }, settings: settingsOf(true) }, sealKey, env: { OP_SERVICE_ACCOUNT_TOKEN: hosted.install }, runId: "run_1", maker: fakeMaker(hosted.fx.path) });
  const granted = await lease.grant(["op://Ops/Deploy Host/credential", "op://Panes/Linear/credential"]);
  assert.deepEqual([...granted.values()], [{ refused: NO_RUN_TOKEN }, { refused: NO_RUN_TOKEN }], "neither the runner's token nor a saved one is read");
  // A settings read that fails is taken as hosting many: still nothing read with the runner's token.
  const unread = new VaultLease({ store: { sealedKeys: { get: async () => undefined }, settings: { get: async () => { throw new Error("store down"); } } }, sealKey, env: { OP_SERVICE_ACCOUNT_TOKEN: hosted.install }, runId: "run_1", maker: fakeMaker(hosted.fx.path) });
  assert.deepEqual((await unread.grant(["op://Ops/Deploy Host/credential"])).get("op://Ops/Deploy Host/credential"), { refused: NO_RUN_TOKEN });
  // The run's own token still reads there.
  const own = new VaultLease({ store: { sealedKeys: { get: async () => undefined }, runs: { launch: async () => ({ sealed: sealRunLaunch(sealKey, "run_1", { onepassword: hosted.fx.token }) }) }, settings: settingsOf(true) }, sealKey, env: { OP_SERVICE_ACCOUNT_TOKEN: hosted.install }, runId: "run_1", maker: fakeMaker(hosted.fx.path) });
  assert.equal((await own.grant(["op://Panes/Linear/credential"])).get("op://Panes/Linear/credential").value, hosted.fx.values.linear);
  // Its commands: with the runner's environment setting the install's token, a run handed none gets none.
  const prior = process.env.OP_SERVICE_ACCOUNT_TOKEN;
  process.env.OP_SERVICE_ACCOUNT_TOKEN = hosted.install;
  t.after(() => (prior === undefined ? delete process.env.OP_SERVICE_ACCOUNT_TOKEN : (process.env.OP_SERVICE_ACCOUNT_TOKEN = prior)));
  const root = join(scratchDir(), "work");
  mkdirSync(root);
  const hands = await runHands(localWorkspace(root), undefined, { mode: 2, noExec: undefined, context: ctx, commandEnv: withRunToken(undefined, undefined) });
  assert.match(await bash(hands, 'echo "op=${OP_SERVICE_ACCOUNT_TOKEN:-none}"'), /op=none/);
});

test("a self-hosted server (not API-only) keeps its own token for a run that carries none, as on a laptop", async (t) => {
  const sealKey = randomBytes(32);
  const base = await leaseWithRun(t, () => null, sealKey);
  const lease = new VaultLease({ store: { sealedKeys: { get: async () => undefined }, runs: { launch: async () => ({ sealed: null }) }, settings: settingsOf(false) }, sealKey, env: { OP_SERVICE_ACCOUNT_TOKEN: base.install }, runId: "run_1", maker: fakeMaker(base.fx.path) });
  assert.equal((await lease.grant(["op://Ops/Deploy Host/credential"])).get("op://Ops/Deploy Host/credential").value, base.fx.values.ops);
});

/** A maker over the fake 1Password that records the token each reader is made with. */
function spyMaker(path) {
  const made = [];
  const inner = fakeMaker(path);
  return { made, maker: async (tokenIn, ...rest) => (made.push(tokenIn), inner(tokenIn, ...rest)) };
}

test("on a server that hosts many workspaces, no reader is ever made with the runner's token: a held or unreadable setting, asked again, and a run's token that does not open", async () => {
  const fx = onePasswordFixture(scratchDir("run-op-spy-"));
  const install = token();
  fx.edit((fixture) => (fixture.tokens[install] = { vaults: ["Ops"], environments: [] }));
  const sealKey = randomBytes(32);
  const ref = "op://Ops/Deploy Host/credential";
  for (const settings of [settingsOf(true), { get: async () => { throw new Error("store down"); } }, { get: () => Promise.reject(new Error("timeout")) }]) {
    const spy = spyMaker(fx.path);
    const lease = new VaultLease({ store: { sealedKeys: { get: async () => "sealed" }, runs: { launch: async () => ({ sealed: null }) }, settings }, sealKey, env: { OP_SERVICE_ACCOUNT_TOKEN: install }, runId: "run_1", maker: spy.maker });
    for (let ask = 0; ask < 2; ask++) assert.deepEqual((await lease.grant([ref])).get(ref), { refused: NO_RUN_TOKEN });
    assert.deepEqual(spy.made, [], "no reader made at all");
  }
  // A run whose sealed token does not open under the runner's key: refused, and still no reader with the runner's token.
  const spy = spyMaker(fx.path);
  const broken = new VaultLease({ store: { sealedKeys: { get: async () => undefined }, runs: { launch: async () => ({ sealed: sealRunLaunch(randomBytes(32), "run_1", { onepassword: fx.token }) }) }, settings: settingsOf(true) }, sealKey, env: { OP_SERVICE_ACCOUNT_TOKEN: install }, runId: "run_1", maker: spy.maker });
  assert.ok("refused" in (await broken.grant([ref])).get(ref));
  assert.ok(!spy.made.includes(install));
});

test("on a server that hosts many workspaces, listing a saved MCP server never resolves its header's 1Password reference with the runner's token, and the server is never asked; self-hosted, it is", { timeout: 60_000 }, async (t) => {
  const { storeOn } = await import("./store-helpers.mjs");
  const { startFakeMcp } = await import("./fixtures/fake-mcp-server.mjs");
  const { registryListing } = await import("../dist/mcp-pin-first.js");
  const { sealMcpCredential } = await import("../dist/store/index.js");
  const fx = onePasswordFixture(scratchDir("run-op-listing-"));
  const key = randomBytes(32);
  const { store } = await storeOn(t);
  const fake = await startFakeMcp({ token: fx.values.github });
  t.after(() => fake.close());
  await store.mcp.put({ name: "echo", url: fake.url, auth: "headers", tools: [], sealed: sealMcpCredential(key, "echo", { type: "headers", headers: { authorization: "Bearer op://Panes/GitHub Token/password" } }, fake.url) });
  await store.settings.put(API_ONLY_MCP_ORIGINS_KEY, { origins: [new URL(fake.url).origin] });
  const runnerEnv = { OP_SERVICE_ACCOUNT_TOKEN: fx.token, AGENTRUN_1PASSWORD_FAKE: fx.path };
  const listed = () => fake.log.filter((entry) => entry.method === "tools/list").length;
  await assert.rejects(registryListing(store, key, { loopback: true, vault: runnerEnv })("echo", []), /authorization/i);
  assert.equal(listed(), 0, "never listed with a value the runner's token read");
  await store.settings.remove(API_ONLY_MCP_ORIGINS_KEY);
  await registryListing(store, key, { loopback: true, vault: runnerEnv })("echo", []);
  assert.equal(listed(), 1, "listed with the runner's token once self-hosted");
});

test("the run's redactor, carried the token at its claim, cuts it raw, base64, base64url, hex in both cases, percent-encoded and JSON-escaped", () => {
  // Every base64 symbol in it, so its percent-encoded and JSON forms differ from it.
  const run = `ops_${randomBytes(48).toString("base64")}+/="x`;
  const encoded = [...forms(run), Buffer.from(run).toString("hex").toUpperCase(), encodeURIComponent(run), encodeURI(run), JSON.stringify(run).slice(1, -1)];
  assert.ok(new Set(encoded).size === encoded.length, "each form differs");
  const redact = heldRedactor(secretRedactor([]));
  redact.carry("run_1", [run]);
  const cut = redact.carried("run_1")(encoded.map((form, i) => `f${i}=${form}`).join("\n"));
  for (const form of encoded) assert.ok(!cut.includes(form), `a form survives: ${form.slice(0, 12)}`);
});

test("the claim carries the token into the run's redactor before it hands it on: a carry that fails hands nothing", async () => {
  const { claimOnePasswordToken } = await import("../dist/runner/claim-secrets.js");
  const sealKey = randomBytes(32);
  const runs = { launch: async (id) => ({ sealed: sealRunLaunch(sealKey, id, { onepassword: token() }) }) };
  // A carry that failed later, after the token was handed, would reach the process as an uncaught error: held here as one.
  const late = [];
  const held = process.listeners("uncaughtException");
  process.removeAllListeners("uncaughtException");
  process.on("uncaughtException", (error) => late.push(error));
  try {
    await assert.rejects(claimOnePasswordToken({ store: { runs }, sealKey }, { runId: "run_carry", epoch: 1 }, () => { throw new Error("the redactor refused"); }), /the redactor refused/);
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.removeAllListeners("uncaughtException");
    for (const listener of held) process.on("uncaughtException", listener);
    dropLease({ runId: "run_carry", epoch: 1 });
  }
  assert.deepEqual(late, [], "the carry ran before the claim answered");
});

test("a message's token replaces the run's from its next claim, the one it replaced kept sealed only to be cut; a message with none keeps the run's", { timeout: 60_000 }, async (t) => {
  const { launchSecrets } = await import("../dist/runner/store-secrets.js");
  const sealKey = randomBytes(32);
  withEnv(t, { AGENTRUN_SEAL_KEY: sealKey.toString("base64") }, ["OP_SERVICE_ACCOUNT_TOKEN"]);
  const server = await serve(t, { runner: false });
  assert.equal((await server.api("POST", "/agents", agent("builder", { harness: "pi" }))).status, 201);
  const first = token();
  const started = await server.api("POST", "/agents/builder/runs", { input: { content: "hi" }, onepassword_token: first });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  const store = await openSqliteStore({ dataDir: server.data, role: "runner" });
  t.after(() => store.close());
  const sealed = async () => (await store.runs.launch(runId)).sealed;
  const second = token();
  const replaced = await server.api("POST", `/runs/${runId}/messages`, { content: "again", onepassword_token: second });
  assert.equal(replaced.status, 202, JSON.stringify(replaced.body));
  assert.ok(!JSON.stringify(replaced.body).includes(second), "the answer holds no token");
  const after = openRunLaunch(sealKey, runId, await sealed());
  assert.equal(after?.onepassword, second, "the message's token is the run's now");
  assert.deepEqual(after?.retired, [first], "the one it replaced is kept to be cut");
  // What a served read of the run cuts: the launch's values, the live token and the one it replaced.
  const cut = launchSecrets(JSON.stringify(after));
  assert.ok(cut.includes(second) && cut.includes(first), "both are cut from what the run is read as");
  const none = await server.api("POST", `/runs/${runId}/messages`, { content: "and again" });
  assert.equal(none.status, 202, JSON.stringify(none.body));
  assert.equal(openRunLaunch(sealKey, runId, await sealed())?.onepassword, second, "a message with none keeps the run's");
});

test("onepassword_token: \"\" on a message leaves the run with no token, the one it held kept sealed only to be cut; its other handed sets stay, and a message without the field keeps them all", { timeout: 60_000 }, async (t) => {
  const sealKey = randomBytes(32);
  withEnv(t, { AGENTRUN_SEAL_KEY: sealKey.toString("base64") }, ["OP_SERVICE_ACCOUNT_TOKEN"]);
  const fake = await startFakeMcp({});
  t.after(() => fake.close());
  const server = await serve(t, { runner: false });
  const saved = await server.api("PUT", "/settings/mcp-servers/gw", { url: fake.url, auth: { type: "per_run" } }, { authorization: `Bearer ${server.token}` });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal((await server.api("POST", "/agents", agent("builder", { harness: "pi", tools: ["mcp:gw/add"] }))).status, 201);
  const first = token();
  const credential = token();
  const started = await server.api("POST", "/agents/builder/runs", { input: { content: "hi" }, onepassword_token: first, mcp_auth: { gw: { headers: { authorization: `Bearer ${credential}` } } } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  const opened = async () => openRunLaunch(sealKey, runId, (await server.store.runs.launch(runId)).sealed);
  const before = await opened();
  assert.deepEqual([before.onepassword, before.mcp.gw.headers.authorization], [first, `Bearer ${credential}`]);
  assert.equal((await server.api("POST", `/runs/${runId}/messages`, { content: "again" })).status, 202);
  assert.deepEqual(await opened(), before, "a message without the field keeps every set");
  const emptied = await server.api("POST", `/runs/${runId}/messages`, { content: "again", onepassword_token: "" });
  assert.equal(emptied.status, 202, JSON.stringify(emptied.body));
  const after = await opened();
  assert.equal("onepassword" in after, false, "no token is the run's now");
  assert.deepEqual(after.retired, [first], "the one it held is kept to be cut");
  assert.deepEqual(after.mcp, before.mcp, "the run's other set stays");
  assert.equal(await openRunOnePassword({ runs: server.store.runs, sealKey }, runId), undefined, "its next claim reads none");
});

test("a start with onepassword_token: \"\" is a start without it: the same answer and nothing sealed", { timeout: 60_000 }, async (t) => {
  const server = await serve(t, { runner: false });
  assert.equal((await server.api("POST", "/agents", agent("builder", { harness: "pi" }))).status, 201);
  const bare = await server.api("POST", "/agents/builder/runs", { input: { content: "hi" } });
  const empty = await server.api("POST", "/agents/builder/runs", { input: { content: "hi" }, onepassword_token: "" });
  assert.deepEqual([bare.status, empty.status], [202, 202], JSON.stringify(empty.body));
  assert.deepEqual(Object.keys(empty.body).sort(), Object.keys(bare.body).sort());
  for (const one of [bare, empty]) assert.equal((await server.store.runs.launch(one.body.run_id)).sealed, null, "nothing sealed");
});

test("capabilities: empty_run_secrets says a message takes an empty mcp_auth and an empty onepassword_token", { timeout: 60_000 }, async (t) => {
  const server = await serve(t, { runner: false });
  assert.equal((await server.api("GET", "/capabilities")).body.features.empty_run_secrets, true);
});

test("a runner's build knows a run's own token from RUN_ONEPASSWORD_FLOOR, by tool_settings' rule", async () => {
  const { RUN_ONEPASSWORD_FLOOR: FLOOR, knowsRunOnePassword, runOnePasswordKnown, refuseRunOnePasswordWhileEarlierRunner } = presence;
  const before = FLOOR.replace(/\d+$/, (n) => String(Number(n) - 1));
  assert.equal(knowsRunOnePassword(FLOOR, "0.1.0-beta.1"), true, "the floor");
  assert.equal(knowsRunOnePassword(before, "0.1.0-beta.1"), false, "the release before it");
  assert.equal(knowsRunOnePassword(null, "0.1.0-beta.1"), false, "no version");
  assert.equal(knowsRunOnePassword("0.1.0-beta.83", "0.1.0-beta.83"), false, "a release number shared with the server is not its build");
  assert.equal(knowsRunOnePassword("0.1.0-canary.7.gabc1234", "0.1.0-canary.7.gabc1234"), true, "a canary of the server's own build");
  const runners = (...versions) => ({ live: async () => versions.map((version, i) => ({ runner: `runner-${i}`, version })) });
  assert.equal(await runOnePasswordKnown(runners(), "0.1.0-beta.1"), true, "no runner");
  assert.equal(await runOnePasswordKnown(runners(FLOOR, before), "0.1.0-beta.1"), false, "one earlier runner");
  await refuseRunOnePasswordWhileEarlierRunner(runners(FLOOR), "0.1.0-beta.1");
  await assert.rejects(refuseRunOnePasswordWhileEarlierRunner(runners(FLOOR, before), "0.1.0-beta.1"), (error) => error.code === "unavailable" && /runner-1/.test(error.message) && /onepassword_token/.test(error.message) && error.message.includes(FLOOR));
});

test("through the API: while a runner of an earlier build is there, a start or a message that hands a token is 503 unavailable and nothing is written, capabilities say false; one without a token is taken; once every runner knows it, it is taken", { timeout: 60_000 }, async (t) => {
  const sealKey = randomBytes(32);
  withEnv(t, { AGENTRUN_SEAL_KEY: sealKey.toString("base64") }, ["OP_SERVICE_ACCOUNT_TOKEN"]);
  const server = await serve(t, { runner: false });
  assert.equal((await server.api("POST", "/agents", agent("builder", { harness: "pi" }))).status, 201);
  const store = await openSqliteStore({ dataDir: server.data, role: "runner" });
  t.after(() => store.close());
  const first = token();
  const started = await server.api("POST", "/agents/builder/runs", { input: { content: "hi" }, onepassword_token: first });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const runId = started.body.run_id;
  const runner = { runner: "runner-old", incarnation: "i-old", refused: null, slots: 4 };
  await store.runners.put({ ...runner, version: "0.1.0-beta.1000" });
  assert.equal((await server.api("GET", "/capabilities")).body.features.run_onepassword, false, "an earlier runner is there");
  const refused = await server.api("POST", "/agents/builder/runs", { input: { content: "hi" }, onepassword_token: token() });
  assert.equal(refused.status, 503, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, "unavailable");
  assert.match(refused.body.error.message, /runner-old at 0\.1\.0-beta\.1000/);
  assert.equal((await server.api("GET", "/agents/builder/runs")).body.runs.length, 1, "no run was written");
  const second = token();
  const message = await server.api("POST", `/runs/${runId}/messages`, { content: "again", onepassword_token: second });
  assert.equal(message.status, 503, JSON.stringify(message.body));
  assert.ok(!JSON.stringify(message.body).includes(second), "the refusal holds no token");
  assert.equal(await openRunOnePassword({ runs: store.runs, sealKey }, runId), first, "the run's token is the one it had");
  // A start or a message without one is no token: taken as ever.
  assert.equal((await server.api("POST", "/agents/builder/runs", { input: { content: "hi" } })).status, 202);
  // Nor is an empty one: a start and a message with it are taken, and the message leaves the run none.
  assert.equal((await server.api("GET", "/capabilities")).body.features.empty_run_secrets, true, "whatever runner is there");
  const emptyStart = await server.api("POST", "/agents/builder/runs", { input: { content: "hi" }, onepassword_token: "" });
  assert.equal(emptyStart.status, 202, JSON.stringify(emptyStart.body));
  const emptied = await server.api("POST", `/runs/${runId}/messages`, { content: "again", onepassword_token: "" });
  assert.equal(emptied.status, 202, JSON.stringify(emptied.body));
  assert.equal(await openRunOnePassword({ runs: store.runs, sealKey }, runId), undefined, "the run has no token");
  assert.equal((await server.api("POST", `/runs/${runId}/messages`, { content: "again", onepassword_token: second })).status, 503, "a real one is still refused");
  // The runner rolled to the floor.
  await store.runners.put({ ...runner, version: presence.RUN_ONEPASSWORD_FLOOR });
  assert.equal((await server.api("GET", "/capabilities")).body.features.run_onepassword, true, "every runner knows it");
  assert.equal((await server.api("POST", `/runs/${runId}/messages`, { content: "again", onepassword_token: second })).status, 202);
  assert.equal(await openRunOnePassword({ runs: store.runs, sealKey }, runId), second);
  assert.equal((await server.api("POST", "/agents/builder/runs", { input: { content: "hi" }, onepassword_token: token() })).status, 202);
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** The runner apart says, on its row, a release at RUN_ONEPASSWORD_FLOOR: a build from main says main's package.json
 *  version, a release below the floor, and a start that hands a token is refused (503) while it is there. Its renewals
 *  touch only when it was seen, so its row keeps the version put here. */
async function runnerAtFloor(store) {
  for (let i = 0; ; i++) {
    const [row] = await store.runners.live(RUNNER_STALE_MS);
    if (row) {
      await store.runners.put({ ...row, version: presence.RUN_ONEPASSWORD_FLOOR });
      assert.ok((await store.runners.live(RUNNER_STALE_MS)).every((one) => one.version === presence.RUN_ONEPASSWORD_FLOOR), "the runner says the floor");
      return;
    }
    assert.ok(i < 600, "the runner says it is there");
    await sleep(50);
  }
}

const REGION = "aws-us-east-1";
const UNSET = ["AGENTRUN_ARCHIL_REGION", "AGENTRUN_ARCHIL_S3_URL", "AGENTRUN_ARCHIL_IMAGE", "AGENTRUN_UPLOAD_RETENTION"];
const FAUX_CALLS = new URL("./fixtures/faux-email-each.mjs", import.meta.url).pathname;

for (const [name, childRuns] of [["in the runner's process", undefined], ["in a run's own process", {}]]) {
  test(`Mode 2, runner apart, ${name}: a bash command at the disk gets neither the run's token nor the runner's; no request to the disk, no timeline, store row or file holds either, raw or encoded`, { timeout: 180_000 }, async (t) => {
    const install = token();
    withEnv(t, { ARCHIL_API_KEY: "fake-test-key", AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), OP_SERVICE_ACCOUNT_TOKEN: install }, ["ARCHIL_API_KEY", ...UNSET]);
    const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "run-op-split-"));
    const data = join(dir, "server");
    const runnerData = join(dir, "runner");
    mkdirSync(runnerData);
    const disks = new Map();
    const diskOf = ({ disk: id }) => {
      if (!disks.has(id)) disks.set(id, Object.assign(new FakeArchilDisk(), { id }));
      return disks.get(id);
    };
    const control = archilControlFetch({ region: REGION });
    const archilControl = { baseUrl: control.baseUrl, fetch: control.fetch };
    const server = await startServe({ data, port: 0, faux: FAUX_CALLS, runnerApart: true, mcpLoopback: true, drainTimeout: "5s", archilControl: { ...archilControl, makeDisk: diskOf } });
    const store = await openSqliteStore({ dataDir: data, role: "runner" });
    let runner;
    t.after(async () => {
      await runner?.();
      await store.close().catch(() => {});
      await server.close();
      await writableTree(dir).then(() => rm(dir, { recursive: true, force: true }));
    });
    await saveArchilSettings(store, { region: REGION, s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
    runner = await startInProcessRunner(data, { faux: FAUX_CALLS, mcpOwn: server.own, ownData: runnerData, archil: { makeDisk: diskOf, control: archilControl }, ...(childRuns ? { childRuns } : {}) });
    await runnerAtFloor(store);
    const api = client(server.baseUrl, server.token);
    assert.equal((await api("PUT", "/settings/tools", { bash: { permission: "allow" } })).status, 200);
    assert.equal((await whenFree(() => api("POST", "/agents", agent("builder", { harness: "pi", tools: ["bash"] })))).status, 201);
    const run = token();
    const command = PRINT_ALL;
    const calls = [["bash", { command }]];
    const started = await whenFree(() => api("POST", "/agents/builder/runs", { input: { content: `Email calls: ${JSON.stringify(calls)}` }, onepassword_token: run }));
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const runId = started.body.run_id;
    const { rows } = await follow(api, runId, ["completed", "failed"], { deadlineMs: 120_000 });
    const view = (await api("GET", `/runs/${runId}`)).body;
    assert.equal(view.status, "completed", JSON.stringify(view));
    const final = view.result?.final_answer ?? "";
    assert.match(final, new RegExp(`op=${sha("")}`), `the command ran, with no token: ${final}`);
    // Each request to the disk, whole: its command line carries the command's environment.
    const sent = [...disks.values()].flatMap((disk) => disk.calls).filter((call) => call.op === "exec");
    assert.ok(sent.some((call) => call.command.includes("raw=")), "the command went to the disk");
    for (const call of sent) for (const value of [run, install]) for (const form of forms(value)) assert.ok(!JSON.stringify(call).includes(form), "a request to the disk holds a token");
    for (const form of forms(run)) {
      assert.ok(!final.includes(form), "the model was never handed the token, raw or encoded");
      assert.ok(!JSON.stringify(rows).includes(form), "the timeline");
    }
    noRowHolds(data, run);
    for (const disk of disks.values()) for (const [key, bytes] of disk.files) for (const form of forms(run)) assert.ok(!Buffer.from(bytes).toString("latin1").includes(form), `${key} holds the token`);
    for (const [path, text] of [...filesUnder(data), ...filesUnder(runnerData)]) for (const form of forms(run)) assert.ok(!text.includes(form), `${path} holds the token`);
    // Its end erased the launch's secrets: nothing opens the token any more.
    assert.equal((await store.runs.launch(runId)).sealed, null);
    // A follow-up message that opens the ended run again hands it a token afresh: the reopened turn's command at the
    // disk gets neither it nor the runner's own, and its end erases it again.
    const again = token();
    const reopenCalls = [["bash", { command: `${PRINT}; echo reopened-$((40 + 2))` }]];
    const continued = await whenFree(() => api("POST", `/runs/${runId}/messages`, { content: `Email calls: ${JSON.stringify(reopenCalls)}`, onepassword_token: again }));
    assert.ok(continued.status < 300, JSON.stringify(continued.body));
    const reopened = await follow(api, runId, ["completed", "failed"], { deadlineMs: 120_000, done: (seen) => JSON.stringify(seen).includes("reopened-42") });
    assert.ok(!JSON.stringify(reopened.rows).includes(`op=${sha(again)}`), "nor the run's");
    assert.ok(!JSON.stringify(reopened.rows).includes(`op=${sha(install)}`), "never the runner's");
    for (const form of forms(again)) assert.ok(!JSON.stringify(reopened.rows).includes(form), "the reopened turn's timeline");
    for (const disk of disks.values()) for (const call of disk.calls) for (const form of forms(again)) assert.ok(!JSON.stringify(call).includes(form), "a request to the disk holds the token");
    assert.equal((await store.runs.launch(runId)).sealed, null);
  });
}
