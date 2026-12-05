// Nothing an agent writes can ping anyone: slackSafe escapes `& < >` and defangs `@word`, and what it makes stays inert
// through the Chat SDK's own outbound conversion (its SlackFormatConverter turns a bare @name into <@name>, which would
// ping a user id), for the text field and the markdown_text field alike.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SlackFormatConverter } from "@chat-adapter/slack";
import { safeDelta, slackSafe } from "../dist/index.js";

const HOSTILE = "Hi <!channel> and <!here|here>, <@U0PERSON01>, <!subteam^S012345>, @U0PERSON02 @channel @here & <https://evil.example|click> a < b > c";
/** A control sequence Slack would act on: a user, channel, special or group mention, or a link. */
const CONTROL = /<[@#!]|<https?:/;

test("slackSafe escapes & < > and puts a word joiner after an @ before a word", () => {
  assert.equal(slackSafe("a & b < c > d"), "a &amp; b &lt; c &gt; d");
  assert.equal(slackSafe("ask @alice, mail bob@example.com"), "ask @⁠alice, mail bob@⁠example.com");
  assert.equal(slackSafe("@ alone, @@"), "@ alone, @@");
});

test("what slackSafe makes holds no control sequence after the SDK's conversion to text and to markdown_text", () => {
  const safe = slackSafe(HOSTILE);
  const converter = new SlackFormatConverter();
  const asText = converter.toSlackPayload(safe).text;
  const asMarkdown = converter.toSlackPayload({ markdown: safe }).markdown_text;
  for (const [what, out] of Object.entries({ asText, asMarkdown })) {
    assert.doesNotMatch(out, CONTROL, `${what}: ${out}`);
    assert.doesNotMatch(out, /<@?U0PERSON0/, `${what} links no user`);
  }
  // Without it, the same text pings: the SDK links the bare @U0PERSON02, and Slack reads <!channel> as is.
  const raw = converter.toSlackPayload(HOSTILE).text;
  assert.match(raw, /<@U0PERSON02>/);
  assert.match(raw, /<!channel>/);
});

test("safeDelta: a stream made safe chunk by chunk says what the whole made safe says, even with an @ at a chunk's end", () => {
  const chunks = ["Ask @", "U0PERSON02 about a ", "<", "!channel> & more"];
  let sent = "";
  let out = "";
  for (const chunk of chunks) {
    out += safeDelta(sent, sent + chunk);
    sent += chunk;
  }
  assert.equal(out, slackSafe(chunks.join("")));
  assert.equal(safeDelta("abc", "xyz"), "", "nothing for a text that does not extend what was sent");
});
