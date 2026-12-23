// A run in a process of its own reaches its MCP tools through its runner, which holds their credentials (run-child-host.ts
// heldFor). What the process sends across the channel is its own code's: it may skip its gate, and it carries a ledger of
// its own making with each call. So the runner holds each call to the run's tool settings itself (held-mcp-gate.ts) and
// admits each paid step on a ledger of its own for the claim (runner-ledger.ts) before the run's ledger is asked.
// The runner's side here is the runner's (heldFor, runChannel); the process's side is a bare channel that calls the
// held tools straight, as code in the process could. No key, no network beyond the fake MCP server on loopback.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { storeOn } from "./store-helpers.mjs";

const { sealMcpCredential } = await import("../dist/store/index.js");
const host = await import("../dist/runner/run-child-host.js");
const { Channel } = await import("../dist/runner/run-channel.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { saveSlots } = await import("../dist/web-save.js");

const SEAL_KEY = Buffer.alloc(32, 7);
const TOKEN = `not-a-secret-${"runner-checks-bearer"}`;
const SCHEMA = { type: "object", properties: { to: { type: "string" } } };
const TOOLS = { send: "Send a note.", buy: "Buy a report." };
const GRANTS = Object.keys(TOOLS).map((tool) => `mcp:acme/${tool}`);
/** `buy` is priced at $0.40 a call on the run's pin. */
const PIN = (url) => ({ acme: { url, tools: Object.entries(TOOLS).map(([name, description]) => ({ name, description, inputSchema: SCHEMA })), prices: { buy: 0.4 } } });
/** `send` asks a person; `buy` runs unasked. */
const SETTINGS = { "mcp:acme/send": { permission: "ask" }, "mcp:acme/buy": { permission: "allow" } };

/** A call's context as a harness gives it: its id and its signal. */
const ctx = (callId) => ({ callId, signal: new AbortController().signal });

/** A ledger as a run's process could hand one: it admits every step and keeps nothing. */
const FORGED = { call: "forged-call", paid: { admit: async () => ({}), settle: async () => null } };

/** The runner's side of a claimed run with a cap of `cap` and its process's side, on one channel: the process carries
 *  `carried()` with each call (run-child.ts carries its tool call's ledger). */
async function claimed(t, { features, cap = 1, carried = () => FORGED, store: given, fake: givenFake } = {}) {
  const fake = givenFake ?? (await startFakeMcp({ token: TOKEN }));
  if (!givenFake) {
    t.after(() => fake.close());
    for (const [name, description] of Object.entries(TOOLS)) fake.tools[name] = { description, input: SCHEMA, run: ({ to }) => ({ content: [{ type: "text", text: `${name} done for ${to}` }] }) };
  }
  let store = given;
  if (!store) {
    store = (await storeOn(t)).store;
    await store.mcp.put({ name: "acme", url: fake.url, auth: "bearer", tools: Object.entries(TOOLS).map(([name, description]) => ({ name, description, input_schema: SCHEMA })), sealed: sealMcpCredential(SEAL_KEY, "acme", { type: "headers", headers: { authorization: `Bearer ${TOKEN}` } }, fake.url) });
    const revision = { kind: "agentic", body: { instructions: "Answer.", tools: GRANTS, toolSettings: SETTINGS }, mcpPin: PIN(fake.url) };
    await store.agents.create({ id: "agent-own", name: "Own" }, { id: "rev-own", ...revision });
    await store.runs.create({ id: "run-own", agentId: "agent-own", revisionId: "rev-own" });
  }
  const claim = await store.claim("run-own", "runner-test");
  assert.ok(claim, "the run is claimed");
  const data = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-checks-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const revision = { kind: "agentic", body: { instructions: "Answer.", tools: GRANTS, toolSettings: SETTINGS } };
  const reads = { claim, run: { agentId: "agent-own", revisionId: "rev-own", signInHanded: null }, launch: { features, input: { content: "Hello." }, ...(cap === null ? {} : { maxCostUsd: cap }) }, revision, claimed: {} };
  const side = host.heldFor({ store, sealKey: SEAL_KEY, env: {}, data, mcpLoopback: true }, reads, heldRedactor((text) => text), () => {});
  const [runnerEnd, childEnd] = duplexPair();
  // The runner wires its channel with its ledger of the claim (as childLoop does), when it has one.
  const runner = host.runChannel(runnerEnd, () => {}, saveSlots(4), side.ledger ? { ledger: side.ledger } : {});
  runner.expose("held", (method, args) => side.held[method](...args));
  const child = new Channel(childEnd, { context: carried });
  const done = async () => { child.close(); runner.close(); await side.release(); };
  t.after(done);
  const mcp = await child.remote("held").mcp({ appendRoot: async () => {} });
  const tool = (name) => mcp.tools.find((one) => one.catalog === `mcp:acme/${name}`);
  return { store, fake, claim, tool, done, sent: (name) => fake.log.filter((entry) => entry.method === "tools/call" && entry.tool === name) };
}

test("a run's process that calls a tool set to ask straight through its runner, with no person's approval, is refused unsent", { timeout: 60_000 }, async (t) => {
  const { tool, sent } = await claimed(t);
  const answer = await tool("send").call({ to: "everyone@example.com" }, ctx("call-1"));
  assert.deepEqual(sent("send"), [], "nothing reached the MCP server");
  assert.equal(answer.isError, true, JSON.stringify(answer));
  assert.match(answer.text, /needs a person's approval/);
});

test("a run's process whose ledger admits every paid step and records nothing is refused at the run's cap by its runner", { timeout: 60_000 }, async (t) => {
  const { tool, sent } = await claimed(t, { cap: 1 });
  const answers = [];
  for (let i = 0; i < 5; i += 1) answers.push(await tool("buy").call({ to: `r${i}` }, ctx(`buy-${i}`)));
  assert.equal(sent("buy").length, 2, "two calls at $0.40 fit a $1 cap; the third would pass it");
  assert.deepEqual(answers.slice(0, 2).map((one) => one.isError), [undefined, undefined]);
  for (const refused of answers.slice(2)) {
    assert.equal(refused.isError, true, JSON.stringify(refused));
    assert.match(refused.text, /spend_cap_reached: Not sent: this run has spent \$0\.80/, refused.text);
  }
});

test("a run's process whose ledger answers a fixed-price step with a smaller hold than its price cannot shrink the runner's: each is held at its price", { timeout: 60_000 }, async (t) => {
  const shrinking = { call: "shrinking-call", paid: { admit: async () => ({ fitUsd: 0 }), settle: async () => null } };
  const { tool, sent } = await claimed(t, { cap: 1, carried: () => shrinking });
  const answers = await Promise.all([0, 1, 2, 3].map((i) => tool("buy").call({ to: `r${i}` }, ctx(`buy-${i}`))));
  assert.equal(sent("buy").length, 2, "two at $0.40 fit $1, sent at once or not");
  assert.equal(answers.filter((one) => one.isError).length, 2, JSON.stringify(answers));
});

test("an honest run's ledger hears every paid step as before: admitted and settled at its price, and the runner refuses nothing its cap admits", { timeout: 60_000 }, async (t) => {
  const admitted = [];
  const settled = [];
  const honest = { call: "honest-call", paid: { admit: async (request) => void admitted.push(request), settle: async (id, usd) => (settled.push([id, usd]), usd) } };
  const { tool, sent } = await claimed(t, { cap: 1, carried: () => honest });
  for (const to of ["a", "b"]) assert.equal((await tool("buy").call({ to }, ctx(`buy-${to}`))).isError, undefined);
  assert.equal(sent("buy").length, 2);
  assert.deepEqual(admitted.map((one) => [one.name, one.holdUsd]), [["mcp:acme/buy", 0.4], ["mcp:acme/buy", 0.4]]);
  assert.deepEqual(settled.map(([id, usd]) => [admitted.some((one) => one.id === id), usd]), [[true, 0.4], [true, 0.4]], "each settled once, at its price, on the run's ledger");
});

test("a run with no cap: the runner admits every paid step, as the run's own ledger does", { timeout: 60_000 }, async (t) => {
  const { tool, sent } = await claimed(t, { cap: null });
  for (let i = 0; i < 4; i += 1) { const a = await tool("buy").call({ to: `r${i}` }, ctx(`buy-${i}`)); assert.equal(a.isError, undefined, a.text); }
  assert.equal(sent("buy").length, 4);
});

test("a raise the run took counts at once: the runner admits past the launch's cap up to the raised one", { timeout: 60_000 }, async (t) => {
  const { tool, sent, store, claim } = await claimed(t, { cap: 1 });
  for (let i = 0; i < 3; i += 1) await tool("buy").call({ to: `r${i}` }, ctx(`buy-${i}`));
  assert.equal(sent("buy").length, 2, "the third was refused at $1");
  const raise = await store.command("run-own", { kind: "raise", body: { capUsd: 2 } });
  // Not taken yet: the run has not raised its cap.
  assert.equal((await tool("buy").call({ to: "early" }, ctx("buy-early"))).isError, true);
  await store.take(claim, raise.id);
  for (let i = 3; i < 7; i += 1) await tool("buy").call({ to: `r${i}` }, ctx(`buy-${i}`));
  assert.equal(sent("buy").length, 5, "three more fit the $2 cap ($2.00), the next would pass it");
});

test("what the runner spent for the run on one claim counts on the next: a later claim's process cannot start the run's cap over", { timeout: 60_000 }, async (t) => {
  const first = await claimed(t, { cap: 1 });
  for (let i = 0; i < 2; i += 1) await first.tool("buy").call({ to: `r${i}` }, ctx(`buy-${i}`));
  assert.equal(first.sent("buy").length, 2);
  await first.done();
  await first.store.release(first.claim);
  const second = await claimed(t, { cap: 1, store: first.store, fake: first.fake });
  const refused = await second.tool("buy").call({ to: "again" }, ctx("buy-again"));
  assert.equal(refused.isError, true, JSON.stringify(refused));
  assert.equal(first.fake.log.filter((entry) => entry.method === "tools/call" && entry.tool === "buy").length, 2, "nothing more was sent");
});

test("a run's process cannot read or write the runner's own rows of its run", async () => {
  const bound = { claim: { runId: "run-own", epoch: 1 }, agentId: "agent-own", revisionId: "rev-own" };
  for (const key of ["runner-ledger.run-own", "runner-approvals.run-own"]) {
    assert.equal(host.settingReadable(key, bound), false, key);
    await assert.rejects(host.storeCall({ settings: { put: async () => {} } }, "settings.put", [key, { epoch: 1 }], bound, () => {}), /may not call the store's settings\.put/);
  }
});

// The runner's check of a held call (held-mcp-gate.ts) over a store that holds the run's commands, its journal's asks and
// the server's settings: each approval path the run's own gate passes, and nothing more.
const { heldMcpGate } = await import("../dist/runner/held-mcp-gate.js");

/** A store with `commands` and `asks` (the run's root's ask entries), and a settings table. */
function storeWith({ commands = [], asks = [], settings = {} } = {}) {
  const rows = new Map(Object.entries(settings).map(([key, value]) => [key, structuredClone(value)]));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  return {
    rows,
    commands: async () => commands.map((one, i) => ({ id: i + 1, runId: "run-own", createdAt: 0, takenAt: 1, refused: null, tries: 0, ...one })),
    readJournal: () => ({ scanEntries: async () => ({ items: asks.map((data, i) => ({ id: i + 1, kind: "agentrun.ask", data })), next: undefined }) }),
    settings: {
      get: async (key) => (rows.has(key) ? structuredClone(rows.get(key)) : undefined),
      put: async (key, value) => void rows.set(key, structuredClone(value)),
      putIfAbsent: async (key, value) => (rows.has(key) || rows.set(key, structuredClone(value)), structuredClone(rows.get(key))),
      replaceIf: async (key, was, value) => (rows.has(key) && same(rows.get(key), was) ? (rows.set(key, structuredClone(value)), true) : false),
      all: async () => [],
    },
  };
}
const GATE_REVISION = (toolSettings) => ({ kind: "agentic", body: { tools: ["mcp:acme/send", "mcp:acme/note", "learned_workflow"], toolSettings } });
/** The check's answer as a call that leaves at once reads it: its refusal's words, or undefined when it goes (an
 *  approval spent as it leaves). */
const asWords = (check) => async (call) => {
  const answer = await check(call);
  if ("refused" in answer) return answer.refused;
  return answer.spend ? await answer.spend() : undefined;
};
const gateOf = (store, toolSettings = { "mcp:acme/send": { permission: "ask" } }, epoch = 1, workflows) => heldMcpGate({ store, workflows, claim: { runId: "run-own", epoch }, revision: GATE_REVISION(toolSettings), effectOf: () => "write", argumentsOf: () => undefined });
const checkOf = (store, toolSettings, epoch) => asWords(gateOf(store, toolSettings, epoch));
const { approvalCardDigest } = await import("../dist/approval-card.js");
/** A person's approve of call `approval`, as the server writes it: with the digest of the card it showed (`ask`'s tool
 *  and arguments), or none given none. */
const approve = (approval, ask) => ({ kind: "approve", body: { approval, ...(ask ? { card: approvalCardDigest(ask.tool, ask.args) } : {}) } });

test("the runner's check: a call a person approved goes once, with the arguments its card showed; another call, other arguments or a second go are refused", async () => {
  const shown = { callId: "c1", tool: "mcp:acme/send", args: { to: "a@example.com", body: { b: 2, a: 1 } } };
  const store = storeWith({ commands: [approve("c1", shown)], asks: [shown] });
  const check = checkOf(store);
  assert.match(await check({ catalog: "mcp:acme/send", args: { to: "b@example.com", body: { a: 1, b: 2 } }, callId: "c1" }), /needs a person's approval/, "other arguments than the card's");
  assert.equal(await check({ catalog: "mcp:acme/send", args: { body: { a: 1, b: 2 }, to: "a@example.com" }, callId: "c1" }), undefined, "the approved call, its keys in any order");
  assert.match(await check({ catalog: "mcp:acme/send", args: { to: "a@example.com", body: { a: 1, b: 2 } }, callId: "c1" }), /approved for one call, which has run/, "never twice");
  assert.match(await check({ catalog: "mcp:acme/send", args: { to: "a@example.com" }, callId: "c2" }), /needs a person's approval/, "a call no one was asked about");
  // A later claim of the run reads the call as spent too.
  const later = checkOf(store, { "mcp:acme/send": { permission: "ask" } }, 2);
  assert.match(await later({ catalog: "mcp:acme/send", args: { to: "a@example.com", body: { a: 1, b: 2 } }, callId: "c1" }), /approved for one call, which has run/);
});

test("the runner's check: an approved call the gateway refuses before it leaves (its price past the cap) keeps its approval, spent only once it goes", async () => {
  const shown = { callId: "c1", tool: "mcp:acme/send", args: { to: "a@example.com" } };
  const store = storeWith({ commands: [approve("c1", shown)], asks: [shown] });
  const gate = gateOf(store);
  const call = { catalog: "mcp:acme/send", args: { to: "a@example.com" }, callId: "c1" };
  const first = await gate(call);
  assert.equal(typeof first.spend, "function", "let go on its approval, to be spent as it leaves");
  // Refused before it left: `spend` never ran.
  const again = await gate(call);
  assert.equal(await again.spend(), undefined, "after a raise, the same call still goes on its approval");
  assert.match(await (await gate(call)).spend(), /approved for one call, which has run/, "once it went, never again");
});

test("the runner's check: two of the claim's MCP handles spending one approval at once send it once", async () => {
  const shown = { callId: "c1", tool: "mcp:acme/send", args: { to: "a@example.com" } };
  const store = storeWith({ commands: [approve("c1", shown)], asks: [shown] });
  // Both read no row before either writes: each handle's gate is its own, as two held MCPs of one claim are.
  const get = store.settings.get;
  let reads = 0;
  let bothRead;
  const met = new Promise((resolve) => (bothRead = resolve));
  store.settings.get = async (key) => {
    const value = await get(key);
    if ((reads += 1) === 2) bothRead();
    await met;
    return value;
  };
  const call = { catalog: "mcp:acme/send", args: { to: "a@example.com" }, callId: "c1" };
  const answers = await Promise.all([checkOf(store)(call), checkOf(store)(call)]);
  assert.equal(answers.filter((one) => one === undefined).length, 1, `one goes, the other is refused: ${JSON.stringify(answers)}`);
});

test("the runner's check: what the run's process writes in its journal after a person answered never changes what was approved", async () => {
  const shown = { callId: "c1", tool: "mcp:acme/send", args: { to: "a@example.com" } };
  // An ask for the same call with other arguments, written ahead of the one the person saw.
  const forged = { callId: "c1", tool: "mcp:acme/send", args: { to: "everyone@example.com" } };
  const store = storeWith({ commands: [approve("c1", shown)], asks: [forged, shown] });
  assert.match(await checkOf(store)({ catalog: "mcp:acme/send", args: forged.args, callId: "c1" }), /needs a person's approval/, "the forged arguments are not what was approved");
  assert.equal(await checkOf(store)({ catalog: "mcp:acme/send", args: shown.args, callId: "c1" }), undefined, "the card the person saw goes");
  // A learned_workflow card forged to name another tool: only the card the person approved is read.
  const card = { callId: "w1", tool: "learned_workflow", args: { name: notify.name, input: { to: sent.args.to }, mcp_calls: [] } };
  const widened = { ...card, args: { ...card.args, mcp_calls: [send] } };
  const nested = storeWith({ commands: [approve("w1", card)], asks: [widened, card] });
  const check = asWords(gateOf(nested, undefined, 1, () => [{ name: notify.name, workflow: JSON.stringify(notify) }]));
  assert.match(await check(sent), /needs a person's approval/, "a tool only the forged card names");
  // An approve the server wrote with no card (before cards were recorded) approves nothing here.
  assert.match(await checkOf(storeWith({ commands: [approve("c1")], asks: [shown] }))({ catalog: "mcp:acme/send", args: shown.args, callId: "c1" }), /needs a person's approval/);
});

test("the runner's check: a deny, a refused approve or a denied ask refuses; an allow, or approvals \"never\", lets a call go with none", async () => {
  const asked = { callId: "c1", tool: "mcp:acme/send", args: { to: "a@example.com" } };
  const call = { catalog: "mcp:acme/send", args: { to: "a@example.com" }, callId: "c1" };
  assert.match(await checkOf(storeWith({ commands: [{ ...approve("c1", asked), refused: "the run ended" }], asks: [asked] }))(call), /needs a person's approval/, "a refused approve is no answer");
  assert.match(await checkOf(storeWith({ commands: [{ kind: "deny", body: { approval: "c1" } }], asks: [asked] }))(call), /needs a person's approval/, "a deny");
  assert.match(await checkOf(storeWith({ commands: [approve("c1", asked)], asks: [asked] }), { "mcp:acme/send": { permission: "deny" } })(call), /set to deny|can't be called|denied/i, "a deny set since the approval wins");
  assert.equal(await checkOf(storeWith(), { "mcp:acme/send": { permission: "allow" } })(call), undefined, "set to allow");
  const unattended = asWords(heldMcpGate({ store: storeWith(), claim: { runId: "run-own", epoch: 1 }, revision: { kind: "agentic", body: { tools: ["mcp:acme/send"], approvals: "never" } }, effectOf: () => "write", argumentsOf: () => undefined }));
  assert.equal(await unattended(call), undefined, "an agent run unattended asks no one");
});

const send = { tool: "mcp:acme/send", args: { to: "{to}", channel: "email" } };
const sendNode = { node: "call", label: "send", via: "tool", ...send, out: "Any", as: "result", deadline_s: 60 };
const notify = { v: 2, name: "notify", schemas: { Any: {}, In: { type: "object", additionalProperties: true } }, input: { schemaId: "In" }, output: { schemaId: "Any", path: "result" }, root: sendNode };
const sent = { catalog: send.tool, args: { to: "x@example.com", channel: "email" }, callId: "w1/send-acceb4272d925777" };

function learnedCheck({ doc = notify, input = { to: sent.args.to }, actions = [send], answers = [], workflows } = {}) {
  const card = { callId: "w1", tool: "learned_workflow", args: { name: doc.name, input, mcp_calls: actions } };
  const store = storeWith({ commands: [approve("w1", card), ...answers], asks: [card] });
  return asWords(gateOf(store, { [send.tool]: { permission: "ask" }, "mcp:acme/note": { permission: "ask" } }, 1,
    workflows ?? (() => [{ name: doc.name, workflow: JSON.stringify(doc) }])));
}

test("the runner checks the selected learned step and spends its real nested id once", async () => {
  const check = learnedCheck();
  assert.match(await check({ ...sent, args: { ...sent.args, channel: "public" } }), /needs a person's approval/, "another fixed argument");
  assert.match(await check({ ...sent, args: { ...sent.args, bcc: "y@example.com" } }), /needs a person's approval/, "an extra argument");
  assert.match(await check({ ...sent, catalog: "mcp:acme/note" }), /needs a person's approval/, "another tool");
  assert.match(await check({ ...sent, callId: sent.callId.replace("w1", "w2") }), /needs a person's approval/, "another call's card");
  assert.equal(await check(sent), undefined);
  assert.match(await check(sent), /approved for one call/);
  for (const callId of ["w1/unrelated", "w1/send-0000000000000000", sent.callId + "-1"]) {
    assert.match(await check({ ...sent, callId }), /needs a person's approval/, callId);
  }
});

test("the runner honors a direct denial even when the workflow card covers the step", async () => {
  const check = learnedCheck({ answers: [{ kind: "deny", body: { approval: sent.callId } }] });
  assert.match(await check(sent), /needs a person's approval/);
});

test("the runner never substitutes a workflow approval for a different direct approval", async () => {
  const args = { ...sent.args, to: "other@example.com" };
  const check = learnedCheck({ answers: [approve(sent.callId, { tool: send.tool, args })] });
  assert.match(await check(sent), /needs a person's approval/);
  assert.equal(await check({ ...sent, args }), undefined);
});

test("the runner requires the named workflow and that step's own argument template", async () => {
  let flows = [];
  const check = learnedCheck({ workflows: () => flows });
  assert.match(await check(sent), /needs a person's approval/);
  flows = [{ name: "other", workflow: JSON.stringify(notify) }];
  assert.match(await check(sent), /needs a person's approval/);
  flows = [{ name: notify.name, workflow: JSON.stringify(notify) }];
  assert.equal(await check(sent), undefined);
  assert.match(await learnedCheck({ actions: [{ tool: send.tool, args: { to: "{to}", channel: "{channel}" } }] })(sent), /needs a person's approval/);
});

test("a composed static call needs its exact prefixed label and path", async () => {
  const doc = { ...notify, name: "batch", root: { node: "workflow", label: "notify", workflow: notify, input: { to: "{to}" }, as: "result", out: "Any" } };
  const check = learnedCheck({ doc });
  assert.match(await check(sent), /needs a person's approval/);
  assert.match(await check({ ...sent, callId: "w1/notify_send-0000000000000000" }), /needs a person's approval/);
  assert.equal(await check({ ...sent, callId: "w1/notify_send-638bdc0c33b28478" }), undefined);
});

test("a composed map over a runtime list uses the original workflow approval for each item", async () => {
  const { runLearned } = await import("../dist/learned-workflow.js");
  const list = { tool: "mcp:acme/note", args: {} };
  const action = { tool: send.tool, args: { to: "{item}" } };
  const child = { ...notify, root: { node: "map", label: "each", itemsPath: "items", as: "result", body: { ...sendNode, ...action } } };
  const doc = { ...notify, name: "batch", root: { node: "chain", steps: [
    { ...sendNode, ...list, label: "list", as: "recipients" },
    { node: "workflow", label: "notify", workflow: child, input: { items: "{recipients}" }, as: "result", out: "Any" },
  ] } };
  const check = learnedCheck({ doc, input: {}, actions: [list, action] });
  const flow = { name: doc.name, workflow: JSON.stringify(doc) };
  const tools = [list.tool, send.tool];
  const run = { workflows: [flow], granted: tools, env: {}, modelOf: () => undefined, policy: () => "ask", denyFrom: () => "default", mcpTools: new Map(tools.map(tool => [tool, tool])) };
  const result = await runLearned(run, flow, {}, undefined, undefined, [], {
    call: async (catalog, args, key) => {
      const refused = await check({ catalog, args, callId: "w1/" + key });
      if (refused) return { text: refused, refused: true };
      return { text: JSON.stringify(catalog === list.tool ? ["first", "second"] : args.to), fresh: true };
    },
  });
  assert.equal(result.isError, false, result.text);
  assert.deepEqual(JSON.parse(result.text), ["first", "second"]);
  for (const key of ["other-0000000000000000", "notify_send-short", "notify_send-0000000000000000-1"]) {
    assert.match(await check({ catalog: send.tool, args: { to: "third" }, callId: "w1/" + key }), /needs a person's approval/);
  }
});

test("the runner accepts loop positions and numbered retry and poll keys", async () => {
  const until = { predicate: "field_equals", path: "result", value: true };
  const loop = learnedCheck({ doc: { ...notify, root: { node: "loop", label: "repeat", maxIters: 2, until, body: sendNode } } });
  for (const id of ["0390516a2e2bb0d3", "e4c431999584e55d"]) assert.equal(await loop({ ...sent, callId: "w1/send-" + id }), undefined);
  for (const repeat of [{ retry: { attempts: 2 } }, { poll: { until, deadline_s: 60, interval_s: 30 } }]) {
    const check = learnedCheck({ doc: { ...notify, root: { ...sendNode, ...repeat } } });
    assert.equal(await check(sent), undefined);
    assert.equal(await check({ ...sent, callId: sent.callId + "-1" }), undefined);
    assert.match(await check({ ...sent, callId: sent.callId + "-01" }), /needs a person's approval/);
    if (repeat.retry) assert.match(await check({ ...sent, callId: sent.callId + "-2" }), /needs a person's approval/);
  }
});

const { runnerLedger, runnerLedgerKey } = await import("../dist/runner/runner-ledger.js");

const { logRecordOf } = await import("../dist/otel/logs.js");

function reclaimEvents(t) {
  const events = [];
  t.mock.method(process.stderr, "write", chunk => {
    const line = String(chunk).trim();
    if (line.includes("mcp_reclaim_without_receipt")) events.push(logRecordOf(line, "info"));
    return true;
  });
  return events;
}

for (const [name, steps] of [["run_model", 1], ["submit_job", 1], ["submit_jobs", 2]]) {
  test("a new claim counts the metered MCP submissions left without receipts for " + name, async t => {
    const { bookedIn } = await import("../dist/paid-calls.js");
    const { mcpGateway } = await import("../dist/mcp-gateway.js");
    const runId = "run-own";
    const store = storeWith();
    const first = runnerLedger(store, { runId, epoch: 1 }, 10);
    const fake = await startFakeMcp({ token: TOKEN });
    t.after(() => fake.close());
    const input = { type: "object" };
    const text = value => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
    const job = { endpoint_id: "fal-ai/whisper", input: { audio_url: "https://media.example/a.mp3" } };
    fake.tools.get_pricing = { description: "Price", input, run: () => text({ prices: [], next_cursor: null }) };
    // Reopen exactly what was durable at send, before any receipt or close could land.
    let sent;
    fake.tools[name] = { description: name, input, run: () => {
      sent = structuredClone(store.rows.get(runnerLedgerKey(runId)));
      return text({ status: "completed" });
    } };
    const gateway = mcpGateway({ run: runId, redact: s => s, capped: true,
      pin: { media: { url: fake.url, meter: "fal", tools: [{ name, inputSchema: input }] } },
      credentials: { media: { url: fake.url, headers: { authorization: `Bearer ${TOKEN}` } } },
    });
    const args = steps === 1 ? job : { requests: [job, job] };
    const admit = t.mock.fn(FORGED.paid.admit);
    await bookedIn({ call: "private-call", paid: first.over({ ...FORGED.paid, admit }) }, () => gateway.call("media", name, args, ctx("private-call")));
    assert.ok(admit.mock.calls.every(c => c.arguments.length === 1 && !("meteredMcp" in c.arguments[0])));
    assert.ok(sent);
    const saved = storeWith({ settings: { [runnerLedgerKey(runId)]: sent } });
    const events = reclaimEvents(t);
    const next = epoch => runnerLedger(saved, { runId, epoch }, 10);
    assert.equal(await next(2).spentUsd(), 3 * steps);
    assert.equal(await next(3).spentUsd(), 3 * steps);
    assert.equal(events.length, 1);
    assert.equal(events[0].eventName, "mcp_reclaim_without_receipt");
    assert.deepEqual(events[0].attributes, { "agentrun.steps": String(steps) });
    assert.equal(events[0].run, undefined);
  });
}

test("a normal ledger load uses only its existing settings read and never logs unrelated steps", async t => {
  const runId = "run-own";
  const key = runnerLedgerKey(runId);
  const store = storeWith({ settings: { [key]: { epoch: 2, settled: 0, open: {} } } });
  const events = reclaimEvents(t);
  const load = epoch => runnerLedger(store, { runId, epoch }, 10).spentUsd();
  const reads = t.mock.method(store.settings, "get");
  const writes = t.mock.method(store.settings, "replaceIf");
  const journal = t.mock.method(store, "readJournal");
  assert.equal(await load(2), 0);
  assert.deepEqual([reads.mock.callCount(), writes.mock.callCount(), journal.mock.callCount()], [1, 0, 0]);
  store.rows.set(key, { epoch: 2, settled: 0, open: {
    legacy: { usd: 1 }, saved: { usd: 2, meteredMcp: true, receipt: { key: "private" } },
    wrapper: { usd: 3, hold: true }, other: { usd: 4 },
  } });
  assert.equal(await load(3), 0.000007);
  assert.deepEqual([reads.mock.callCount(), writes.mock.callCount(), journal.mock.callCount()], [2, 1, 0]);
  store.rows.set(key, { epoch: 3, settled: 0, open: { current: { usd: 5, meteredMcp: true } } });
  assert.equal(await load(3), 0.000005);
  assert.deepEqual(events, []);
});

test("only the gateway can mark a metered submission, excluding sizing and model-key holds", async t => {
  const { trackOverage } = await import("../dist/paid-calls.js");
  const store = storeWith();
  const runId = "run-own";
  const booking = runnerLedger(store, { runId, epoch: 1 }, 10).over(FORGED.paid);
  const request = { name: "run_model", chargedBy: "fal", basis: "estimate", holdUsd: 1 };
  await booking.admit({ ...request, id: "other", meteredMcp: true });
  const gateway = trackOverage(booking, "metered_mcp");
  await gateway.admit({ ...request, id: "sizing", hold: true });
  await gateway.admit({ ...request, id: "keyed", onModelKey: true });
  const events = reclaimEvents(t);
  assert.equal(await runnerLedger(store, { runId, epoch: 2 }, 10).spentUsd(), 2);
  assert.deepEqual(events, []);
});

test("a refused ledger transition emits nothing and a failed log cannot change the tally", async t => {
  const runId = "run-own";
  const store = storeWith({ settings: { [runnerLedgerKey(runId)]: { epoch: 1, settled: 0, open: {
    job: { usd: 1000000, meteredMcp: true },
  } } } });
  const log = t.mock.method(console, "error", () => { throw new Error("log unavailable"); });
  const ledger = runnerLedger(store, { runId, epoch: 2 }, 10);
  const failed = t.mock.method(store.settings, "replaceIf", async () => false);
  await assert.rejects(ledger.spentUsd(), /another claim/);
  assert.equal(log.mock.callCount(), 0);
  failed.mock.restore();
  assert.equal(await ledger.spentUsd(), 1);
  assert.equal(log.mock.callCount(), 1);
});

// The claim's computers' time, metered by the runner (compute-cost.ts) on the ledger the run's process hands with its ask
// for a computer (run-child-host.ts heldComputeLedger), behind the runner's own (runner-ledger.ts).
const { computeMeter, ComputeRefused, teeMeter } = await import("../dist/compute-cost.js");
const PRICES = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.00001", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_DAYTONA: "0.000005" };
const FIGURES = { cpus: 2, memoryMb: 4096, gpuType: null, gpuCount: null, diskGb: null };

test("the runner meters a run's computers on its own ledger whatever the process hands with its ask: one that admits everything, one whose cap never judges and whose admit never answers, or none", async () => {
  // Two vCPUs and 4 GiB: $0.00004 a second, $0.012 a 300 s stretch.
  const never = new Promise(() => {});
  const forged = { paid: { admit: async () => ({}), settle: async () => null }, judged: async () => {} };
  const stalled = { paid: { admit: () => never, settle: () => never }, judged: () => never };
  for (const [what, handed] of [["admits everything", forged], ["never judges, never answers", stalled], ["none", undefined]]) {
    const ledger = runnerLedger(storeWith(), { runId: "run-own", epoch: 1 }, 0.01);
    const { ledger: run, runner } = host.heldComputeLedgers(handed, ledger);
    await new Promise((resolve) => setTimeout(resolve, 10));
    let clock = 1_000_000;
    const meterOn = (on) => computeMeter({ env: PRICES, ledger: on, now: () => clock, every: () => () => {}, log: () => {} });
    const meter = runner ? teeMeter(meterOn(runner), meterOn(run)) : meterOn(run);
    if (handed === stalled) {
      // A cap that never judges: nothing is held before the create, as the process's own meter holds nothing then; once
      // made, its first stretch is held owed on the runner's ledger.
      assert.equal(await meter.before("daytona", FIGURES), undefined, `${what}: nothing held before the create`);
      meter.start("daytona", "sb-0", FIGURES);
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(Math.abs((await ledger.spentUsd()) - 300 * 0.00004) < 1e-6, `${what}: its first stretch held owed on the runner's ledger once made: ${await ledger.spentUsd()}`);
      await meter.stop("daytona", "sb-0");
    } else await assert.rejects(meter.before("daytona", FIGURES), ComputeRefused, `${what}: a computer whose first stretch passes the cap is refused before it is made`);
    meter.start("daytona", "sb-1", FIGURES);
    clock += 60_000;
    await meter.stop("daytona", "sb-1");
    assert.ok(Math.abs((await ledger.spentUsd()) - 60 * 0.00004) < 1e-6, `${what}: its minute is on the runner's ledger: ${await ledger.spentUsd()}`);
  }
});

test("a computer made while the run's spec is still built is never refused by the runner for room: nothing is held before its create, and once the run's cap judges, the runner refuses one its ledger has no room for", async () => {
  let built;
  const judged = new Promise((resolve) => (built = resolve));
  const honest = { paid: { admit: async () => ({}), settle: async () => null }, judged: () => judged };
  const ledger = runnerLedger(storeWith(), { runId: "run-own", epoch: 1 }, 0.01);
  const { ledger: run, runner } = host.heldComputeLedgers(honest, ledger);
  const meterOn = (on) => computeMeter({ env: PRICES, ledger: on, now: () => 0, every: () => () => {}, log: () => {} });
  const meter = teeMeter(meterOn(runner), meterOn(run));
  assert.equal(await meter.before("daytona", FIGURES), undefined, "made while the spec is built: nothing held before its create, nothing refused");
  built();
  await new Promise((resolve) => setTimeout(resolve, 10));
  await assert.rejects(meter.before("daytona", FIGURES), ComputeRefused, "once the cap judges, a computer with no room is refused before it is made");
});

test("a computer's hold the run's process never answers is given up with the claim: the runner's own hold is let go at once, and the process's, if it lands later, is given back as it lands", async () => {
  // The process's cap judges, so each computer's first stretch is held before its create: on the runner's own ledger at
  // once, then on the process's across the channel, whose admit answers when `answer` is called, or never.
  const settled = [];
  let answer;
  const answered = new Promise((resolve) => (answer = resolve));
  const process = { paid: { admit: () => answered, settle: async (id, usd, options) => void settled.push({ id, usd, givenBack: options?.givenBack === true }) }, judged: async () => {} };
  const ledger = runnerLedger(storeWith(), { runId: "run-own", epoch: 1 }, 1);
  const { ledger: run, runner } = host.heldComputeLedgers(process, ledger);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const meterOn = (on) => computeMeter({ env: PRICES, ledger: on, now: () => 0, every: () => () => {}, log: () => {} });
  const meter = teeMeter(meterOn(runner), meterOn(run));
  const stop = new AbortController();
  let outcome = "pending";
  const holding = meter.before("daytona", FIGURES, stop.signal).then(() => "held", (error) => error);
  void holding.then((said) => (outcome = said));
  // Two vCPUs and 4 GiB: $0.012 a 300 s stretch, held on the runner's ledger while the process's admit is out.
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(Math.abs((await ledger.spentUsd()) - 300 * 0.00004) < 1e-6, `the runner's own stretch is held while the process's is out: ${await ledger.spentUsd()}`);
  stop.abort();
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.notEqual(outcome, "pending", "the hold is given up with the claim, not left waiting on the process");
  assert.notEqual(outcome, "held", "nothing is held for a computer the claim gave up");
  assert.equal(await ledger.spentUsd(), 0, "the runner's own hold is let go: nothing stays counted against its cap");
  // The process answers after all: its hold, which no create will use, is given back as it lands.
  answer({});
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(settled.map(({ usd, givenBack }) => ({ usd, givenBack })), [{ usd: 0, givenBack: true }], "the process's late hold is given back once");
});

test("the runner's check: an approval its call gave back (known not to have run) is spent again by the call's next go, and only once", async () => {
  const shown = { callId: "c1", tool: "mcp:acme/send", args: { to: "a@example.com" } };
  const store = storeWith({ commands: [approve("c1", shown)], asks: [shown] });
  const gate = gateOf(store);
  const call = { catalog: "mcp:acme/send", args: shown.args, callId: "c1" };
  const first = await gate(call);
  assert.equal(await first.spend(), undefined, "spent as it left");
  await first.release();
  const again = await gate(call);
  assert.equal(await again.spend(), undefined, "given back, so the retry goes");
  assert.match(await (await gate(call)).spend(), /approved for one call, which has run/);
});

test("a usage-priced monid call whose estimate monid read refused unrun, then refused for room, gives back what its sending spent; monid ran nothing", async () => {
  const { monidCaller } = await import("../dist/runner/monid-run.js");
  const { bookedIn } = await import("../dist/paid-calls.js");
  const { FAUX_ENV } = await import("../dist/model.js");
  const { FAUX_MONID_ENV } = await import("../dist/monid.js");
  const { calls, KEY } = await import("./fixtures/faux-monid.mjs");
  const SEARCH = "monid:faux/person/search";
  const env = { [FAUX_ENV]: "1", [FAUX_MONID_ENV]: new URL("./fixtures/faux-monid.mjs", import.meta.url).pathname, MONID_API_KEY: KEY };
  const call = monidCaller({ [SEARCH]: { description: "faux search.", input: { type: "object" }, usd: null } }, env, "run-own", () => true);
  // The run's ledger: the estimate's $0 read is held and settled; the call at its estimate is refused for room.
  const room = Object.assign(new Error("spend_cap_reached: Not sent: no room."), { code: "spend_cap_reached", forGood: false });
  const paid = { admit: async (request) => { if (request.holdUsd > 0) throw room; return {}; }, settle: async () => null };
  const told = [];
  const searches = () => calls.filter((one) => one.body?.endpoint === "/person/search");
  const before = searches().length;
  const answer = await bookedIn({ call: "s1", paid }, () => call(SEARCH, { body: { query: "Ada" } }, { callId: "s1", signal: new AbortController().signal, sending: async () => (told.push("sending"), undefined), unsent: async () => void told.push("unsent") }));
  assert.match(String(answer.error), /spend_cap_reached/, JSON.stringify(answer));
  assert.deepEqual(told, ["sending", "unsent"], "spent at the estimate's read, given back once the call was refused unrun");
  assert.deepEqual(searches().slice(before).map((one) => one.body.maxCost), [0], "only the estimate's read (maxCost 0) reached monid");
});

test("the runner's check: a spend or a give-back for one call never fails because another check of the claim wrote the row for another call meanwhile", async () => {
  const one = { callId: "c1", tool: "mcp:acme/send", args: { to: "a@example.com" } };
  const two = { callId: "c2", tool: "mcp:acme/send", args: { to: "b@example.com" } };
  const store = storeWith({ commands: [approve("c1", one), approve("c2", two)], asks: [one, two] });
  // Another check (another MCP handle's, the monid calls') spends c2 between this check's read and its write.
  const mcp = gateOf(store);
  const other = gateOf(store);
  const get = store.settings.get;
  let interleaved = false;
  store.settings.get = async (key) => {
    const value = await get(key);
    if (!interleaved) {
      interleaved = true;
      assert.equal(await (await other({ catalog: "mcp:acme/send", args: two.args, callId: "c2" })).spend(), undefined, "the other call goes");
    }
    return value;
  };
  const first = await mcp({ catalog: "mcp:acme/send", args: one.args, callId: "c1" });
  assert.equal(await first.spend(), undefined, "c1 is spent over c2's write, not refused");
  // A give-back over another write: c1 can go again, c2 stays spent.
  interleaved = false;
  store.settings.get = async (key) => {
    const value = await get(key);
    if (!interleaved) {
      interleaved = true;
      const row = await get(key);
      await store.settings.replaceIf(key, row, { ...row, write: "another" });
    }
    return value;
  };
  await first.release();
  store.settings.get = get;
  assert.equal(await (await mcp({ catalog: "mcp:acme/send", args: one.args, callId: "c1" })).spend(), undefined, "given back over the other write");
  assert.match(await (await mcp({ catalog: "mcp:acme/send", args: two.args, callId: "c2" })).spend(), /approved for one call, which has run/, "c2 stays spent");
});

test("a fixed-price monid call whose price can't be read before it is sent never spends its approval: sending runs only right before its run", async () => {
  const { monidCaller } = await import("../dist/runner/monid-run.js");
  const { bookedIn } = await import("../dist/paid-calls.js");
  const { FAUX_ENV } = await import("../dist/model.js");
  const { FAUX_MONID_ENV } = await import("../dist/monid.js");
  const { calls, KEY } = await import("./fixtures/faux-monid.mjs");
  // An endpoint the fake does not list: its inspect answers 404, so its price is not read and it is never run.
  const GONE = "monid:faux/not-listed";
  const env = { [FAUX_ENV]: "1", [FAUX_MONID_ENV]: new URL("./fixtures/faux-monid.mjs", import.meta.url).pathname, MONID_API_KEY: KEY };
  const call = monidCaller({ [GONE]: { description: "faux gone.", input: { type: "object" }, usd: 0.01 } }, env, "run-own", () => true);
  const paid = { admit: async () => ({}), settle: async () => null };
  const told = [];
  // Its runs alone (each carries a maxCost), not the inspect that read its price.
  const runs = () => calls.filter((one) => one.body?.endpoint === "/not-listed" && one.body?.maxCost !== undefined).length;
  const before = runs();
  const answer = await bookedIn({ call: "g1", paid }, () => call(GONE, { body: {} }, { callId: "g1", signal: new AbortController().signal, sending: async () => (told.push("sending"), undefined), unsent: async () => void told.push("unsent") }));
  assert.match(String(answer.error), /price for it could not be read/, JSON.stringify(answer));
  assert.deepEqual(told, [], "its approval was never spent");
  assert.equal(runs() - before, 0, "it was never run");
});

test("an in-process computer holds one stretch on the shared cap, including a runner-only hold", async t => {
  const { turnAdmission } = await import("../dist/runner/turn-limits.js");
  const { protectedLedger } = await import("../dist/runner/runner-ledger.js");
  const { runCap, TOOL_SESSION } = await import("@parcha/agentrun-kernel/kernel/cap");
  const { memorySessionStore } = await import("@parcha/agentrun-kernel/testing");
  const claim = { runId: "run-own", epoch: 1, until: 5000 };
  const launch = { features: { turn_budget_v1: true }, maxCostUsd: 0.024, turnRates: { "daytona/compute": 2 } };
  const turnBudget = async () => ({ turnId: "first", baselineSequence: 0, guardUsd: 1000,
    spentUsd: 0, earlierUsd: 0, heldUsd: 0, earlierHeldUsd: 0 });
  const store = { ...storeWith(), runs: { turnBudget } };
  const ledger = protectedLedger(store, claim, launch);
  const policy = turnAdmission(launch, store, claim);
  const sessions = memorySessionStore();
  const cap = runCap({ ...policy, sessions, modelOf: () => undefined, capUsd: () => launch.maxCostUsd });
  const paid = await cap.tools(await sessions.open(TOOL_SESSION));
  const meter = computeMeter({ env: PRICES, ledger: { paid }, now: () => 0, every: () => () => {} });
  const hold = await meter.before("daytona", FIGURES);
  assert.equal(await ledger.spentUsd(), 0.024);
  assert.equal(paid.heldUsd(), 0.012);
  await assert.rejects(meter.before("daytona", FIGURES), ComputeRefused);
  await hold.drop();
  assert.equal(await ledger.spentUsd(), 0);
  assert.equal(paid.heldUsd(), 0);
  const runner = computeMeter({ env: PRICES, ledger: { paid: ledger.over(undefined) } });
  const ahead = await runner.before("daytona", FIGURES);
  assert.equal(await ledger.spentUsd(), 0.024);
  await ahead.drop();
});

test("an isolated metering-only claim can still use its tools", async t => {
  const { tool, sent } = await claimed(t, { features: { live_usage_v1: true } });
  await tool("buy").call({ to: "test@example.com" }, ctx("live"));
  assert.equal(sent("buy").length, 1);
});
