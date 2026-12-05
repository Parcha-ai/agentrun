// What the agent wrote, made safe to post. Slack reads `<...>` in message text as a control sequence (`<!channel>`,
// `<@U123>`, `<https://x|label>`), and the Chat SDK turns a bare `@name` into `<@name>` on the way out (its
// linkBareMentionNames) and a known person's display name into their id (resolveOutgoingMentions). So every string an
// agent or a run wrote goes through `slackSafe` before it reaches the SDK: `&`, `<` and `>` become Slack's escapes, and
// an `@` before a word gets a word joiner (U+2060) after it, invisible, which neither the SDK's mention scan nor Slack
// reads as a mention. Nothing the agent writes can ping a person, a channel or a user group.
import { escapeSlackText } from "@chat-adapter/slack/format";

const WORD_JOINER = "⁠";

/** `text` as Slack text that pings nobody: `& < >` escaped, every `@` before a word character defanged. A prefix of a
 *  text maps to a prefix of its safe form, so a stream can be made safe chunk by chunk (safeDelta). */
export function slackSafe(text: string): string {
  return escapeSlackText(text).replace(/@(?=[\p{L}\p{N}_])/gu, `@${WORD_JOINER}`);
}

/** The safe form of `whole` past the safe form of `before`, which `whole` starts with: what a stream that has sent
 *  `before` sends next. Empty when `whole` does not extend `before`. */
export function safeDelta(before: string, whole: string): string {
  if (!whole.startsWith(before)) return "";
  const sent = slackSafe(before);
  const next = slackSafe(whole);
  return next.startsWith(sent) ? next.slice(sent.length) : "";
}

/** One line of `text` at most `max` characters long, for a status or a task title: line breaks become spaces. */
export function oneLine(text: string, max = 150): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
