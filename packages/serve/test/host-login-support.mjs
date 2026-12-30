// What the tests of a run on its host's model login share (host-model-login.test.mjs, host-chatgpt-login.test.mjs,
// host-opencode-login.test.mjs, login-egress.test.mjs): a host in a process of its own, a server apart from its runner, stand-ins for the image's helper, and the looks for a token in
// what a run left behind. Every token is made up, and nothing leaves 127.0.0.1.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { LEARNING_ASK_PREFIX } from "../dist/learning-judge.js";
import { MODEL_KEYS } from "../dist/model.js";
import { SECRETS_LEN_ENV } from "../dist/secrets.js";
import { putSealedKey } from "../dist/server-keys.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { openSqliteStore } from "../dist/store/sqlite/store.js";
import { endsWith } from "./fixtures/endings.mjs";
import { agent, client, follow, linkHarnesses, startInProcessRunner, startServe, whenFree, withEnv as setEnv, writableTree } from "./support.mjs";
import { PRIVATE_OK } from "./webhook-support.mjs";

const HOST = new URL("./fixtures/model-login-host.mjs", import.meta.url).pathname;

/** support.mjs withEnv, put back among the test's endings: a test here ends its runner before the server and the folder
 *  that runner works in (fixtures/endings.mjs). */
export const withEnv = (t, vars, names) => setEnv({ after: (step) => endsWith(t, step) }, vars, names);

/** Every spelling of `token` a leak could take: as written, hex, JSON- and percent-escaped, and base64 / base64url at
 *  each of the three byte alignments it could sit at inside a longer encoded text. */
export function spellings(token) {
  const bytes = Buffer.from(token, "utf8");
  const out = new Set([token, bytes.toString("hex"), JSON.stringify(token).slice(1, -1), encodeURIComponent(token)]);
  for (let pad = 0; pad < 3; pad++) {
    for (const enc of ["base64", "base64url"]) {
      const text = Buffer.concat([Buffer.alloc(pad), bytes]).toString(enc).replace(/=+$/, "");
      out.add(text.slice(pad ? 4 : 0, text.length - 4));
    }
  }
  return [...out];
}

/** Asserts no spelling of any of `tokens` is in `text`, said as `where`. */
export function absent(text, where, tokens) {
  for (const token of tokens) for (const form of spellings(token)) assert.ok(!text.includes(form), `${where} holds a token (as ${form === token ? "written" : "an encoding"})`);
}

/** Every value of every row of every table of the store at `data`. */
export function storeText(data) {
  const db = new DatabaseSync(join(data, "store.sqlite"), { readOnly: true, timeout: 5_000 });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
    return tables.map((name) => db.prepare(`SELECT * FROM "${name}"`).all().map((row) => Object.values(row).map((value) => (value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : String(value))).join("\n")).join("\n")).join("\n");
  } finally {
    db.close();
  }
}

/** Every regular file under `dir`, read as bytes (latin1). */
export function filesText(dir) {
  const out = [];
  const walk = (at) => {
    let names;
    try {
      names = readdirSync(at);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(at, name);
      // Gone since the listing (an install's staging folder): passed over. Any other error still throws.
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat?.isDirectory()) walk(path);
      else if (stat?.isFile() && stat.size < 64 * 1024 * 1024) {
        try {
          out.push(readFileSync(path).toString("latin1"));
        } catch {
          // A file shut to this user (a run's own chmod): the run's user wrote nothing it could not read back.
        }
      }
    }
  };
  walk(dir);
  return out.join("\n");
}

/** The tokens the host seals, made from `seed` as it makes them: each read builds its text, so a test that never reads
 *  them holds none (`bytes`, as bytes alone, for a look at this process's heap). */
export const markersOf = (seed) => ({
  seed,
  get a() { return `not-a-secret-model-login-a-${seed}`; },
  get b() { return `not-a-secret-model-login-b-${seed}`; },
  bytes: () => ["a", "b"].map((which) => Buffer.concat([Buffer.from(`not-a-secret-model-login-${which}-`), Buffer.from(seed)])),
});

