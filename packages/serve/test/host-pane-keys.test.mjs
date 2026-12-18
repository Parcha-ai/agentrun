// A pane's keys in host-keys mode (src/onepassword/host-secrets.ts): the names and values a command asks for come from
// the host behind the secret hook, per run and claim epoch, never from a 1Password token or a grant of the install's. A
// fixture host on loopback answers; the sandbox is the stand-in whose process calls run real programs on this machine
// (workspace-fake-processes.mjs). A service account token is planted in the runner's environment and as the host's
// answer for one name: it reaches no process start, command text, sandbox file, screen, carry or timeline line. Each
// command's keys are on the timeline as it starts, with the environment it starts with.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { codexRelay, secretRun } from "../dist/onepassword/codex-secrets.js";
import { hostSecrets, NO_HOOK, paneKeys, RESERVED_NAME } from "../dist/onepassword/host-secrets.js";
import { keysSection } from "../dist/onepassword/keys-section.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { withEnv } from "./support.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";

const { startPaneBridge } = await import("../dist/runner/pane-bridge.js");
const { runInBox } = await import("../dist/runner/pane-sh.js");
const { sharedBox } = await import("../dist/runner/codex-attach.js");
const { activityClock } = await import("../dist/runner/activity-clock.js");
const { spawnPane } = await import("../dist/runner/pane-jail.js");
const { ProcessStartTimeout } = await import("../dist/runner/pi-box.js");

const fresh = (prefix) => `${prefix}${Buffer.from(crypto.getRandomValues(new Uint8Array(18))).toString("base64url")}`;
/** A 1Password service account token's shape, made here: never a real one. */
const TOKEN = fresh("ops_FIXTURE");
const GOOD = fresh("good-value-");
const MASKED = fresh("other-agent-value-");
const HOOK = { AGENTRUN_SECRET_HOOK_URL: "https://host.example/secret-hook", AGENTRUN_SECRET_HOOK_SECRET: mintSecret() };
const RUNNER_ENV = { OP_SERVICE_ACCOUNT_TOKEN: TOKEN, ...HOOK };
const stars = (text) => "*".repeat(text.length);
const json = { "content-type": "application/json", "cache-control": "no-store" };

/** Claude Code's whole invocation around the model's command, as its shell prefix is handed it. */
const claudeWrapped = (command) => `source ~/.claude/shell-snapshots/snapshot-bash-1.sh 2>/dev/null || true && eval '${command.replace(/'/g, `'\\''`)}' < /dev/null`;

/** The host on loopback: GOOD granted with its value, PLANTED granted with the planted token as its value, OP_SERVICE_ACCOUNT_TOKEN
 *  listed (the install drops it), everything else not granted; `epoch` the live claim's. Each ask kept. */
async function host(t, { epoch = 1, extra = {} } = {}) {
  const asks = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const ask = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    asks.push(ask);
    if (ask.claim_epoch !== epoch) return void res.writeHead(409, json).end(JSON.stringify({ code: "run_not_live" }));
    if (ask.kind === "secret_names") return void res.writeHead(200, json).end(JSON.stringify({ names: ["GH_TOKEN", "GOOD", "PLANTED", "OP_SERVICE_ACCOUNT_TOKEN"] }));
    const granted = { GOOD, PLANTED: TOKEN, GH_TOKEN: GOOD, ...extra };
    const values = {};
    const refused = {};
    for (const name of ask.names) Object.hasOwn(granted, name) ? (values[name] = granted[name]) : (refused[name] = "not_granted");
    res.writeHead(200, json).end(JSON.stringify({ values, refs: {}, mask: ask.purpose === "mask_workspace" ? [MASKED] : [], refused }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { hook: { url: `http://127.0.0.1:${server.address().port}/secret-hook`, secret: mintSecret() }, asks };
}

