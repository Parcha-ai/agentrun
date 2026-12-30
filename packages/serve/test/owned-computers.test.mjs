// A person's own computers over the API: the backend asks for a code for one person in one workspace, the computer shows
// whose it is and pairs with it, and only a run that person started, in that workspace, on an agent of it, has it. The
// store's own rows are store-owned-computers.test.mjs; two servers over one store are owned-computers-shared.test.mjs.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mintSecret } from "../dist/standard-webhooks.js";
import { runnerComputers, runEnv } from "../dist/runner/main.js";
import { computerForClaim, localWorkspace } from "../dist/workspace/index.js";
import { ROUTES } from "../dist/server.js";
import { personOf } from "../dist/workspace/owned-computers.js";
import { attachDriver, DRIVER_HELLO } from "./fixtures/attach-driver.mjs";
import { scriptJailPath } from "./script-jail-support.mjs";
import { agent, client, follow, printed, scratch, serve, withEnv } from "./support.mjs";
import { hookServer, until } from "./trigger-support.mjs";

const SWITCH = "AGENTRUN_OWNED_COMPUTERS";
const GRANTS = ["AGENTRUN_EMBEDDED_GRANT", "AGENTRUN_EMBEDDED_GRANTS"];
const [ONE, TWO] = ["team:one", "team:two"];
const as = (person, workspace = ONE) => ({ "agentrun-workspace": workspace, ...(person && { "agentrun-caller": person }) });
const ADA = as("user:ada");
/** Everybody a computer of Ada's in team:one is not for. */
const OTHERS = { "another person": as("user:bo"), "the same person in another workspace": as("user:ada", TWO) };
const SHOWN = { account: "ada@example.com", place: "Team One" };

async function fixture(t, { on = true, env = {}, ...options } = {}) {
  withEnv(t, { ...(on && { [SWITCH]: "1" }), ...env }, [SWITCH, ...GRANTS]);
  const [token, plain] = [randomBytes(32).toString("hex"), randomBytes(32).toString("hex")];
  const server = await serve(t, {
    apiOnly: true, runner: false, tokens: [{ id: "backend", token }, { id: "plain", token: plain }], workspaceTokens: ["backend"], ...options,
  });
  const api = client(server.baseUrl, token);
  const nobody = client(server.baseUrl);
  const issue = (scope = ADA, body = SHOWN) => api("POST", "/owned-computers/pairings", body, scope);
  const whose = (code, headers) => nobody("POST", "/owned-computers/pairings/owner", { code }, headers);
  const pair = (code, owner, fields = {}, headers) => nobody("POST", "/owned-computers/pair", { code, owner, name: "Ada's PC", hello: DRIVER_HELLO, ...fields }, headers);
  /** A computer of `scope`'s, paired as its person does it: the code, whose it is, then the pairing. */
  async function paired(scope = ADA) {
    const { code } = (await issue(scope)).body;
    const made = await pair(code, (await whose(code)).body.owner);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return made.body;
  }
  function dial(credential) {
    const driver = attachDriver({ address: server.url, token: credential, scale: 0.02 });
    t.after(() => driver.stop());
    driver.start();
    return driver;
  }
  const list = (scope = ADA) => api("GET", "/owned-computers", undefined, scope);
  return { server, token, api, nobody, plain, issue, whose, pair, paired, dial, list };
}

/** What a refusal says, without what differs between any two. */
const refusalOf = ({ status, body, headers }) => {
  const { request_id: _, ...error } = body.error;
  return [status, error, ["www-authenticate", "retry-after", "cache-control", "content-type"].map((name) => headers.get(name))];
};

const definition = (name, provider) => agent(name, { computer: { kind: "desktop", provider } });

test("a person is the user part of a backend's caller alone", () => {
  assert.equal(personOf("token:backend/user:ada"), "user:ada");
  for (const caller of [undefined, "", "user:ada", "token:backend", "token:backend/", "token:backend/key:k1", "token:backend/user:", "token:backend/user:ada/x", "session", "key:one/user:ada", "token:a/token:b/user:ada"]) {
    assert.equal(personOf(caller), undefined, String(caller));
  }
});

