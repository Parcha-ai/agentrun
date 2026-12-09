// The email hook (email-hook.ts, emailhook/1): with AGENTRUN_EMAIL_HOOK_URL and _SECRET set, each email_send call of a run
// is POSTed to the host behind it, signed as Standard Webhooks under the hook's own secret, its webhook-id the call's
// `<run_id>:<call id>`, and the host sends it. A 2xx is sent (its message_id answered); a 4xx is refused for good in the
// host's words and its fix, and the run ends failed (run_failed, refused); a 5xx or no answer is tried once more, then
// the run ends failed (run_failed, platform): a run whose mail did not go never reads completed. email_send needs no
// account there and asks no one (the host decides whom it goes to); the tools that need a mailbox are unavailable,
// saying why. pi on the faux email model, the host a server on 127.0.0.1 that checks each signature; a run in the
// server's runner, and one in a process of its own (the runner subcommand's), whose runner puts the send to the host.
// No key, no network.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { agent, follow, serve, whenFree, withEnv } from "./support.mjs";
import { hookServer } from "./trigger-support.mjs";

const { emailHookFrom, emailHookTools, sendToEmailHost, EMAIL_HOOK_RETRY_MS, MAILBOX_UNAVAILABLE } = await import("../dist/email-hook.js");
const { mintSecret, verify } = await import("../dist/standard-webhooks.js");
const { RELAYED_NO_MAILBOX } = await import("../dist/email/names.js");

const FAUX_EMAIL = new URL("./fixtures/faux-email.mjs", import.meta.url).pathname;
const json = { "content-type": "application/json" };
const answer = (res, status, body) => res.writeHead(status, json).end(JSON.stringify(body));
const SEND = { to: ["ana@example.com"], subject: "Morning brief", text: "Three things happened." };

test("the hook is both variables or neither, https off this machine, a whsec_ secret of 24 bytes or more", () => {
  const secret = mintSecret();
  assert.equal(emailHookFrom({}), undefined);
  assert.equal(emailHookFrom({ url: " ", secret: "" }), undefined);
  assert.deepEqual(emailHookFrom({ url: "https://host.example/mail", secret }), { url: "https://host.example/mail", secret });
  assert.deepEqual(emailHookFrom({ url: "http://127.0.0.1:9/mail", secret }), { url: "http://127.0.0.1:9/mail", secret });
  assert.throws(() => emailHookFrom({ url: "https://host.example/mail" }), /AGENTRUN_EMAIL_HOOK_URL is set without AGENTRUN_EMAIL_HOOK_SECRET/);
  assert.throws(() => emailHookFrom({ secret }), /AGENTRUN_EMAIL_HOOK_SECRET is set without AGENTRUN_EMAIL_HOOK_URL/);
  assert.throws(() => emailHookFrom({ url: "http://host.example/mail", secret }), /is http to host\.example/);
  assert.throws(() => emailHookFrom({ url: "ftp://host.example/mail", secret }), /http or https address/);
  // A URL with a user and a password in it, made from its parts.
  const withUser = Object.assign(new URL("https://host.example/mail"), { username: "someone", password: "not-a-secret" }).href;
  assert.throws(() => emailHookFrom({ url: withUser, secret }), /no user or password/);
  assert.throws(() => emailHookFrom({ url: "https://host.example/mail", secret: "plain" }), /Standard Webhooks secret/);
  assert.throws(() => emailHookFrom({ url: "https://host.example/mail", secret: `whsec_${Buffer.alloc(8).toString("base64")}` }), /shorter than 24 bytes/);
  // Its words never hold the secret.
  try {
    emailHookFrom({ url: "http://host.example/mail", secret });
  } catch (error) {
    assert.ok(!error.message.includes(secret.slice(6)));
  }
});

