// Two messages of a Codex run while the host's check of them is out, and one stop, played twelve times.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { Harness } from "@earendil-works/pi-durable";
import { WebSocket } from "ws";
import { JournalSessionStore } from "../../run-adapters-claude-agent/dist/store.js";
import { CodexAttachHub } from "../../run-adapters-codex/dist/attach.js";
import { findCodex } from "../../run-adapters-codex/dist/binary.js";
import { verifyCodexBinary } from "../../run-adapters-codex/dist/verify.js";
import { copyStandIn } from "../../run-adapters-codex/test/stand-in.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { streamingSandbox } from "./fixtures/streaming-sandbox.mjs";
import { onPostgres, raw, serverStoreOnTarget } from "./store-target.mjs";
import { agent, scratch, serve, startInProcessRunner, withEnv } from "./support.mjs";
import { hookServer } from "./trigger-support.mjs";
import { attachMessage, startRunFront, STOP_NOT_KEPT } from "../dist/runner/codex-run-front.js";
import { MESSAGE_CHECK_FLOOR } from "../dist/runner/presence.js";
import { Channel } from "../dist/runner/run-channel.js";
import { mintSecret } from "../dist/standard-webhooks.js";
import { RUNNER_STALE_MS } from "../dist/store/store.js";
import { runFolder } from "../dist/workspace/index.js";

const KEY = `not-a-secret-${"gateway"}`;
const NAMES = ["AGENTRUN_SUBAGENTS_HARNESSES", "AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "AGENTRUN_EXPERIMENTAL_CODEX_TUI", "AGENTRUN_CODEX_STANDIN", "AGENTRUN_SERVE_CODEX_STANDIN"];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check, what, ms = 30_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await pause(25)) if (await check()) return;
  assert.fail(`timed out: ${what}`);
};

/** The store that a test's server opened, for the test's own reads and writes. */
const storeOf = (data) => raw(onPostgres ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(data, "store.sqlite"));
/** What stands at `path` in a column of JSON text, as `db` reads it. */
const inJson = (db, column, ...path) => (db.kind === "postgres" ? `(${column}::json #>> '{${path}}')` : `json_extract(${column}, '$.${path.join(".")}')`);
/** On `event` of a row that `when` holds for, `then`, in the same write. */
const onWrite = (db, name, event, when, then) => db.exec(db.kind === "postgres"
  ? `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF ${when} THEN ${then}; END IF; RETURN NEW; END $$;
    CREATE TRIGGER ${name} AFTER ${event} FOR EACH ROW EXECUTE FUNCTION ${name}()`
  : `CREATE TRIGGER ${name} AFTER ${event} WHEN ${when} BEGIN ${then}; END`);

/** The tests' messages in a request's newest user message, as a model reads them: "say 1", "drop 2". Whole in itself, as
 *  pi's model module holds it as text. */
const wordsIn = (body) => {
  const items = body?.messages ?? body?.input ?? [];
  const text = (item) => JSON.stringify(item).replaceAll("\\n", " ");
  const newest = items.findLast?.((item) => item.role === "user" && /\b(?:say|drop) \d/.test(text(item)));
  return [...text(newest ?? "").matchAll(/\b(?:say|drop) \d+/g)].map(([words]) => words);
};
const NOTE = "stopped before any work on it began";

/** The model of a test, a gateway: it answers "On say N: done." to a request whose newest words are "say N", and holds one whose
 *  newest words are "drop N" open for good, so a turn that was not stopped shows. */
async function modelFor(t, usage) {
  const gateway = await startFauxGateway({
    usage,
    text: ({ body }) => `On ${wordsIn(body).at(-1)}: done.`,
    hang: ({ body }) => wordsIn(body).at(-1)?.startsWith("drop") === true,
  });
  t.after(() => gateway.close());
  return { url: gateway.url, bodies: async () => gateway.requests.filter(({ method }) => method === "POST").map(({ body }) => body) };
}