test("only the workspace's backend, naming a person, makes a code; a key, a trigger or the backend alone names none", async (t) => {
  const { api, issue, plain, list, server } = await fixture(t);
  const made = await issue();
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.deepEqual(Object.keys(made.body).sort(), ["code", "expires_at"]);
  assert.match(made.body.code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  assert.equal(made.headers.get("cache-control"), "no-store");
  assert.ok(!JSON.stringify(await server.store.ownedComputers.list({ workspace: ONE, person: "user:ada" })).includes(made.body.code));
  const refused = { "the backend alone": as(undefined), "a key": as("key:k1"), "a trigger": as("trigger:t1"), "no workspace": { "agentrun-caller": "user:ada" }, "another token": { ...ADA, authorization: `Bearer ${plain}` } };
  for (const [who, scope] of Object.entries(refused)) {
    for (const [method, path, body] of [["POST", "/pairings", SHOWN], ["GET", ""], ["DELETE", ""], ["GET", "/cmp-abcdefghijkmnpqr"], ["DELETE", "/cmp-abcdefghijkmnpqr"]]) {
      const answer = await api(method, `/owned-computers${path}`, body, scope);
      assert.ok([400, 403, 404].includes(answer.status), `${who}, ${method} ${path}: ${answer.status}`);
    }
  }
  for (const body of [{}, { account: "a" }, { ...SHOWN, person: "user:bo" }, { ...SHOWN, account: "two\nlines" }, { ...SHOWN, place: "x".repeat(129) }, { ...SHOWN, account: "a\u202eb" }]) {
    assert.equal((await issue(ADA, body)).status, 422, JSON.stringify(body));
  }
  assert.deepEqual((await list()).body, { computers: [] });
});

test("the longest names are taken, also from a backend whose JSON escapes everything outside ASCII", async (t) => {
  const { server, token, whose } = await fixture(t);
  const longest = "\u{1F33F}".repeat(128);
  const body = JSON.stringify({ account: longest, place: longest }).replace(/[^\x00-\x7f]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16)}`);
  assert.ok(body.length > 3072, String(body.length));
  const made = await fetch(`${server.baseUrl}/owned-computers/pairings`, { method: "POST", headers: { ...ADA, authorization: `Bearer ${token}`, "content-type": "application/json" }, body });
  assert.equal(made.status, 201);
  const shown = (await whose((await made.json()).code)).body;
  assert.deepEqual([shown.account, shown.place], [longest, longest]);
});

test("the computer is shown whose it will be, says it back, and is that person's in that workspace whatever else it sends", async (t) => {
  const { issue, whose, pair, list, plain } = await fixture(t);
  const { code } = (await issue()).body;
  const first = await whose(code);
  assert.deepEqual([first.status, first.body.account, first.body.place], [200, SHOWN.account, SHOWN.place]);
  assert.doesNotMatch(JSON.stringify(first.body), /team:one|user:ada/, "the names the backend uses stay with it");
  assert.deepEqual((await whose(code)).body, first.body, "asking uses nothing up");
  const theirs = (await whose((await issue(OTHERS["another person"])).body.code)).body.owner;
  for (const [owner, fields] of [[theirs, {}], [undefined, {}], [first.body.owner, { workspace: TWO }], [first.body.owner, { person: "user:bo" }]]) {
    assert.equal((await pair(code, owner, fields)).status, 422);
  }
  assert.equal((await pair(code, first.body.owner, {}, { authorization: `Bearer ${plain}` })).status, 400);
  assert.equal((await pair(code, first.body.owner, {}, { authorization: "Bearer made-up" })).status, 401);
  const both = await Promise.all([pair(code, first.body.owner), pair(code, first.body.owner)]);
  assert.deepEqual(both.map(({ status }) => status).sort(), [201, 401], "a refused pairing left the code; two at once, one wins");
  const { computer, token, ...said } = both.find(({ status }) => status === 201).body;
  assert.match(token, /^art_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(said, SHOWN);
  assert.deepEqual((await list()).body.computers.map(({ id }) => id), [computer]);
  for (const [who, scope] of Object.entries(OTHERS)) assert.deepEqual((await list(scope)).body, { computers: [] }, who);
});

test("a wrong, used or late code has the answer of a request that is not signed in, and so has a good one past the tries both count", async (t) => {
  const { server, issue, whose, pair, nobody } = await fixture(t);
  const { code } = (await issue()).body;
  const { owner } = (await whose(code)).body;
  assert.equal((await pair(code, owner)).status, 201);
  const late = "LATE-CDEF";
  const { sha256Hex } = await import("../dist/computer-attach.js");
  await server.store.ownedComputers.addCode({ id: "pairing-late", codeSha256: sha256Hex(`owned:${late.replace("-", "")}`), expiresAt: Date.now() - 1, owner: { workspace: ONE, person: "user:ada" }, ...SHOWN });
  const answers = [];
  for (const one of ["WRNG-CDEF", code, late]) for (const ask of [whose, (it) => pair(it, owner)]) answers.push(await ask(one));
  const { code: good } = (await issue()).body;
  // Eight tries so far: two more, then none of either.
  for (let left = 2; left > 0; left--) assert.equal((await whose(good)).status, 200);
  answers.push(await whose(good), await pair(good, owner));
  const refused = JSON.stringify(refusalOf(await nobody("GET", "/runs/x")));
  for (const answer of answers) assert.equal(JSON.stringify(refusalOf(answer)), refused);
});

test("anybody else's computer reads, and is removed, as one that does not exist", async (t) => {
  const { api, paired, dial, server, list } = await fixture(t);
  const { computer, token } = await paired();
  const driver = dial(token);
  assert.ok(await until(() => server.attachHub.online(computer)));
  const unknown = "cmp-abcdefghijkmnpqr";
  for (const [who, scope] of Object.entries(OTHERS)) {
    for (const method of ["GET", "DELETE"]) {
      const [theirs, none] = await Promise.all([computer, unknown].map((id) => api(method, `/owned-computers/${id}`, undefined, scope)));
      const said = ({ status, body: { error: { request_id: _, ...error } } }) => JSON.stringify([status, error]).replaceAll(computer, unknown);
      assert.equal(theirs.status, 404, who);
      assert.equal(said(theirs), said(none), who);
    }
  }
  assert.ok(driver.open);
  assert.equal((await api("GET", `/owned-computers/${computer}`, undefined, ADA)).body.online, true);
  // The operator's own list and the agents' choice of computers never name it.
  assert.ok(!JSON.stringify((await api("GET", "/computers", undefined, ADA)).body).includes(computer));
  assert.equal((await api("DELETE", `/owned-computers/${computer}`, undefined, ADA)).status, 204);
  assert.deepEqual((await until(() => driver.stopped)), { code: 4401 });
  assert.deepEqual((await until(() => { const again = dial(token); return until(() => again.stopped); })), { status: 401 }, "its token is dead");
  assert.deepEqual((await list()).body, { computers: [] });
});

test("one call by the backend takes every computer of a person in a workspace, and nobody else's", async (t) => {
  const { api, paired, dial, server, list, issue, whose } = await fixture(t);
  const mine = [await paired(), await paired()];
  const theirs = await paired(OTHERS["another person"]);
  const { code } = (await issue()).body;
  const drivers = [...mine, theirs].map(({ token }) => dial(token));
  assert.ok(await until(() => [...mine, theirs].every(({ computer }) => server.attachHub.online(computer))));
  const taken = await api("DELETE", "/owned-computers", undefined, ADA);
  assert.deepEqual([taken.status, taken.body.removed.sort()], [200, mine.map(({ computer }) => computer).sort()]);
  for (const driver of drivers.slice(0, 2)) assert.deepEqual(await until(() => driver.stopped), { code: 4401 });
  assert.equal((await whose(code)).status, 401, "a code not used yet goes too");
  assert.ok(drivers[2].open);
  assert.equal((await list(OTHERS["another person"])).body.computers.length, 1);
});

test("a run has a person's computer only where the run, its agent and its starter are the owner's, and the computer hears nothing of any other", async (t) => {
  const { server, api, paired, dial } = await fixture(t);
  const { computer, token } = await paired();
  const driver = dial(token);
  assert.ok(await until(() => driver.calls.length > 0 && server.attachHub.online(computer)));
  assert.equal((await api("POST", "/agents", definition("hers", computer), ADA)).status, 201);
  const run = (scope, id = "hers") => api("POST", `/agents/${id}/runs`, { input: { content: "Go." } }, scope);
  const started = await run(ADA);
  assert.equal(started.status, 202, JSON.stringify(started.body));
  // Everybody else is refused at the start already.
  for (const [who, scope] of Object.entries({ "another person": as("user:bo"), "a key": as("key:k1"), "a trigger": as("trigger:t1"), "the backend alone": as(undefined) })) {
    const answer = await run(scope);
    assert.equal(answer.status, 409, `${who}: ${JSON.stringify(answer.body)}`);
    assert.doesNotMatch(JSON.stringify(answer.body), /Ada's PC/, who);
  }
  assert.notEqual((await api("POST", "/agents", definition("theirs", computer), OTHERS["another person"])).status, 201, "nor saved on another's agent");

  const { store } = server;
  const runId = started.body.run_id;
  const row = await store.runs.get(runId);
  const launch = { runId, epoch: 1, server: "0123456789ab", startedAt: Date.now(), agentId: row.agentId, revisionId: row.revisionId };
  const sealKey = randomBytes(32);
  const deps = (operatorEnv = { [SWITCH]: "1" }) => ({
    ...runnerComputers(store, runEnv(), sealKey, { hub: server.attachHub }, operatorEnv).computerDeps, mode: 1, sealKey, workspace: localWorkspace(dir),
  });
  const dir = await scratch(t);
  const claim = ({ source = store, options = {}, env, ...changes } = {}) => computerForClaim({ ...launch, ...changes }, source, { ...deps(env), ...options });
  const refused = { code: "computer_unavailable" };
  const heard = driver.calls.length;
  const told = (caller) => ({ ...store, runs: { ...store.runs, launch: async (id) => { const { body, ...rest } = await store.runs.launch(id); return { ...rest, body: { ...body, caller } }; } } });
  const cases = {
    "a run of another workspace": { source: { ...store, runs: { ...store.runs, workspace: async () => TWO } } },
    "a run of no workspace": { source: { ...store, runs: { ...store.runs, workspace: async () => null } } },
    "an agent of another workspace": { source: { ...store, agents: { ...store.agents, workspace: async () => TWO } } },
    "another person's run": { source: told("token:backend/user:bo") },
    "a run no person started": { source: told(undefined) },
    "a key's run": { source: told("token:backend/key:k1") },
    "a run of no agent": { agentId: undefined },
    "a computer held with no run": { options: { noFolder: true } },
    "a runner with the switch off": { env: {} },
  };
  const said = new Set();
  for (const [what, change] of Object.entries(cases)) {
    await assert.rejects(claim(change), (error) => (said.add(error.message), error.code === refused.code), what);
  }
  assert.ok(![...said].some((words) => words.includes("Ada's PC")), [...said].join("\n"));
  assert.equal(driver.calls.length, heard, "the computer heard nothing");
  const got = await claim();
  assert.equal(got.computer.kind, "desktop");
  await got.release();
  // The row is read at each claim: removed in the store while its socket is still up, it is nobody's.
  assert.equal(await store.ownedComputers.revoke(computer, { workspace: ONE, person: "user:ada" }), true);
  const after = driver.calls.length;
  await assert.rejects(claim(), refused);
  assert.equal(driver.calls.length, after);
  assert.equal((await run(ADA)).status, 409);
});

test("a board's reservation, one or a list of them, never opens a person's computer", async (t) => {
  for (const [setting, wrap] of [[GRANTS[0], (grant) => grant], [GRANTS[1], (grant) => [grant]]]) {
    await t.test(setting, async (t) => {
      const { server, paired } = await fixture(t);
      const { computer } = await paired();
      const env = { [setting]: JSON.stringify(wrap({ workspace: ONE, computer })) };
      await server.stop();
      const again = await fixture(t, { env, data: server.data });
      assert.equal((await again.api("GET", "/embedded-device", undefined, as(undefined))).status, 404);
      for (const kind of ["desktop", "embedded"]) {
        const saved = await again.api("POST", "/agents", agent(`board-${kind}`, { computer: { kind, provider: computer } }), as("user:bo"));
        assert.notEqual(saved.status, 201, kind);
      }
    });
  }
});

test("no trigger starts or messages anything on a person's computer, one made before its agent took the computer neither", async (t) => {
  const hook = await hookServer(t);
  const { api, paired, token, dial, server } = await fixture(t, { launchHook: { url: hook.url, secret: mintSecret() } });
  const pc = await paired();
  const { computer } = pc;
  dial(pc.token);
  assert.ok(await until(() => server.attachHub.online(computer)));
  const hers = (method, path, body) => api(method, path, body, { ...ADA, authorization: `Bearer ${token}` });
  const trigger = (target) => hers("POST", "/triggers", { name: "daily", source: { kind: "schedule", cron: "0 9 * * *", timezone: "UTC" }, target });
  const starts = (id) => ({ kind: "start_run", agent_id: id, input: { content: "Go." } });
  assert.equal((await hers("POST", "/agents", definition("hers", computer))).status, 201);
  const run = await hers("POST", "/agents/hers/runs", { input: { content: "Go." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const refused = await trigger(starts("hers"));
  assert.deepEqual([refused.status, /belongs to a person/.test(refused.body.error?.message)], [409, true], JSON.stringify(refused.body));
  assert.equal((await trigger({ kind: "message_run", run_id: run.body.run_id, input: { content: "Go." } })).status, 422, "none messages a run here");
  assert.equal((await hers("POST", "/agents", agent("plain"))).status, 201);
  const made = await trigger(starts("plain"));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const revision = await server.store.agents.revision((await server.store.agents.get("plain")).currentRevision);
  await server.store.agents.addRevision({ agentId: "plain", id: "rev-taken", kind: revision.kind, body: { ...revision.body, computer: { kind: "desktop", provider: computer } }, skills: revision.skills });
  await api("POST", `/triggers/${made.body.id}/fire`, {}, { ...ADA, authorization: `Bearer ${token}`, "idempotency-key": "now" });
  // The firing goes to the host, which decides on it: started in the owner's name it is still the trigger's run.
  assert.ok(await until(() => hook.got.length === 1, 10_000), "handed to the host");
  const { input, trigger_id, firing_id } = hook.got[0].sent;
  const started = await hers("POST", "/agents/plain/runs", { input, trigger_firing: { trigger_id, firing_id } });
  assert.equal(started.status, 409, JSON.stringify(started.body));
  assert.doesNotMatch(JSON.stringify(started.body), /Ada's PC/);
  assert.equal((await hers("POST", "/agents/plain/runs", { input })).status, 202, "the owner's own start, on the same agent, has it");
});

test("nobody without a credential can tell from an answer whether the switch is on", async (t) => {
  const paths = ROUTES.filter(({ pattern }) => pattern.source.startsWith("^\\/owned-computers")).map(({ name, method, pattern }) => {
    const path = `/v2${pattern.source.replace(/^\^|\$$/g, "").replaceAll("\\/", "/").replace("([^/]+)", "x")}`;
    return { name, method, path };
  });
  assert.equal(paths.length, 7);
  const JSON_BODY = { "content-type": "application/json" };
  const sends = [
    [JSON_BODY, "{}"], [JSON_BODY, "{"], [JSON_BODY, "[]"], [{}, "code"], [JSON_BODY, JSON.stringify({ code: "WRNG-CDEF" })], [JSON_BODY, JSON.stringify({ code: "x".repeat(20_000) })],
    [{ ...JSON_BODY, authorization: "Bearer made-up" }, "{}"], [{ ...JSON_BODY, "agentrun-caller": "user:ada" }, "{}"], [{ ...JSON_BODY, cookie: "a=b" }, "{}"],
  ];
  const said = async (on) => {
    const { server } = await fixture(t, { on });
    const answers = [];
    for (const { method, path } of paths) for (const [headers, body] of method === "POST" ? sends : [[{}]]) {
      const res = await fetch(`${server.url}${path}`, { method, headers, body });
      answers.push([method, path, body, refusalOf({ status: res.status, headers: res.headers, body: await res.json() })]);
    }
    return answers;
  };
  const [on, off] = [await said(true), await said(false)];
  assert.deepEqual(on, off);
  // More of them than an address has tries, and the same to the last.
  const codes = on.filter(([, path, , [, , [asked]]]) => /\/(owner|pair)$/.test(path) && asked !== null);
  assert.deepEqual([codes.length, ...new Set(codes.map(([, , , [status]]) => status))], [16, 401]);
});

test("switched off, no code is made or taken, a paired computer waits outside, no run has it, and nothing else changes", async (t) => {
  const on = await fixture(t);
  const { computer, token } = await on.paired();
  assert.equal((await on.api("POST", "/agents", definition("hers", computer), ADA)).status, 201);
  const { code } = (await on.issue()).body;
  await on.server.stop();
  const off = await fixture(t, { on: false, data: on.server.data });
  for (const answer of [await off.issue(), await off.list(), await off.api("DELETE", "/owned-computers", undefined, ADA)]) assert.equal(answer.status, 404);
  for (const answer of [await off.whose(code), await off.pair(code, "x")]) assert.equal(answer.status, 401, JSON.stringify(answer.body));
  for (const path of ["/owned-computers/pairings/owner", "/owned-computers/pair"]) assert.equal((await off.api("POST", path, { code }, { authorization: `Bearer ${off.plain}` })).status, 404, path);
  const driver = off.dial(token);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual([driver.open, driver.stopped, off.server.attachHub.online(computer)], [false, undefined, false], "not let in, and still dialing");
  assert.equal((await off.api("POST", "/agents/hers/runs", { input: { content: "Go." } }, ADA)).status, 409);
  assert.ok(await off.server.store.ownedComputers.get(computer), "its row is kept for the switch's return");
});

test("a person's run works on their own computer through a separate runner, on an API-only server", { timeout: 180_000 }, async (t) => {
  const faux = fileURLToPath(new URL("./fixtures/faux-attach.mjs", import.meta.url));
  const { server, api, paired, dial } = await fixture(t, { runnerApart: true, faux });
  const runner = spawn(process.execPath, [fileURLToPath(new URL("../dist/cli.js", import.meta.url)), "runner", "--data", server.data, "--faux", faux], {
    env: { ...process.env, AGENTRUN_SCRIPT_JAIL_PATH: await scriptJailPath(t), AGENTRUN_TELEMETRY: "0", AGENTRUN_PUBLIC_URL: server.url, [SWITCH]: "1" }, stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => new Promise((resolve) => (runner.once("exit", resolve), runner.kill("SIGTERM"))));
  await printed(runner, /^Runner .* ready: /m);
  const { computer, token } = await paired();
  const driver = dial(token);
  const online = async () => (await api("GET", `/owned-computers/${computer}`, undefined, ADA)).body.online;
  assert.ok(await until(online, 10_000));
  assert.equal((await api("POST", "/agents", definition("hers", computer), ADA)).status, 201);
  const run = await api("POST", "/agents/hers/runs", { input: { content: "Type." } }, ADA);
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const hers = (method, path, body) => api(method, path, body, ADA);
  const { last } = await follow(hers, run.body.run_id, ["completed", "failed", "cancelled"], { deadlineMs: 120_000 });
  assert.equal(last.status, "completed", JSON.stringify(last.error));
  const methods = driver.calls.map(({ method }) => method);
  assert.ok(methods.includes("screen.shot") && methods.includes("input.actions"), String(methods));
  assert.ok(await until(online, 30_000), "it comes back to the server");
});
