// The same tool bindings as a run process, over a runner with its own claim and local fixtures.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { duplexPair } from "node:stream";
import { test } from "node:test";
import { approvalCardDigest } from "../dist/approval-card.js";
import { saveCalendar } from "../dist/calendar/address.js";
import { FAUX_CALENDAR, startIcsFaux } from "../dist/calendar/ics-faux.js";
import { calendarRegistrations } from "../dist/calendar/tools.js";
import { saveAccount } from "../dist/email/account.js";
import { emailRegistrations, sendAsks } from "../dist/email/tools.js";
import { setHeld } from "../dist/runner/held.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { Channel } from "../dist/runner/run-channel.js";
import { isolatedHeldFor, runChannel } from "../dist/runner/run-child-host.js";
import { accountBody, FAUX_EMAIL, mailbox, saved, sawOf } from "./email-support.mjs";
import { agent, answered, call, clientOwnerSession, follow, serve } from "./support.mjs";

function runner(t, tools, launch = {}, toolSettings = {}) {
  const rows = new Map();
  const settings = new Map();
  const store = {
    sealedKeys: { get: async key => rows.get(key), put: async (key, value) => rows.set(key, value) },
    settings: {
      get: async key => settings.get(key),
      putIfAbsent: async (key, value) => {
        if (!settings.has(key)) settings.set(key, value);
        return settings.get(key);
      },
    },
    commands: async () => [],
    runs: { workspace: async () => null },
  };
  const sealKey = randomBytes(32);
  const claim = new AbortController();
  const mailStop = new AbortController();
  const reads = { claim: { runId: "sample", epoch: 1 }, signal: claim.signal, mailStop, run: { agentId: "sample" }, launch, revision: { kind: "agentic", body: { tools, toolSettings } }, claimed: {} };
  const side = isolatedHeldFor({ store, sealKey, env: {}, mcpLoopback: true }, reads, heldRedactor(text => text), () => {});
  setHeld(side.held);
  t.after(() => {
    setHeld(undefined);
    return side.release();
  });
  const host = { store: {}, redact: text => text };
  const call = (name, args, abortSignal) => [...emailRegistrations(host), ...calendarRegistrations(host)].find(tool => tool.name === name).execute(args, { callId: "sample" }, { abortSignal });
  return { store, sealKey, held: side.held, call, host, claim, mailStop, release: side.release };
}

async function delayedMail(t, name, args, pattern, interrupt, layout = "standard") {
  const ack = Promise.withResolvers();
  const faux = await mailbox(t, { layout, smtpAck: pattern === "SMTP" ? ack.promise : undefined });
  faux.seed({ from: "sender@example.com", subject: "Topic", text: "First", messageId: "<topic@example.com>" });
  const run = runner(t, [name]);
  await saveAccount(run.store, run.sealKey, accountBody(faux));
  if (name === "email_send") {
    const card = approvalCardDigest(name, args);
    run.store.commands = async () => [{ kind: "approve", refused: null, body: { approval: "sample", card } }];
  }
  const [socket, peer] = duplexPair();
  const channel = runChannel(socket, () => {}, undefined, { mailStop: run.mailStop });
  const worker = new Channel(peer);
  t.after(() => { channel.close(); worker.close(); });
  // Keep the runner's own promise so we can check its outcome after the caller has gone away.
  let operation;
  channel.expose("held", (method, args) => {
    const answer = run.held[method](...args);
    if (method === "emailCall") operation = answer;
    return answer;
  });
  setHeld(worker.remote("held"));
  const resume = pattern === "SMTP" ? ack.resolve : faux.hold(pattern);
  const tool = new AbortController();
  const pending = run.call(name, args, interrupt === "tool" ? tool.signal : undefined);
  try {
    await t.waitFor(() => assert.ok(pattern === "SMTP" ? faux.sent().length : faux.commands().some(command => pattern.test(command))), { timeout: 10_000 });
    if (interrupt === "worker") {
      channel.close();
      worker.close();
      await assert.rejects(pending, /closed/);
    } else if (interrupt === "release") await run.release();
    else if (interrupt === "claim") run.claim.abort();
    else if (interrupt === "tool") {
      tool.abort();
      // An ordered round trip puts the tool's cancellation ahead of the lookup result.
      await worker.call("held", "emailMode", []);
    }
  } finally {
    resume();
  }
  return { faux, result: await (interrupt === "worker" ? operation : pending), retry: () => run.call(name, args) };
}

