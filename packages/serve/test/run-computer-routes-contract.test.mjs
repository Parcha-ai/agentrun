// Exercise all four POSTs through HTTP, with a real store and no runner consuming the commands.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { format } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";

// Stand in only for the live viewer lookup. No machine or provider is needed.
const moduleOf = (text) => "data:text/javascript," + encodeURIComponent(text);
const shared = moduleOf("export const fixture = {}");
const { fixture } = await import(shared);
const live = new URL("../dist/browser-live.js", import.meta.url).href;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    if (resolved.url !== live || context.parentURL?.startsWith("data:")) return resolved;
    const url = moduleOf([
      "export * from " + JSON.stringify(live),
      "import { fixture } from " + JSON.stringify(shared),
      "export const computerViewerLink = async (store, key, id, answers) => fixture.lookup(id, answers)",
    ].join("\n"));
    return { shortCircuit: true, url };
  },
});
const { startServe } = await import("../dist/server.js");
const { ApiError } = await import("../dist/errors.js");
const { openStore } = await import("../dist/store/index.js");
const { call, clientOwnerSession, FAUX, launchFor, scratch, serverLog, withEnv } = await import("./support.mjs");
hooks.deregister();

const now = Date.UTC(2026, 6, 1, 12);
const iso = (at) => new Date(at).toISOString();
const seal = Buffer.alloc(32, 42).toString("base64");
const fragment = "fixture-screen-fragment";
const ask = {
  id: "first", state: "waiting", session: "tab", instruction: "Confirm", completion_condition: "Confirmed",
  asked_at: iso(now - 1000), expires_at: iso(now + 60_000),
};
const browser = "browser/hand-back";
const take = "computer/take-over";
const back = "computer/hand-back";
const viewer = "computer/viewer";
const failure = (code, message, extra) => ({ error: { code, message, retryable: false, request_id: "controls", ...extra } });
const bad = { field: "other", reason: "not_allowed", message: "The body keeps no field other." };
const invalid = (...fields) => failure("input_invalid", fields[0].message, { fields });
const conflict = (outcome) => failure("handoff_answered", outcome === "expired"
  ? "The agent's hand-over expired before this answer: the agent was told it expired."
  : "The agent's hand-over was already answered " + outcome + ".", { details: { outcome } });

