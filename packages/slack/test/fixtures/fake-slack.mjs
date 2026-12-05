// A fake of Slack for the bridge's tests, on loopback. Its Web API (the SDK's `apiUrl`) records every call, by method,
// with its arguments read back from the form or JSON body the Web API client sends: auth.test names the example
// workspace and bot for the one bot token it knows, users.info names a person, chat.postMessage / chat.update /
// chat.startStream / appendStream / stopStream answer with a message ts, assistant.threads.setStatus and
// agents.sessions.setStatus answer ok, and any other method answers `unknown_method`. `event()` builds an Events API
// callback, and `deliver()` signs it with the signing secret, as Slack does (v0, HMAC-SHA256 of `v0:{ts}:{body}`), and
// POSTs it to the bridge.
import { createHmac } from "node:crypto";
import { createServer } from "node:http";

export const TEAM = "T0EXAMPLE1";
export const OTHER_TEAM = "T0OTHER001";
export const BOT_USER = "U0BOTUSER1";
export const BOT_ID = "B0BOTID001";
/** No Slack token's shape: the bridge sends it as it is given, and this fake takes only it. */
export const BOT_TOKEN = "not-a-secret";
export const SIGNING_SECRET = "not-a-secret";
export const PERSON = "U0PERSON01";
export const CHANNEL = "C0CHANNEL1";

/** The fake Web API, on its own port; closed when `t` ends. */
export async function fakeSlack(t) {
  const calls = [];
  let tick = 1_700_000_000;
  const nextTs = () => `${++tick}.000100`;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let args = {};
      if (/json/.test(req.headers["content-type"] ?? "")) args = text ? JSON.parse(text) : {};
      else {
        for (const [key, value] of new URLSearchParams(text)) {
          try {
            args[key] = /^[[{]/.test(value) ? JSON.parse(value) : value;
          } catch {
            args[key] = value;
          }
        }
      }
      const method = new URL(req.url, "http://slack").pathname.replace(/^\/api\//, "");
      const known = req.headers.authorization === `Bearer ${BOT_TOKEN}`;
      const call = { method, args, authorized: known };
      calls.push(call);
      const reply = (json) => void ((call.answer = json), res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(json)));
      if (!known) return reply({ ok: false, error: "invalid_auth" });
      switch (method) {
        case "auth.test":
          return reply({ ok: true, team_id: TEAM, team: "Example", user_id: BOT_USER, user: "agentrun-dev", bot_id: BOT_ID });
        case "users.info":
          return reply({ ok: true, user: { id: args.user, name: `person-${args.user}`, is_bot: false, profile: { display_name: `person-${args.user}`, real_name: "A Person" } } });
        case "chat.postMessage":
        case "chat.startStream":
          return reply({ ok: true, channel: args.channel, ts: nextTs(), message: { text: args.text ?? "" } });
        case "chat.update":
        case "chat.appendStream":
        case "chat.stopStream":
          return reply({ ok: true, channel: args.channel, ts: args.ts });
        case "assistant.threads.setStatus":
        case "agents.sessions.setStatus":
          return reply({ ok: true });
        default:
          return reply({ ok: false, error: "unknown_method" });
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (server.close(resolve), server.closeAllConnections())));
  return {
    url: `http://127.0.0.1:${server.address().port}/api/`,
    calls,
    /** The calls of `method`, in order. */
    of: (method) => calls.filter((call) => call.method === method),
    /** Each native stream, in the order it started: its thread, who it is for, its text and task chunks as appended,
     *  and whether it stopped. */
    streams() {
      const byTs = new Map();
      for (const call of calls) {
        if (call.method === "chat.startStream" && call.answer?.ok) byTs.set(call.answer.ts, { channel: call.args.channel, thread_ts: call.args.thread_ts, recipient_user_id: call.args.recipient_user_id, recipient_team_id: call.args.recipient_team_id, text: "", tasks: [], stopped: false });
        const stream = byTs.get(call.method === "chat.startStream" ? call.answer?.ts : call.args.ts);
        if (!stream || !["chat.startStream", "chat.appendStream", "chat.stopStream"].includes(call.method)) continue;
        if (typeof call.args.markdown_text === "string") stream.text += call.args.markdown_text;
        for (const chunk of Array.isArray(call.args.chunks) ? call.args.chunks : []) {
          if (chunk.type === "markdown_text") stream.text += chunk.text;
          if (chunk.type === "task_update") stream.tasks.push(chunk);
        }
        if (call.method === "chat.stopStream") stream.stopped = true;
      }
      return [...byTs.values()];
    },
  };
}

let eventSeq = 0;
/** An Events API callback for the message `event` (its team and channel filled in). */
export function event(fields) {
  const inner = { type: "message", channel: CHANNEL, channel_type: "channel", team: TEAM, user: PERSON, ...fields };
  return {
    token: "unused",
    team_id: TEAM,
    api_app_id: "A0APP00001",
    type: "event_callback",
    event_id: `Ev${String(++eventSeq).padStart(8, "0")}`,
    event_time: Math.floor(Date.now() / 1000),
    authorizations: [{ team_id: TEAM, user_id: BOT_USER, is_bot: true }],
    event: inner,
  };
}

/** `payload` POSTed to the bridge's events URL, signed with the signing secret: Slack's answer to it. */
export async function deliver(eventsUrl, payload, secret = SIGNING_SECRET) {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
  return fetch(eventsUrl, { method: "POST", headers: { "content-type": "application/json", "x-slack-request-timestamp": timestamp, "x-slack-signature": signature }, body });
}
