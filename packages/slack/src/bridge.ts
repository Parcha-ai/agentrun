// The bridge: the Chat SDK's Slack adapter (Socket Mode, or HTTP with Slack's signed events) on one side, AgentRun's
// webhook trigger and run API on the other. Every message the SDK hands a handler is read (inbound.ts); one that asks
// something of AgentRun is sent to the trigger, which opens the thread's run or messages the one it has; the run it
// reaches is then followed into the thread (follower.ts). The SDK's thread subscriptions live in memory, so after a
// restart a reply in an old thread comes to the catch-all handler: it is sent with opens false, and the trigger, which
// keeps each thread's run, says which run it reached. The bridge keeps no thread's run: !stop reads it from the trigger.
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createSlackAdapter, type SlackAdapter } from "@chat-adapter/slack";
import { createMemoryState } from "@chat-adapter/state-memory";
import { Chat, type Message, type Thread } from "chat";
import { AgentRunLink } from "./agentrun.js";
import type { Config } from "./config.js";
import { oneLine, slackSafe } from "./escape.js";
import { Followers } from "./follower.js";
import { inbound, type Scope, type SlackMessageEvent } from "./inbound.js";

export interface BridgeOptions {
  /** Where the bridge's own lines go (default: stderr). */
  log?: (line: string) => void;
  /** The fetch AgentRun is reached with. */
  fetch?: typeof fetch;
  /** The Chat SDK's log level (default "warn"). */
  sdkLog?: "silent" | "error" | "warn" | "info" | "debug";
}

export interface Bridge {
  /** The workspace and bot it runs as, from Slack's auth.test. */
  readonly scope: Scope;
  /** In HTTP mode, the address Slack's events go to (its path is /slack/events). */
  readonly eventsUrl?: string;
  close(): Promise<void>;
}

/** The longest Slack event body read. */
const MAX_BODY = 1 << 20;
/** How long a message's firing may wait to reach its run before the thread is told it is queued. */
const QUEUED_AFTER_MS = 60_000;

const bodyOf = (req: IncomingMessage): Promise<Buffer | undefined> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        resolve(undefined);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });

