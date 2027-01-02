// Runs whose terminal a test holds, for the rows on a stop beside a message (stop-right-after-a-message.test.mjs,
// stop-on-record.test.mjs): the sessions a terminal joins, a model of the test's own, on loopback or in the process, and
// runners of the test's own. No key, no network.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness } from "@earendil-works/pi-durable";
import { WebSocket } from "ws";
import { findCodex } from "../../run-adapters-codex/dist/binary.js";
import { verifyCodexBinary } from "../../run-adapters-codex/dist/verify.js";
import { copyStandIn } from "../../run-adapters-codex/test/stand-in.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { streamingSandbox } from "./fixtures/streaming-sandbox.mjs";
import { onPostgres, raw, serverStoreOnTarget } from "./store-target.mjs";
import { agent, jsonLines, scratch, serve, startInProcessRunner, withEnv, wholeLines } from "./support.mjs";
import { journalRecords } from "../dist/runner/journal-reader.js";
import { MESSAGE_CHECK_FLOOR } from "../dist/runner/presence.js";
import { Channel } from "../dist/runner/run-channel.js";
import { RUNNER_STALE_MS } from "../dist/store/store.js";
import { runFolder } from "../dist/workspace/index.js";

export const KEY = `not-a-secret-${"gateway"}`;
export const NAMES = ["AGENTRUN_SUBAGENTS_HARNESSES", "AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "AGENTRUN_EXPERIMENTAL_CODEX_TUI", "AGENTRUN_CODEX_STANDIN", "AGENTRUN_SERVE_CODEX_STANDIN"];
export const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const until = async (check, what, ms = 30_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await pause(25)) if (await check()) return;
  assert.fail(`timed out: ${what}`);
};

/** The store that a test's server opened, for the test's own reads and writes. */
export const storeOf = (data) => raw(onPostgres ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(data, "store.sqlite"));
/** What stands at `path` in a column of JSON text, as `db` reads it. */
export const inJson = (db, column, ...path) => (db.kind === "postgres" ? `(${column}::json #>> '{${path}}')` : `json_extract(${column}, '$.${path.join(".")}')`);
/** On `event` of a row that `when` holds for, `then`, in the same write. */
export const onWrite = (db, name, event, when, then) => db.exec(db.kind === "postgres"
  ? `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF ${when} THEN ${then}; END IF; RETURN NEW; END $$;
    CREATE TRIGGER ${name} AFTER ${event} FOR EACH ROW EXECUTE FUNCTION ${name}()`
  : `CREATE TRIGGER ${name} AFTER ${event} WHEN ${when} BEGIN ${then}; END`);

/** The tests' messages in a request's newest user message, as a model reads them: "say 1", "drop 2". Whole in itself, as
 *  pi's model module holds it as text. */
export const wordsIn = (body) => {
  const items = body?.messages ?? body?.input ?? [];
  const text = (item) => JSON.stringify(item).replaceAll("\\n", " ");
  const newest = items.findLast?.((item) => item.role === "user" && /\b(?:say|drop) \d/.test(text(item)));
  return [...text(newest ?? "").matchAll(/\b(?:say|drop) \d+/g)].map(([words]) => words);
};

/** The model of a test, a gateway: it answers "On say N: done." to a request whose newest words are "say N", and holds one whose
 *  newest words are "drop N" open for good, so a turn that was not stopped shows. */
export async function modelFor(t, usage, more = {}) {
  const gateway = await startFauxGateway({
    usage,
    text: ({ body }) => `On ${wordsIn(body).at(-1)}: done.`,
    hang: ({ body }) => wordsIn(body).at(-1)?.startsWith("drop") === true,
    ...more,
  });
  t.after(() => gateway.close());
  return { url: gateway.url, bodies: async () => gateway.requests.filter(({ method }) => method === "POST").map(({ body }) => body) };
}

/** The same model in the process, for pi, whose sandbox stand-in runs beside one alone: each request is a line in a file,
 *  read once it is whole. */
export async function fauxFor(t) {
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
  return { faux: model, bodies: async () => wholeLines(await readFile(asked, "utf8")).map((line) => JSON.parse(line)) };
}

