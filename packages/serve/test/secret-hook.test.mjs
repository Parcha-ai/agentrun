// The secret hook (secret-hook.ts) and host-keys mode: a runner with AGENTRUN_SECRET_HOOK_URL and _SECRET takes its runs'
// 1Password values from the host behind the hook, per run, and reads no 1Password token of its own, from its environment
// or from Settings. The ask is a Standard Webhooks POST, checked here by an HMAC written out in this file; a 5xx or no
// answer is tried once more, a 4xx or a redirect is final, and an answer over 256 KiB is refused. A start with the hook
// and OP_SERVICE_ACCOUNT_TOKEN both set is refused, and so are writes of this server's own 1Password token and grants.
// A host on 127.0.0.1, fixture tokens and values only: no network, no 1Password.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { secretsMain } from "../dist/onepassword/connect-command.js";
import { dropLease, HOST_NO_ENVIRONMENT, HOST_ONLY, leaseFor, NOT_CONNECTED, VaultLease } from "../dist/onepassword/lease.js";
import { sdkLoadCount, TOKEN_ENV } from "../dist/onepassword/vault.js";
import { runnerMain } from "../dist/runner/main.js";
import { forRun, RUN_ENV_NAMES, runEnv } from "../dist/runner/run-env.js";
import { RUN_SECRETS } from "../dist/run-secrets.js";
import { SECRET_NAMES, withSecrets } from "../dist/secrets.js";
import { askHost, HOST_MANAGED, hostKeysRefusal, SECRET_ANSWER_MAX_BYTES, SECRET_HOOK_RETRY_MS, secretHookFrom, valuesOf } from "../dist/secret-hook.js";
import { getSealedKey } from "../dist/server-keys.js";
import { toolKeysOverStore } from "../dist/tool-keys-store.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { openStore } from "../dist/store/open.js";
import { onePasswordFixture } from "./fixtures/onepassword.mjs";
import { scratch, serve, withEnv } from "./support.mjs";

const made = (prefix) => `${prefix}_${randomBytes(12).toString("hex")}`;
/** A 1Password service account token's shape, made here: never a real one. */
const ACCOUNT_TOKEN = `ops_${randomBytes(24).toString("base64url")}`;
const GOOD_VALUE = made("fixture_value");
const OTHER_VALUE = made("other_value");
const REF = "op://Panes/Linear/credential";
const OTHER_REF = "op://Panes/Deploy/credential";
const CLAIM = { runId: "run_hostkeys01", epoch: 3 };
const AGENT = "agent_hostkeys";
const json = { "content-type": "application/json" };

/** A Standard Webhooks signature of `body`, computed here from the spec (base64 HMAC-SHA256 of "id.timestamp.body" under
 *  the secret's decoded key), not with the code under test. */
const signed = (secret, headers, body) => {
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  const expected = createHmac("sha256", key).update(`${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${body}`).digest("base64");
  return String(headers["webhook-signature"]).split(" ").includes(`v1,${expected}`);
};

/** A host on 127.0.0.1: each ask kept (its body, headers and whether its signature holds), answered by `reply`. */
async function host(t, secret, reply) {
  const got = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    got.push({ headers: req.headers, sent: JSON.parse(body), signed: signed(secret, req.headers, body) });
    await reply(res, got.at(-1).sent, got.length);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { hook: { url: `http://127.0.0.1:${server.address().port}/secret-hook`, secret }, got };
}

/** The host's answer to secret_values: each ref asked answered from `values`, else refused not_granted. */
const answerRefs = (values) => (res, sent) => {
  const refs = {};
  const refused = {};
  for (const ref of sent.refs) values[ref] ? (refs[ref] = values[ref]) : (refused[ref] = "not_granted");
  res.writeHead(200, json).end(JSON.stringify({ values: {}, refs, mask: [], refused }));
};