export async function startBridge(config: Config, options: BridgeOptions = {}): Promise<Bridge> {
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const link = new AgentRunLink({ url: config.agentrunUrl, apiKey: config.apiKey, triggerId: config.triggerId, secret: config.triggerSecret, ...(options.fetch ? { fetch: options.fetch } : {}) });
  const adapter: SlackAdapter = createSlackAdapter({
    botToken: config.botToken,
    ...(config.mode.kind === "socket" ? { mode: "socket" as const, appToken: config.mode.appToken } : { signingSecret: config.mode.signingSecret }),
    ...(config.slackApiUrl ? { apiUrl: config.slackApiUrl } : {}),
    // The app declares Slack's agent experience (manifest.json's agent_view): threads, status and streaming as an agent's.
    agentView: true,
    sessionTitle: false,
    // A rate-limited call fails after a few tries rather than holding a stream for half an hour.
    webClientOptions: { retryConfig: { retries: 3 }, timeout: 20_000 },
  });
  // Who the bot is, before anything is taken: its own messages and other workspaces' are told apart by it.
  const auth = await adapter.webClient.auth.test().catch((error: Error & { data?: { error?: string } }) => {
    throw new Error(`Slack refused SLACK_BOT_TOKEN (${error.data?.error ?? error.message}): copy the Bot User OAuth Token from your Slack app's OAuth & Permissions page.`);
  });
  if (typeof auth.team_id !== "string" || typeof auth.user_id !== "string") throw new Error("Slack's auth.test named no team or bot user for SLACK_BOT_TOKEN.");
  const scope: Scope = { team: auth.team_id, botUserId: auth.user_id, channels: config.channels, dmUsers: config.dmUsers };
  const chat = new Chat({
    userName: typeof auth.user === "string" ? auth.user : "agentrun",
    adapters: { slack: adapter },
    state: createMemoryState(),
    // Each message is a quick request to AgentRun, and AgentRun orders a thread's messages: none waits on another.
    concurrency: "concurrent",
    logger: options.sdkLog ?? "warn",
  });
  const followers = new Followers(link, log);
  /** Aborted at close: a message still waiting to reach its run stops waiting. */
  const closing = new AbortController();

  const handle = async (thread: Thread, message: Message, addressed: boolean): Promise<void> => {
    const verdict = inbound(message.raw as SlackMessageEvent, scope, addressed);
    if ("ignore" in verdict) return;
    const sent = verdict.send;
    if (sent.stop) {
      // The thread's run is the trigger's answer, the same before and after a restart.
      try {
        const { state, run_id: runId } = await link.conversation(sent.conversation, closing.signal);
        if (state !== "open" || !runId) return void (await thread.post("This thread has no run to stop."));
        await link.client.runs.stop(runId);
      } catch (error) {
        await thread.post(`Could not stop the run: ${slackSafe(oneLine((error as Error).message, 300))}`);
      }
      return;
    }
    let firing;
    try {
      firing = await link.send(sent);
    } catch (error) {
      log(`${sent.conversation}: ${(error as Error).message}`);
      await thread.post(`AgentRun did not take that: ${slackSafe(oneLine((error as Error).message, 300))}`);
      return;
    }
    // Taken before (Slack sent it again): its run is already followed.
    if (!firing) return;
    let reached;
    try {
      reached = await link.runOf(firing, { timeoutMs: QUEUED_AFTER_MS, signal: closing.signal });
      if (reached.firing.status === "due") {
        // Still waiting: for room under the trigger's max_active_runs, or a try again after a busy server. Said once, and
        // read until AgentRun settles it, for as long as that takes.
        const why = oneLine(reached.firing.reason ?? "AgentRun has not started it yet", 300).replace(/\.+$/, "");
        await thread.post(`Queued: ${slackSafe(why)}. It goes on once AgentRun has room, and shows here.`);
        reached = await link.runOf(reached.firing, { signal: closing.signal });
        if (reached.firing.status === "due") return;
      }
    } catch (error) {
      // AgentRun took the message, but its firing can no longer be read (runOf rides out an unreachable or busy server):
      // its run may still start, unseen here, so the thread is told once where to find it.
      log(`${sent.conversation}: reading its firing failed: ${(error as Error).message}`);
      const where = firing.run_id ? link.consoleUrl(firing.run_id) : link.triggerUrl();
      await thread.post(`I lost track of that message (${slackSafe(oneLine((error as Error).message, 300))}). <${where}|Open it in the console>.`);
      return;
    }
    // Skipped: a reply in a thread with no run ("no conversation") is no one's business; any other skip (the run waits on
    // an approval, or takes no messages now) is said, since the message did not reach the run.
    if (reached.firing.status === "skipped") {
      if (reached.firing.reason === "no conversation") return;
      const why = oneLine(reached.firing.reason ?? "the run did not take it", 300).replace(/\.+$/, "");
      // A skipped firing names no run; the hook's answer did, at once, for a continuation, else the trigger's conversation.
      const refusing = reached.runId ?? firing.run_id ?? (await link.conversation(sent.conversation, closing.signal).catch(() => undefined))?.run_id;
      const where = refusing ? ` <${link.consoleUrl(refusing)}|Open it in the console>.` : "";
      await thread.post(`Not delivered: ${slackSafe(why)}.${where}`);
      return;
    }
    if (!reached.runId) {
      if (reached.firing.status === "failed") await thread.post(`AgentRun could not start a run: ${slackSafe(oneLine(reached.firing.error?.message ?? reached.firing.reason ?? "no reason given", 300))}`);
      return;
    }
    await thread.subscribe();
    // When the server took the message, on its clock and to the millisecond (`nominal_at` is cut to the second): the run's
    // rows from before it are an earlier message's.
    const since = Date.parse(firing.at) || Date.parse(firing.nominal_at);
    // A run this bridge has not followed may have been followed before it restarted: one older than the message shows only
    // what the message brings.
    let picked = false;
    if (!followers.knows(reached.runId)) {
      try {
        picked = (await link.runCreatedAt(reached.runId, closing.signal)) < since;
      } catch (error) {
        if (closing.signal.aborted) return;
        // The run took the message but cannot be read: said once, with the run's link, rather than left unanswered.
        log(`${sent.conversation}: reading run ${reached.runId} failed: ${(error as Error).message}`);
        await thread.post(`I lost track of that message (${slackSafe(oneLine((error as Error).message, 300))}). <${link.consoleUrl(reached.runId)}|Open it in the console>.`);
        return;
      }
    }
    followers.follow(reached.runId, thread, { since, picked });
  };
  const handled = (addressed: (message: Message) => boolean) => async (thread: Thread, message: Message) => {
    try {
      await handle(thread, message, addressed(message));
    } catch (error) {
      log(`a message in ${thread.id} failed: ${(error as Error).message}`);
    }
  };
  chat.onNewMention(handled(() => true));
  chat.onSubscribedMessage(handled((message) => message.isMention === true));
  chat.onDirectMessage(handled(() => true));
  // Everything else: a reply in a thread this bridge holds no subscription for (it restarted). The trigger knows the
  // thread's run, if it has one; a message that is not a reply is ignored by inbound().
  chat.onNewMessage(/[\s\S]*/, handled(() => false));
  await chat.initialize();

  let server: Server | undefined;
  let eventsUrl: string | undefined;
  if (config.mode.kind === "http") {
    const { host, port } = config.mode;
    server = createServer(async (req, res) => {
      try {
        const path = new URL(req.url ?? "/", "http://bridge").pathname;
        if (req.method === "GET" && path === "/health") return void res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
        if (req.method !== "POST" || path !== "/slack/events") return void res.writeHead(404).end();
        const body = await bodyOf(req);
        if (body === undefined) return void res.writeHead(413).end();
        const headers = new Headers();
        for (const [name, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(name, value);
        const response = await chat.webhooks.slack(new Request(`http://bridge${req.url}`, { method: "POST", headers, body: new Uint8Array(body) }), {
          waitUntil: (task: Promise<unknown>) => void task.catch((error: Error) => log(`a Slack event failed: ${error.message}`)),
        });
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
      } catch (error) {
        log(`a Slack request failed: ${(error as Error).message}`);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      }
    });
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(port, host, () => resolve());
    });
    const address = server.address();
    const shown = typeof address === "object" && address ? address : { address: host, port };
    eventsUrl = `http://${shown.address.includes(":") ? `[${shown.address}]` : shown.address}:${shown.port}/slack/events`;
  }

  return {
    scope,
    ...(eventsUrl ? { eventsUrl } : {}),
    async close() {
      closing.abort();
      if (server) await new Promise<void>((resolve) => (server!.close(() => resolve()), server!.closeAllConnections()));
      await followers.close();
      await chat.shutdown();
    },
  };
}
