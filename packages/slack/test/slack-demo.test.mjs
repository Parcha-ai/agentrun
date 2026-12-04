// The Slack bridge end to end: a real local AgentRun (faux model, a runner beside it) with a webhook trigger that keeps
// conversations, the bridge in HTTP mode taking events signed under `not-a-secret`, and a fake Slack Web API on loopback
// that records what the bridge posts. A mention opens a run whose reply streams into the thread and ends on its final
// answer; a reply in the thread reaches the same run; after the bridge restarts (its thread subscriptions gone), a reply
// still reaches that run, and only the new stretch is posted; a tool call is a step in the stream; an approval wait posts
// a card that links the run in the console, a reply the waiting run refuses is said in the thread, and !stop, sent to a
// bridge that restarted since (it keeps no thread's run), stops that run's turn, the trigger's conversation naming the
// run; !stop in a thread with no run says there is nothing to stop; a bot's message, our own bot's, a Slack Connect member's mention and an edit fire nothing; and nothing the
// agent wrote pings anyone.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { configOf, startBridge } from "../dist/index.js";
import { agent, serve, withEnv } from "../../serve/test/support.mjs";
import { BOT_TOKEN, BOT_USER, CHANNEL, OTHER_TEAM, PERSON, SIGNING_SECRET, TEAM, deliver, event, fakeSlack } from "./fixtures/fake-slack.mjs";