async function setup(t, desktop = false) {
  t.mock.timers.enable({ apis: ["Date"], now });
  withEnv(t, { AGENTRUN_SEAL_KEY: seal });
  const log = serverLog(t);
  const errors = t.mock.method(ApiError.prototype, "body");
  const lines = [];
  const warning = (error) => lines.push(error.message);
  process.on("warning", warning);
  t.after(() => process.off("warning", warning));
  t.mock.method(console, "warn", (...args) => lines.push(format(...args)));
  let store;
  const options = {
    port: 0, data: await scratch(t), faux: FAUX, accounts: true, openSetup: true,
    probeContainer: { where: "host" }, log: (line) => lines.push(line),
    openStore: async (config) => (store = await openStore(config)),
  };
  const server = launchFor(await startServe(options));
  const bearer = { authorization: "Bearer " + server.token };
  function clean(value) {
    const text = JSON.stringify(value);
    for (const secret of [server.token, seal, fragment]) assert.ok(!text.includes(secret), "unexpected private value");
  }
  t.after(async () => {
    delete fixture.lookup;
    await server.close();
    clean([log.text(), lines, errors.mock.calls.map((c) => c.this.message)]);
  });
  const owner = await clientOwnerSession(server);
  const computer = desktop ? { kind: "desktop", provider: "e2b" } : undefined;
  await store.agents.create({ id: "desk", name: "Desk" }, {
    id: "rev", kind: "agentic", body: { instructions: "Look.", ...(computer ? { computer } : {}) },
  });
  await store.runs.create({ id: "run", agentId: "desk", revisionId: "rev" });
  const claim = await store.claim("run", "local", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  async function append(kind, data) {
    const value = { id: await journal.mintId(), conversationId: 1, kind, data };
    await commitWrites(journal, [{ type: "entry", value }], BACKGROUND_CONTEXT);
  }
  const rows = async () => (await store.commands("run", 0)).map(({ kind, body }) => ({ kind, body }));
  async function post(route, body, status, expected, { id = "run", auth = options.apiOnly ? bearer : owner } = {}) {
    const reply = await call(server.port, {
      method: "POST", path: "/v2/runs/" + id + "/" + route, body,
      headers: { ...auth, "x-request-id": "controls", "content-type": "application/json" },
    });
    clean(reply.headers);
    if (status !== 201) clean(reply.text);
    assert.equal(reply.status, status, route + " " + reply.json?.error?.code);
    assert.equal(reply.headers["cache-control"], "no-store");
    assert.equal(reply.headers["content-type"], "application/json");
    assert.equal(reply.headers["x-request-id"], "controls");
    if (status === 201) {
      const url = new URL(reply.json.url);
      const digest = createHash("sha256").update(reply.text).digest("hex");
      assert.equal(url.origin, "https://screen.example");
      assert.equal(reply.json.expires_at, iso(now + 301_000));
      assert.equal(digest, expected);
    } else assert.equal(reply.text, JSON.stringify(expected));
  }
  return { store, claim, options, bearer, append, rows, post };
}

test("admission and run lookup precede parsing, then unknown fields precede the browser outcome", async (t) => {
  const { post, bearer, rows } = await setup(t);
  for (const route of [browser, take, back]) {
    await post(route, "{", 404, failure("not_found", "no run missing"), { id: "missing" });
  }
  await post(browser, {}, 403, failure("forbidden", "A run's live browser takes the owner's password sign-in in the console, never a token."), { auth: bearer });
  await post(browser, { other: 1 }, 422, invalid(bad, { field: "outcome", reason: "missing", message: 'outcome is done or cancelled, e.g. "done"', example: "done" }));
  await post(browser, { outcome: "no" }, 422, invalid({ field: "outcome", reason: "not_an_option", message: 'outcome is done or cancelled, e.g. "done"', example: "done" }));
  await post(browser, { outcome: "done" }, 404, failure("not_found", "this run's agent has not asked for you in its browser"));
  await post(take, { other: 1 }, 422, invalid(bad));
  await post(viewer, "{", 404, failure("not_found", "A run's viewer link is minted on an API-only server alone (AGENTRUN_API_ONLY=1): here its owner opens the live view in the console."), { id: "missing" });
  assert.deepEqual(await rows(), []);
});

test("browser hand-back replays the first command and refuses a different or expired answer", async (t) => {
  const { post, append, rows } = await setup(t);
  await append("agent.handover", ask);
  for (let n = 0; n < 2; n++) await post(browser, { outcome: "done" }, 200, { outcome: "done" });
  await post(browser, { outcome: "cancelled" }, 409, conflict("done"));
  await append("agent.handover", { ...ask, id: "second", expires_at: iso(now - 1) });
  await post(browser, { outcome: "done" }, 409, conflict("expired"));
  assert.deepEqual(await rows(), [{ kind: "browser_hand_back", body: { ask: "first", outcome: "done", at: now } }]);
});

test("a journal answer committed during the browser write wins over that command", async (t) => {
  const { store, post, append, rows } = await setup(t);
  await append("agent.handover", ask);
  const trace = [];
  for (const name of ["readJournal", "commands"]) {
    const read = store[name].bind(store);
    t.mock.method(store, name, (...args) => {
      trace.push(name);
      return read(...args);
    });
  }
  const write = store.command.bind(store);
  t.mock.method(store, "command", async (...args) => {
    trace.push("command");
    await append("agent.handover", { id: ask.id, state: "done", at: now });
    return write(...args);
  });
  await post(browser, { outcome: "cancelled" }, 409, conflict("done"));
  assert.deepEqual(trace.slice(-4), ["readJournal", "commands", "command", "readJournal"]);
  assert.deepEqual(await rows(), [{ kind: "browser_hand_back", body: { ask: "first", outcome: "cancelled", at: now } }]);
});

test("the desktop take is pending once and the hand-back forwards the requested outcome", async (t) => {
  const { post, append, rows } = await setup(t, true);
  await append("computer.hold", { up: true });
  await post(take, {}, 200, { hold: "pending" });
  await post(take, {}, 200, { hold: "pending" });
  await append("computer.handover", { ...ask, computer: "desktop" });
  await post(back, { outcome: "cancelled" }, 200, { hold: "pending", outcome: "cancelled" });
  assert.deepEqual(await rows(), [
    { kind: "computer_take_over", body: { at: now } },
    { kind: "computer_hand_back", body: { ask: "first", outcome: "cancelled", at: now } },
  ]);
});

test("viewer checks run in order and a finished run never looks up a link", async (t) => {
  const { options, post, store, claim, rows } = await setup(t);
  // Use the server's own options to exercise the request-time profile and address reads.
  options.apiOnly = true;
  let lookups = 0;
  fixture.lookup = () => { lookups++; };
  await post(viewer, { other: 1 }, 422, invalid(bad));
  await post(viewer, {}, 501, failure("unsupported_here", "A run's viewer link is on this server's public address, and AGENTRUN_PUBLIC_URL is unset: set it to the address your users' browsers open this server at."));
  options.publicUrl = "https://screen.example";
  await post(viewer, {}, 409, failure("computer_not_live", "This run's computer has no live view open now: ask again once GET /v2/runs/{run_id}/computer reads live."));
  await store.runs.update(claim, { state: "ended", outcome: "completed", costUsd: 0, endedAt: now });
  await post(viewer, {}, 409, failure("computer_not_live", "This run has ended: its computer has no live view."));
  assert.equal(lookups, 1);
  assert.equal((await store.runs.get("run")).costUsd, 0);
  assert.deepEqual(await rows(), []);
});

test("the viewer uses the address and time after the lookup, with and without a fragment", async (t) => {
  const { options, post, rows } = await setup(t);
  options.apiOnly = true;
  const path = "/v2/runs/run/computer/live/v/fixture";
  for (const suffix of ["#t=" + fragment, ""]) {
    options.publicUrl = "https://initial.example";
    fixture.lookup = (id, answers) => {
      assert.equal(id, "run");
      assert.equal(typeof answers, "function");
      options.publicUrl = "https://screen.example///";
      t.mock.timers.setTime(now + 1000);
      return { kind: "desktop", viewer: path + suffix };
    };
    // Pin the whole JSON response, including query placement and the optional fragment, without logging a link.
    await post(viewer, {}, 201, suffix
      ? "2583d9d0711791c47c48e3011a4ae577518ccb4350ec70db2cc366632c875ca4"
      : "82f5ad13b08f63bb63d667e67ec4b4fdcaac96daef05f601223e7596324e4f9a");
  }
  assert.deepEqual(await rows(), []);
});