test("the hook is both variables or neither, https off this machine, a whsec_ secret of 24 bytes or more", () => {
  const secret = mintSecret();
  assert.equal(secretHookFrom({}), undefined);
  assert.deepEqual(secretHookFrom({ url: "https://host.example/secret-hook", secret }), { url: "https://host.example/secret-hook", secret });
  assert.throws(() => secretHookFrom({ url: "https://host.example/secret-hook" }), /AGENTRUN_SECRET_HOOK_URL is set without AGENTRUN_SECRET_HOOK_SECRET/);
  assert.throws(() => secretHookFrom({ secret }), /AGENTRUN_SECRET_HOOK_SECRET is set without AGENTRUN_SECRET_HOOK_URL/);
  assert.throws(() => secretHookFrom({ url: "http://host.example/secret-hook", secret }), /is http to host\.example/);
  assert.throws(() => secretHookFrom({ url: "https://host.example/secret-hook", secret: "plain" }), /Standard Webhooks secret/);
});

test("an ask is POSTed signed under the hook's secret, its event id naming the run and claim, and answered once", async (t) => {
  const secret = mintSecret();
  const { hook, got } = await host(t, secret, answerRefs({ [REF]: GOOD_VALUE }));
  const answer = await askHost(hook, { ...CLAIM, agentId: AGENT }, { kind: "secret_values", purpose: "command", names: [], refs: [REF] });
  assert.deepEqual(answer, { answer: { values: {}, refs: { [REF]: GOOD_VALUE }, mask: [], refused: {} } });
  const [only] = got;
  assert.ok(only.signed, "the signature checks under an HMAC computed apart from the code under test");
  assert.match(only.headers["webhook-id"], /^run_hostkeys01:3:[0-9a-f-]{36}$/);
  assert.equal(only.sent.event_id, only.headers["webhook-id"]);
  assert.deepEqual({ ...only.sent, event_id: undefined }, { kind: "secret_values", purpose: "command", names: [], refs: [REF], event_id: undefined, run_id: CLAIM.runId, agent_id: AGENT, claim_epoch: 3 });
  assert.equal(only.headers["content-type"], "application/json");
});

