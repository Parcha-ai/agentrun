// A person's own computers over the API: the backend asks for a code for one person in one workspace, the computer shows
// whose it is and pairs with it, and only a run that person started, in that workspace, on an agent of it, has it. The
// store's own rows are store-owned-computers.test.mjs; two servers over one store are owned-computers-shared.test.mjs.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { WebSocket } from "ws";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { mintSecret } from "../dist/standard-webhooks.js";
import { runnerComputers, runEnv } from "../dist/runner/main.js";
import { computerForClaim, localWorkspace } from "../dist/workspace/index.js";
import { personOf } from "../dist/workspace/owned-computers.js";
import { attachDriver, DRIVER_HELLO } from "./fixtures/attach-driver.mjs";
import { scriptJailPath } from "./script-jail-support.mjs";
import { raw } from "./store-target.mjs";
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
  const both = await Promise.all([pair(code, first.body.owner), pair(code, first.body.owner)]);
  assert.deepEqual(both.map(({ status }) => status).sort(), [201, 404], "a refused pairing left the code; two at once, one wins");
  const { computer, token, ...said } = both.find(({ status }) => status === 201).body;
  assert.match(token, /^art_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(said, SHOWN);
  assert.deepEqual((await list()).body.computers.map(({ id }) => id), [computer]);
  for (const [who, scope] of Object.entries(OTHERS)) assert.deepEqual((await list(scope)).body, { computers: [] }, who);
});