/** The host, in a process of its own, on the launch hook's `secret`, sealing the tokens of `markers` (markersOf). */
export async function fakeHost(t, secret, markers) {
  const child = spawn(process.execPath, [HOST], { env: { PATH: process.env.PATH, MARKER_SEED: markers.seed, HOOK_SECRET: secret }, stdio: ["ignore", "pipe", "inherit"] });
  const asks = [];
  const port = await new Promise((resolve, reject) => {
    createInterface({ input: child.stdout }).on("line", (line) => {
      const one = JSON.parse(line);
      if (one.port) resolve(one.port);
      else asks.push(one);
    });
    child.once("exit", (code) => reject(new Error(`the fake host exited ${code}`)));
  });
  endsWith(t, () => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("exit", resolve);
    child.kill("SIGTERM");
  }));
  return { url: `http://127.0.0.1:${port}/agentrun/firings`, asks };
}

/** A server apart from its runner (the ask relayed through the store), with a launch hook on the fake host (none with
 *  `hook: false`), and the runner's store, data folder and seal key; the relay's rows recorded as they pass. */
export async function relayed(t, { hook = true } = {}) {
  const secret = mintSecret();
  const markers = markersOf(randomBytes(6).toString("hex"));
  const host = hook ? await fakeHost(t, secret, markers) : undefined;
  const sealKey = randomBytes(32);
  withEnv(t, { AGENTRUN_SEAL_KEY: sealKey.toString("base64") });
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "host-model-login-"));
  const data = join(dir, "server");
  const runnerData = join(dir, "runner");
  mkdirSync(runnerData);
  const server = await startServe({ data, port: 0, runnerApart: true, drainTimeout: "5s", ...PRIVATE_OK, ...(host ? { launchHook: { url: host.url, secret } } : {}) });
  const store = await openSqliteStore({ dataDir: data, role: "runner" });
  const rows = [];
  const poll = setInterval(() => void store.settings.all({ prefix: LEARNING_ASK_PREFIX }).then((all) => rows.push(...all.map((row) => JSON.stringify(row.value))), () => {}), 5);
  endsWith(t, async () => {
    clearInterval(poll);
    await store.close().catch(() => {});
    await server.close();
    await writableTree(dir).then(() => rm(dir, { recursive: true, force: true }));
  });
  return { server, store, data, runnerData, sealKey, host, markers, rows, dir, secret };
}

/** A stand-in for the image's helper that runs each run as the same user: `run` becomes the run's process, the rest succeed. */
export function standInHelper(dir) {
  const helper = join(dir, "agentrun-runas");
  writeFileSync(helper, `#!/bin/sh\ncase "$1" in\nrun) shift 2; while [ "$1" != -- ]; do shift; done; shift; exec "$@" ;;\nown) [ "$2" = runner ] && { shift 2; chmod -R u+rwx "$@" 2>/dev/null; }; exit 0 ;;\nesac\nexit 0\n`);
  chmodSync(helper, 0o755);
  return helper;
}

/** standInHelper, keeping what the runner wrote to each run's process on its secrets pipe before it hands that on.
 *  `handed()`: every key handed so far. */
export function keepingHelper(dir) {
  const keys = join(dir, "handed-keys");
  const helper = join(dir, "keeps-handed-keys");
  writeFileSync(helper, `#!/bin/sh\nif [ "$1" = run ]; then\n  head -c "$${SECRETS_LEN_ENV}" <&3 > ${JSON.stringify(`${keys}.one`)}\n  cat ${JSON.stringify(`${keys}.one`)} >> ${JSON.stringify(keys)}\n  exec 3< ${JSON.stringify(`${keys}.one`)}\nfi\nexec ${JSON.stringify(standInHelper(dir))} "$@"\n`, { mode: 0o755 });
  return { helper, handed: () => readFileSync(keys, "utf8") };
}

const CODEX_FAKE = fileURLToPath(new URL("../../run-adapters-codex/test/fake-app-server.mjs", import.meta.url));
const MODEL_VARS = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_CODEX", "AGENT_MODEL_API_KEY", "AGENT_MODEL_GATEWAY_IDS", "AGENTRUN_SERVE_DEFAULT_MODEL", "ANTHROPIC_BASE_URL", "OPENAI_BASE_URL", ...MODEL_KEYS.map((row) => row.field)];
export const CHATGPT_MODEL = "chatgpt/gpt-6.1-sol";
export const CHATGPT_ACCESS = { kind: "host_login", provider: "chatgpt", generation: 5 };