test("a 5xx or no answer is tried once more after a second; a 4xx or a redirect is final; an answer over 256 KiB is refused; a cut ask is late", async (t) => {
  const secret = mintSecret();
  const asker = { ...CLAIM, agentId: AGENT };
  const ask = { kind: "secret_values", purpose: "command", names: ["GH_TOKEN"], refs: [] };
  const slept = [];
  const sleep = async (ms) => void slept.push(ms);

  const down = await host(t, secret, (res) => res.writeHead(503, json).end("{}"));
  assert.deepEqual(await askHost(down.hook, asker, ask, undefined, Date.now, sleep), { failed: "the host answered 503" });
  assert.equal(down.got.length, 2, "one more try after a 5xx");
  assert.deepEqual(slept, [SECRET_HOOK_RETRY_MS]);
  assert.equal(down.got[0].headers["webhook-id"], down.got[1].headers["webhook-id"], "the retry is the same message");

  // No answer within a try's bound (cut short here by the hook's test seam): tried once more, then refused.
  const silent = await host(t, secret, () => new Promise(() => {}));
  const quiet = await askHost({ ...silent.hook, bound: () => AbortSignal.timeout(100) }, asker, ask, undefined, Date.now, sleep);
  assert.match(quiet.failed, /^the host did not answer within/);
  // The host reads each cut try's body on its own clock: wait for the second to land, a bounded while.
  for (const end = Date.now() + 5_000; silent.got.length < 2 && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(silent.got.length, 2);

  const refused = await host(t, secret, (res) => res.writeHead(409, json).end(JSON.stringify({ code: "run_not_live" })));
  assert.deepEqual(await askHost(refused.hook, asker, ask, undefined, Date.now, sleep), { failed: "the host refused the ask (run_not_live)", code: "run_not_live" });
  assert.equal(refused.got.length, 1, "a 4xx is final");

  const moved = await host(t, secret, (res) => res.writeHead(307, { location: "https://elsewhere.example/" }).end());
  assert.match((await askHost(moved.hook, asker, ask, undefined, Date.now, sleep)).failed, /a redirect, which is not followed/);
  assert.equal(moved.got.length, 1);

  const large = await host(t, secret, (res) => res.writeHead(200, json).end(JSON.stringify({ values: { GH_TOKEN: "x".repeat(SECRET_ANSWER_MAX_BYTES) } })));
  assert.match((await askHost(large.hook, asker, ask, undefined, Date.now, sleep)).failed, /not a JSON object of at most 256 KiB/);

  const stop = new AbortController();
  const held = await host(t, secret, () => (stop.abort(), new Promise(() => {})));
  assert.deepEqual(await askHost(held.hook, asker, ask, stop.signal, Date.now, sleep), { failed: "the ask was cut before the host answered", late: true });
});

test("a retry the host answers 409 replayed (it answered the first try, whose answer was lost) is final, in its own words, under the first try's webhook-id", async (t) => {
  const secret = mintSecret();
  const ask = { kind: "secret_values", purpose: "command", names: ["GH_TOKEN"], refs: [] };
  // The first try times out on the install's side (the hook's test seam); the host answered it, so the retry is replayed.
  const late = await host(t, secret, (res, _sent, n) => (n > 1 ? res.writeHead(409, json).end(JSON.stringify({ code: "replayed" })) : new Promise(() => {})));
  const got = await askHost({ ...late.hook, bound: () => AbortSignal.timeout(100) }, { ...CLAIM, agentId: AGENT }, ask, undefined, Date.now, async () => {});
  assert.deepEqual(got, { failed: "the host already answered this ask; the first answer was lost (a slow 1Password read?) (replayed)", code: "replayed" });
  assert.equal(late.got.length, 2, "no try after the replayed answer");
  assert.equal(late.got[0].headers["webhook-id"], late.got[1].headers["webhook-id"], "the retry is the same message");
  assert.ok(late.got.every((one) => one.signed), "both tries are signed");
});

test("a 200 whose body is cut part way is tried once more within the ask's time, and the second answer is used", async (t) => {
  const secret = mintSecret();
  const value = `v_${randomBytes(12).toString("hex")}`;
  const whole = JSON.stringify({ values: { GH_TOKEN: value }, refs: {}, mask: [], refused: {} });
  const slept = [];
  const cut = await host(t, secret, (res, _sent, n) => {
    if (n > 1) return void res.writeHead(200, json).end(whole);
    // The headers and half the body, then the connection closes.
    res.writeHead(200, { ...json, "content-length": String(Buffer.byteLength(whole)) });
    res.write(whole.slice(0, 20));
    setTimeout(() => res.socket.destroy(), 20);
  });
  const ask = { kind: "secret_values", purpose: "command", names: ["GH_TOKEN"], refs: [] };
  const got = await askHost(cut.hook, { ...CLAIM, agentId: AGENT }, ask, undefined, Date.now, async (ms) => void slept.push(ms));
  assert.deepEqual(got, { answer: JSON.parse(whole) });
  assert.equal(cut.got.length, 2, "the cut answer was tried again");
  assert.deepEqual(slept, [SECRET_HOOK_RETRY_MS]);

  // Cut on both tries: refused in words, with no value in them.
  const twice = await host(t, secret, (res) => {
    res.writeHead(200, { ...json, "content-length": String(Buffer.byteLength(whole)) });
    res.write(whole.slice(0, 20));
    setTimeout(() => res.socket.destroy(), 20);
  });
  assert.deepEqual(await askHost(twice.hook, { ...CLAIM, agentId: AGENT }, ask, undefined, Date.now, async () => {}), { failed: "the host's answer was cut off" });
  assert.equal(twice.got.length, 2);
});

test("an answer gives only what was asked: a value shaped like an account token or an inference key is refused, one not answered is refused", () => {
  const answer = {
    values: { GOOD: GOOD_VALUE, TOKEN: ACCOUNT_TOKEN, MODEL: `sk-ant-${made("api03")}`, BEARER: `Bearer sk-ant-${made("api03")}`, KEYED: `key=sk-proj-${made("key")}`, SHORT: "abc", EXTRA: OTHER_VALUE },
    refs: { [REF]: `prefix ${ACCOUNT_TOKEN}` },
    mask: [ACCOUNT_TOKEN, `sk-proj-${made("key")}`],
    refused: { DENIED: "not_granted", [OTHER_REF]: "unresolved" },
  };
  const read = valuesOf(answer, { names: ["GOOD", "TOKEN", "MODEL", "BEARER", "KEYED", "SHORT", "DENIED", "MISSING"], refs: [REF, OTHER_REF] });
  assert.deepEqual({ ...read.values }, { GOOD: GOOD_VALUE }, "EXTRA was not asked, so it is dropped");
  assert.deepEqual({ ...read.refs }, {});
  assert.deepEqual(Object.keys(read.refused).sort(), ["BEARER", "DENIED", "KEYED", "MISSING", "MODEL", "SHORT", "TOKEN", REF, OTHER_REF].sort());
  assert.equal(read.refused[OTHER_REF], "1Password did not find it (its item or field was renamed or deleted) (unresolved)");
  assert.equal(read.refused.DENIED, "it is not granted to this agent (not_granted)");
  assert.match(read.refused.TOKEN, /its value was refused .*\(value_refused\)$/);
  assert.match(read.refused.DENIED, /not granted to this agent/);
  assert.equal(read.refused.MISSING, "the host did not answer for it");
  assert.ok(!JSON.stringify(read.refused).includes(ACCOUNT_TOKEN), "a refusal's words hold no value");
  // A mask value is never given to a command, so an inference key's shape is masked; an account token is never held.
  assert.deepEqual(read.mask, [answer.mask[1]]);
});

/** Counters for everything a lease could read a token from: the store's sealed row and a client maker. */
function tokenSources() {
  const reads = { sealed: 0, maker: 0 };
  return {
    reads,
    store: { sealedKeys: { get: async () => (reads.sealed++, new Uint8Array([1, 2, 3])) } },
    maker: async () => (reads.maker++, { secrets: {}, environments: {}, vaults: {} }),
  };
}

test("host-keys mode: a claim's references go to the host alone, never to the environment's token or the one saved in Settings", async (t) => {
  const secret = mintSecret();
  const { hook, got } = await host(t, secret, answerRefs({ [REF]: GOOD_VALUE }));
  const sources = tokenSources();
  const claim = { ...CLAIM, runId: made("run") };
  t.after(() => dropLease(claim));
  const lease = leaseFor(claim, { store: sources.store, sealKey: randomBytes(32), env: { [TOKEN_ENV]: ACCOUNT_TOKEN }, maker: sources.maker, host: hook, agentId: AGENT });
  const answer = await lease.grant([REF, OTHER_REF, "op-env://envpanes01/LINEAR_API_KEY"]);
  assert.deepEqual(answer.get(REF), { value: GOOD_VALUE });
  assert.match(answer.get(OTHER_REF).refused, /not granted to this agent/);
  assert.equal(answer.get("op-env://envpanes01/LINEAR_API_KEY").refused, HOST_NO_ENVIRONMENT);
  assert.deepEqual(sources.reads, { sealed: 0, maker: 0 }, "no token read: not the environment's, not Settings'");
  assert.equal(sdkLoadCount(), 0, "the 1Password SDK is never loaded");
  assert.equal(got.length, 1);
  assert.deepEqual(got[0].sent.refs, [REF, OTHER_REF]);
  assert.equal(got[0].sent.agent_id, AGENT);
  for (const one of got) assert.ok(!JSON.stringify(one).includes(ACCOUNT_TOKEN), "the ask never carries the token");
  // Served from the claim's lease within its TTL: no second ask.
  assert.deepEqual((await lease.grant([REF])).get(REF), { value: GOOD_VALUE });
  assert.equal(got.length, 1);
});

test("host-keys mode: a host that fails both tries refuses each reference by name, and never as an unconnected Settings token", async (t) => {
  const secret = mintSecret();
  const { hook, got } = await host(t, secret, (res) => res.writeHead(502, json).end("{}"));
  const sources = tokenSources();
  const lease = new VaultLease({ store: sources.store, sealKey: randomBytes(32), env: { [TOKEN_ENV]: ACCOUNT_TOKEN }, maker: sources.maker, host: hook, agentId: AGENT }, CLAIM);
  const answer = await lease.grant([REF]);
  assert.equal(answer.get(REF).refused, "the host did not resolve it (the host answered 502)");
  assert.notEqual(answer.get(REF).refused, NOT_CONNECTED);
  assert.equal(got.length, 2);
  assert.deepEqual(sources.reads, { sealed: 0, maker: 0 });
});

test("host-keys mode outside a run's claim: every reference is refused, and no token is read", async () => {
  const sources = tokenSources();
  // A server's own lease (a listing's), in a process whose environment sets the hook's URL.
  const lease = new VaultLease({ store: sources.store, sealKey: randomBytes(32), env: { [TOKEN_ENV]: ACCOUNT_TOKEN, AGENTRUN_SECRET_HOOK_URL: "https://host.example/secret-hook" }, maker: sources.maker });
  assert.equal((await lease.grant([REF])).get(REF).refused, HOST_ONLY);
  assert.deepEqual(sources.reads, { sealed: 0, maker: 0 });
});

test("a claim's end forgets its values, and the next epoch asks the host again", async (t) => {
  const secret = mintSecret();
  const { hook, got } = await host(t, secret, answerRefs({ [REF]: GOOD_VALUE }));
  const deps = { store: tokenSources().store, sealKey: undefined, env: {}, host: hook, agentId: AGENT };
  const first = { runId: made("run"), epoch: 1 };
  assert.deepEqual((await leaseFor(first, deps).grant([REF])).get(REF), { value: GOOD_VALUE });
  dropLease(first);
  assert.equal((await leaseFor(first, deps).grant([REF])).get(REF).value, GOOD_VALUE, "a lease made again for the claim asks again");
  const next = { ...first, epoch: 2 };
  t.after(() => dropLease(next));
  const later = leaseFor(next, deps);
  assert.deepEqual((await later.grant([REF])).get(REF), { value: GOOD_VALUE });
  assert.deepEqual(got.map((one) => one.sent.claim_epoch), [1, 1, 2]);
  // The earlier epoch's lease, asked after the later one took the run, is refused without asking.
  assert.equal((await leaseFor(first, deps).grant([REF])).get(REF).refused, "the run's claim has ended");
  assert.equal(got.length, 3);
});

test("a start with the secret hook and OP_SERVICE_ACCOUNT_TOKEN both set is refused, naming the variable and never its value", async (t) => {
  const hookEnv = { AGENTRUN_SECRET_HOOK_URL: "https://host.example/secret-hook", AGENTRUN_SECRET_HOOK_SECRET: mintSecret() };
  const words = hostKeysRefusal((name) => ({ ...hookEnv, [TOKEN_ENV]: ACCOUNT_TOKEN })[name], TOKEN_ENV);
  assert.match(words, /^OP_SERVICE_ACCOUNT_TOKEN is set, and this process takes 1Password values per run from its host/);
  assert.ok(!words.includes(ACCOUNT_TOKEN));
  assert.equal(hostKeysRefusal((name) => hookEnv[name], TOKEN_ENV), undefined, "the hook alone starts");
  assert.equal(hostKeysRefusal((name) => ({ [TOKEN_ENV]: ACCOUNT_TOKEN })[name], TOKEN_ENV), undefined, "the token alone starts");
  assert.match(hostKeysRefusal((name) => ({ AGENTRUN_SECRET_HOOK_URL: hookEnv.AGENTRUN_SECRET_HOOK_URL })[name], TOKEN_ENV), /set without AGENTRUN_SECRET_HOOK_SECRET/);

  // The runner's own start: refused before it opens a store.
  const said = [];
  const error = console.error;
  console.error = (line) => said.push(String(line));
  t.after(() => (console.error = error));
  const code = await runnerMain(["--data", "/nonexistent-runner-data"], { ...hookEnv, [TOKEN_ENV]: ACCOUNT_TOKEN });
  console.error = error;
  assert.equal(code, 2);
  assert.match(said.join("\n"), /OP_SERVICE_ACCOUNT_TOKEN is set/);
  assert.ok(!said.join("\n").includes(ACCOUNT_TOKEN));
});

test("a run's process is never started with the 1Password token or the secret hook, and no run is handed the token or the hook's secret", () => {
  for (const name of [TOKEN_ENV, "AGENTRUN_SECRET_HOOK_URL", "AGENTRUN_SECRET_HOOK_SECRET"]) {
    assert.ok(!RUN_ENV_NAMES.has(name), `${name} is not among the names a run's process starts with`);
    assert.equal(forRun(name, "set"), false, `${name} never passes to a run's process`);
  }
  assert.ok(!RUN_SECRETS.includes(TOKEN_ENV), "no run's secrets pipe carries the token");
  assert.ok(SECRET_NAMES.includes("AGENTRUN_SECRET_HOOK_SECRET"), "the launcher holds the hook's secret apart from the environment and hands it over its pipe");
  assert.ok(!RUN_SECRETS.includes("AGENTRUN_SECRET_HOOK_SECRET"), "no run's secrets pipe carries the hook's secret");
});

test("the runner's loops and a child they launch get neither the secret hook's secret nor its URL", (t) => {
  const hook = { AGENTRUN_SECRET_HOOK_URL: "https://host.example/secret-hook", AGENTRUN_SECRET_HOOK_SECRET: mintSecret() };
  withEnv(t, hook);
  const loops = runEnv();
  for (const name of Object.keys(hook)) assert.equal(loops[name], undefined, `${name}: not in the loops' environment, not even by name`);
  const child = JSON.parse(execFileSync(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"], { env: loops, encoding: "utf8" }));
  for (const [name, value] of Object.entries(hook)) {
    assert.equal(child[name], undefined, `${name}: not in a launched child's environment`);
    assert.ok(!Object.values(child).some((one) => one.includes(value)), `${name}'s value is in no variable of the child`);
  }
});

test("host-keys mode: a 1Password token saved in Settings is never opened, so no reading of the server's environment gets it; outside host-keys mode it is", async (t) => {
  const dir = await scratch(t);
  const fx = onePasswordFixture(dir);
  const key = randomBytes(32).toString("base64");
  const data = join(dir, "agents");
  await mkdir(data, { recursive: true });
  withEnv(t, { AGENTRUN_SEAL_KEY: key, AGENTRUN_1PASSWORD_FAKE: fx.path }, ["OP_SERVICE_ACCOUNT_TOKEN", "AGENTRUN_SECRET_HOOK_URL", "AGENTRUN_SECRET_HOOK_SECRET"]);
  const io = { stdin: Readable.from([Buffer.from(fx.token)]), out: () => {}, err: () => {}, env: process.env };
  assert.equal(await secretsMain(["connect", "1password"], () => data, io), 0);
  const host = { AGENTRUN_SECRET_HOOK_URL: "https://host.example/secret-hook", AGENTRUN_SECRET_HOOK_SECRET: mintSecret() };
  const store = await openStore({ dataDir: data, role: "runner" });
  t.after(() => store.close());
  const read = async (env) => {
    const keys = toolKeysOverStore(store, env, () => {});
    await keys.load();
    // As the server reads its environment (server.ts readEnv and keyEnv): its own, with its saved keys by name.
    return { value: keys.value(TOKEN_ENV), values: keys.values(), env: withSecrets({}, "all", (name) => keys.value(name))[TOKEN_ENV] };
  };
  const hostMode = await read({ AGENTRUN_SEAL_KEY: key, ...host });
  assert.deepEqual(hostMode, { value: undefined, values: {}, env: undefined }, "host-keys mode: the saved token stays sealed");
  const own = await read({ AGENTRUN_SEAL_KEY: key });
  assert.deepEqual(own, { value: fx.token, values: { [TOKEN_ENV]: fx.token }, env: fx.token }, "the control: the same saved token, read outside host-keys mode");
  assert.equal(await getSealedKey(store, Buffer.from(key, "base64"), TOKEN_ENV), fx.token, "it stays saved until a DELETE removes it");
});

test("host-keys mode: Settings lists the 1Password connection as the host's, and refuses saving a token or grants (409 host_managed)", async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENTRUN_SECRET_HOOK_URL: "https://host.example/secret-hook", AGENTRUN_SECRET_HOOK_SECRET: mintSecret() }, ["OP_SERVICE_ACCOUNT_TOKEN", "AGENTRUN_1PASSWORD_FAKE"]);
  const { api } = await serve(t);
  const row = (await api("GET", "/settings/tool-keys")).body.keys.find((key) => key.id === "onepassword");
  assert.deepEqual(row.fields, [{ name: TOKEN_ENV, set: false, source: "host" }]);
  assert.equal(row.check, null);
  for (const [method, path, body] of [["PUT", "/settings/tool-keys/onepassword", { values: { [TOKEN_ENV]: ACCOUNT_TOKEN } }], ["PUT", "/settings/secret-grants", { grants: [{ agent: AGENT, name: "GH_TOKEN", reference: REF }] }]]) {
    const refused = await api(method, path, body);
    assert.equal(refused.status, 409, `${method} ${path}`);
    assert.equal(refused.body.error.code, "host_managed");
    assert.ok(!JSON.stringify(refused.body).includes(ACCOUNT_TOKEN));
  }
  assert.deepEqual((await api("GET", "/settings/secret-grants")).body, { grants: [] });

  const said = { out: [], err: [] };
  const io = { stdin: Readable.from([Buffer.from(ACCOUNT_TOKEN)]), out: (line) => said.out.push(line), err: (line) => said.err.push(line), env: process.env };
  assert.equal(await secretsMain(["connect", "1password"], () => "/nonexistent", io), 1);
  assert.deepEqual(said.err, [`agentrun-serve secrets: ${HOST_MANAGED}`]);
});

