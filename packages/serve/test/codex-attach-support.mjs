// A server that runs `coder` on the stand-in for Codex's app-server, and a terminal joined to its runs, for the tests of the attach route.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import { releasedRunners } from "./store-target.mjs";
import { WebSocket } from "ws";
import { agent, scratch, serve, withEnv } from "./support.mjs";
import { copyStandIn } from "../../run-adapters-codex/test/stand-in.mjs";
import { stranger } from "./fixtures/stranger.mjs";

export const until = async (check, what, ms = 30_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (await check()) return;
  assert.fail(`timed out: ${what}`);
};

export const GATEWAY_KEY = `not-a-secret-${"gateway"}`;

/** The run's model: it answers `said`, or what `said()` gives at each request. */
async function gateway(t, said = "Codex answered.", inputTokens = () => 1000) {
  const seen = [];
  const server = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(body || "{}") });
    const out = await (typeof said === "function" ? said(seen.at(-1).body) : said);
    const events = [typeof out === "string" ? { type: "response.output_text.delta", delta: out } : { type: "response.output_item.done", item: { type: "function_call", call_id: `call-${seen.length}`, ...out } }, { type: "response.completed", response: { usage: { input_tokens: inputTokens(), output_tokens: 100 } } }];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { seen, origin: `http://127.0.0.1:${server.address().port}` };
}

/** The runner's polls for claims and commands and its lease renewal, shorter than its own (1 s, 500 ms and 10 s): no row
 *  here is about them, and a claim a row takes away is noticed at the next renewal. */
const RUNNER_TIMING = { pollMs: 100, commandPollMs: 100, renewEveryMs: 1_000 };

/** A server whose runner runs `coder` on the stand-in for Codex's app-server, with `standInEnv` in its environment. */
export async function codexServe(t, more = {}, bounds = {}, said = undefined, standInEnv = {}, inputTokens = undefined) {
  const gw = await gateway(t, said, inputTokens);
  const dir = await scratch(t);
  const standIn = join(dir, "codex-stand-in.mjs");
  await copyStandIn(standIn);
  withEnv(t, {
    AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"),
    AGENTRUN_CODEX_STANDIN: "1",
    AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "remote", ...standInEnv }, attachGraceMs: 2_000, ...bounds }),
    AGENT_MODEL_BASE_URL: gw.origin,
    AGENT_MODEL: "gpt-test",
    AGENT_MODEL_API_KEY: GATEWAY_KEY,
    AGENT_MODEL_PRICE: "1,2,0.5",
  }, ["AGENTRUN_EXPERIMENTAL_CODEX_TUI"]);
  const server = await serve(t, { faux: undefined, runnerTiming: RUNNER_TIMING, ...more });
  await releasedRunners(server);
  assert.equal((await server.api("POST", "/agents", agent("coder", { harness: "codex" }))).status, 201);
  return { ...server, gw };
}

// A held run with nothing to do pauses (idle-pause.ts): its claim is released, so it holds no slot, and a message wakes
// it. IDLE: the bound these rows shorten it to. IDLE_AGAINST: the longer one of the rows that act just before the bound,
// where a busy computer needs the room.
export const IDLE = 2_000;
export const IDLE_AGAINST = 3_000;

/** A TUI attached to a new run of `coder` that has had its first turn: the run, and how its socket closed. */
export async function talked(t, server, words = "first words", id) {
  id ??= (await server.api("POST", "/agents/coder/runs", { input: { content: "" } })).body.run_id;
  await until(async () => (await server.store.agentAttaches.of(id)).length > 0, "the session's front handed over", 60_000);
  const tui = await dial(t, server, id);
  assert.ok(tui, "the TUI attached");
  await tui.turn(words);
  return { id, tui };
}

/** A TUI's socket on run `id` (`headers` beside the bearer), or undefined where the route refuses it. */
export async function dial(t, { url, token }, id, headers = {}) {
  const ws = new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/${id}/attach/codex`, { headers: { authorization: `Bearer ${token}`, ...headers }, handshakeTimeout: 60_000 });
  t.after(() => ws.terminate());
  const closed = new Promise((resolve) => ws.once("close", (code, reason) => resolve([code, String(reason)])));
  const got = [];
  const waiting = new Map();
  ws.on("message", (data) => {
    const message = JSON.parse(String(data));
    got.push(message);
    if (message.id !== undefined && message.method === undefined) waiting.get(message.id)?.(message);
  });
  if (!(await new Promise((resolve) => (ws.once("open", () => resolve(true)), ws.once("error", () => resolve(false)), ws.once("unexpected-response", () => resolve(false)))))) return undefined;
  let next = 0;
  const ask = (method, params = {}) => new Promise((resolve) => {
    const n = ++next;
    waiting.set(n, resolve);
    void closed.then(resolve); // a session that ends first answers nothing
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  await ask("initialize", { clientInfo: { name: "codex-tui" } });
  const resumed = await ask("thread/resume", { threadId: "any" });
  return {
    got, ask, closed, resumed,
    close: async () => (ws.close(), await closed),
    turn: async (text) => {
      const before = got.filter((m) => m.method === "turn/completed").length;
      await ask("turn/start", { threadId: "any", clientUserMessageId: `tui-${text}`, input: [{ type: "text", text }] });
      await until(() => got.filter((m) => m.method === "turn/completed").length > before, `the turn for ${text}`, 60_000);
    },
  };
}

export const read = async (api, id) => (await api("GET", `/runs/${id}`)).body;
const isPaused = async ({ api, store }, id) => {
  const row = await store.runs.get(id);
  return row.state === "parked" && /^Paused after/.test(row.summary ?? "") && (await read(api, id)).claim === null;
};
export const pausedSoon = (server, id) => until(() => isPaused(server, id), "the run paused and released", 60_000);
/** The model requests whose newest user message holds `words`: how often the run was given them. */
export const askedWith = (gw, words) => gw.seen.filter(({ body }) => JSON.stringify(body.input?.findLast((item) => item.role === "user") ?? "").includes(words)).length;

export const answered = async (tui) => {
  await until(() => tui.got.some((m) => m.method === "item/completed" && m.params?.item?.type === "agentMessage"), "the turn's words", 60_000);
  await new Promise((resolve) => setTimeout(resolve, 2_500));
};