/** A host on 127.0.0.1 answering each try with `answer(res, sent, n)`: the tries it got, each verified under `secret`. */
async function host(t, secret, reply) {
  const got = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    got.push({ headers: req.headers, sent: JSON.parse(body.toString("utf8")), signed: verify(secret, req.headers, body, Date.now()) === undefined });
    reply(res, got.length);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}/mail`, got };
}

const ASK = { kind: "email_send", event_id: "run_1:call_1", run_id: "run_1", agent_id: "morning", to: ["ana@example.com"], cc: [], subject: "Hi", text: "Hello.", in_reply_to: null };
const until = () => Date.now() + 40_000;

test("a send is POSTed signed under the hook's secret, the call's id its webhook-id, and its answer is the verdict", async (t) => {
  const secret = mintSecret();
  const sent = await host(t, secret, (res) => answer(res, 201, { message_id: "<m1@host.example>" }));
  assert.deepEqual(await sendToEmailHost({ url: sent.url, secret }, ASK, until()), { keep: true, message_id: "<m1@host.example>" });
  const [only] = sent.got;
  assert.ok(only.signed, "signed under the hook's secret");
  assert.equal(only.headers["webhook-id"], "run_1:call_1");
  assert.deepEqual(only.sent, ASK);
  assert.match(only.headers["user-agent"], /^agentrun-serve-email-hook\//);

  const refused = await host(t, secret, (res) => answer(res, 422, { code: "recipient_not_owner", message: "Only your own address.", fix: "Connect Gmail to send to others." }));
  assert.deepEqual(await sendToEmailHost({ url: refused.url, secret }, ASK, until()), { refused: true, message: "Only your own address.", category: "recipient_not_owner", fix: "Connect Gmail to send to others." });
  assert.equal(refused.got.length, 1, "a refusal is final: never tried again");

  // A 4xx with no body still says it was refused, with its status.
  const bare = await host(t, secret, (res) => res.writeHead(403).end());
  assert.deepEqual(await sendToEmailHost({ url: bare.url, secret }, ASK, until()), { refused: true, message: "the host refused it (403)" });
});

test("a 5xx or no answer is tried once more, under the same webhook-id, then the send is not delivered", async (t) => {
  const secret = mintSecret();
  const waits = [];
  const sleep = async (ms) => void waits.push(ms);
  const flaky = await host(t, secret, (res, n) => (n === 1 ? answer(res, 503, {}) : answer(res, 200, { message_id: "<m2@host.example>" })));
  assert.deepEqual(await sendToEmailHost({ url: flaky.url, secret }, ASK, until(), undefined, Date.now, sleep), { keep: true, message_id: "<m2@host.example>" });
  assert.deepEqual(flaky.got.map((one) => one.headers["webhook-id"]), ["run_1:call_1", "run_1:call_1"]);
  assert.deepEqual(waits, [EMAIL_HOOK_RETRY_MS]);

  const down = await host(t, secret, (res) => answer(res, 500, {}));
  assert.deepEqual(await sendToEmailHost({ url: down.url, secret }, ASK, until(), undefined, Date.now, sleep), { unjudged: "the host answered 500" });
  assert.equal(down.got.length, 2);

  const nowhere = await sendToEmailHost({ url: "http://127.0.0.1:9/mail", secret }, ASK, until(), undefined, Date.now, sleep);
  assert.deepEqual(nowhere, { unjudged: "the host was not reached" });
});

test("with the hook, the mailbox tools are unavailable, saying why, and email_send as it was", () => {
  const tools = ["email_search", "email_read", "email_draft", "email_send", "email_file", "web_fetch"].map((name) => ({ name, available: true }));
  const shown = emailHookTools(tools);
  assert.deepEqual(shown.filter((one) => !one.available).map((one) => [one.name, one.reason]), ["email_search", "email_read", "email_draft", "email_file"].map((name) => [name, MAILBOX_UNAVAILABLE]));
  assert.deepEqual(shown.filter((one) => one.available).map((one) => one.name), ["email_send", "web_fetch"]);
});

test("where the server sends its mail is read at each call, and a row that can't be read sends nothing, never over the account", async () => {
  const { emailModeOf } = await import("../dist/learning-judge.js");
  const { bindEmail } = await import("../dist/email/tools.js");
  const row = (value) => ({ get: async () => value });
  assert.equal(await emailModeOf(row({ v: 1, judged: false, relay: true, email: true })), "host");
  assert.equal(await emailModeOf(row({ v: 1, judged: false, relay: true })), "account");
  assert.equal(await emailModeOf(row(undefined)), "account");
  const broken = { get: async () => { throw new Error("the store is down"); } };
  assert.equal(await emailModeOf(broken), "unknown");
  // A run on such a server: email_send answers that nothing was done, and no account is opened for it.
  let opened = 0;
  const host = { where: { ref: { id: "run_1" }, root: "/nowhere", work: "/nowhere" }, env: {}, install: () => {}, sealKey: randomBytes(32), store: { settings: broken, sealedKeys: { get: async () => (opened += 1, undefined) }, runs: { get: async () => undefined } }, redact: (text) => text };
  const { tools: [send] } = await bindEmail("email_send", host);
  const answered = await send.execute({ to: ["ana@example.com"], subject: "Hi", text: "Hello." }, { callId: "call_1" });
  assert.equal(answered.isError, true);
  assert.match(JSON.stringify(answered.output), /could not be read, so nothing was done/);
  assert.equal(opened, 0, "no account was opened");
});

/** email_send in host mode, bound for `host`, called inside a run's ledger whose pause is recorded: what the call
 *  answered, and each pause it asked for (paid-calls.ts stopRun: a pause for good ends the run failed). */
async function sentInLedger(host) {
  const { bindEmail } = await import("../dist/email/tools.js");
  const { withinCarried } = await import("../dist/paid-calls.js");
  const pauses = [];
  const { tools: [send] } = await bindEmail("email_send", host);
  const answered = await withinCarried({ call: "call_1", pause: async (asked) => { pauses.push(asked); } }, () =>
    send.execute({ to: ["ana@example.com"], subject: "Hi", text: "Hello." }, { callId: "call_1" }));
  return { answered, pauses };
}

const NOT_ASKED = /not sent: this server's host could not deliver it \(the relay could not be asked\)/;

function endsFailedThePlatforms({ answered, pauses }) {
  assert.equal(answered.isError, true);
  const said = JSON.stringify(answered.output);
  assert.match(said, NOT_ASKED);
  assert.doesNotMatch(said, /secret-ish detail/, "the error's own words are never given");
  assert.equal(pauses.length, 1, "the run is stopped, never left to end completed");
  assert.equal(pauses[0].forGood, true);
  assert.equal(pauses[0].ends, "platform");
  assert.match(pauses[0].refuse, NOT_ASKED);
}

test("a run whose row can't be read when it sends (the server's runner) ends failed, the platform's, nothing sent", async () => {
  const hostMode = { get: async () => ({ v: 1, judged: false, relay: true, email: true }) };
  const host = { where: { ref: { id: "run_1" }, root: "/nowhere", work: "/nowhere" }, env: {}, install: () => {}, sealKey: randomBytes(32), store: { settings: hostMode, sealedKeys: { get: async () => undefined }, runs: { get: async () => { throw new Error("the store is down: secret-ish detail"); } } }, redact: (text) => text };
  endsFailedThePlatforms(await sentInLedger(host));
});

test("a run whose runner can't be asked to send (a run's own process) ends failed, the platform's, nothing sent", async (t) => {
  const { setHeld } = await import("../dist/runner/held.js");
  setHeld({
    emailMode: async () => "host",
    emailSend: async () => { throw new Error("the runner's channel broke: secret-ish detail"); },
    emailAccount: async () => undefined,
  });
  t.after(() => setHeld(undefined));
  const host = { where: { ref: { id: "run_1" }, root: "/nowhere", work: "/nowhere" }, env: {}, install: () => {}, store: { settings: { get: async () => undefined } }, redact: (text) => text };
  endsFailedThePlatforms(await sentInLedger(host));
});

// Through the server ------------------------------------------------------------------------------------------------

/** A server with an email hook whose host answers each try with `reply(res, sent, n)`, on the faux email model, email_send
 *  allowed. `split`: each run in a process of its own, as the runner subcommand runs them (run-child-host.ts). */
async function served(t, reply, { split = false } = {}) {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  const secret = mintSecret();
  const hook = await hookServer(t, reply);
  const server = await serve(t, { faux: FAUX_EMAIL, emailHook: { url: hook.url, secret }, ...(split ? { childRuns: {} } : {}) });
  assert.equal((await server.api("PUT", "/settings/tools", { email_send: { permission: "allow" } })).status, 200);
  return { server, api: server.api, hook, secret };
}

/** Agent `id` with the email tools run on `calls`: its read once it has ended, and what the model was handed. */
async function ran(api, id, calls, tools = ["email_send"]) {
  const made = await whenFree(() => api("POST", "/agents", agent(id, { harness: "pi", tools })));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const started = await whenFree(() => api("POST", `/agents/${id}/runs`, { input: { content: `Email calls: ${JSON.stringify(calls)}` } }));
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["input_required", "completed", "failed"], { deadlineMs: 90_000 });
  const view = (await api("GET", `/runs/${started.body.run_id}`)).body;
  const final = view.result?.final_answer ?? "";
  return { runId: started.body.run_id, view, saw: final.startsWith("Saw: ") ? JSON.parse(final.slice(5)) : undefined };
}

for (const split of [false, true]) {
  const where = split ? "in a run's own process" : "in the server's runner";
  test(`a send the host takes is sent, signed, with the run and its agent, and the run completes (${where})`, async (t) => {
    const { api, hook, secret } = await served(t, (res) => answer(res, 201, { message_id: "<sent@host.example>" }), { split });
    const { runId, view, saw } = await ran(api, split ? "mailer-split" : "mailer", [["email_send", SEND]]);
    assert.equal(view.status, "completed", JSON.stringify(view.error));
    assert.ok(saw[0].startsWith("{"), saw[0]);
    assert.deepEqual(JSON.parse(saw[0]), { sent: true, message_id: "<sent@host.example>" });
    const [one] = hook.got;
    assert.equal(verify(secret, one.headers, one.body, Date.now()), undefined, "signed under the hook's secret");
    assert.match(one.headers["webhook-id"], new RegExp(`^${runId}:\\S+$`));
    assert.deepEqual(one.sent, { kind: "email_send", event_id: one.headers["webhook-id"], run_id: runId, agent_id: split ? "mailer-split" : "mailer", to: SEND.to, cc: [], subject: SEND.subject, text: SEND.text, in_reply_to: null });
  });

  test(`a send the host refuses ends the run failed in the host's words and its fix, refused (${where})`, async (t) => {
    const { api, hook } = await served(t, (res) => answer(res, 422, { code: "recipient_not_owner", message: "This sends only to you.", fix: "Connect Gmail to send to anyone else." }), { split });
    const { view, saw } = await ran(api, split ? "refused-split" : "refused", [["email_send", SEND]]);
    const words = "email_send: This sends only to you. Fix: Connect Gmail to send to anyone else.";
    assert.equal(view.status, "failed");
    assert.equal(view.error.code, "run_failed");
    assert.equal(view.error.details?.reason, "refused");
    assert.ok(view.error.message.includes(words), view.error.message);
    assert.equal(saw, undefined, "the model never ends the run as done");
    assert.equal(hook.got.length, 1, "never tried again");
  });
}