const letter = { to: ["sender@example.com"], subject: "Re: Topic", text: "Thanks" };
const reply = { ...letter, in_reply_to: "<topic@example.com>" };

test("cancellation during the approval check leaves that approval available", async t => {
  const faux = await mailbox(t);
  const run = runner(t, ["email_send"]);
  await saveAccount(run.store, run.sealKey, accountBody(faux));
  const tool = new AbortController();
  run.store.commands = async () => {
    tool.abort();
    return [{ kind: "approve", refused: null, body: { approval: "sample", card: approvalCardDigest("email_send", letter) } }];
  };
  assert.equal((await run.call("email_send", letter, tool.signal)).isError, true);
  assert.equal(faux.sent().length, 0);
  assert.equal(JSON.parse((await run.call("email_send", letter)).output[0].text).sent, true);
  assert.equal(faux.sent().length, 1);
});

for (const interrupt of ["worker", "claim", "release", "tool"]) {
  test(`an approved reply waiting for references stops before delivery (${interrupt})`, async t => {
    const { faux, result } = await delayedMail(t, "email_send", reply, /SEARCH/i, interrupt);
    assert.equal(faux.sent().length, 0);
    assert.equal(result.isError, true);
    assert.match(result.output[0].text, /cancelled/);
  });
}

test("an approved reply delivers once when its lookup completes normally", async t => {
  const { faux, result, retry } = await delayedMail(t, "email_send", reply, /SEARCH/i);
  assert.equal(JSON.parse(result.output[0].text).sent, true);
  assert.equal(faux.messages("Sent").length, 1);
  assert.equal((await retry()).isError, true);
  assert.equal(faux.sent().length, 1);
});

test("a released claim cannot append a draft after resolving its thread", async t => {
  const { faux, result } = await delayedMail(t, "email_draft", reply, /SEARCH/i, "release");
  assert.equal(faux.messages("Drafts").length, 0);
  assert.equal(result.isError, true);
});

for (const [layout, pattern, write] of [["standard", /SEARCH/i, "CREATE"], ["standard", /^SELECT /i, "UID MOVE"], ["gmail", /^SELECT /i, "UID STORE"]]) {
  test(`filing stops before the next mailbox write (${write})`, async t => {
    const { faux, result } = await delayedMail(t, "email_file", { message_id: reply.in_reply_to, to: "Projects", archive: true }, pattern, "claim", layout);
    assert.equal(result.isError, true);
    assert.ok(!faux.commands().some(command => command.startsWith(write)));
    assert.equal(faux.messages("INBOX").length, 1);
  });
}

test("cancellation after delivery skips the Sent copy and keeps the approval spent", async t => {
  const { faux, result, retry } = await delayedMail(t, "email_send", letter, /^LIST /i, "tool");
  const answer = JSON.parse(result.output[0].text);
  assert.equal(answer.sent, true);
  assert.match(answer.note, /no copy was filed/);
  assert.equal(faux.messages("Sent").length, 0);
  assert.equal((await retry()).isError, true);
  assert.equal(faux.sent().length, 1);
});

test("release while SMTP is confirming delivery preserves success without starting a copy", async t => {
  const { faux, result } = await delayedMail(t, "email_send", letter, "SMTP", "release");
  const answer = JSON.parse(result.output[0].text);
  assert.equal(answer.sent, true);
  assert.match(answer.note, /no copy was filed/);
  assert.equal(faux.sent().length, 1);
  assert.deepEqual(faux.commands(), []);
});

test("an already started Sent copy keeps its outcome when a claim ends", async t => {
  const { faux, result } = await delayedMail(t, "email_send", letter, /^APPEND /i, "release");
  const answer = JSON.parse(result.output[0].text);
  assert.equal(answer.sent, true);
  assert.equal(answer.note, undefined);
  assert.equal(faux.messages("Sent").length, 1);
  assert.equal(faux.sent().length, 1);
});