/** The same model in the process, for pi, whose sandbox stand-in runs beside one alone: each request is a line in a file. */
async function fauxFor(t) {
  const dir = await scratch(t);
  const [model, asked] = [join(dir, "model.mjs"), join(dir, "asked.jsonl")];
  await writeFile(asked, "");
  await writeFile(model, `import { appendFileSync } from "node:fs";
const wordsIn = ${wordsIn};
export default function reply({ messages }, faux) {
  appendFileSync(${JSON.stringify(asked)}, JSON.stringify({ messages }) + "\\n");
  const words = wordsIn({ messages }).at(-1);
  if (!words?.startsWith("drop")) return faux.message("On " + words + ": done.");
  return new Promise((resolve) => {
    const cut = () => resolve(faux.message("", { stopReason: "aborted" }));
    faux.signal?.aborted ? cut() : faux.signal?.addEventListener("abort", cut, { once: true });
  });
}
`);
  return { faux: model, bodies: async () => (await readFile(asked, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line)) };
}

/** A client on the attach route of the run, once the run's front is handed over. */
async function dial(t, { url, token, store }, id, cli, headers = {}) {
  await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === cli), "the session's front handed over", 120_000);
  for (const end = Date.now() + 60_000; ; await pause(200)) {
    const ws = new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/${id}/attach/${cli}`, { headers: { authorization: `Bearer ${token}`, ...headers }, handshakeTimeout: 60_000 });
    t.after(() => ws.terminate());
    const got = [];
    ws.on("message", (data) => got.push(JSON.parse(String(data))));
    if (await new Promise((resolve) => (ws.once("open", () => resolve(true)), ws.once("error", () => resolve(false)), ws.once("unexpected-response", () => resolve(false))))) {
      return { got, send: (frame) => ws.send(JSON.stringify(frame)), answer: async (find, what) => (await until(() => got.some(find), what, 60_000), got.find(find)), close: async () => (ws.close(), await once(ws, "close")) };
    }
    if (Date.now() > end) assert.fail("the route never took the client");
  }
}

/** Each session a terminal joins: its server's environment and its agent, and its terminal's two frames. `say` sends a
 *  message and answers once the run took or refused it; `stop` sends the stop and answers once it is answered. */
const SUBJECTS = {
  "Claude Code": {
    cli: "claude",
    skip: !existsSync("/usr/bin/setpriv") && "no setpriv here",
    env: ({ url }) => ({ ANTHROPIC_API_KEY: KEY, ANTHROPIC_BASE_URL: url, AGENT_MODEL: "anthropic/claude-sonnet-5-6" }),
    agent: { harness: "claude-agent", model: "anthropic/claude-sonnet-5-6" },
    join: async (client) => {
      await client.answer((frame) => Array.isArray(frame.history), "its history first");
      return {
        say: async (words) => {
          const ack = randomUUID();
          client.send({ event: { type: "user", uuid: randomUUID(), message: { role: "user", content: words } }, ack });
          return (await client.answer((frame) => frame.ack === ack, `${words} acknowledged`)).error;
        },
        stop: async () => {
          const request_id = randomUUID();
          client.send({ event: { type: "control_request", request_id, request: { subtype: "interrupt" } } });
          return (await client.answer((frame) => frame.message?.response?.request_id === request_id, "the stop answered")).message.response.subtype;
        },
      };
    },
    stopped: "success",
    ends: ({ message }) => message?.type === "result",
  },
  Codex: {
    cli: "codex",
    env: async ({ url }, t, more = {}) => {
      const standIn = join(await scratch(t), "codex-stand-in.mjs");
      await copyStandIn(standIn);
      return {
        AGENTRUN_CODEX_STANDIN: "1",
        AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "remote", ...more } }),
        AGENT_MODEL_BASE_URL: url, AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: KEY, AGENT_MODEL_PRICE: "1,2,0.5",
      };
    },
    agent: { harness: "codex" },
    // This checkout's version is under the floor of a client's messages: its runner's row says a release's.
    served: async ({ data }) => {
      const db = await storeOf(data);
      const [other, set] = ["NEW.version <> '0.1.0-beta.570'", "UPDATE runners SET version = '0.1.0-beta.570'"];
      await onWrite(db, "released_put", "INSERT ON runners", other, `${set} WHERE runner = NEW.runner`);
      await onWrite(db, "released_beat", "UPDATE OF version ON runners", other, `${set} WHERE runner = NEW.runner`);
      await db.exec(set);
      await db.close();
    },
    join: async (client) => {
      let next = 0;
      const ask = async (method, params) => {
        const id = ++next;
        client.send({ id, method, params });
        return client.answer((frame) => frame.id === id && frame.method === undefined, `${method} answered`);
      };
      await ask("initialize", { clientInfo: { name: "codex-tui" } });
      const threadId = (await ask("thread/resume", { threadId: "any" })).result.thread.id;
      return {
        say: async (words) => (await ask("turn/start", { threadId, clientUserMessageId: randomUUID(), input: [{ type: "text", text: words }] })).error,
        steer: async (words, turnId) => (await ask("turn/steer", { threadId, expectedTurnId: turnId, clientUserMessageId: randomUUID(), input: [{ type: "text", text: words }] })).error,
        // With no turn named: a client that has not heard of its message's turn yet has none to name.
        stop: async (turnId) => JSON.stringify((await ask("turn/interrupt", { threadId, ...(turnId ? { turnId } : {}) })).result),
        turn: () => client.got.findLast((frame) => frame.method === "turn/started")?.params.turn.id,
      };
    },
    stopped: "{}",
    ends: ({ method }) => method === "turn/completed",
  },
  pi: {
    cli: "pi",
    skip: !existsSync("/usr/bin/setpriv") && "no setpriv here",
    env: () => ({ AGENT_MODEL: "openai/gpt-6.1-sol", OPENAI_API_KEY: KEY }),
    model: fauxFor,
    options: ({ faux }) => {
      let data;
      return { faux, fauxDocker: true, computerForClaim: async (launch) => streamingSandbox(runFolder(data, launch.agentId, launch.runId)), at: (server) => void (data = server.data) };
    },
    agent: { computer: { kind: "sandbox", provider: "docker" } },
    join: async (client) => {
      await client.answer((frame) => Array.isArray(frame.history), "its history first");
      const sent = async (event, what) => {
        const ack = randomUUID();
        client.send({ event, ack });
        return (await client.answer((frame) => frame.ack === ack, what)).error;
      };
      return { say: (words) => sent({ type: "prompt", message: words }, `${words} acknowledged`), stop: () => sent({ type: "abort" }, "the stop answered") };
    },
    stopped: undefined,
    ends: ({ message }) => message?.type === "agent_settled",
  },
};

/** A run of `subject` started blank with its terminal joined, its first message answered. Without `joins`, no terminal: it is
 *  started with that message. */
async function talking(t, subject, { run: asks = {}, joins = true, ...more } = {}) {
  await serverStoreOnTarget();
  const model = await (subject.model ?? modelFor)(t);
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), ...(await subject.env(model, t)) }, NAMES);
  const { at, ...options } = subject.options?.(model) ?? {};
  const server = await serve(t, { faux: undefined, ...options, ...more });
  at?.(server);
  if (!more.messageCheck) await subject.served?.(server);
  else {
    await until(async () => (await server.store.runners.live(RUNNER_STALE_MS)).length > 0, "a runner says it is there");
    for (const row of await server.store.runners.live(RUNNER_STALE_MS)) await server.store.runners.put({ ...row, version: MESSAGE_CHECK_FLOOR });
  }
  assert.equal((await server.api("POST", "/agents", agent("one", subject.agent))).status, 201);
  const run = await server.api("POST", "/agents/one/runs", { input: { content: joins ? "" : "say 1" }, ...asks });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  const client = joins ? await dial(t, server, id, subject.cli) : undefined;
  const rows = async () => (await server.api("GET", `/runs/${id}/timeline?limit=500`)).body.rows;
  const texts = async (kind) => (await rows()).filter((row) => row.kind === kind).map((row) => row.text);
  const bodies = async () => (await model.bodies()).filter((body) => wordsIn(body).length > 0);
  const talk = {
    ...(client && (await subject.join(client))), texts, server, id,
    /** Its terminal joined again, on the front of the runner that has the run now. */
    rejoined: async () => {
      const again = await dial(t, server, id, subject.cli);
      return { ...(await subject.join(again)), ends: () => again.got.filter(subject.ends).length };
    },
    api: (method, path, body) => server.api(method, `/runs/${id}${path}`, body),
    /** How many turns' ends its terminal was sent. */
    ends: () => client.got.filter(subject.ends).length,
    /** What the model was asked, a request each: its newest words. And its newest request whole. */
    asked: async () => (await bodies()).map((body) => wordsIn(body).at(-1)),
    last: async () => JSON.stringify((await bodies()).at(-1)),
    bodiesOf: bodies,
    /** Every request it had, one of a turn taken up again too, whose words may be the runner's alone. */
    posted: async () => (await model.bodies()).length,
    /** The run between turns, once `words` stand on its record as the person's. */
    rested: async (words) => {
      await until(async () => (await texts("user_message")).some((text) => text.includes(words)), `${words} on the run's record`);
      await until(async () => (await server.api("GET", `/runs/${id}`)).body.state === "idle", `the run between turns after ${words}`);
    },
    answered: (words) => until(async () => (await texts("final_answer")).includes(`On ${words}: done.`), `${words} answered`, 60_000),
    /** `words` answered, and the run between turns. */
    over: async (words) => { await talk.answered(words); await talk.rested(words); },
    /** A message sent, and the model asked with it. */
    begins: async (words) => {
      assert.equal(await talk.say(words), undefined);
      await until(async () => (await talk.asked()).at(-1) === words, `the model asked for ${words}`);
    },
    requests: async () => (await rows()).findLast((row) => row.kind === "usage")?.usage?.requests,
  };
  const db = await storeOf(server.data);
  assert.equal(Number((await db.get("SELECT count(*) AS n FROM runs WHERE id = ?", id)).n), 1, "the run is in the store that the test reads");
  t.diagnostic(`store: ${db.kind ?? "sqlite"}`);
  await db.close();
  if (client) assert.equal(await talk.say("say 1"), undefined);
  await talk.answered("say 1");
  await talk.rested("say 1");
  return talk;
}
const once1 = (text, words) => text.split(words).length - 1;

