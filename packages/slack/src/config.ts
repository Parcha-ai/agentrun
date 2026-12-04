// The bridge's settings, from the environment. A missing one is named, with where it comes from, all at once.
import { idsOf } from "./inbound.js";

export interface Config {
  /** The bot token (xoxb-...). */
  botToken: string;
  /** Socket Mode, on the app-level token (xapp-...); or HTTP, Slack's Events API signed with the signing secret. */
  mode: { kind: "socket"; appToken: string } | { kind: "http"; signingSecret: string; host: string; port: number };
  /** The AgentRun address (the console's) and its API key. */
  agentrunUrl: string;
  apiKey: string;
  /** The webhook trigger the bridge sends to, and its signing secret. */
  triggerId: string;
  triggerSecret: string;
  /** Channels it answers in (empty: any it is in), and who may DM it (empty: nobody). */
  channels: Set<string>;
  dmUsers: Set<string>;
  /** Slack's Web API base, when it is not Slack's own (SLACK_API_URL): GovSlack, or a test's fake. */
  slackApiUrl?: string;
}

export class ConfigError extends Error {}

/** Where HTTP mode listens unless AGENTRUN_SLACK_LISTEN says: this machine only, behind whatever proxy gives it HTTPS. */
const LOOPBACK = "127.0.0.1"; // key-gate: loopback-rule the default listen host, this machine only
const DEFAULT_PORT = 3000;
export const DEFAULT_LISTEN = `${LOOPBACK}:${DEFAULT_PORT}`;
/** The address of an AgentRun started on this machine, as its installer starts it. */
const LOCAL_AGENTRUN = "http://127.0.0.1:7340"; // key-gate: loopback-rule the default address of the server started on this machine, named in a hint

/** Where each required setting comes from, said when it is missing. */
const WHERE = new Map<string, string>([
  ["SLACK_BOT_TOKEN", "the Bot User OAuth Token (xoxb-...) from your Slack app's OAuth & Permissions page"],
  ["AGENTRUN_BASE_URL", `your AgentRun's address, as you open its console (${LOCAL_AGENTRUN} for one on this machine)`],
  ["AGENTRUN_API_KEY", "an API key of that AgentRun (Settings → AgentRun API keys in its console)"],
  ["AGENTRUN_SLACK_TRIGGER", "the id of the webhook trigger made for Slack, with conversation on (Triggers in the console)"],
  ["AGENTRUN_SLACK_TRIGGER_SECRET", "that trigger's signing secret, shown once when it was made (whsec_...)"],
]);

/** The settings in `env`, or a ConfigError naming each one missing or wrong. */
export function configOf(env: Record<string, string | undefined>): Config {
  const problems: string[] = [];
  const need = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) problems.push(`${name} is not set: it is ${WHERE.get(name)}.`);
    return value ?? "";
  };
  const botToken = need("SLACK_BOT_TOKEN");
  const appToken = env.SLACK_APP_TOKEN?.trim();
  const signingSecret = env.SLACK_SIGNING_SECRET?.trim();
  if (!appToken && !signingSecret) {
    problems.push("Neither SLACK_APP_TOKEN nor SLACK_SIGNING_SECRET is set: set SLACK_APP_TOKEN, the app-level token (xapp-...) with connections:write from your Slack app's Basic Information page, for Socket Mode; or SLACK_SIGNING_SECRET, from the same page, to take Slack's events over HTTP.");
  }
  const agentrunUrl = need("AGENTRUN_BASE_URL");
  if (agentrunUrl && !(URL.canParse(agentrunUrl) && /^https?:$/.test(new URL(agentrunUrl).protocol))) problems.push("AGENTRUN_BASE_URL is not an http or https URL.");
  const apiKey = need("AGENTRUN_API_KEY");
  const triggerId = need("AGENTRUN_SLACK_TRIGGER");
  const triggerSecret = need("AGENTRUN_SLACK_TRIGGER_SECRET");
  let host = LOOPBACK;
  let port = DEFAULT_PORT;
  const listen = env.AGENTRUN_SLACK_LISTEN?.trim();
  if (listen) {
    const match = /^(?:(.+):)?(\d{1,5})$/.exec(listen);
    if (!match || Number(match[2]) > 65535) problems.push(`AGENTRUN_SLACK_LISTEN is HOST:PORT or PORT (default ${DEFAULT_LISTEN}).`);
    else {
      host = match[1]?.replace(/^\[|\]$/g, "") ?? host;
      port = Number(match[2]);
    }
  }
  if (problems.length) throw new ConfigError(`The Slack bridge cannot start:\n${problems.map((line) => `  - ${line}`).join("\n")}`);
  return {
    botToken,
    mode: appToken ? { kind: "socket", appToken } : { kind: "http", signingSecret: signingSecret!, host, port },
    agentrunUrl,
    apiKey,
    triggerId,
    triggerSecret,
    channels: idsOf(env.AGENTRUN_SLACK_CHANNELS),
    dmUsers: idsOf(env.AGENTRUN_SLACK_DM_USERS),
    ...(env.SLACK_API_URL?.trim() ? { slackApiUrl: env.SLACK_API_URL.trim() } : {}),
  };
}