/** Host-sourced pane keys for run_1 of agent triage at `epoch`, what they carry and write on the timeline. */
async function keys(t, more = {}) {
  const { hook, asks } = await host(t, more);
  const carried = [];
  const audit = [];
  const secrets = hostSecrets({ hook, claim: { runId: "run_1", epoch: more.claimEpoch ?? 1, agentId: "triage" }, carry: (values) => carried.push(...values), audit: (lines) => audit.push(...lines), ...(more.seesOtherAgents ? { seesOtherAgents: true } : {}) });
  return { secrets, carried, audit, asks };
}

/** A bridge over a sandbox of real processes, each process.start's params kept; `start`, when given, answers each
 *  process.start in the sandbox's place. */
async function bridged(t, secrets, github, start) {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "host-pane-"));
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "host-pane-private-"));
  t.after(() => (rmSync(root, { recursive: true, force: true }), rmSync(dir, { recursive: true, force: true })));
  const computer = realProcesses(fakeComputer(root), root);
  const starts = [];
  const client = { ...computer.client, call: (method, params) => (method === "process.start" && starts.push(params), method === "process.start" && start ? start(params) : computer.client.call(method, params)) };
  const clock = activityClock();
  const box = sharedBox(async () => ({ client, release: async () => undefined }), 60_000, clock);
  const bridge = await startPaneBridge({ box, dir, clock, secrets, ...(github ? { github } : {}) });
  t.after(async () => (await bridge.close(), await box.drop("the test's end")));
  const screen = [];
  const sh = async (command) => {
    const out = [];
    const code = await runInBox(command, bridge.env, (data) => out.push(data), () => undefined, new AbortController().signal);
    screen.push(command, Buffer.concat(out).toString("utf8"));
    return { code, out: Buffer.concat(out).toString("utf8") };
  };
  return { sh, starts, screen, root };
}

/** Every file's bytes under `dir`, as one text. */
const filesUnder = (dir) => readdirSync(dir, { recursive: true }).map((name) => join(dir, name)).filter((path) => statSync(path).isFile()).map((path) => readFileSync(path, "latin1")).join("\n");

/** That none of the planted secrets is in `text` (`where` says what it is). */
const holdsNone = (text, where) => {
  for (const [name, value] of Object.entries(RUNNER_ENV)) assert.ok(!String(text).includes(value), `${where} holds ${name}'s value`);
  for (const name of ["OP_SERVICE_ACCOUNT_TOKEN", "AGENTRUN_SECRET_HOOK_SECRET", "AGENTRUN_SECRET_HOOK_URL"]) assert.ok(!String(text).includes(`${name}=`), `${where} sets ${name}`);
};

test("A-T4 (Claude Code and pi panes, the tool bridge): the host's values reach a command that asks, a planted service account token reaches nothing, and PLANTED is refused value_refused", async (t) => {
  withEnv(t, RUNNER_ENV);
  const { secrets, carried, audit, asks } = await keys(t);
  const { sh, starts, screen, root } = await bridged(t, secrets);
  // pi sends the model's command as written; Claude Code its whole wrapped invocation.
  for (const wrap of [(command) => command, claudeWrapped]) {
    const both = await sh(wrap("agentrun-secret exec --keys GOOD,PLANTED -- env"));
    assert.equal(both.code, 2);
    assert.match(both.out, /^agentrun-secret: the host refused PLANTED: its value was refused .*\(value_refused\)\. its owner checks/);
    const good = await sh(wrap("agentrun-secret exec --keys GOOD -- sh -c 'printf %s \"$GOOD\" | wc -c; printenv GOOD; env'"));
    assert.equal(good.code, 0, good.out);
    assert.equal(good.out.split("\n")[0].trim(), String(GOOD.length), "the command had the value");
    assert.ok(good.out.includes(stars(GOOD)) && !good.out.includes(GOOD), "the screen got *s");
    assert.equal((await sh(wrap("agentrun-secret ls"))).out, "GH_TOKEN\nGOOD\nPLANTED\n", "the host's names, a reserved one dropped");
    assert.equal((await sh(wrap("env; echo plain > plain.txt"))).code, 0, "a plain command");
  }
  assert.ok(RESERVED_NAME.test("OP_SERVICE_ACCOUNT_TOKEN"));
  assert.ok(starts.length >= 4, "the sandbox started the commands");
  for (const [i, start] of starts.entries()) holdsNone(JSON.stringify(start), `process.start ${i} (its argv, prelude, command text and env)`);
  holdsNone(filesUnder(root), "a file the sandbox holds");
  holdsNone(screen.join("\n"), "the screen");
  holdsNone(JSON.stringify(carried), "what the run's redactor carries");
  holdsNone(JSON.stringify(audit), "the timeline");
  holdsNone(JSON.stringify(asks), "an ask");
  assert.deepEqual([...new Set(carried)], [GOOD], "only GOOD carried");
  assert.deepEqual(audit.map((line) => [line.name, line.outcome, line.reason ?? ""]).filter(([, outcome]) => outcome === "refused"), [
    ["PLANTED", "refused", "its value was refused (too short, too long, or shaped like a credential no command is given) (value_refused)"],
    ["PLANTED", "refused", "its value was refused (too short, too long, or shaped like a credential no command is given) (value_refused)"],
  ]);
});