test("host-keys mode: a token saved before the move to the host is removed by DELETE and by disconnect, and a PUT is still 409", async (t) => {
  const dir = await scratch(t);
  const fx = onePasswordFixture(dir);
  const key = randomBytes(32).toString("base64");
  const seal = Buffer.from(key, "base64");
  const data = join(dir, "agents");
  await mkdir(data, { recursive: true });
  const host = { AGENTRUN_SECRET_HOOK_URL: "https://host.example/secret-hook", AGENTRUN_SECRET_HOOK_SECRET: mintSecret() };
  const connect = async (verb, env) => {
    const said = { out: [], err: [] };
    const io = { stdin: Readable.from([Buffer.from(fx.token)]), out: (line) => said.out.push(line), err: (line) => said.err.push(line), env };
    return { code: await secretsMain([verb, "1password"], () => data, io), said };
  };
  const saved = async () => {
    const store = await openStore({ dataDir: data, role: "runner" });
    try {
      return await getSealedKey(store, seal, TOKEN_ENV);
    } finally {
      await store.close();
    }
  };
  withEnv(t, { AGENTRUN_SEAL_KEY: key, AGENTRUN_1PASSWORD_FAKE: fx.path }, ["OP_SERVICE_ACCOUNT_TOKEN", ...Object.keys(host)]);

  // The command: connected before the move, then disconnected after it; a connect after it is refused.
  assert.equal((await connect("connect", process.env)).code, 0);
  assert.equal(await saved(), fx.token);
  const gone = await connect("disconnect", { ...process.env, ...host });
  assert.equal(gone.code, 0, gone.said.err.join("\n"));
  assert.deepEqual(gone.said.out, ["The 1Password token saved here is removed. Runs still read 1Password through this server's host, which keeps the connection: change it there."], "it never says runs stop reading 1Password");
  assert.equal(await saved(), undefined);
  const refused = await connect("connect", { ...process.env, ...host });
  assert.deepEqual([refused.code, refused.said.err], [1, [`agentrun-serve secrets: ${HOST_MANAGED}`]]);
  assert.equal(await saved(), undefined);

  // Settings: saved before the move, removed by DELETE on the server started in host-keys mode.
  assert.equal((await connect("connect", process.env)).code, 0);
  Object.assign(process.env, host);
  const { api, store } = await serve(t, { data });
  assert.equal(await getSealedKey(store, seal, TOKEN_ENV), fx.token);
  const put = await api("PUT", "/settings/tool-keys/onepassword", { values: { [TOKEN_ENV]: fx.token } });
  assert.deepEqual([put.status, put.body.error.code], [409, "host_managed"]);
  assert.equal((await api("DELETE", "/settings/tool-keys/onepassword")).status, 204);
  assert.equal(await getSealedKey(store, seal, TOKEN_ENV), undefined, "the saved row is gone");
  const row = (await api("GET", "/settings/tool-keys")).body.keys.find((one) => one.id === "onepassword");
  assert.deepEqual(row.fields, [{ name: TOKEN_ENV, set: false, source: "host" }]);
});