test("a host that keeps failing is tried twice under one webhook-id, and the run ends failed, the platform's", async (t) => {
  const { api, hook } = await served(t, (res) => answer(res, 503, { error: "busy" }));
  const { view } = await ran(api, "unreached", [["email_send", SEND]]);
  assert.equal(view.status, "failed");
  assert.equal(view.error.code, "run_failed");
  assert.equal(view.error.details?.reason, "platform");
  assert.match(view.error.message, /email_send: not sent: this server's host could not deliver it \(the host answered 503\)/);
  assert.equal(hook.got.length, 2);
  assert.equal(new Set(hook.got.map((one) => one.headers["webhook-id"])).size, 1);
});

test("with the hook, email_send asks no one past its run's sends, and the mailbox tools answer that there is no mailbox", async (t) => {
  const { api, server } = await served(t, (res, sent, n) => answer(res, 201, { message_id: `<m${n}@host.example>` }));
  // Six sends: past the five an account's sends ask after (SEND_CAP), none asks here.
  const { view, saw } = await ran(api, "six", Array.from({ length: 6 }, (_, i) => ["email_send", { ...SEND, subject: `Note ${i + 1}` }]));
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.equal(saw.length, 6);
  const read = await ran(api, "reader", [["email_read", { message_id: "<x@example.com>" }]], ["email_read"]);
  assert.match(read.saw[0], new RegExp(RELAYED_NO_MAILBOX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  // Capabilities say where the mail is, and which tools have no mailbox here.
  const caps = (await server.api("GET", "/capabilities")).body;
  assert.deepEqual(caps.features.email, { mode: "host" });
  const tools = Object.fromEntries(caps.tools.map((tool) => [tool.name, tool]));
  assert.equal(tools.email_send.available, true);
  for (const name of ["email_search", "email_read", "email_draft", "email_file"]) assert.deepEqual([tools[name].available, tools[name].reason], [false, MAILBOX_UNAVAILABLE]);
});

test("a server with no email hook says its mail is the account's", async (t) => {
  const server = await serve(t, { faux: FAUX_EMAIL });
  assert.deepEqual((await server.api("GET", "/capabilities")).body.features.email, { mode: "account" });
});