const waitedCheck = async (t, slowMs, stopMs) => {
  const subject = SUBJECTS.Codex;
  const secret = mintSecret();
  let slow = 0;
  const hook = await hookServer(t, async (res, sent) => {
    if (sent.kind === "message_check") await pause(slow);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(sent.kind === "message_check" ? { verdict: "allow" } : {}));
  });
  const talk = await talking(t, subject, { launchHook: { url: hook.url, secret }, messageCheck: true });
  slow = slowMs;
  const two = [talk.say("drop 3"), talk.say("say 4")];
  await pause(stopMs);
  assert.equal(await talk.stop(), subject.stopped);
  await Promise.all(two);
  await talk.answered("say 4");
  await talk.rested("say 4");
  const first = once1(await talk.last(), "drop 3");
  for (const words of ["say 5", "say 6"]) {
    assert.equal(await talk.say(words), undefined);
    await talk.answered(words);
    await talk.rested(words);
  }
  const each = (await talk.bodiesOf()).map((body) => [wordsIn(body).at(-1), once1(JSON.stringify(body), "drop 3")].join("="));
  t.diagnostic(`requests, and how often each holds the words: ${each.join(", ")}`);
  t.diagnostic(`its page: ${(await talk.texts("user_message")).join(" | ")}`);
  assert.deepEqual(await talk.asked(), ["say 1", "say 4", "say 5", "say 6"], "one stop stops one message");
  assert.equal(first, 1, "the next message carries the words once");
};
for (let play = 1; play <= 12; play++) test(`Codex: two messages while the check is out, and one stop, play ${play}`, { timeout: 300_000 }, (t) => waitedCheck(t, 1_000, 200));