const fixture = (path) => new URL(path, import.meta.url).pathname;
const FAUX = fixture("./fixtures/faux-slack.mjs");
const GATE_WEB = fixture("../../serve/test/fixtures/faux-gate-web.mjs");
/** A control sequence Slack would act on: a user, channel, special or group mention, or a link. */
const CONTROL = /<[@#!]|<https?:/;

/** `check`'s answer once it is truthy, read every 50 ms for up to `ms`, else a failure saying `what`. */
async function until(check, what, ms = 60_000) {
  for (const end = Date.now() + ms; ; await sleep(50)) {
    const answer = await check();
    if (answer) return answer;
    if (Date.now() >= end) assert.fail(`timed out waiting for ${what}`);
  }
}

test("a mention opens a run that streams into its thread; replies reach it, across a bridge restart; an approval posts the console link; bots and Slack Connect are ignored", { timeout: 300_000 }, async (t) => {
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  // Accounts on, so an ask parks for a person to approve (with no one to approve, it is refused at once).
  const server = await serve(t, { faux: FAUX, fauxWeb: GATE_WEB, accounts: true, openSetup: true });
  const { api } = server;
  assert.equal((await api("POST", "/agents", agent("helper", { tools: ["web_fetch"] }))).status, 201);
  const made = await api("POST", "/triggers", { name: "slack", source: { kind: "webhook", conversation: true }, target: { kind: "start_run", agent_id: "helper", input: { content: "A message from Slack follows." }, max_cost_usd: 0.5 } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const trigger = made.body;
  const firings = async () => (await api("GET", `/triggers/${trigger.id}/firings`)).body.firings;
  const slack = await fakeSlack(t);
  const origin = server.baseUrl.replace(/\/v2$/, "");
  const config = configOf({
    SLACK_BOT_TOKEN: BOT_TOKEN,
    SLACK_SIGNING_SECRET: SIGNING_SECRET,
    SLACK_API_URL: slack.url,
    AGENTRUN_SLACK_LISTEN: "127.0.0.1:0",
    AGENTRUN_BASE_URL: origin,
    AGENTRUN_API_KEY: server.token,
    AGENTRUN_SLACK_TRIGGER: trigger.id,
    AGENTRUN_SLACK_TRIGGER_SECRET: trigger.signing_secret,
  });
  const lines = [];
  const start = () => startBridge(config, { log: (line) => lines.push(line), sdkLog: "silent" });
  let bridge = await start();
  t.after(() => bridge.close());
  assert.deepEqual(bridge.scope, { team: TEAM, botUserId: BOT_USER, channels: new Set(), dmUsers: new Set() });
  const send = async (fields) => assert.equal((await deliver(bridge.eventsUrl, event(fields))).status, 200);
  const stopped = (n) => until(() => slack.streams().filter((s) => s.stopped).length >= n && slack.streams().filter((s) => s.stopped), `${n} finished streams`);

  // A mention opens a run; Slack sends it twice (app_mention and message), and it fires once.
  const root = "1700000100.000100";
  await send({ type: "app_mention", ts: root, text: `<@${BOT_USER}> say alpha` });
  await send({ ts: root, text: `<@${BOT_USER}> say alpha` });
  const [first] = await stopped(1);
  assert.equal(first.thread_ts, root);
  assert.equal(first.channel, CHANNEL);
  assert.deepEqual([first.recipient_user_id, first.recipient_team_id], [PERSON, TEAM], "the stream is for the person who asked, in their workspace");
  assert.match(first.text, /You said alpha\./);
  const opened = await until(async () => (await firings()).find((f) => f.run_id), "the firing's run");
  const runId = opened.run_id;
  assert.equal((await firings()).length, 1, "the mention sent twice is one firing");

  // A reply in the thread, no mention: the same run, which says both words.
  await send({ ts: "1700000101.000100", thread_ts: root, text: "say beta" });
  const second = (await stopped(2))[1];
  assert.equal(second.thread_ts, root);
  assert.match(second.text, /You said alpha, beta\./);
  assert.doesNotMatch(second.text, /You said alpha\./, "the reply's stretch alone");
  assert.deepEqual((await firings()).map((f) => f.run_id), [runId, runId], "the reply reached the one run");

  // The bridge restarts: its subscriptions are gone; a reply still reaches the run, through the trigger's conversation.
  await bridge.close();
  bridge = await start();
  await send({ ts: "1700000102.000100", thread_ts: root, text: "say gamma" });
  const third = (await stopped(3))[2];
  assert.equal(third.thread_ts, root);
  assert.match(third.text, /You said alpha, beta, gamma\./);
  assert.doesNotMatch(third.text, /You said alpha, beta\./, "nothing from before the restart is posted again");
  assert.ok((await firings()).every((f) => f.run_id === runId), "after the restart too, the one run");

  // Nothing the agent wrote pings anyone: its <!channel>, <@U...>, @U... and link reach Slack escaped.
  for (const stream of slack.streams()) {
    assert.doesNotMatch(stream.text, CONTROL, stream.text);
    assert.match(stream.text, /&lt;!channel&gt;/);
  }
  for (const call of [...slack.of("chat.postMessage"), ...slack.of("chat.update")]) assert.doesNotMatch(`${call.args.text ?? ""}${call.args.markdown_text ?? ""}`, /<!channel>|<@U0PERSON0/);

  // A tool call: a step in the stream, in progress then complete, before the answer.
  const tooled = "1700000150.000100";
  await send({ type: "app_mention", ts: tooled, text: `<@${BOT_USER}> Fetch http://public.example/ once.` });
  const fourth = (await stopped(4)).find((s) => s.thread_ts === tooled);
  assert.deepEqual(fourth.tasks.filter((task) => task.title === "web_fetch").map((task) => task.status), ["in_progress", "complete"], JSON.stringify(fourth.tasks));
  assert.match(fourth.text, /Saw: /);
  const toolRun = (await firings()).find((f) => f.run_id && f.run_id !== runId).run_id;

  // An approval wait: a card in its thread with an "Open in console" URL button to the run.
  assert.equal((await api("PUT", "/settings/tools", { web_fetch: { permission: "ask" } })).status, 200);
  const gated = "1700000200.000100";
  await send({ type: "app_mention", ts: gated, text: `<@${BOT_USER}> Fetch http://public.example/ once.` });
  const card = await until(() => slack.of("chat.postMessage").find((call) => call.args.thread_ts === gated && JSON.stringify(call.args.blocks ?? "").includes("Open in console")), "the approval card");
  const gatedRun = (await firings()).find((f) => f.run_id && f.run_id !== runId && f.run_id !== toolRun).run_id;
  const button = card.args.blocks.flatMap((block) => block.elements ?? []).find((element) => element.type === "button");
  assert.equal(button.url, `${origin}/#/runs/${gatedRun}`);
  assert.equal(button.text.text, "Open in console");
  assert.match(JSON.stringify(card.args.blocks), /web_fetch/);
  assert.equal((await api("GET", `/runs/${gatedRun}`)).body.pending?.kind, "approval");

  // A reply while it waits on the approval: the run refuses it, and the thread says so in one line with the console link.
  await send({ ts: "1700000200.500100", thread_ts: gated, text: "say theta" });
  const refused = await until(() => slack.of("chat.postMessage").find((call) => call.args.thread_ts === gated && /Not delivered:/.test(`${call.args.text ?? ""}${call.args.markdown_text ?? ""}`)), "the not-delivered line");
  const said = `${refused.args.text ?? ""}${refused.args.markdown_text ?? ""}`;
  assert.ok(said.includes(`${origin}/#/runs/${gatedRun}`), said);
  assert.equal((await firings()).filter((f) => f.status === "skipped").length, 1, "recorded skipped, never sent");

  // The bridge restarts, so it holds nothing of the thread; !stop in it still stops the run's turn (it no longer waits on
  // the approval): the trigger's conversation names the run. Nothing is sent to the trigger.
  await bridge.close();
  bridge = await start();
  const conversation = `${TEAM}:${CHANNEL}:${gated}`;
  const kept = (await api("GET", `/triggers/${trigger.id}/conversations/${encodeURIComponent(conversation)}`)).body;
  assert.deepEqual([kept.key, kept.state, kept.run_id], [conversation, "open", gatedRun], "the server keeps the thread's run");
  const sentBefore = (await firings()).length;
  await send({ ts: "1700000201.000100", thread_ts: gated, text: "!stop" });
  await until(async () => (await api("GET", `/runs/${gatedRun}`)).body.pending?.kind === "stopped", "the run stopped");
  assert.equal((await firings()).length, sentBefore, "!stop is not a message to the run");

  // !stop in a thread whose conversation the trigger never opened: one line, and nothing stopped or sent.
  const unopened = "1700000250.000100";
  await send({ ts: "1700000251.000100", thread_ts: unopened, text: "!stop" });
  await until(() => slack.of("chat.postMessage").find((call) => call.args.thread_ts === unopened && /no run to stop/.test(`${call.args.text ?? ""}${call.args.markdown_text ?? ""}`)), "the nothing-to-stop line");
  assert.equal((await firings()).length, sentBefore, "a !stop with no run is not sent either");

  // Ignored, nothing fired: another bot, our own bot, a Slack Connect member's mention, an edit.
  const before = (await firings()).length;
  await send({ ts: "1700000300.000100", thread_ts: root, subtype: "bot_message", bot_id: "B0OTHERBOT", user: undefined, text: "say delta" });
  await send({ ts: "1700000301.000100", thread_ts: root, user: BOT_USER, text: "say epsilon" });
  await send({ type: "app_mention", ts: "1700000302.000100", user: "U0EXTERNAL", user_team: OTHER_TEAM, team: OTHER_TEAM, text: `<@${BOT_USER}> say zeta` });
  await send({ ts: "1700000303.000100", thread_ts: root, subtype: "message_changed", message: { type: "message", user: PERSON, ts: "1700000101.000100", thread_ts: root, text: "say eta", edited: { user: PERSON, ts: "1700000303.000100" } } });
  await sleep(1_500);
  assert.equal((await firings()).length, before, "none of them fired");
  assert.deepEqual(lines.filter((line) => !/timeline/.test(line)), [], "the bridge said nothing went wrong");
});
