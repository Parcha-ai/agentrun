// A run on a person's OpenCode Go login its host supplies (RunCreate `model_access`, provider `opencode`): the opencode
// harness on that login, end to end. The host seals the key to the run's own process (fixtures/model-login-host.mjs, a
// process of its own); that process's model proxy is the only thing that sends it, to OpenCode Go alone; OpenCode holds the
// proxy's session key and nothing of the login. A key near its end is asked for again; one Go refuses is one new ask, and
// the same request sent again; every other end is the turn's typed failure, never a key or a gateway.
//
// OpenCode is the stand-in that speaks its server's API (fixtures/fake-opencode-serve.mjs), and Go a server in this
// process. Every key is made up, and nothing leaves 127.0.0.1.
import assert from "node:assert/strict";
import { test } from "node:test";
import { modelAccessOf, MODEL_LOGIN_FAILURES as F, planModelNamed } from "../dist/model-access.js";
import { sealModelLogin, tokenFingerprint } from "../dist/model-login-envelope.js";
import { hostModelLogin } from "../dist/runner/host-model-login.js";
import { absent, filesText, GO_ACCESS as ACCESS, GO_RESET, openCodeServer, storeText } from "./host-login-support.mjs";
import { agent, whenFree } from "./support.mjs";

/** What the host was asked, one line per ask: what it answered, and the refused key named. */
const askedOf = (host, markers) => host.asks.map(({ ask, answered }) => [answered, ask.refused_fingerprint === undefined ? undefined : ask.refused_fingerprint === tokenFingerprint(markers.a) ? "a" : ask.refused_fingerprint === tokenFingerprint(markers.b) ? "b" : "another"]);

/** A run its login stopped with `code`: it waits for a message, its reason typed, and nothing of it failed. */
function stoppedBy(view, code) {
  assert.deepEqual([view.status, view.state, view.error], ["input_required", "idle", null], JSON.stringify(view));
  assert.deepEqual([view.pending.kind, view.pending.reason], ["stopped", code]);
  assert.match(view.pending.message, new RegExp(`^${code}: `));
}

const DAY = 86_400_000;
test("an OpenCode Go key its host lets last more than 90 days, or gives no end, is refused and never held for a request; the other logins' tokens have no such bound", async () => {
  const now = Date.UTC(2030, 0, 1);
  const tokenOf = (provider, expiresAt) => {
    const claim = { runId: "run_expiry", epoch: 1, turn: 0 };
    const access = modelAccessOf({ ...ACCESS, provider, connection_id: "conn-ok" });
    return hostModelLogin({ claim, access, hold: () => {}, now: () => now, ask: async ({ workerPublicKey }) => ({
      eventId: "evt-1", login: { envelope: sealModelLogin("not-a-secret-token-one", { eventId: "evt-1", ...claim, provider, connectionId: access.connectionId, generation: access.generation, workerPublicKey, expiresAt: expiresAt ?? "" }), ...(expiresAt ? { expires_at: expiresAt } : {}) },
    }) }).token();
  };
  const at = (ms) => new Date(now + ms).toISOString();
  const refused = (code) => (error) => error.code === code && error.message.startsWith(`${code}: `) && !error.message.includes("not-a-secret");
  assert.equal(await tokenOf("opencode", at(90 * DAY)), "not-a-secret-token-one");
  await assert.rejects(tokenOf("opencode", at(90 * DAY + 1)), refused(F.expiryTooFar));
  await assert.rejects(tokenOf("opencode", at(3650 * DAY)), refused(F.expiryTooFar));
  await assert.rejects(tokenOf("opencode", undefined), refused(F.unanswered));
  await assert.rejects(tokenOf("opencode", at(30_000)), refused(F.expired));
  for (const provider of ["claude", "chatgpt"]) assert.equal(await tokenOf(provider, at(365 * DAY)), "not-a-secret-token-one", provider);
});

