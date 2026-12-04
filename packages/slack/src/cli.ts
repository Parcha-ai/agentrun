#!/usr/bin/env node
// agentrun-slack (and `agentrun slack bridge`): the bridge, configured from the environment (README.md says each variable),
// until Ctrl-C or a SIGTERM. A setting that is missing is named, with where to find it, and the exit is 2; a bridge that
// cannot start (Slack refused the token, the port is taken) says why, and the exit is 1.
import { startBridge } from "./bridge.js";
import { ConfigError, DEFAULT_LISTEN, configOf } from "./config.js";

const USAGE = `Usage: agentrun-slack

Puts an AgentRun agent in Slack: a mention starts a run, its progress streams into the thread, and replies in the
thread steer it. Configured from the environment:
  SLACK_BOT_TOKEN                 the bot token (xoxb-...)
  SLACK_APP_TOKEN                 the app-level token (xapp-...), for Socket Mode; or
  SLACK_SIGNING_SECRET            the signing secret, to take Slack's events over HTTP at /slack/events
  AGENTRUN_SLACK_LISTEN           HTTP only: HOST:PORT to listen on (default ${DEFAULT_LISTEN})
  AGENTRUN_URL                    your AgentRun's address, as you open its console
  AGENTRUN_API_KEY                an API key of that AgentRun
  AGENTRUN_SLACK_TRIGGER          the webhook trigger's id (made with conversation on)
  AGENTRUN_SLACK_TRIGGER_SECRET   that trigger's signing secret (whsec_...)
  AGENTRUN_SLACK_CHANNELS         optional: the channel ids it answers in (default: any channel it is in)
  AGENTRUN_SLACK_DM_USERS         optional: the user ids that may DM it (default: nobody)`;

async function main(argv: string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) return console.log(USAGE), 0;
  if (argv.length) return console.error(`agentrun-slack takes no arguments, only its environment.\n\n${USAGE}`), 2;
  let config;
  try {
    config = configOf(process.env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    console.error(error.message);
    return 2;
  }
  let bridge;
  try {
    bridge = await startBridge(config);
  } catch (error) {
    console.error(`The Slack bridge could not start: ${(error as Error).message}`);
    return 1;
  }
  const where = bridge.eventsUrl ? `taking Slack's events at ${bridge.eventsUrl}` : "connected to Slack over Socket Mode";
  console.log(`AgentRun's Slack bridge is running in workspace ${bridge.scope.team}, ${where}. Mention the bot in a channel it is in.`);
  await new Promise<void>((resolve) => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => resolve());
  });
  await bridge.close();
  return 0;
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