/** OpenAI's Responses API, in this process. Each request is kept: which of the host's tokens it came with (`token`: "a",
 *  "b", or the bearer's own text when it is neither), its path and its body. One with a token of `refuses` is a 401; any
 *  other takes the next of `replies` (the last one again after that): `{ text }`, or `{ call }`, a call to that tool,
 *  answered `afterMs` late; `{ status, error }`, that HTTP error; or `{ breaks }`, an answer that begins (`says`: with that
 *  text) and then fails with that error, as a limit met mid-answer does, in `response.failed` or a `bare` error event. Every answer begins with reasoning sealed for who paid for it (the login, or
 *  each key), and a request that carries another's is refused as OpenAI refuses it, taking no reply. It is a model gateway
 *  too, for a run on a key: `GET /v1/models` lists its models, and is not kept. */
export async function fakeOpenAI(t, { refuses = [], replies = [{ text: "Forty-two." }] } = {}) {
  const requests = [];
  let answered = 0;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method === "GET") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "openai/gpt-6.1-sol" }] }));
    const bearer = req.headers.authorization ?? "";
    const token = /-login-([ab])-/.exec(bearer)?.[1] ?? bearer;
    requests.push({ token, path: `${req.method} ${req.url}`, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") });
    // As a provider echoes a wrong key back: whatever it says of the token must not reach the run.
    if (refuses.includes(token)) return void res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: `Incorrect API key provided: ${bearer.slice(7)}`, type: "invalid_request_error", code: "invalid_api_key" } }));
    const payer = token === bearer ? /key-(?:one|two)/.exec(bearer)?.[0] ?? "key" : "login";
    if (requests.at(-1).body.input?.some((item) => item.encrypted_content !== undefined && !item.encrypted_content.startsWith(`sealed-for-${payer}-`))) {
      return void res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "The encrypted content could not be verified.", type: "invalid_request_error", code: "invalid_encrypted_content" } }));
    }
    const reply = replies[Math.min(answered++, replies.length - 1)];
    if (reply.afterMs) await new Promise((resolve) => setTimeout(resolve, reply.afterMs));
    if (reply.status) return void res.writeHead(reply.status, { "content-type": "application/json" }).end(JSON.stringify(reply.detail ? { detail: reply.detail } : { error: reply.error }));
    const id = `${answered}`;
    if (reply.breaks) {
      const events = [{ type: "response.created", response: { id: `resp_${id}`, status: "in_progress", output: [] } }, ...(reply.says ? [{ type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: `msg_${id}`, delta: reply.says }] : []), reply.bare ? { type: "error", error: reply.breaks } : { type: "response.failed", response: { id: `resp_${id}`, status: "failed", output: [], error: reply.breaks } }];
      return void res.writeHead(200, { "content-type": "text/event-stream" }).end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
    }
    const item = reply.call
      ? { type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name: reply.call, arguments: "{}", status: "completed" }
      : { type: "message", id: `msg_${id}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: reply.text, annotations: [] }] };
    const events = [
      { type: "response.created", response: { id: `resp_${id}`, status: "in_progress", output: [] } },
      { type: "response.output_item.done", output_index: 0, item: { type: "reasoning", id: `rs_${id}`, summary: [], encrypted_content: `sealed-for-${payer}-${id}` } },
      { type: "response.output_item.added", output_index: 0, item: reply.call ? { ...item, arguments: "" } : { ...item, content: [] } },
      ...(reply.call ? [] : [{ type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: reply.text }]),
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: `resp_${id}`, status: "completed", output: [item], usage: { input_tokens: 120, output_tokens: 12, total_tokens: 132 } } },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" }).end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  endsWith(t, () => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, requests, tokens: () => requests.map((one) => one.token) };
}

/** A server apart from its runner, with a host and a Codex agent, its runner's runs users of their own. `env`: the
 *  server's and the runner's own settings (a key, a gateway); `gateway`: the fake OpenAI is their model gateway, with no key
 *  of the server's. `plan`: the server is signed in to ChatGPT itself.
 *  `start(connection)` starts a run on the host's login; `end(runId)` waits for its turn's end and reads it. `codexSaw()`: every
 *  environment, argument and config file Codex was started with, and every frame it was sent. `handed()`: the keys the
 *  runner handed each run's process over its secrets pipe. `pinned`: Codex is the pinned one, never the stand-in. */
export async function chatgptServer(t, { env: set = {}, gateway = false, plan, pinned = false, openai: fake = {}, definition = {} } = {}) {
  const openai = await fakeOpenAI(t, fake);
  const env = { ...set, ...(gateway ? { AGENT_MODEL_BASE_URL: `${openai.url}/v1` } : {}) };
  withEnv(t, { AGENTRUN_CODEX_STANDIN: "1", ...env }, [...MODEL_VARS.filter((name) => !(name in env)), "AGENTRUN_CLAUDE_CODE_LOGIN", "CLAUDE_CODE_OAUTH_TOKEN"]);
  const made = await relayed(t);
  const { server, store, data, runnerData, sealKey, dir } = made;
  const [started, frames] = [join(dir, "codex-started"), join(dir, "codex-frames")];
  const codex = join(dir, "codex-stand-in");
  writeFileSync(codex, `#!/bin/sh\n{ env; echo "$@"; cat "$CODEX_HOME/config.toml"; } >> ${JSON.stringify(started)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(CODEX_FAKE)} "$@"\n`, { mode: 0o755 });
  if (pinned) for (const folder of [data, runnerData]) await linkHarnesses(folder);
  else withEnv(t, { AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: codex, args: [], env: { FAKE_CODEX_MODEL: "responses", FAKE_CODEX_FRAMES: frames } }) });
  if (plan) await putSealedKey(store, sealKey, "chatgpt:plan", JSON.stringify({ v: 1, state: "signed_in", credential: { type: "oauth", access: plan, refresh: `fake-${randomBytes(8).toString("hex")}`, expires: Date.now() + 3_600_000 }, models: ["gpt-6.1-sol"], listedAt: Date.now() }));
  const { CHATGPT_LOGIN_FLOOR } = await import("../dist/runner/presence.js");
  const runs = await loginRuns(t, made, { access: CHATGPT_ACCESS, floor: CHATGPT_LOGIN_FLOOR, upstream: openai.url, definition: { harness: "codex", model: CHATGPT_MODEL, ...definition } });
  const codexSaw = () => [started, frames].map((file) => readFileSync(file, "utf8")).join("\n");
  return { ...made, ...runs, openai, codexSaw };
}