test("a wrong, used or late code has one answer, and asking and pairing are counted together", async (t) => {
  const { server, issue, whose, pair } = await fixture(t);
  const { code } = (await issue()).body;
  const { owner } = (await whose(code)).body;
  assert.equal((await pair(code, owner)).status, 201);
  const late = "LATE-CDEF";
  const { sha256Hex } = await import("../dist/computer-attach.js");
  await server.store.ownedComputers.addCode({ id: "pairing-late", codeSha256: sha256Hex(`owned:${late.replace("-", "")}`), expiresAt: Date.now() - 1, owner: { workspace: ONE, person: "user:ada" }, ...SHOWN });
  const answers = [];
  for (const one of ["WRNG-CDEF", code, late]) for (const ask of [whose, (it) => pair(it, owner)]) answers.push(await ask(one));
  assert.deepEqual(new Set(answers.map(({ status, body }) => `${status} ${body.error.message}`)).size, 1, JSON.stringify(answers.map(({ body }) => body)));
  assert.equal(answers[0].status, 404);
  // Eight tries so far: two more, then none of either.
  await whose(code);
  await whose(code);
  for (const answer of [await whose(code), await pair(code, owner)]) {
    assert.equal(answer.status, 429);
    assert.ok(Number(answer.headers.get("retry-after")) > 0);
  }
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
  assert.equal((await whose(code)).status, 404, "a code not used yet goes too");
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

/** Every way a request in a workspace makes a run go on, on an API-only server. */
const DRIVES = {
  "a message": ["POST", "/messages", { content: "Go on." }],
  "a raise of its cap": ["PATCH", "", { max_cost_usd: 2 }],
  "a start of its held turn": ["POST", "/start", {}],
};
/** What drives its computer: served outside a workspace alone, where no request names the computer's owner. */
const SCREEN = {
  "a take-over": ["POST", "/computer/take-over", {}],
  "a hand-back": ["POST", "/computer/hand-back", {}],
  "a viewer link": ["POST", "/computer/viewer", {}],
};

test("only its owner sends a run on a person's computer on, answers it, drives its screen or attaches to it; anybody else still stops it", async (t) => {
  // Codex needs a model road to be saved and started; nothing listens on this one.
  withEnv(t, { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9" });
  const { server, api, token, plain: unscoped, paired, dial } = await fixture(t);
  const pc = await paired();
  dial(pc.token);
  assert.ok(await until(() => server.attachHub.online(pc.computer)));
  for (const made of [definition("hers", pc.computer), agent("plain")]) {
    const saved = await api("POST", "/agents", { ...made, definition: { ...made.definition, harness: "codex" } }, ADA);
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
  }
  const start = async (id) => {
    const run = await api("POST", `/agents/${id}/runs`, { input: { content: "Go." }, max_cost_usd: 1 }, ADA);
    assert.equal(run.status, 202, JSON.stringify(run.body));
    return run.body.run_id;
  };
  const attach = async (run, scope) => {
    const socket = new WebSocket(`${server.url.replace(/^http/, "ws")}/v2/runs/${run}/attach/codex`, { headers: { authorization: `Bearer ${token}`, ...scope } });
    socket.on("error", () => undefined);
    // A terminal that is let through waits for the run's session, which no runner here ever opens.
    const answer = await Promise.race([once(socket, "unexpected-response"), sleep(1_500, "waits")]);
    socket.terminate();
    if (answer === "waits") return answer;
    answer[1].destroy();
    return answer[1].statusCode;
  };
  const strangers = { "another person": as("user:bo"), "a key": as("key:k1"), "a trigger": as("trigger:t1"), "the backend alone": as(undefined) };
  const words = /belongs to a person, and only that person/;
  const run = await start("hers");
  const plain = await start("plain");
  const drive = (id, [method, path, body], scope) => api(method, `/runs/${id}${path}`, body, scope);
  // A token that names no workspace, as an operator's.
  const operator = (id, [method, path, body], scope) => client(server.baseUrl, unscoped)(method, `/runs/${id}${path}`, body, scope);
  const refusedEverywhere = async () => {
    for (const [who, scope] of Object.entries(strangers)) {
      for (const [what, call] of Object.entries(DRIVES)) {
        const answer = await drive(run, call, scope);
        assert.deepEqual([answer.status, answer.body.error?.code], [403, "forbidden"], `${what} by ${who}: ${JSON.stringify(answer.body)}`);
        assert.match(answer.body.error.message, words);
        assert.doesNotMatch(JSON.stringify(answer.body), /Ada/);
      }
      assert.equal(await attach(run, scope), 403, `a terminal by ${who}`);
    }
    // A single call to a run's computer is served on no API-only server, whoever asks.
    for (const [ask, scope] of [[drive, ADA], [operator, {}]]) assert.ok([403, 404].includes((await ask(run, ["POST", "/computer/call", { method: "screen.shot", params: {} }], scope)).status));
    for (const [what, call] of Object.entries(SCREEN)) {
      for (const scope of [{}, { "agentrun-caller": "user:ada" }]) {
        const answer = await operator(run, call, scope);
        assert.equal(answer.status, 403, `${what}: ${JSON.stringify(answer.body)}`);
        assert.match(answer.body.error.message, words, what);
      }
      assert.equal((await drive(run, call, ADA)).status, 403, `${what} in a workspace`);
      assert.doesNotMatch(JSON.stringify((await operator(plain, call, {})).body), words, `${what} on a plain run`);
    }
  };
  await refusedEverywhere();
  for (const [what, call] of Object.entries(DRIVES)) {
    assert.equal((await drive(run, call, as("user:ada", TWO))).status, 404, `${what} from another workspace`);
    // The owner's own, and anybody's on a run with no such computer, get the route's own answer.
    assert.doesNotMatch(JSON.stringify((await drive(run, call, ADA)).body), words, `${what} by the owner`);
    assert.doesNotMatch(JSON.stringify((await drive(plain, call, strangers["another person"])).body), words, `${what} on a plain run`);
  }
  for (const call of ["a message", "a raise of its cap"]) assert.ok((await drive(run, DRIVES[call], ADA)).status < 300, `${call} by the owner lands`);
  assert.equal(await attach(run, ADA), "waits", "the owner's terminal is let through");
  assert.equal(await attach(plain, strangers["another person"]), "waits", "as anybody's is on a plain run");
  // A computer that is removed leaves the run its owner's.
  assert.equal((await api("DELETE", `/owned-computers/${pc.computer}`, undefined, ADA)).status, 204);
  await refusedEverywhere();
  const bo = strangers["another person"];
  assert.doesNotMatch(JSON.stringify((await api("POST", `/runs/${run}/computer/release`, {}, bo)).body), words, "a release only ends");
  assert.ok((await api("POST", `/runs/${run}/cancel`, {}, bo)).status < 300, "whoever may stop the run still does");
  // Written as ended: no runner here ends the run, and only an ended one is graded.
  const db = await raw(join(server.data, "store.sqlite"), { timeout: 15_000 });
  await db.run("UPDATE runs SET state = 'stopped' WHERE id = ?", run);
  await db.close();
  const grade = (scope, more) => api("PUT", `/runs/${run}/grade`, { correct: false, ...more }, scope);
  assert.match((await grade(bo, { label: "Do it again." })).body.error?.message ?? "", words, "a grade's words are a turn");
  assert.equal((await grade(bo)).status, 200, "a grade alone asks for nothing");
});

test("a run started from another run has a person's computer only where the owner is named on its own start", async (t) => {
  const { server, api, paired, dial } = await fixture(t);
  const pc = await paired();
  const driver = dial(pc.token);
  assert.ok(await until(() => server.attachHub.online(pc.computer)));
  assert.equal((await api("POST", "/agents", definition("hers", pc.computer), ADA)).status, 201);
  assert.equal((await api("POST", "/agents", agent("plain"), ADA)).status, 201);
  // A plain agent's run may be anybody's; what it starts is judged by the person its own start names, never by its parent's.
  for (const [who, scope, status] of [["the owner's", ADA, 202], ["a trigger's", as("trigger:t1"), 409], ["another person's", as("user:bo"), 409], ["nobody's", as(undefined), 409]]) {
    const parent = await api("POST", "/agents/plain/runs", { input: { content: "Go." } }, scope);
    assert.equal(parent.status, 202, who);
    const caller = (await server.store.runs.launch(parent.body.run_id)).body.caller;
    const child = await api("POST", "/agents/hers/runs", { input: { content: "Go." }, labels: { parent: parent.body.run_id } }, scope);
    assert.equal(child.status, status, `${who}: ${JSON.stringify(child.body)}`);
    if (status === 202) assert.equal((await server.store.runs.launch(child.body.run_id)).body.caller, caller);
  }
  assert.ok(driver.open);
});

test("switched off, no code is made or taken, a paired computer waits outside, no run has it, and nothing else changes", async (t) => {
  const on = await fixture(t);
  const { computer, token } = await on.paired();
  assert.equal((await on.api("POST", "/agents", definition("hers", computer), ADA)).status, 201);
  const { code } = (await on.issue()).body;
  await on.server.stop();
  const off = await fixture(t, { on: false, data: on.server.data });
  for (const answer of [await off.issue(), await off.whose(code), await off.pair(code, "x"), await off.list(), await off.api("DELETE", "/owned-computers", undefined, ADA)]) assert.equal(answer.status, 404);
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