test("A-T5 (a Codex pane: the exec-server relay and the front's run): the same, and a planted service account token reaches no frame, env or output", async (t) => {
  withEnv(t, RUNNER_ENV);
  const { secrets, carried, audit } = await keys(t);
  const relay = codexRelay(secrets, 5_000);
  const frames = [];
  const start = async (id, command) => {
    const frame = JSON.parse(await relay.inbound(JSON.stringify({ id, method: "process/start", params: { processId: `p${id}`, argv: ["/bin/bash", "-lc", command], cwd: "/workspace", env: { PATH: "/usr/bin:/bin" } } })));
    frames.push(frame);
    return frame.params;
  };
  const planted = await start(1, "agentrun-secret exec --keys GOOD,PLANTED -- env");
  assert.equal(planted.argv[0], "/bin/sh", "refused: it runs its refusal alone");
  assert.match(planted.argv[2], /the host refused PLANTED: .*\(value_refused\)/);
  const good = await start(2, "agentrun-secret exec --keys GOOD -- env");
  assert.equal(good.env.GOOD, GOOD);
  assert.deepEqual(Object.keys(good.env).sort(), ["GOOD", "PATH"], "Codex's env and the asked key, nothing of the runner's");
  assert.match(good.argv[2], /^agentrun-secret\(\) \{/, "the shell function before its script");
  const output = JSON.parse(relay.outbound(JSON.stringify({ method: "process/output", params: { processId: "p2", seq: 0, stream: "stdout", chunk: Buffer.from(`GOOD=${GOOD}\n`).toString("base64") } })));
  assert.equal(Buffer.from(output.params.chunk, "base64").toString(), `GOOD=${stars(GOOD)}\n`);
  // The front: a person's !command, run here.
  const ran = [];
  const run = secretRun(async (command) => (ran.push(command), { exitCode: 0, stdout: `GOOD=${command.env?.GOOD}\n`, stderr: "", timedOut: false }), secrets);
  const front = await run({ argv: ["bash", "-lc", "agentrun-secret exec --keys GOOD -- env"], cwd: "/workspace", timeoutMs: 1000, env: { PATH: "/usr/bin:/bin" } });
  assert.deepEqual([front.exitCode, front.stdout], [0, `GOOD=${stars(GOOD)}\n`]);
  const refused = await run({ argv: ["bash", "-lc", "agentrun-secret exec --keys PLANTED -- env"], cwd: "/workspace", timeoutMs: 1000 });
  assert.equal(refused.exitCode, 2);
  assert.equal(ran.length, 1, "the refused one never ran");
  holdsNone(JSON.stringify(frames), "a frame sent on to exec-server");
  holdsNone(JSON.stringify(ran), "a command the front ran");
  holdsNone(JSON.stringify([front, refused]), "what the front answered");
  holdsNone(JSON.stringify(carried), "what the run's redactor carries");
  holdsNone(JSON.stringify(audit), "the timeline");
});

test("A-T9: a Codex file read holding a host-given value, or one prime read to mask, is refused", async (t) => {
  const { secrets } = await keys(t, { seesOtherAgents: true });
  assert.deepEqual(await secrets.prime(), { held: [], unread: [] }, "mask_workspace: bare values, no names");
  const relay = codexRelay(secrets, 5_000);
  await relay.inbound(JSON.stringify({ id: 1, method: "process/start", params: { processId: "p1", argv: ["/bin/bash", "-lc", "agentrun-secret exec --keys GOOD -- true"], env: {} } }));
  for (const [id, held] of [[2, GOOD], [3, MASKED]]) {
    await relay.inbound(JSON.stringify({ id, method: "fs/readFile", params: { path: "file:///workspace/app.env" } }));
    const answer = JSON.parse(relay.outbound(JSON.stringify({ id, result: { dataBase64: Buffer.from(`token=${held}\n`).toString("base64") } })));
    assert.equal(answer.error?.code, -32000, held === GOOD ? "a value a command was given" : "a value prime read to mask");
    assert.equal(answer.result, undefined);
  }
});

test("A-T10: each ask names the run, its agent and the claim's epoch; a claim of an earlier epoch is refused by the host, and the command with it", async (t) => {
  const { secrets, asks, audit } = await keys(t, { epoch: 2, claimEpoch: 1 });
  const got = await secrets.grant(["GOOD"]);
  assert.match(got.refused, /^the host did not answer for GOOD \(the host refused the ask \(run_not_live\)\)/);
  assert.deepEqual(asks.map((ask) => [ask.kind, ask.run_id, ask.agent_id, ask.claim_epoch, ask.purpose, ask.names]), [["secret_values", "run_1", "triage", 1, "command", ["GOOD"]]]);
  assert.match(asks[0].event_id, /^run_1:1:[0-9a-f-]{36}$/);
  assert.deepEqual(audit.map((line) => [line.name, line.outcome]), [["GOOD", "refused"]]);
  const next = await keys(t, { epoch: 2, claimEpoch: 2 });
  const given = await next.secrets.grant(["GOOD"]);
  assert.deepEqual({ ...given.env }, { GOOD });
  assert.equal(next.asks[0].claim_epoch, 2, "the next claim asks again, under its own epoch");
  assert.match((await next.secrets.grant(["OP_SERVICE_ACCOUNT_TOKEN"])).refused, /^OP_SERVICE_ACCOUNT_TOKEN is reserved/, "a reserved name is never asked");
  assert.equal(next.asks.length, 1);
});

test("each command's keys are on the timeline once the sandbox answers its start, with the environment it starts with: every command, never one whose start was refused or never answered, never a key the operator's token replaced", async (t) => {
  const { secrets, audit } = await keys(t);
  const lines = () => audit.map((line) => [line.name, line.outcome]);
  // The bridge: two commands, two lines.
  const { sh } = await bridged(t, secrets);
  for (let i = 0; i < 2; i++) assert.equal((await sh("agentrun-secret exec --keys GOOD -- true")).code, 0);
  assert.deepEqual(lines(), [["GOOD", "granted"], ["GOOD", "granted"]], "a line per command, not per name");
  // A sandbox that never comes up: the command never starts, and nothing is said given.
  audit.length = 0;
  const box = sharedBox(async () => { throw new Error("no sandbox"); }, 60_000, activityClock());
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "host-pane-down-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const down = await startPaneBridge({ box, dir, clock: activityClock(), secrets });
  t.after(() => down.close());
  const out = [];
  await runInBox("agentrun-secret exec --keys GOOD -- true", down.env, (data) => out.push(data), () => undefined, new AbortController().signal).catch(() => undefined);
  assert.deepEqual(lines(), [], "a start that never ran records no delivery");
  // A start the sandbox never answers (ProcessStartTimeout): it may have run, and nothing is said given; a start it
  // refuses, the same.
  for (const start of [() => Promise.reject(new ProcessStartTimeout("Sandbox process start timed out.")), async () => ({ ok: false, error: { code: "refused", message: "no" } })]) {
    const stuck = await bridged(t, secrets, undefined, start);
    const ran = await stuck.sh("agentrun-secret exec --keys GOOD -- true");
    assert.notEqual(ran.code, 0, ran.out);
    assert.equal(stuck.starts.length, 1, "the start was sent");
  }
  assert.deepEqual(lines(), [], "a start the sandbox never acknowledged records no delivery");
  // The run's operator GitHub token replaces GH_TOKEN in the command's environment: the host's GH_TOKEN was not given.
  const github = { commandEnv: async (env) => ({ ...env, GH_TOKEN: "operator-token-value-0123456789" }), shown: () => ["operator-token-value-0123456789"] };
  const relay = codexRelay(secrets, 5_000, github);
  const frame = JSON.parse(await relay.inbound(JSON.stringify({ id: 9, method: "process/start", params: { processId: "p9", argv: ["/bin/bash", "-lc", "agentrun-secret exec --keys GH_TOKEN,GOOD -- true"], env: {} } })));
  assert.equal(frame.params.env.GH_TOKEN, "operator-token-value-0123456789");
  assert.deepEqual(lines(), [], "not before exec-server answers the start");
  await relay.inbound(JSON.stringify({ id: 10, method: "process/start", params: { processId: "p10", argv: ["/bin/bash", "-lc", "agentrun-secret exec --keys GOOD -- true"], env: {} } }));
  relay.outbound(JSON.stringify({ id: 10, error: { code: -32000, message: "the process could not start" } }));
  assert.deepEqual(lines(), [], "a start exec-server refused records no delivery");
  relay.outbound(JSON.stringify({ id: 9, result: { processId: "p9" } }));
  assert.deepEqual(lines(), [["GOOD", "granted"]], "GOOD given; GH_TOKEN, replaced, not");
  relay.outbound(JSON.stringify({ id: 9, result: { processId: "p9" } }));
  assert.deepEqual(lines(), [["GOOD", "granted"]], "one answer, one line");
  const ran = [];
  const run = secretRun(async (command) => (ran.push(command), { exitCode: 0, stdout: "", stderr: "", timedOut: false }), secrets, github);
  await run({ argv: ["bash", "-lc", "agentrun-secret exec --keys GH_TOKEN,GOOD -- true"], cwd: "/workspace", timeoutMs: 1000 });
  assert.deepEqual(lines(), [["GOOD", "granted"], ["GOOD", "granted"]], "the front the same, once exec.run answers");
  const lost = secretRun(async () => { throw new Error("the command's outcome is unknown"); }, secrets, github);
  await assert.rejects(lost({ argv: ["bash", "-lc", "agentrun-secret exec --keys GOOD -- true"], cwd: "/workspace", timeoutMs: 1000 }));
  assert.equal(lines().length, 2, "a front run with no answer records no delivery");
});

test("the secret hook's secret and URL reach no pane CLI and no sandbox process, on the tool bridge (Claude Code, pi) and on Codex's relay and front", async (t) => {
  withEnv(t, HOOK);
  // A pane's CLI (Claude Code's, Codex's app-server): started with its driver's environment alone.
  const work = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "host-pane-cli-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const cli = spawnPane({ program: "/usr/bin/env", args: [], cwd: work, env: { PATH: "/usr/bin:/bin" }, read: ["/usr"], write: [work], connect: [] }, { tier: "none", why: "a test" }, "/nowhere/agentrun-jail");
  let printed = "";
  cli.stdout.on("data", (data) => (printed += data));
  await once(cli, "close");
  holdsNone(printed, "a pane CLI's environment");
  const { secrets } = await keys(t);
  const { sh, starts } = await bridged(t, secrets);
  assert.equal((await sh("agentrun-secret exec --keys GOOD -- env; env")).code, 0);
  for (const start of starts) holdsNone(JSON.stringify(start.env ?? {}), "a bridge command's sandbox environment");
  const relay = codexRelay(secrets, 5_000);
  const frame = await relay.inbound(JSON.stringify({ id: 1, method: "process/start", params: { processId: "p1", argv: ["/bin/bash", "-lc", "agentrun-secret exec --keys GOOD -- env"], env: { PATH: "/usr/bin:/bin" } } }));
  holdsNone(frame, "a Codex start's frame");
  const ran = [];
  await secretRun(async (command) => (ran.push(command), { exitCode: 0, stdout: "", stderr: "", timedOut: false }), secrets)({ argv: ["bash", "-lc", "agentrun-secret exec --keys GOOD -- env"], cwd: "/workspace", timeoutMs: 1000 });
  holdsNone(JSON.stringify(ran), "a Codex front command");
  // And a child of the runner given its loops' environment (A1's runEnv): checked there; here, this process's own
  // environment does hold them, so the rows above test something.
  assert.ok(execFileSync("/usr/bin/env", { encoding: "utf8" }).includes("AGENTRUN_SECRET_HOOK_URL="));
});

test("the Keys section of a pane's instructions names the host's keys in host-keys mode, and Settings' grants are not read", async (t) => {
  const { hook, asks } = await host(t);
  const settings = { get: async () => assert.fail("Settings are not read in host-keys mode") };
  const sections = await keysSection(settings, hook).sections({ runId: "run_1", agentId: "triage", cli: "claude", epoch: 1 });
  assert.equal(sections.length, 1);
  assert.match(sections[0].body, /^Keys: GH_TOKEN, GOOD, PLANTED\./);
  assert.deepEqual(asks.map((ask) => [ask.kind, ask.run_id, ask.claim_epoch]), [["secret_names", "run_1", 1]]);
  const down = keysSection(settings, { url: "http://127.0.0.1:9/secret-hook", secret: mintSecret() });
  assert.deepEqual(await down.sections({ runId: "run_1", agentId: "triage", cli: "claude", epoch: 1 }), [], "a host that does not answer: no section");
});

test("host-keys mode with a hook URL that does not parse: no command is given keys, and this runner's own grants are not read in its place", async (t) => {
  const env = { AGENTRUN_SECRET_HOOK_URL: "not a url", AGENTRUN_SECRET_HOOK_SECRET: mintSecret() };
  const audit = [];
  const carried = [];
  const secrets = paneKeys(env, undefined, { claim: { runId: "run_1", epoch: 1, agentId: "triage" }, carry: (values) => carried.push(...values), audit: (lines) => audit.push(...lines) }, () => assert.fail("this runner's grants are not read in host-keys mode"));
  assert.ok(secrets, "the pane has keys that refuse, not none");
  const { sh, starts } = await bridged(t, secrets);
  const asked = await sh("agentrun-secret exec --keys GOOD -- true");
  assert.equal(asked.code, 2);
  assert.equal(asked.out, `agentrun-secret: the keys granted to this agent could not be listed (${NO_HOOK})\n`);
  const listed = await sh("agentrun-secret ls");
  assert.deepEqual([listed.code, listed.out], [2, asked.out]);
  assert.equal(starts.length, 0, "nothing ran");
  // A grant asked straight (a caller that skips the names) is refused too, and on the timeline.
  assert.deepEqual(await secrets.grant(["GOOD"]), { refused: `GOOD not given: ${NO_HOOK}` });
  assert.deepEqual(await secrets.prime(), { held: [], unread: ["(the secret hook does not parse)"] });
  assert.deepEqual(carried, []);
  assert.deepEqual(audit.map((line) => [line.name, line.outcome, line.reason]), [["GOOD", "refused", NO_HOOK]]);
  // The Keys section: none, and Settings' grants are not read.
  const settings = { get: async () => assert.fail("Settings are not read in host-keys mode") };
  assert.deepEqual(await keysSection(settings, undefined, undefined, env).sections({ runId: "run_1", agentId: "triage", cli: "claude", epoch: 1 }), []);
  // Off host-keys mode, the runner's own grants.
  const own = { names: async () => [], grant: async () => ({ refused: "own" }), shown: () => [], prime: async () => ({ held: [], unread: [] }) };
  assert.equal(paneKeys({}, undefined, { claim: { runId: "run_1", epoch: 1, agentId: "triage" }, carry: () => undefined, audit: () => undefined }, () => own), own);
});
