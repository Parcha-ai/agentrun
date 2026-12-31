// A run of a workspace that waits on a connection, behind a launch hook: the server, its clock, and the hook's host, which
// answers each ask with `host.claim` and brings each wake to its run.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { mintSecret } from "../dist/standard-webhooks.js";
import { isMessageRow } from "../dist/timeline/index.js";
import { agent, follow, scratch, serve, withEnv } from "./support.mjs";
import { armed, fakeClock, hookServer } from "./trigger-support.mjs";

const FAUX_WAKE = new URL("./fixtures/faux-wake.mjs", import.meta.url).pathname;
export const json = (status, body) => (res) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
export const inDays = (days) => new Date(Date.now() + days * 86_400_000).toISOString();
export const CALENDAR = { name: "googlecalendar", event: "calendar_change" };
export const setConnection = (more = {}, connection = CALENDAR) => ["wake", { action: "set", reason: "See what moved.", connection, until: inDays(10), ...more }];

export async function connected(t, { wakes = true, ...more } = {}) {
  withEnv(t, { AGENTRUN_RUN_WAKES: wakes ? "1" : "" });
  const token = randomBytes(24).toString("hex");
  const as = (workspace, more = {}) => ({ authorization: `Bearer ${token}`, "agentrun-workspace": workspace, ...more });
  const host = { claim: json(200, { claimed: true }) };
  let server;
  // The server as it is up now or next: a wake due as it opens reaches the host before `serve` has answered.
  let up;
  const hook = await hookServer(t, (res, sent) => {
    if (sent.kind !== "message") return host.claim(res);
    json(202, {})(res);
    void up.then((now) => now.api("POST", `/runs/${sent.run_id}/messages`, { content: sent.input.content, trigger_firing: { trigger_id: sent.trigger_id, firing_id: sent.firing_id } }, as("org:one")));
  });
  const clock = fakeClock(new Date().toISOString());
  const options = { data: join(await scratch(t), "agents"), triggerClock: clock, faux: FAUX_WAKE, childRuns: {}, apiOnly: true, launchHook: { url: hook.url, secret: mintSecret() }, tokens: [{ id: "host", token }], workspaceTokens: ["host"], ...more };
  server = await (up = serve(t, options));
  const api = (method, path, body, headers = as("org:one")) => server.api(method, path, body, headers);
  const messages = () => hook.got.map((one) => one.sent).filter((sent) => sent.kind === "message");
  const told = async (run, n) => (await follow(api, run, ["completed"], { deadlineMs: 60_000, done: (all) => all.filter(isMessageRow).length >= n })).rows.filter(isMessageRow).map((row) => row.text ?? row.summary);
  /** The trigger each message a trigger sent into the run says it is from, once there are `n` messages in all. */
  const from = async (run, n) => (await follow(api, run, ["completed"], { deadlineMs: 60_000, done: (all) => all.filter(isMessageRow).length >= n })).rows.filter((row) => isMessageRow(row) && row.origin === "trigger").map((row) => row.trigger);
  let key = 0;
  const event = (wake, more = {}) => ({ key: `event:${++key}`, wake, event: CALENDAR.event, at: "2026-12-01T09:30:00Z", about: `ev${key}`, ...more });
  const hand = (run, body, headers) => api("POST", `/runs/${run}/wake-events`, body, headers);
  return {
    api, as, clock, host, messages, told, from, event, hand,
    store: () => server.store,
    /** The server closed and opened again, the clock moved on by `down` ms between. */
    restart: async (down = 0) => {
      await server.close();
      if (down) clock.to(new Date(clock.now() + down).toISOString());
      server = await (up = serve(t, options));
    },
    start: async (calls, name = "planner", more = {}) => {
      const words = `Calls ${JSON.stringify(calls)}\nGo.`;
      const made = await api("POST", "/agents", agent(name, { instructions: words, tools: ["wake"], ...more }));
      assert.equal(made.status, 201, JSON.stringify(made.body));
      const began = await api("POST", `/agents/${name}/runs`, { input: { content: words }, labels: { job: "j1" } });
      assert.ok(began.status < 300, JSON.stringify(began.body));
      await follow(api, began.body.run_id, ["completed"], { deadlineMs: 60_000 });
      return began.body.run_id;
    },
    results: async (run) => (await follow(api, run, ["completed"], { deadlineMs: 60_000 })).rows.filter((row) => row.kind === "tool_result").map((row) => row.tool_result_preview),
    read: async (run) => (await api("GET", `/runs/${run}`)).body,
    claims: () => hook.got.map((one) => one.sent).filter((sent) => sent.kind === "connection"),
    taken: async (run, body) => {
      const { status, body: said } = await hand(run, body);
      assert.equal(status, 200, JSON.stringify(said));
      return said.taken;
    },
    /** The clock moved on by `ms`, its timer armed for it first. */
    pass: async (ms) => {
      const at = clock.now() + ms;
      await armed(clock, at, 30_000);
      clock.to(new Date(at).toISOString());
    },
    /** No message goes to the host while the server has nothing nearer to do: `n` in all still. */
    quiet: async (n) => {
      await sleep(1_500);
      assert.equal(messages().length, n);
    },
  };
}
