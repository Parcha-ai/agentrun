// A Slack message, read as what it asks of AgentRun, or why it is ignored. Pure: the bridge hands it the event the Chat
// SDK received and the workspace it runs in.
//
// A thread is a conversation: `team:channel:thread_ts` (a top-level message is its own thread's root, its `ts`). Each
// message is one firing, keyed `slack-team:channel:ts`, so Slack's retries, and a mention that arrives both as
// `app_mention` and as `message`, fire once. A mention (or a DM from a person on the allow-list) may open a run; a
// reply with no mention only continues one the thread already has.
import { slackMrkdwnToMarkdown } from "@chat-adapter/slack/format";

/** The fields of a Slack message event the bridge reads. */
export interface SlackMessageEvent {
  type?: string;
  subtype?: string;
  user?: string;
  bot_id?: string;
  bot_profile?: unknown;
  team?: string;
  user_team?: string;
  source_team?: string;
  channel?: string;
  channel_type?: string;
  ts?: string;
  thread_ts?: string;
  text?: string;
  edited?: unknown;
}

/** Where the bridge runs: its workspace and bot user, and who may reach it. */
export interface Scope {
  /** The workspace the bot is installed in (auth.test's team_id). */
  team: string;
  /** The bot's own user id (auth.test's user_id). */
  botUserId: string;
  /** Channels the bridge answers in; empty: any channel the bot is in. */
  channels: ReadonlySet<string>;
  /** People who may DM the bot; empty: no DMs. */
  dmUsers: ReadonlySet<string>;
}

/** A message to send to AgentRun's trigger. */
export interface Inbound {
  /** The thread's conversation key, `team:channel:thread_ts`. */
  conversation: string;
  /** The firing's key (the request's webhook-id), `slack-team:channel:ts`. */
  webhookId: string;
  /** Whether it may open a run when the thread has none: a mention or a DM. */
  opens: boolean;
  /** What the person wrote, the bot's mention taken out, as markdown. */
  text: string;
  user: string;
  channel: string;
  team: string;
  /** `!stop`: stop the thread's run rather than message it. */
  stop: boolean;
}

export type Verdict = { ignore: string } | { send: Inbound };

/** Message subtypes that carry a person's words: everything else (joins, topic changes, edits, deletes, bots) is not. */
const PERSON_SUBTYPES = new Set(["file_share", "thread_broadcast", "me_message"]);
/** What a conversation key and a webhook-id may hold (the trigger's contract: `[A-Za-z0-9:._-]`). */
const KEY_PART = /^[A-Za-z0-9._-]{1,64}$/;

/** The bot's own mention, `<@BOT>` or `<@BOT|name>`, wherever it is in `text`. */
const mentionOf = (botUserId: string) => new RegExp(`<@${botUserId.replace(/[^A-Za-z0-9_]/g, "")}(?:\\|[^<>]*)?>`, "gi");

/** What the person asked, as markdown: the bot's mention taken out, Slack's markup read back (links, mentions of others
 *  as @id, escapes undone). */
export function textOf(raw: string, botUserId: string): string {
  return slackMrkdwnToMarkdown(raw.replace(mentionOf(botUserId), " ")).replace(/[ \t]+/g, " ").trim();
}

/** Whether `raw` mentions the bot. */
export const mentions = (raw: string | undefined, botUserId: string): boolean => raw !== undefined && mentionOf(botUserId).test(raw);

/** What `event` asks of AgentRun, or why it is ignored. `addressed`: the SDK read it as a mention of the bot. */
export function inbound(event: SlackMessageEvent, scope: Scope, addressed: boolean): Verdict {
  if (event.subtype !== undefined && !PERSON_SUBTYPES.has(event.subtype)) return { ignore: `subtype ${event.subtype}` };
  if (event.bot_id !== undefined || event.bot_profile !== undefined) return { ignore: "a bot" };
  if (!event.user) return { ignore: "no user" };
  if (event.user === scope.botUserId) return { ignore: "our own bot" };
  if (event.edited !== undefined) return { ignore: "an edit" };
  // A Slack Connect member, or an event from another workspace: the author's team is not ours.
  const teams = [event.user_team, event.source_team, event.team].filter((team): team is string => typeof team === "string" && team !== "");
  if (teams.some((team) => team !== scope.team)) return { ignore: "another workspace" };
  const { channel, ts } = event;
  if (!channel || !ts) return { ignore: "no channel or ts" };
  const root = event.thread_ts || ts;
  if (![scope.team, channel, root, ts].every((part) => KEY_PART.test(part))) return { ignore: "an id outside the key's characters" };
  const dm = event.channel_type === "im" || channel.startsWith("D");
  if (dm) {
    if (!scope.dmUsers.has(event.user)) return { ignore: "a DM from someone not on the DM allow-list" };
  } else if (scope.channels.size > 0 && !scope.channels.has(channel)) {
    return { ignore: "a channel not on the allow-list" };
  }
  const reply = event.thread_ts !== undefined && event.thread_ts !== ts;
  const mentioned = addressed || mentions(event.text, scope.botUserId);
  // A message that neither addresses the bot nor replies in a thread is the channel's own talk.
  if (!dm && !mentioned && !reply) return { ignore: "not addressed to the bot" };
  const text = textOf(event.text ?? "", scope.botUserId);
  if (text === "") return { ignore: "no text" };
  return {
    send: {
      conversation: `${scope.team}:${channel}:${root}`,
      webhookId: `slack-${scope.team}:${channel}:${ts}`,
      opens: dm || mentioned,
      text,
      user: event.user,
      channel,
      team: scope.team,
      stop: /^!stop$/i.test(text),
    },
  };
}

/** The list in an allow-list variable: ids split on commas or spaces. */
export const idsOf = (value: string | undefined): Set<string> => new Set((value ?? "").split(/[\s,]+/).filter(Boolean));