test("the marker proof: a run, a follow-up, a limit stop, a refused request and a refused login, and the key is in nothing but the run's own requests to Go", { timeout: 240_000 }, async (t) => {
  const refuses = [];
  const { api, start, end, say, go, host, markers, rows, lines, data, runnerData, openCodeSaw, handed, close } = await openCodeServer(t, { go: { refuses, used: true, replies: [{ call: "hands_no_such_tool" }, { text: "Forty-two." }, { text: "Still forty-two." }, { status: 429 }, { text: "Going on." }, { status: 403 }] } });
  const runId = await start("conn-ok");
  const first = await end(runId);
  assert.equal(first.view.status, "completed", JSON.stringify(first.view.error));
  assert.deepEqual(askedOf(host, markers), [["sealed A", undefined]], "one ask for the turn's two requests");
  const [ask] = host.asks;
  assert.equal(ask.verified, true);
  assert.deepEqual([ask.ask.run_id, ask.ask.provider, ask.ask.connection_id, ask.ask.generation], [runId, "opencode", "conn-ok", 5]);
  assert.deepEqual(go.requests.map((one) => [one.path, one.token, one.body.model]), Array(2).fill(["POST /openai/v1/responses", "a", "glm-5.3"]));

  const second = await say(runId, { content: "And again?" });
  assert.equal(second.view.status, "completed", JSON.stringify(second.view.error));
  assert.match(JSON.stringify(go.requests[2].body.input), /Do the task\..*And again\?/s, "the follow-up goes on in the same conversation");
  const usage = (await api("GET", `/runs/${runId}/usage`)).body;
  const models = usage.lines.filter((line) => line.meter === "tokens");
  assert.ok(models.length > 0);
  for (const line of models) assert.deepEqual([line.provider, line.billing, line.billable, line.usd, line.charged_by], ["opencode-go", "plan", false, 0, null], JSON.stringify(line));
  assert.deepEqual([second.view.cost.usd, second.view.cost.plan.requests, second.view.cost.plan.on], [0, 3, "opencode_go"]);

  const limited = await say(runId, { content: "And more?" });
  stoppedBy(limited.view, F.planLimit);
  assert.deepEqual(limited.view.pending.plan_limit, { limit: "rolling", status: "rejected", used_percent: 100, resets_at: new Date(GO_RESET).toISOString() });
  assert.deepEqual([go.requests.length, go.usage], [4, ["a"]], "one request, and one look at the plan's usage");
  const after = await say(runId, { content: "It reset." });
  assert.equal(after.view.status, "completed", JSON.stringify(after.view.error));

  const forbidden = await say(runId, { content: "One more." });
  assert.equal(forbidden.view.status, "failed", JSON.stringify(forbidden.view));
  assert.match(forbidden.view.error.message, new RegExp(`^${F.forbidden}: `));

  refuses.push("a", "b");
  const other = await start("conn-ok");
  const refused = await end(other);
  stoppedBy(refused.view, F.tokenRefused);
  assert.deepEqual(go.tokens().slice(-2), ["a", "b"]);

  // The limit's and the refusals' answers from Go each said the key back, as a provider echoes a wrong one.
  const tokens = [markers.a, markers.b];
  const errors = JSON.stringify([limited, forbidden, refused]);
  absent(errors, "an error's text", [...tokens, "person@example.com"]);
  const saw = openCodeSaw();
  assert.match(saw, /^OPENCODE_CONFIG=/m, "positive control: the stand-in kept OpenCode's environment");
  assert.match(saw, /^serve --hostname 127\.0\.0\.1/m, "positive control: its command line");
  assert.match(saw, /"baseURL":\s*"http:\/\/127\.0\.0\.1:/, "positive control: and its config, which names the run's own proxy");
  assert.ok(!saw.includes(go.url), "and not Go");
  absent(saw, "OpenCode's environment, command line or config", tokens);
  absent(handed(), "what the runner handed the run's process", tokens);
  absent(rows.join("\n"), "a relay row", tokens);
  const views = [first, second, after, usage, (await api("GET", `/runs/${runId}`)).body, (await api("GET", "/runs")).body];
  absent(JSON.stringify(views), "a read of the run", tokens);
  assert.match(storeText(data), /Do the task\./, "positive control: the store's rows are read");
  absent(storeText(data), "the store", tokens);
  await close();
  assert.ok(lines.length > 0, "positive control: the runner logged");
  absent(lines.join("\n"), "the runner's or the run's log", tokens);
  absent(filesText(data), "the server's folder", tokens);
  const files = filesText(runnerData);
  assert.match(files, /Do the task\./, "positive control: the run's conversation is among the files read");
  absent(files, "the runner's folder, OpenCode's own files among them", tokens);
});

test("a key that ends mid-run is asked for again before the next request, and the run goes on to its end on the new one", { timeout: 120_000 }, async (t) => {
  const { start, end, go, host, markers } = await openCodeServer(t, { go: { replies: [{ call: "hands_no_such_tool", afterMs: 4_000 }, { text: "Done." }] } });
  const { view } = await end(await start("conn-short"));
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.deepEqual(go.tokens(), ["a", "b"]);
  assert.deepEqual(askedOf(host, markers), [["sealed A", undefined], ["sealed B", undefined]], "no key was refused, so none is named");
});

test("a key Go refuses is one new ask that names its fingerprint; the same request goes again on the new key, and the run to its end", { timeout: 120_000 }, async (t) => {
  const { start, end, go, host, markers } = await openCodeServer(t, { go: { refuses: ["a"] } });
  const { view } = await end(await start("conn-ok"));
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.deepEqual(go.tokens(), ["a", "b"]);
  assert.deepEqual(go.requests[1].body, go.requests[0].body, "the same request");
  assert.deepEqual(askedOf(host, markers), [["sealed A", undefined], ["sealed B", "a"]]);
});

for (const [why, connection, goAs, code, asked, sent] of [
  ["the host answers with the refused key again", "conn-same", { refuses: ["a"] }, F.tokenRefused, [["sealed A", undefined], ["sealed A", "a"]], ["a"]],
  ["the host gives no answer after a refusal", "conn-cut", { refuses: ["a"] }, F.unanswered, [["sealed A", undefined], ["cut", "a"]], ["a"]],
  ["the host refuses before the run", "conn-revoked", {}, F.refused, [["error", undefined]], []],
  ["the host's key lasts more than 90 days", "conn-far", {}, F.expiryTooFar, [["sealed A", undefined]], []],
  ["the host's key has no expiry", "conn-endless", {}, F.unanswered, [["sealed A, no expiry", undefined]], []],
  ["the host refuses to renew a key that ends mid-run", "conn-ends", { replies: [{ call: "hands_no_such_tool", afterMs: 4_000 }, { text: "Never." }] }, F.refused, [["sealed A", undefined], ["error", undefined]], ["a"]],
]) {
  test(`${why}: the turn ends in its typed failure and nothing more is sent`, { timeout: 120_000 }, async (t) => {
    // Keys of the server's own are there, one of OpenCode's among them, and none ever pays for the run.
    const { start, end, go, host, markers } = await openCodeServer(t, { env: { OPENAI_API_KEY: "not-a-secret", OPENCODE_API_KEY: "not-a-secret" }, go: goAs });
    const { view } = await end(await start(connection));
    if (code === F.tokenRefused) stoppedBy(view, code);
    else {
      assert.equal(view.status, "failed", JSON.stringify(view));
      assert.match(view.error.message, new RegExp(`^${code}: `), JSON.stringify(view.error));
      assert.equal(view.error.details.reason, "harness_signin");
    }
    assert.deepEqual(askedOf(host, markers), asked);
    assert.deepEqual(go.tokens(), sent);
  });
}

test("a key its host lets last just under 90 days runs", { timeout: 120_000 }, async (t) => {
  const { start, end } = await openCodeServer(t);
  const { view } = await end(await start("conn-quarter"));
  assert.equal(view.status, "completed", JSON.stringify(view.error));
});

test("an answer paid from the person's own balance stops the turn in words that say so, and asks no more", { timeout: 120_000 }, async (t) => {
  const { start, end, go } = await openCodeServer(t, { go: { replies: [{ call: "hands_no_such_tool", source: "balance" }, { text: "Never." }] } });
  const { view } = await end(await start("conn-ok"));
  stoppedBy(view, F.planLimit);
  assert.match(view.pending.message, /paid from the person's own balance/);
  assert.equal(go.requests.length, 1);
});

test("a run whose sign-in was refused goes on at a newer sign-in of the same connection; a move to a model key is refused, and the run stays on its login", { timeout: 180_000 }, async (t) => {
  const { api, start, end, say, known, go, host } = await openCodeServer(t, { env: { OPENAI_API_KEY: "not-a-secret" }, go: { refuses: ["a"] } });
  const runId = await start("conn-again");
  stoppedBy((await end(runId)).view, F.tokenRefused);
  const newer = await say(runId, { content: "I signed in again.", model_access: { ...ACCESS, connection_id: "conn-again", generation: 6 } });
  assert.equal(newer.view.status, "completed", JSON.stringify(newer.view.error));
  assert.deepEqual([newer.view.model_payer, host.asks.at(-1).ask.generation, go.tokens().at(-1)], [{ now: "host_login" }, 6, "b"]);
  await known();
  const sent = go.requests.length;
  const moved = await api("POST", `/runs/${runId}/messages`, { content: "On credits.", model_access: { kind: "model_key" }, model_key: "not-a-secret-key" });
  assert.deepEqual([moved.status, moved.body.error.fields?.map((field) => field.code)], [422, ["model_access_key_model"]], JSON.stringify(moved.body));
  assert.deepEqual((await api("GET", `/runs/${runId}`)).body.model_payer, { now: "host_login" });
  assert.equal(go.requests.length, sent);
});

test("beside a model gateway and its key, an agent's own Go model runs on the host's login alone", { timeout: 120_000 }, async (t) => {
  const { start, end, go } = await openCodeServer(t, { env: { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1", AGENT_MODEL_API_KEY: "not-a-secret", AGENT_MODEL: "gpt-6.1-sol" }, definition: { model: "opencode-go/step-5" } });
  const { view } = await end(await start("conn-ok", { max_cost_usd: 1 }));
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.deepEqual(go.requests.map((one) => [one.token, one.body.model]), [["a", "step-5"]]);
});

test("a start on an OpenCode Go login is refused by its code for another harness or model, and another login on opencode as before; nothing is asked or written", { timeout: 120_000 }, async (t) => {
  const { api, post, host, go } = await openCodeServer(t, { env: { OPENAI_API_KEY: "not-a-secret", ANTHROPIC_API_KEY: "not-a-secret" } });
  for (const [id, definition] of [["keyed", { harness: "opencode", model: "openai/gpt-6.1-sol" }], ["claude", { harness: "claude-agent", model: "anthropic/claude-sonnet-5-5" }]]) {
    const saved = await whenFree(() => api("POST", "/agents", agent(id, definition)));
    assert.equal(saved.status, 201, `${id}: ${JSON.stringify(saved.body)}`);
  }
  const refusals = async (id, body) => {
    const refused = await post("conn-ok", body, id);
    assert.equal(refused.status, 422, `${id}: ${JSON.stringify(refused.body)}`);
    return refused.body.error.fields.map((field) => field.code);
  };
  assert.deepEqual(await refusals("keyed"), ["model_access_model"]);
  assert.deepEqual(await refusals("claude"), ["model_access_harness", "model_access_model"]);
  assert.deepEqual(await refusals("keyed", { model_access: { ...ACCESS, provider: "claude", connection_id: "conn-ok" } }), ["model_access_harness", "model_access_model"]);
  assert.deepEqual((await api("GET", "/runs")).body.runs, []);
  assert.deepEqual([host.asks, go.requests], [[], []]);
});

test("an agent that names no model runs Go's default on this login alone", () => {
  assert.deepEqual(planModelNamed("opencode", undefined), { provider: "opencode-go", modelId: "glm-5.3" });
  assert.equal(planModelNamed("opencode", "glm-5.3"), undefined, "a name with no provider is no default");
  assert.equal(planModelNamed("chatgpt", undefined), undefined);
});