/** The runner of `made` (relayed), its runs users of their own and their login's provider `upstream`, and an agent `coder`
 *  of `definition` on its host's login `access`. `known()` waits until the server takes that login, every runner's row at
 *  release `floor`; `start(connection)`, `post`, `end(runId)` and `say(runId, body)` as chatgptServer says. */
async function loginRuns(t, { server, store, data, runnerData, dir }, { access, floor, upstream, definition }) {
  const { helper, handed } = keepingHelper(dir);
  const api = client(server.baseUrl, server.token);
  const lines = [];
  const saved = await whenFree(() => api("POST", "/agents", agent("coder", definition)));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const close = await startInProcessRunner(data, { ownData: runnerData, log: (line) => void lines.push(line), childRuns: { isolation: { kind: "uid", helper, first: 0, slots: 1 }, testModelLoginBaseUrl: upstream, log: (line) => void lines.push(line) } });
  endsWith(t, () => close());
  /** This checkout's version is the last release's, which a server reads as a build before the login: say one after it. */
  const known = async () => {
    for (const end = Date.now() + 15_000; ; await new Promise((resolve) => setTimeout(resolve, 50))) {
      for (const row of await store.runners.live(60_000)) await store.runners.put({ ...row, version: floor });
      const { run_isolation: isolation, features } = (await api("GET", "/capabilities")).body;
      if (isolation === "uid" && features.model_login_providers?.includes(access.provider)) return;
      assert.ok(Date.now() < end, `${isolation}, ${JSON.stringify(features.model_login_providers)}`);
    }
  };
  const post = async (connection, body = {}, id = "coder") => {
    await known();
    return whenFree(() => api("POST", `/agents/${id}/runs`, { input: { content: "Do the task." }, model_access: { ...access, connection_id: connection }, ...body }));
  };
  const start = async (connection, body) => {
    const run = await post(connection, body);
    assert.equal(run.status, 202, JSON.stringify(run.body));
    return run.body.run_id;
  };
  const end = async (runId) => {
    const { rows: timeline } = await follow(api, runId, ["completed", "failed", "input_required"], { deadlineMs: 100_000 });
    return { view: (await api("GET", `/runs/${runId}`)).body, timeline };
  };
  /** A message to the run, taken as a follow-up, and its turn's end. */
  const say = async (runId, body) => {
    await known();
    const sent = await whenFree(() => api("POST", `/runs/${runId}/messages`, body));
    assert.deepEqual([sent.status, sent.body.mode], [202, "follow_up"], JSON.stringify(sent.body));
    return { sent: sent.body, ...(await end(runId)) };
  };
  return { api, lines, known, post, start, end, say, close, handed };
}

