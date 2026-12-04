// @parcha/agentrun-slack: an AgentRun agent in Slack, on the Chat SDK (the `chat` package) and AgentRun's public API.
export { startBridge, type Bridge, type BridgeOptions } from "./bridge.js";
export { configOf, ConfigError, type Config } from "./config.js";
export { AgentRunLink, signatureOf, type Conversation, type Firing } from "./agentrun.js";
export { inbound, textOf, type Inbound, type Scope, type SlackMessageEvent, type Verdict } from "./inbound.js";
export { Projection, rest, type Action, type Page, type Row } from "./projection.js";
export { safeDelta, slackSafe } from "./escape.js";