/** A client on the attach route of the run, once the run's front is handed over. */
export async function dial(t, { url, token, store }, id, cli, headers = {}) {
  await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === cli), "the session's front handed over", 120_000);
  for (const end = Date.now() + 60_000; ; await pause(200)) {
    const ws = new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/${id}/attach/${cli}`, { headers: { authorization: `Bearer ${token}`, ...headers }, handshakeTimeout: 60_000 });
    t.after(() => ws.terminate());
    const got = [];
    let closed;
    ws.on("message", (data) => got.push(JSON.parse(String(data))));
    ws.on("close", (code, why) => { closed = `its terminal was closed: ${code} ${why}`; });
    if (await new Promise((resolve) => (ws.once("open", () => resolve(true)), ws.once("error", () => resolve(false)), ws.once("unexpected-response", () => resolve(false))))) {
      return { got, send: (frame) => ws.send(JSON.stringify(frame)), answer: async (find, what) => {
        await until(() => got.some(find), what, 60_000).catch((error) => { throw closed ? new Error(`${error.message}; ${closed}`) : error; });
        return got.find(find);
      }, close: async () => (ws.close(), await once(ws, "close")) };
    }
    if (Date.now() > end) assert.fail("the route never took the client");
  }
}

// This checkout's version is under the floor of a client's messages: its runner's row says a release's.
const runnerForSteers = async ({ data }) => {
  const db = await storeOf(data);
  const [other, set] = ["NEW.version <> '0.1.0-beta.570'", "UPDATE runners SET version = '0.1.0-beta.570'"];
  await onWrite(db, "released_put", "INSERT ON runners", other, `${set} WHERE runner = NEW.runner`);
  await onWrite(db, "released_beat", "UPDATE OF version ON runners", other, `${set} WHERE runner = NEW.runner`);
  await db.exec(set);
  await db.close();
};

/** Each session a terminal joins: its server's environment and its agent, and its terminal's two frames. `say` sends a
 *  message and answers once the run took or refused it; `stop` sends the stop and answers once it is answered. */
export const SUBJECTS = {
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
    served: runnerForSteers,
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

/** The sessions with sub-agents of their own, on their real programs: how the model starts one, given `task`. Codex's
 *  terminal stops its main thread alone while they work, as Codex's own does (docs/codex-attach.md): there the stop is the
 *  run's own, `byRun`, which ends them all. */
const pinned = verifyCodexBinary(findCodex());
/** A shared server runs Codex's own code mode in a jail alone, and this suite's on Postgres has none: there, a model without it. */
const HELPED_MODEL = onPostgres ? "gpt-6-classic-test" : "gpt-6.1-sol";
export const HELPED = {
  "Claude Code": {
    ...SUBJECTS["Claude Code"], id: "claude-agent",
    spawn: (task) => ({ name: "Agent", input: { description: "helper", prompt: task, subagent_type: "general-purpose" } }),
  },
  Codex: {
    ...SUBJECTS.Codex, id: "codex", byRun: true, skip: pinned instanceof Error && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== "1" && pinned.message,
    env: ({ url }) => ({ AGENT_MODEL_BASE_URL: url, AGENT_MODEL: HELPED_MODEL, AGENT_MODEL_API_KEY: KEY, AGENT_MODEL_PRICE: "1,2,0.5" }),
    spawn: (task) => ({ namespace: "collaboration", name: "spawn_agent", input: { task_name: "helper", message: task, fork_turns: "none" } }),
  },
};

/** A run of `subject` started blank with its terminal joined, its first message answered. Without `joins`, no terminal: it is
 *  started with that message, or with `first`, which is not waited for. */
export async function talking(t, subject, { run: asks = {}, joins = true, first, ...more } = {}) {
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
  const started = async () => {
    assert.equal((await server.api("POST", "/agents", agent("one", subject.agent))).status, 201);
    const run = await server.api("POST", "/agents/one/runs", { input: { content: joins ? "" : (first ?? "say 1") }, ...asks });
    assert.equal(run.status, 202, JSON.stringify(run.body));
    return run.body.run_id;
  };
  const id = await (subject.started ?? started)(server);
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
    /** Each request, whole, behind its newest words. */
    requested: async () => (await bodies()).map((body) => [wordsIn(body).at(-1), JSON.stringify(body)]),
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
  if (first) return talk;
  if (client) assert.equal(await talk.say("say 1"), undefined);
  await talk.answered("say 1");
  await talk.rested("say 1");
  return talk;
}

/** The run lost to its runner as it stands: the next runner takes it up. */
export async function lost({ server: { store, data }, id }) {
  const { epoch } = await store.runs.get(id);
  const db = await storeOf(data);
  await db.exec(`UPDATE runs SET runner = NULL, claimed_until = 0, epoch = epoch + 1 WHERE id = '${id}' AND epoch = ${epoch}`);
  await db.close();
  return epoch;
}

/** The next runner waits until the stop is written. */
export async function takenOver(t, talk) {
  const { server: { store }, id } = talk;
  const { epoch } = await store.runs.get(id);
  let released = false;
  let held = false;
  const release = () => { released = true; };
  t.after(release);
  const { open } = Harness;
  t.mock.method(Harness, "open", async (...args) => {
    const harness = await open.apply(Harness, args);
    const { root } = harness;
    harness.root = async (...asked) => {
      if ((await store.runs.get(id)).epoch > epoch + 1 && (await store.agentAttaches.of(id)).length > 0) {
        held = true;
        await until(() => released, "the next runner released", 90_000);
      }
      return root.apply(harness, asked);
    };
    return harness;
  });
  await lost(talk);
  await until(() => held, "the next runner opened the session", 90_000);
  return release;
}

/** The run's entries by their kind, in order. */
export async function recordOf({ server: { data }, id }) {
  const db = await storeOf(data);
  const rows = await db.all("SELECT record FROM pi_entries WHERE run_id = ? ORDER BY id", id);
  await db.close();
  return rows.map(({ record }) => JSON.parse(record).kind).join(" ");
}

/** How many of the run's entries hold `words`, but for the message as it was handed over. */
export async function heldIn({ server: { data }, id }, words) {
  const db = await storeOf(data);
  const row = await db.get(`SELECT count(*) AS n FROM pi_entries WHERE run_id = '${id}' AND record LIKE '%${words}%' AND ${inJson(db, "record", "kind")} <> 'kernel.submission'`);
  await db.close();
  return Number(row.n);
}

/** Stops the run, and says whether a request had left by then since `posted`: a turn whose model was asked with a message
 *  takes the message with it, and one whose model was not leaves it to be the next. */
export async function stopped(t, talk, name, posted, path = "/stop") {
  assert.equal((await talk.api("POST", path, {})).status, path === "/cancel" ? 202 : 200);
  const out = (await talk.posted()) - posted;
  t.diagnostic(`${out} requests out as the stop was answered`);
  if (name === "Codex") assert.equal(out, 0, "the stop came before the model was asked");
  return out;
}

/** The stand-in as Codex is: a request holds the whole conversation, one that is out is dropped for a message in its turn,
 *  recorded, and asked again with it at once, and a stop drops it too. */
export const AS_CODEX = { FAKE_CODEX_MODEL: "responses", FAKE_CODEX_STEER: "next", FAKE_CODEX_CUT: "drop" };

/** `subject`, its runs in processes of their own, on runners of the test's own: `closes()` closes the first, `next()` starts
 *  another. While `quiet`, a run's process tells its runner no more that its clients have a turn. `runner`: more of each
 *  runner's own options. */
export const onRunners = (t, subject, more, runner = {}) => {
  let server, close;
  const on = { quiet: false, had: 0 };
  const { expose, call } = Channel.prototype;
  t.after(() => Object.assign(Channel.prototype, { expose, call }));
  Channel.prototype.expose = function (name, target) {
    return expose.call(this, name, name !== "runner" || typeof target !== "function" ? target : (method, args, ...rest) => {
      if (on.quiet && method === "clients" && args[0] === false) return undefined;
      const answer = target(method, args, ...rest);
      if (on.sending && method === "flush") return on.sending(answer);
      if (!on.ending || method !== "drainModelReports") return answer;
      return Promise.resolve(answer).then(async (read) => { on.ending.reached(); await on.ending.told; return read; });
    });
  };
  Channel.prototype.call = function (to, method, args) {
    const answer = call.call(this, to, method, args);
    if (to === "loop" && method === "command") answer.then(() => void (on.had += 1), () => {});
    if (to === "loop" && method === "stop") on.ending?.tell();
    return answer;
  };
  const start = async () => void (close = await startInProcessRunner(server.data, { faux: undefined, childRuns: { log: () => {} }, runnerTiming: { drainMs: 3_000 }, ...runner }));
  return Object.assign(on, {
    subject: { ...subject, env: (model, t) => subject.env(model, t, more), served: async (one) => { server = one; await start(); t.after(() => close()); await subject.served?.(one); } },
    closes: () => close(),
    /** The next turn's end waits at its first read of the store until `closes`: once it waits there. */
    endsAsItCloses: () => new Promise((reached) => {
      let tell;
      const told = new Promise((resolve) => (tell = resolve));
      on.ending = { reached, told, tell };
    }),
    next: async () => { on.ending = undefined; await start(); },
    /** The next waiting message of `talk` stays on its way to its session, `there` once it is, until `goes`. */
    holdsSend: async (talk) => {
      const sent = () => heldIn(talk, "agentrun.message.sending");
      const before = await sent();
      let reached, goes;
      const there = new Promise((resolve) => (reached = resolve));
      const told = new Promise((resolve) => (goes = resolve));
      on.sending = async (answer) => {
        const value = await answer;
        if (on.sending && (await sent()) > before) { on.sending = undefined; reached(); await told; }
        return value;
      };
      return { there, goes };
    },
  });
};

/** Each request the model had is on the run's journal once, and settled once. One whose program left while its hold was
 *  written was never sent: it is settled at nothing. */
export const settledOnce = async (talk) => {
  const db = await storeOf(talk.server.data);
  const rows = await db.all("SELECT record FROM pi_entries WHERE run_id = ? AND CAST(record AS TEXT) LIKE '%runner.%' ORDER BY id", talk.id);
  await db.close();
  const entries = rows.map(({ record }) => (typeof record === "string" ? JSON.parse(record) : record));
  const turns = (of) => entries.filter(({ kind }) => kind === of).map(({ data }) => data.turn).sort();
  assert.deepEqual(turns("runner.turn"), turns("runner.request"), "each request is settled once");
  const unsent = entries.filter(({ kind, data }) => kind === "runner.turn" && data.rule === "nothing:never_left").map(({ data }) => [data.usd, data.bookedUsd]);
  assert.deepEqual(unsent, unsent.map(() => [0, 0]), "one never sent is booked at nothing");
  assert.equal(turns("runner.request").length - unsent.length, await talk.posted(), "each request is held once");
};

// Claude Code's request waits until the log's write of the message it holds is over.
export const claude = SUBJECTS["Claude Code"];

/** For `lostAt`: as pi's own record says that a turn is over. */
export const TURN_OVER = Symbol("a turn is over in pi's record");
/** The run lost to its runner as an entry like `words` is written to its journal; with none, as pi's own record says that a
 *  task of its turn is to end. The claim it had. `next`: lost by the claim after the one it has now. */
export const lostAt = async (talk, words, { next = false } = {}) => {
  // At rest it reads parked a moment before its runner lets go of it, which is a step of its epoch too.
  if (next) await until(async () => !(await talk.server.store.runs.get(talk.id)).runner, "the run with no runner");
  const { epoch } = await talk.server.store.runs.get(talk.id);
  const db = await storeOf(talk.server.data);
  const [event, when] = words === undefined ? ["UPDATE ON pi_tasks", "NEW.abort_requested = 1"]
    : words === TURN_OVER ? ["UPDATE ON pi_submissions", "NEW.status IN ('done', 'unanswered')"]
    : ["INSERT ON pi_entries", `NEW.record LIKE '${words}'`];
  await onWrite(db, "lose_claim", event, `NEW.run_id = '${talk.id}' AND ${when}`,
    `UPDATE runs SET runner = NULL, claimed_until = 0, epoch = epoch + 1 WHERE id = NEW.run_id AND epoch = ${epoch + (next ? 1 : 0)}`);
  await db.close();
  return epoch + (next ? 1 : 0);
};

/** The first turn is over. The loop waits at its first waitForIdle until the test lets it go. */
export async function queuedPiTurn(t, { idle = false, failed = false } = {}) {
  await serverStoreOnTarget();
  const dir = await scratch(t);
  const [faux, log, first, second] = ["model.mjs", "asked", "first", "second"].map((file) => join(dir, file));
  const letGo = Promise.withResolvers();
  const release = () => writeFile(second, "");
  t.after(async () => {
    letGo.resolve();
    await writeFile(first, "");
    await release();
  });
  await writeFile(faux, `import { appendFileSync } from "node:fs";
import held from "${new URL("./fixtures/faux-held-turn.mjs", import.meta.url)}";
export { cost, usage } from "${new URL("./fixtures/faux-subagent.mjs", import.meta.url)}";
const wordsIn = ${wordsIn};
export default async function reply(context, faux) {
  const words = wordsIn(context).at(-1);
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ words, messages: context.messages }) + "\\n");
  const file = words === "say 1" ? ${JSON.stringify(first)} : words === "say 2" ? ${JSON.stringify(second)} : undefined;
  if (file) {
    const cut = new Promise((resolve) => faux.signal.addEventListener("abort", resolve, { once: true }));
    await Promise.race([held({ messages: [{ role: "user", content: "Hold until " + file + "." }] }, faux), cut]);
    if (faux.signal.aborted) return faux.message("", { stopReason: "aborted" });
  }
  if (${failed} && words === "say 1") return faux.message("", { stopReason: "error", errorMessage: "400 Invalid request" });
  return faux.message("On " + words + ": done.");
}
`);
  const asked = () => jsonLines(log).map(({ words }) => words);
  const { open } = Harness;
  let waits = 0;
  t.mock.method(Harness, "open", async (...args) => {
    const harness = await open.apply(Harness, args);
    const { waitForIdle } = harness;
    t.mock.method(harness, "waitForIdle", async (...given) => {
      if (++waits === 1) await letGo.promise;
      return waitForIdle.apply(harness, given);
    });
    return harness;
  }, { times: 1 });
  const options = { faux, runnerTiming: { drainMs: 0, commandPollMs: 30, pollMs: 30 } };
  const server = await serve(t, options);
  assert.equal((await server.api("POST", "/agents", agent("one", { harness: "pi" }))).status, 201);
  const start = async (content) => {
    const run = await server.api("POST", "/agents/one/runs", { input: { content }, max_cost_usd: 5 });
    assert.equal(run.status, 202, JSON.stringify(run.body));
    return run.body.run_id;
  };
  const id = await start("say 1");
  const api = (path, body = {}) => server.api("POST", `/runs/${id}${path}`, body);
  const row = (run = id) => server.store.runs.get(run);
  const done = (run = id) => until(async () => (await row(run)).state === "ended", "the run ended");
  const journal = (run = id) => journalRecords(server.store.readJournal(run), BACKGROUND_CONTEXT);
  await until(() => asked().length === 1, "the first request");
  let queued;
  if (failed) {
    // A steer for this turn alone cannot reopen a stopped run.
    await runnerForSteers(server);
    const sent = await api("/messages", { content: "say 2", expect_mode: "steer" });
    assert.equal(sent.status, 202);
    queued = sent.body.message_id;
    await until(async () => (await journal()).submissions[1]?.status === "queued", "the message queued with Pi");
  }
  await writeFile(first, "");
  await until(() => waits === 1, "the first turn ended");
  if (!idle && !failed) {
    assert.equal((await api("/messages", { content: "say 2" })).status, 202);
    await until(() => asked().length === 2, "the second request");
    letGo.resolve();
  }
  return {
    id, server, start, api, row, done, journal, asked, release, queued,
    last: () => jsonLines(log).at(-1).messages,
    letGo: letGo.resolve,
    waits: () => waits,
    next: async () => {
      const close = await startInProcessRunner(server.data, options);
      t.after(close);
    },
  };
}