const OPENCODE_FAKE = fileURLToPath(new URL("./fixtures/fake-opencode-serve.mjs", import.meta.url));
export const GO_ACCESS = { kind: "host_login", provider: "opencode", generation: 5 };
export const GO_RESET = Date.UTC(2030, 0, 2, 3, 4, 5);

/** OpenCode Go, in this process: its Responses API and its usage endpoint. Each model request is kept as fakeOpenAI keeps
 *  one, and takes the next of `replies` (the last one again after that): `{ text }` or `{ call }`, paid from `source`
 *  (`go`), or `{ status }`, that HTTP error. One on a token of `refuses` is a 401. `usage` answers the usage endpoint. */
export async function fakeGo(t, { refuses = [], replies = [{ text: "Forty-two." }], used = false } = {}) {
  const [requests, usage] = [[], []];
  let answered = 0;
  const meter = (status, percent) => ({ status, percent, resetsAt: new Date(GO_RESET).toISOString() });
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const json = (status, body) => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const bearer = req.headers.authorization ?? "";
    const token = /-login-([ab])-/.exec(bearer)?.[1] ?? bearer;
    if (req.method === "GET" && req.url === "/v1/usage") {
      usage.push(token);
      return json(200, { usage: { rolling: used ? meter("rate-limited", 100) : meter("ok", 12), weekly: meter("ok", 40), monthly: meter("ok", 5) } });
    }
    requests.push({ token, path: `${req.method} ${req.url}`, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") });
    // As a provider echoes a wrong key back: whatever it says of the token must not reach the run.
    if (refuses.includes(token)) return json(401, { type: "error", error: { type: "AuthError", message: `Invalid key ${bearer.slice(7)}` } });
    const reply = replies[Math.min(answered++, replies.length - 1)];
    if (reply.afterMs) await new Promise((resolve) => setTimeout(resolve, reply.afterMs));
    if (reply.status) return json(reply.status, { type: "error", error: { type: "RefusedError", message: `Refused for ${bearer.slice(7)} of person@example.com` } });
    const n = `${answered}`;
    const item = reply.call
      ? { type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: reply.call, arguments: "{}", status: "completed" }
      : { type: "message", id: `msg_${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: reply.text, annotations: [] }] };
    const response = { id: `resp_${n}`, object: "response", created_at: 1, model: requests.at(-1).body.model };
    const events = [
      { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: reply.call ? { ...item, arguments: "" } : { ...item, content: [] } },
      ...(reply.call ? [] : [{ type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: reply.text }]),
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { ...response, status: "completed", output: [item], usage: { input_tokens: 120, output_tokens: 12, total_tokens: 132, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 }, opencode: { billing_source: reply.source ?? "go" } } } },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" }).end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  endsWith(t, () => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, requests, usage, tokens: () => requests.map((one) => one.token) };
}

/** chatgptServer for an OpenCode Go login: an OpenCode agent on `definition`'s model (Go's default where it names none)
 *  and a fake Go. `openCodeSaw()`: every environment, argument and config OpenCode was started with. */
export async function openCodeServer(t, { env = {}, pinned = false, go: fake = {}, definition = {} } = {}) {
  const go = await fakeGo(t, fake);
  // A server with a launch hook serves others, and offers OpenCode only where its operator names it.
  withEnv(t, { AGENTRUN_OPENCODE_STANDIN: "1", AGENTRUN_SERVE_HARNESSES: "claude-agent,codex,opencode", ...env }, [...MODEL_VARS.filter((name) => !(name in env)), "AGENTRUN_CLAUDE_CODE_LOGIN", "CLAUDE_CODE_OAUTH_TOKEN"]);
  const made = await relayed(t);
  const started = join(made.dir, "opencode-started");
  const opencode = join(made.dir, "opencode-stand-in");
  writeFileSync(opencode, `#!/bin/sh\n{ env; echo "$@"; cat "$OPENCODE_CONFIG"; } >> ${JSON.stringify(started)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(OPENCODE_FAKE)} "$@"\n`, { mode: 0o755 });
  if (!pinned) withEnv(t, { AGENTRUN_SERVE_OPENCODE_STANDIN: JSON.stringify({ command: opencode, args: [] }) });
  const { OPENCODE_LOGIN_FLOOR } = await import("../dist/runner/presence.js");
  const runs = await loginRuns(t, made, { access: GO_ACCESS, floor: OPENCODE_LOGIN_FLOOR, upstream: go.url, definition: { harness: "opencode", ...definition } });
  return { ...made, ...runs, go, openCodeSaw: () => readFileSync(started, "utf8") };
}
