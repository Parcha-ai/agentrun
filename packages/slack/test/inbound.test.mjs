// What a Slack message asks of AgentRun (inbound.ts): its conversation and firing keys, whether it may open a run, the
// text the run is told, and every message the bridge ignores: bots (ours too), edits, another workspace (Slack Connect),
// channels outside the allow-list, DMs from people outside theirs, and the channel's own talk.
import assert from "node:assert/strict";
import { test } from "node:test";
import { inbound, textOf } from "../dist/index.js";

const TEAM = "T0EXAMPLE1";
const BOT = "U0BOTUSER1";
const scope = (extra = {}) => ({ team: TEAM, botUserId: BOT, channels: new Set(), dmUsers: new Set(), ...extra });
const message = (extra = {}) => ({ type: "message", channel: "C0CHANNEL1", channel_type: "channel", team: TEAM, user: "U0PERSON01", ts: "1700000001.000100", text: `<@${BOT}> summarise the open issues`, ...extra });

test("a top-level mention opens its own thread's conversation: team:channel:ts, keyed slack-team:channel:ts, the mention taken out", () => {
  assert.deepEqual(inbound(message(), scope(), true), {
    send: { conversation: `${TEAM}:C0CHANNEL1:1700000001.000100`, webhookId: `slack-${TEAM}:C0CHANNEL1:1700000001.000100`, opens: true, text: "summarise the open issues", user: "U0PERSON01", channel: "C0CHANNEL1", team: TEAM, stop: false },
  });
});

test("a reply in a thread is the thread's conversation, keyed by its own ts; with no mention it only continues (opens false)", () => {
  const reply = inbound(message({ ts: "1700000009.000200", thread_ts: "1700000001.000100", text: "and the closed ones" }), scope(), false);
  assert.equal(reply.send.conversation, `${TEAM}:C0CHANNEL1:1700000001.000100`);
  assert.equal(reply.send.webhookId, `slack-${TEAM}:C0CHANNEL1:1700000009.000200`);
  assert.equal(reply.send.opens, false);
  assert.equal(reply.send.text, "and the closed ones");
  // A mention in a reply may open one, read from the text when the SDK did not flag it.
  assert.equal(inbound(message({ ts: "1700000010.000300", thread_ts: "1700000001.000100", text: `<@${BOT}|agentrun-dev> start over` }), scope(), false).send.opens, true);
});

test("the same message twice (app_mention and message) makes the same keys: one firing", () => {
  const a = inbound({ ...message(), type: "app_mention" }, scope(), true);
  const b = inbound(message(), scope(), true);
  assert.equal(a.send.webhookId, b.send.webhookId);
  assert.equal(a.send.conversation, b.send.conversation);
});

test("ignored: bots, our own bot, edits, system subtypes, another workspace or a Slack Connect member, the channel's own talk, an empty mention", () => {
  const cases = {
    "a bot": message({ bot_id: "B0OTHERBOT", subtype: "bot_message" }),
    "a bot without subtype": message({ bot_id: "B0OTHERBOT" }),
    "our own bot": message({ user: BOT }),
    "an edit": message({ subtype: "message_changed" }),
    "an edited message": message({ edited: { user: "U0PERSON01", ts: "1700000002.000000" } }),
    "a join": message({ subtype: "channel_join" }),
    "another workspace": message({ team: "T0OTHER001" }),
    "a Slack Connect member": message({ user_team: "T0OTHER001" }),
    "a shared channel's source": message({ source_team: "T0OTHER001" }),
    "the channel's own talk": message({ text: "lunch?" }),
    "an empty mention": message({ text: `<@${BOT}>` }),
    "no user": message({ user: undefined }),
  };
  for (const [what, event] of Object.entries(cases)) assert.ok("ignore" in inbound(event, scope(), what !== "the channel's own talk"), what);
});

test("the channel allow-list: empty answers any channel; set, only its channels", () => {
  assert.ok("send" in inbound(message(), scope(), true));
  assert.ok("send" in inbound(message(), scope({ channels: new Set(["C0CHANNEL1"]) }), true));
  assert.match(inbound(message(), scope({ channels: new Set(["C0ELSEWHERE"]) }), true).ignore, /allow-list/);
});

test("DMs: none by default; from a person on the DM allow-list, each opens (no mention needed)", () => {
  const dm = message({ channel: "D0DIRECT01", channel_type: "im", text: "what changed today?" });
  assert.match(inbound(dm, scope(), false).ignore, /DM/);
  const taken = inbound(dm, scope({ dmUsers: new Set(["U0PERSON01"]) }), false);
  assert.equal(taken.send.opens, true);
  assert.equal(taken.send.conversation, `${TEAM}:D0DIRECT01:1700000001.000100`);
  assert.match(inbound({ ...dm, user: "U0STRANGER" }, scope({ dmUsers: new Set(["U0PERSON01"]) }), false).ignore, /DM/);
  // The channel allow-list is for channels: a DM from an allowed person is taken with it set.
  assert.ok("send" in inbound(dm, scope({ dmUsers: new Set(["U0PERSON01"]), channels: new Set(["C0CHANNEL1"]) }), false));
});

test("!stop is a stop, not a message", () => {
  assert.equal(inbound(message({ ts: "1700000003.000100", thread_ts: "1700000001.000100", text: "!stop" }), scope(), false).send.stop, true);
  assert.equal(inbound(message({ text: `<@${BOT}> !STOP` }), scope(), true).send.stop, true);
  assert.equal(inbound(message({ text: `<@${BOT}> don't !stop yet` }), scope(), true).send.stop, false);
});

test("the text the run is told: Slack's markup read back, the bot's mention gone, others' kept as @id", () => {
  assert.equal(textOf(`<@${BOT}> ask <@U0PERSON02> about <https://example.com/x|the doc> &amp; &lt;this&gt;`, BOT), "ask @U0PERSON02 about [the doc](https://example.com/x) & <this>");
});