test("the runner answers a granted mailbox search in the launch's thread and gives only the filing kind", async t => {
  const faux = await mailbox(t);
  const from = "sender@example.com";
  const message_id = "<topic@example.com>";
  faux.seed({ from, subject: "Topic", text: faux.password, messageId: message_id });
  faux.seed({ from, subject: "Other", text: "Second", messageId: "<other@example.com>" });
  const launch = { trigger: { attrs: { from, message_id, mailbox: "INBOX", uidvalidity: "1", uid: "1" } }, inputOrigin: { kind: "trigger", source: "email" } };
  const { held, store, sealKey, call } = runner(t, ["email_search", "email_file", "email_read"], launch);
  await saveAccount(store, sealKey, accountBody(faux));
  assert.equal(Object.hasOwn(held, "emailAccount"), false);
  assert.equal(await held.emailKind(), "folders");
  const result = await call("email_search", {});
  assert.deepEqual(JSON.parse(result.output[0].text).messages.map(m => m.subject), ["Topic"]);
  assert.ok(!JSON.stringify(result).includes(faux.password));
  const outside = await call("email_read", { message_id: "<other@example.com>" });
  assert.equal(outside.isError, true);
  assert.match(outside.output[0].text, /outside this run's thread/);
  const filed = await call("email_file", { message_id, to: "Projects" });
  assert.equal(JSON.parse(filed.output[0].text).filed, true);
  assert.deepEqual(faux.messages("Projects").map(m => m.messageId), [message_id]);
  await assert.rejects(held.emailCall("email_draft", {}), /unavailable/);
  await assert.rejects(held.calendarEvents({}), /unavailable/);
  assert.equal(faux.sent().length, 0);
});

test("send checks use the runner's account and a send still needs approval", async t => {
  const faux = await mailbox(t);
  const { held, store, sealKey, call, host } = runner(t, ["email_send", "email_draft"], { trigger: {}, inputOrigin: { kind: "trigger", source: "schedule" } });
  await saveAccount(store, sealKey, accountBody(faux));
  host.startedBy = { trigger: {}, source: "schedule" };
  const args = { to: ["new@example.com"], subject: "Reminder", text: "Tomorrow" };
  assert.match(await sendAsks(args, { host, ran: async () => 0, made: async () => [] }), /never sent/);
  assert.equal(await sendAsks(args, { host, ran: async () => 1, made: async () => [args] }), undefined);
  assert.match(await sendAsks(args, { host, ran: async () => 1, made: async () => { throw new Error("unavailable"); } }), /couldn't be checked/);
  assert.equal(await held.emailKind(), undefined);
  assert.equal((await call("email_send", args)).isError, true);
  const draft = await call("email_draft", args);
  assert.equal(JSON.parse(draft.output[0].text).saved, true);
  assert.equal(faux.messages("Drafts").length, 1);
  assert.equal(faux.sent().length, 0);
});

test("a calendar grant returns the requested events with the address removed", async t => {
  const faux = await startIcsFaux();
  t.after(() => faux.close());
  faux.serve(FAUX_CALENDAR.replace("SUMMARY:Lunch", "SUMMARY:Lunch " + faux.address));
  const { held, store, sealKey, call } = runner(t, ["calendar_events"]);
  await saveCalendar(store, sealKey, { url: faux.address, name: null, time_zone: null });
  assert.equal(Object.hasOwn(held, "calendar"), false);
  const invalid = await call("calendar_events", { from: "2026-01-01", to: "2026-12-31" });
  assert.equal(invalid.isError, true);
  assert.equal(faux.requests().length, 0);
  const result = await call("calendar_events", { from: "2026-11-20", to: "2026-11-20" });
  assert.deepEqual(JSON.parse(result.output[0].text).events.map(e => e.title), ["Lunch [the calendar's address]"]);
  assert.ok(!JSON.stringify(result).includes(faux.address));
  await assert.rejects(held.emailCall("email_search", {}), /unavailable/);
});

for (const [named, workspace] of [["a run in a workspace", "sample-workspace"], ["a run the store does not hold", undefined]]) {
  test(`${named} opens neither the server's mailbox nor its calendar`, async t => {
    const faux = await mailbox(t);
    faux.seed({ from: "sender@example.com", subject: "Topic", text: "First", messageId: "<topic@example.com>" });
    const ics = await startIcsFaux();
    t.after(() => ics.close());
    ics.serve(FAUX_CALENDAR);
    const tools = ["email_search", "email_read", "email_draft", "email_send", "email_file", "calendar_events"];
    const run = runner(t, tools);
    run.store.runs.workspace = async () => workspace;
    await saveAccount(run.store, run.sealKey, accountBody(faux));
    await saveCalendar(run.store, run.sealKey, { url: ics.address, name: null, time_zone: null });
    run.store.commands = async () => [{ kind: "approve", refused: null, body: { approval: "sample", card: approvalCardDigest("email_send", letter) } }];
    for (const [name, args] of [["email_search", { query: "Topic" }], ["email_read", { message_id: "<topic@example.com>" }], ["email_draft", letter], ["email_send", letter], ["email_file", { message_id: "<topic@example.com>", archive: true }], ["calendar_events", {}]]) {
      const answer = await run.call(name, args);
      assert.equal(answer.isError, true, name);
      assert.match(answer.output[0].text, /a workspace doesn't use this server's (email account|calendar)/, name);
    }
    assert.equal(await run.held.emailKind(), undefined);
    assert.deepEqual([faux.commands(), faux.sent().length, ics.requests().length], [[], 0, 0], "neither was asked anything");
  });
}

test("a mailbox grant respects the tool setting and a switch to host delivery", async t => {
  const { held, store } = runner(t, ["email_search"], {}, { email_search: { permission: "deny" } });
  let reads = 0;
  store.sealedKeys.get = async () => { reads++; };
  assert.equal((await held.emailCall("email_search", {})).isError, true);
  store.settings.get = async () => ({ v: 1, judged: false, relay: true, email: true });
  await assert.rejects(held.emailCall("email_search", {}), /unavailable/);
  assert.equal(reads, 0);
});

test("a separate run process reads a calendar and sends once after approval", { timeout: 150_000 }, async t => {
  const server = await serve(t, { faux: FAUX_EMAIL, accounts: true, openSetup: true, childRuns: {} });
  const { api } = server;
  const faux = await mailbox(t);
  await saved(api, faux);
  const calendar = await startIcsFaux();
  t.after(() => calendar.close());
  await answered(api("PUT", "/settings/calendar", { url: calendar.address }), 200);
  await answered(api("POST", "/agents", agent("planner", { harness: "pi", tools: ["calendar_events", "email_send"] })), 201);
  const calls = [
    ["calendar_events", { from: "2026-11-20", to: "2026-11-20" }],
    ["email_send", { to: ["recipient@example.com"], subject: "Reminder", text: "Tomorrow" }],
  ];
  const started = await answered(api("POST", "/agents/planner/runs", { input: { content: `Email calls: ${JSON.stringify(calls)}` } }), 202);
  const id = started.body.run_id;
  await follow(api, id, ["input_required"], { deadlineMs: 55_000 });
  const { pending } = (await api("GET", `/runs/${id}`)).body;
  assert.equal(pending.tool, "email_send");
  assert.equal(faux.sent().length, 0);
  const { cookie, origin } = await clientOwnerSession(server);
  const decision = await call(server.port, { method: "POST", path: `/v2/runs/${id}/approvals/${pending.id}`, headers: { "content-type": "application/json", cookie, origin }, body: { decision: "allow" } });
  assert.equal(decision.status, 204);
  await follow(api, id, ["completed"], { deadlineMs: 55_000 });
  const [window, send] = sawOf((await api("GET", `/runs/${id}`)).body.result.final_answer);
  assert.deepEqual(window.events.map(event => event.title), ["Lunch"]);
  assert.equal(send.sent, true);
  assert.equal(faux.sent().length, 1);
});
