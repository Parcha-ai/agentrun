// An answer a person stops while it is written (runner/loop/stopped-answer.ts). Claude Code, Codex and pi all leave the
// cut answer out of their next request, so the run tells the model once, beside the person's next message, what it had
// written: "shorter" and "go on" then mean something. Real sessions, the model a stand-in on loopback; no key, no network.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test as onEither } from "node:test";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { WebSocket } from "ws";
import { copyStandIn } from "../../run-adapters-codex/test/stand-in.mjs";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { streamingSandbox } from "./fixtures/streaming-sandbox.mjs";
import { SUBJECTS as HELD, storeOf } from "./stop-after-message-support.mjs";
import { serverStoreOnTarget, sqliteAdapterTests } from "./store-target.mjs";
import { agent, journalOf, scratch, serve, startInProcessRunner, withEnv } from "./support.mjs";
import { runFolder } from "../dist/workspace/index.js";
import { turnStoppedByPerson } from "../dist/runner/loop/cli-record.js";
import { cliStoppedAnswer, computerNoteRow, piStoppedAnswer } from "../dist/runner/loop/computer-notes.js";
import { COMPUTER_NOTE, HOST_PHASE, REQUEST_STARTED } from "../dist/timeline/index.js";
import { HELD_FOR_CLIENTS, HOLD_TURN, KINDS } from "../dist/runner/journal-kinds.js";

/** The rows that read the run's journal from the store's file. Those on a host's stop run on either store. */
const test = sqliteAdapterTests(onEither, "the run's journal read from the store's file");
const KEY = `not-a-secret-${"gateway"}`;
const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "AGENTRUN_EXPERIMENTAL_CODEX_TUI", "AGENTRUN_CODEX_STANDIN", "AGENTRUN_SERVE_CODEX_STANDIN"];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check, what, ms = 60_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await pause(50)) if (await check()) return;
  assert.fail(`timed out: ${what}`);
};

const FIRST = "The keeper climbed the stairs at dusk.";
const SECOND = "He found the lamp already burning.";
const LONG = `OPENING-OF-IT ${"filler ".repeat(1_425)}`.slice(0, 9_986) + " CLOSING-OF-IT";

// Which turn counts, and what of its words the note holds, over a record written by hand.

const entriesOfKinds = (rows) => rows.map(([kind, data, model], at) => ({ id: at + 1, kind, data, ...(model ? { model } : {}) }));
const turn = (words, end = { status: "interrupted", byPerson: true }) => [[KINDS.message, { role: "person", text: "go" }], [KINDS.turnStart, {}], ...(words === undefined ? [] : [[KINDS.message, { role: "model", text: words }]]), [KINDS.turnEnd, end]];
const quoted = (note) => note?.words.split("<stopped-answer>\n")[1]?.split("\n</stopped-answer>")[0];
const asItIs = (text) => text;

test("only the last stopped answer counts, and a turn that ended any other way adds nothing", () => {
  const read = (...rows) => quoted(cliStoppedAnswer(entriesOfKinds(rows), asItIs));
  assert.equal(read(...turn("one"), ...turn("two")), "two");
  assert.equal(read(...turn("one"), ...turn(undefined)), "one", "a turn that wrote nothing and made no call leaves it");
  for (const end of [{ status: "completed" }, { status: "failed" }, { status: "interrupted" }]) {
    assert.equal(read(...turn("one"), ...turn("two", end)), undefined, JSON.stringify(end));
  }
  const call = [[KINDS.turnStart, {}], [KINDS.message, { role: "model", text: "Running it." }], [KINDS.callStart, { callId: "c" }], [KINDS.callEnd, { callId: "c" }], [KINDS.turnEnd, { status: "interrupted", byPerson: true }]];
  assert.equal(read(...turn("one"), ...call), undefined, "stopped while a command ran: nothing was being written");
  const told = cliStoppedAnswer(entriesOfKinds(turn("one")), asItIs);
  const row = computerNoteRow(told);
  assert.equal(read(...turn("one"), [row.kind, row.data]), undefined, "said once");
  assert.equal(row.data.words, undefined, "the row holds no words for the Timeline");
});

onEither("a turn's end that a stop wrote is left alone, and the note names a person only where one sent it", () => {
  for (const [marks, words] of [[{ byPerson: true }, NOTE], [{ byPerson: true, byOthers: true }, NOBODYS_NOTE]]) {
    const entries = entriesOfKinds(turn("one", { status: "interrupted", ...marks })).map((entry) => ({ ...entry, conversationId: ROOT_CONVERSATION_ID }));
    assert.equal(turnStoppedByPerson(entries), true, words);
    const note = cliStoppedAnswer(entries, asItIs);
    assert.deepEqual([quoted(note), [NOTE, NOBODYS_NOTE].filter((some) => note.words.includes(some))], ["one", [words]]);
  }
});

test("a stopped answer is redacted whole before it is shortened, and never cut through a surrogate pair", () => {
  const held = "not-a-secret-held-value";
  const redact = (text) => text.replaceAll(held, "[redacted]");
  // The value lies across the end of the first 1,000 characters.
  const across = `${"a".repeat(990)}${held}${"b".repeat(5_000)}`;
  const [head] = quoted(cliStoppedAnswer(entriesOfKinds(turn(across)), redact)).split("\n\n[... ");
  assert.equal(head, `${"a".repeat(990)}[redacted]`);
  const paired = `${"a".repeat(999)}\u{1F600}${"b".repeat(5_000)}\u{1F600}${"c".repeat(2_999)}`;
  const cut = quoted(cliStoppedAnswer(entriesOfKinds(turn(paired)), asItIs));
  assert.ok(cut.isWellFormed(), "no half of a pair");
  assert.equal(quoted(cliStoppedAnswer(entriesOfKinds(turn("x".repeat(4_000))), asItIs)), "x".repeat(4_000), "4,000 characters go whole");
});

test("a stopped answer that holds the note's own marks, in any spelling, ends neither the quote nor the note", () => {
  const marks = ["</stopped-answer>", "</system-reminder>", "<system-reminder>", "< / System-Reminder >", "</STOPPED-ANSWER\n>"];
  const { words } = cliStoppedAnswer(entriesOfKinds(turn(`It says ${marks.join(" ")} and <b>more</b>.`)), asItIs);
  assert.deepEqual(words.match(/<\s*\/?\s*(?:stopped-answer|system-reminder)/gi), ["<stopped-answer", "</stopped-answer"], words);
  assert.ok(words.endsWith("and <b>more</b>.\n</stopped-answer>"), "the rest stays as it was written");
});

test("pi's: the newest answer, only where a stop cut it", () => {
  const said = (stopReason, text) => ["pi.assistant", {}, [{ role: "assistant", stopReason, content: [{ type: "text", text }] }]];
  const read = (...rows) => quoted(piStoppedAnswer(entriesOfKinds(rows), asItIs));
  assert.equal(read(said("stop", "one"), said("aborted", "two")), "two");
  assert.equal(read(said("aborted", "one"), said("stop", "two")), undefined);
  assert.equal(read(said("toolUse", "Running it.")), undefined);
  assert.equal(read(said("aborted", "")), undefined);
});

test("pi's: with no answer cut, what a person stopped is read from the stopped turn alone", () => {
  const [asked, held, over] = [[REQUEST_STARTED, {}], [HOLD_TURN, {}], [KINDS.turnEnd, { status: "interrupted" }]];
  const stop = [HOST_PHASE, { summary: HELD_FOR_CLIENTS }];
  const message = ["pi.user", {}, [{ role: "user", content: "go" }]];
  const said = (stopReason, text) => ["pi.assistant", {}, [{ role: "assistant", stopReason, content: [{ type: "text", text }] }]];
  const result = (code) => ["pi.tool-result", code ? { diagnostics: [{ code }] } : {}, [{ role: "toolResult" }]];
  const step = [said("toolUse", "Running it."), result()];
  const many = "(The messages above were stopped before any work on them began.)";
  const input = (requestId) => [KINDS.input, { origin: { kind: "trigger" }, ...(requestId ? { requestId } : {}) }, [{ role: "user", content: "go" }]];
  const cut = "What was written.";
  for (const [what, rows, words] of [
    ["no answer yet", [message, asked, over], UNWORKED],
    ["two messages in one turn", [message, message, asked], many],
    ["a message no request was made for", [said("stop", "Done."), held, message, over], UNWORKED],
    ["an answer with no words in it yet", [message, asked, said("aborted", ""), over], UNWORKED],
    ["between two steps", [message, asked, ...step, asked, over], STOPPED_WORK],
    ["a message that came after a step", [message, asked, ...step, message, asked], UNWORKED],
    ["an earlier turn's cut answer, told", [message, asked, said("aborted", "one"), over, [COMPUTER_NOTE, { answer: 3 }], held, message, asked, over], UNWORKED],
    ["an earlier turn's cut answer, never told", [message, asked, said("aborted", "one"), held, message, asked, over], UNWORKED],
    ["an earlier request's cut answer", [message, asked, said("aborted", "one"), asked, over], UNWORKED],
    ["a turn that failed before", [message, asked, said("error", ""), message, asked], UNWORKED],
    ["a message no person typed", [said("stop", "Done."), held, input("one"), asked, over], UNWORKED],
    ["the job as a learned workflow took it", [input(), asked, over], undefined],
    ["after a turn that ended held", [message, asked, ...step.slice(0, 1), result("aborted"), over, [HOST_PHASE, { summary: HELD_FOR_CLIENTS }], message, asked], UNWORKED],
    ["no answer yet, the stop's row first", [message, asked, stop, over], UNWORKED],
    ["two messages in one turn, the stop's row first", [message, message, asked, stop, over], many],
    ["between two steps, the stop's row first", [message, asked, ...step, asked, stop, over], STOPPED_WORK],
    ["a cut call, the stop's row first", [message, asked, said("toolUse", ""), stop, result("aborted"), over], undefined],
    ["a stopped turn before, the stop's row first in both", [message, asked, stop, over, message, asked, stop, over], UNWORKED],
    ["a stopped command before, the stop's row first in both", [message, asked, said("toolUse", ""), stop, result("aborted"), over, message, asked, stop, over], UNWORKED],
    ["a stopped turn before, its row behind its end", [message, asked, ...step, over, stop, message, asked, stop, over], UNWORKED],
    ["a finished answer, the stop's row first", [message, asked, stop, said("stop", "Done."), over], undefined],
    ["the next message, come after the stop's row", [message, asked, stop, message, over], undefined],
    ["the same, after a step", [message, asked, ...step, asked, stop, message, over], undefined],
    ["the same, two of them", [message, asked, stop, message, message, over], undefined],
    ["the same, after a cut call", [message, asked, said("toolUse", ""), stop, result("aborted"), message, over], undefined],
    ["a message after a stopped turn, no request made", [message, asked, over, [COMPUTER_NOTE, {}], stop, message, over], UNWORKED],
    ["the next message, come as the turn ended", [message, asked, over, message], undefined],
    ["the same, just before that end", [message, asked, message, over], undefined],
    ["the same, its request sent", [message, asked, over, message, asked], undefined],
    ["the same, after a cut call", [message, asked, said("toolUse", ""), result("aborted"), message, over], undefined],
    ["a cut call", [message, asked, said("toolUse", ""), result(), result("aborted"), over], undefined],
    ["a finished answer", [message, asked, said("stop", "Done."), over], undefined],
    ["said already", [message, asked, over, [COMPUTER_NOTE, { answer: 1 }]], undefined],
    ["said with the stop's row, an end behind it", [message, over, [...stop, [{ role: "user", content: [{ type: "text", text: UNWORKED }] }]], over], undefined],
    ["a turn that failed", [message, asked, [KINDS.turnEnd, { status: "failed" }]], undefined],
    ["a run that ended", [message, asked, [KINDS.end, {}]], undefined],
  ]) {
    assert.equal(piStoppedAnswer(entriesOfKinds(rows), asItIs, true)?.words, words, what);
    assert.equal(piStoppedAnswer(entriesOfKinds(rows), asItIs), undefined, `${what}, stopped by no person`);
  }
  // The next message, come as the turn ended, leaves the cut answer to be told.
  const answered = [message, asked, said("aborted", cut)];
  for (const rows of [[message, asked, stop, said("aborted", cut), over], [...answered, stop, message, over], [message, asked, stop, said("aborted", cut), message, over], [...answered, message, over], [...answered, over, message], [...answered, over, message, asked]]) {
    assert.equal(quoted(piStoppedAnswer(entriesOfKinds(rows), asItIs, true)), cut);
  }
});

/** What the stand-in model says to the person's newest words: an answer it never ends, nothing at all for as long as the
 *  request lasts, a command, or a short answer. */
const answerTo = (words) =>
  /tell the story/.test(words) ? { open: `${FIRST} ${SECOND}` }
  // Enough past the two sentences for the front to stream both while it holds back the tail for redaction.
  : /stream a story/.test(words) ? { open: `${FIRST} ${SECOND} ${"more ".repeat(200)}` }
  : /tell a long one/.test(words) ? { open: LONG }
  : /think first/.test(words) ? { hang: true }
  : /run the command/.test(words) ? { command: "sleep 30" }
  : /one step, then think/.test(words) ? { command: "true", thinks: true }
  : { say: "Answered." };

const textOf = (item) => (typeof item?.content === "string" ? item.content : (item?.content ?? []).map((part) => part.text ?? "").join("\n"));
const itemsOf = (body) => body?.messages ?? body?.input ?? [];
/** The person's newest words in a request: the last text of its last user message that is no note. */
const newest = (body) => {
  const user = itemsOf(body).findLast((item) => item.role === "user");
  const parts = typeof user?.content === "string" ? [user.content] : (user?.content ?? []).map((part) => part.text ?? "");
  return parts.findLast((part) => !part.startsWith("<system-reminder>")) ?? "";
};

/** The model, a gateway: Messages (Claude Code) and Responses (Codex, and pi). */
async function gatewayFor(t) {
  const stepped = (body) => itemsOf(body).at(-1)?.type === "function_call_output";
  const commandIn = (body) => (stepped(body) ? undefined : answerTo(newest(body)).command);
  const gateway = await startFauxGateway({
    call: ({ body }) => (commandIn(body) ? { name: "bash", input: { command: commandIn(body) } } : undefined),
    hang: ({ body }) => answerTo(newest(body)).hang === true || (stepped(body) && answerTo(newest(body)).thinks === true),
    begin: ({ body }) => answerTo(newest(body)).open !== undefined,
    text: ({ body }) => answerTo(newest(body)).open ?? "Answered.",
  });
  t.after(() => gateway.close());
  return { url: gateway.url, bodies: async () => gateway.requests.filter(({ method }) => method === "POST").map(({ body }) => body) };
}

async function loseClaim(data, id) {
  const db = await storeOf(data);
  await db.exec(`UPDATE runs SET runner = NULL, claimed_until = 0, epoch = epoch + 1 WHERE id = '${id}'`);
  await db.close();
}

/** A client on the attach route of the run, once the run's front is handed over. */
async function dial(t, { url, token, store }, id, cli) {
  await until(async () => (await store.agentAttaches.of(id)).some((row) => row.cli === cli), "the session's front handed over", 120_000);
  for (const end = Date.now() + 60_000; ; await pause(200)) {
    const ws = new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/${id}/attach/${cli}`, { headers: { authorization: `Bearer ${token}` }, handshakeTimeout: 60_000 });
    t.after(() => ws.terminate());
    const got = [];
    ws.on("message", (data) => got.push(JSON.parse(String(data))));
    if (await new Promise((resolve) => (ws.once("open", () => resolve(true)), ws.once("error", () => resolve(false)), ws.once("unexpected-response", () => resolve(false))))) {
      return { got, send: (frame) => ws.send(JSON.stringify(frame)), answer: async (find, what) => (await until(() => got.some(find), what), got.find(find)) };
    }
    if (Date.now() > end) assert.fail("the route never took the client");
  }
}

/** Each session a terminal joins: its server's environment and its agent, and its terminal's two frames. */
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
          await client.answer((frame) => frame.message?.response?.request_id === request_id, "the stop answered");
        },
      };
    },
  },
  Codex: {
    cli: "codex",
    env: async ({ url }, t) => {
      const standIn = join(await scratch(t), "codex-stand-in.mjs");
      await copyStandIn(standIn);
      return {
        AGENTRUN_CODEX_STANDIN: "1",
        AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "responses", FAKE_CODEX_CUT: "drop" } }),
        AGENT_MODEL_BASE_URL: url, AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: KEY, AGENT_MODEL_PRICE: "1,2,0.5",
      };
    },
    agent: { harness: "codex" },
    // This checkout's version is under the floor of a client's messages: its runner's row says a release's.
    served: HELD.Codex.served,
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
        stop: async () => void (await ask("turn/interrupt", { threadId, turnId: client.got.findLast((frame) => frame.method === "turn/started")?.params.turn.id })),
      };
    },
  },
  pi: {
    cli: "pi",
    skip: !existsSync("/usr/bin/setpriv") && "no setpriv here",
    env: ({ url }) => ({ AGENT_MODEL_BASE_URL: url, AGENT_MODEL: "openai/gpt-6.1-sol", AGENT_MODEL_API_KEY: KEY, AGENT_MODEL_PRICE: "1,2,0.5" }),
    // Its server is a faux one, for the docker stand-in alone: its runner asks the gateway, as the CLIs' does.
    server: () => {
      let data;
      return { server: { fauxDocker: true, runner: false }, runner: { computerForClaim: async (launch) => streamingSandbox(runFolder(data, launch.agentId, launch.runId)) }, at: (made) => void (data = made.data) };
    },
    agent: { computer: { kind: "sandbox", provider: "docker" }, tools: ["bash"] },
    join: async (client) => {
      await client.answer((frame) => Array.isArray(frame.history), "its history first");
      const sent = async (event, what) => {
        const ack = randomUUID();
        client.send({ event, ack });
        return (await client.answer((frame) => frame.ack === ack, what)).error;
      };
      return { say: (words) => sent({ type: "prompt", message: words }, `${words} acknowledged`), stop: () => sent({ type: "abort" }, "the stop answered") };
    },
  },
};

const NOTE = "the person stopped your answer";
const NOBODYS_NOTE = "your answer was stopped while you were writing it";
const UNWORKED = "(The message above was stopped before any work on it began.)";
const STOPPED_WORK = "(The person stopped the work above here.)";
const count = (text, words) => text.split(words).length - 1;

/** A run of `subject` started blank with its terminal joined. */
async function talking(t, subject, more = {}) {
  await serverStoreOnTarget();
  const model = await gatewayFor(t);
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), ...(await subject.env(model, t)) }, NAMES);
  const own = subject.server?.();
  const server = await serve(t, { ...(own ? own.server : { faux: undefined }), ...more });
  own?.at(server);
  // The runner that takes the run over from the first: that one dies where it stands, nothing released.
  let takeOver = () => server.crashRunner();
  if (own) {
    const start = () => startInProcessRunner(server.data, { faux: undefined, ...own.runner, ...more, mcpOwn: server.own, serverFacts: server.serverFacts, runnerTiming: { name: server.beside.runner, incarnation: server.beside.incarnation } });
    const runners = [await start()];
    t.after(() => Promise.all(runners.map((close) => close())));
    takeOver = async () => {
      runners.at(-1).kill();
      runners.push(await start());
    };
  }
  await subject.served?.(server);
  const { api } = server;
  assert.equal((await api("POST", "/agents", agent("one", subject.agent))).status, 201);
  const run = await api("POST", "/agents/one/runs", { input: { content: "" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;
  const client = await dial(t, server, id, subject.cli);
  const terminal = await subject.join(client);
  const rows = async () => (await api("GET", `/runs/${id}/timeline?limit=500`)).body.rows;
  /** The requests the model was asked whose newest words hold `words`. */
  const askedWith = async (words) => (await model.bodies()).filter((body) => itemsOf(body).at(-1)?.type !== "function_call_output" && newest(body).includes(words));
  const state = async () => (await api("GET", `/runs/${id}`)).body;
  const talk = {
    ...terminal, id, server, rows, askedWith, takeOver, state, client,
    requests: async () => (await model.bodies()).length,
    idle: (what) => until(async () => (await state()).state === "idle", `the run between turns after ${what}`, 90_000),
    /** `words` sent from the terminal, or through the API where the terminal is gone, and answered. */
    async turn(words, { api: overApi = false } = {}) {
      const before = (await rows()).filter((row) => row.kind === "final_answer" && row.text === "Answered.").length;
      if (overApi) assert.equal((await api("POST", `/runs/${id}/messages`, { content: words })).status, 202);
      else assert.equal(await talk.say(words), undefined);
      await until(async () => (await rows()).filter((row) => row.kind === "final_answer" && row.text === "Answered.").length > before, `${words} answered`, 120_000);
      if (!overApi) await talk.idle(words);
      const [request] = await askedWith(words);
      assert.ok(request, `the model was asked ${words}`);
      return request;
    },
    /** `words` sent, its answer left to stream, and stopped: by the terminal's Esc, or by the run's stop, a person's or
     *  its host's own (`run`, the stop's body). */
    async stopped(words, { run: stopRun = false } = {}) {
      assert.equal(await talk.say(words), undefined);
      await until(async () => (await askedWith(words)).length > 0, `the model asked ${words}`, 120_000);
      // The words are on their way to the session: what a client is sent of them differs by harness.
      await pause(2_000);
      if (stopRun) {
        if (stopRun === true) assert.equal((await api("POST", `/runs/${id}/stop`)).status, 200);
        else await server.store.command(id, { kind: "stop", body: stopRun });
        await until(async () => (await state()).pending?.kind === "stopped", "the run stopped", 90_000);
      } else {
        await talk.stop();
        await talk.idle(`the stop of ${words}`);
      }
    },
  };
  await talk.turn("say hello");
  return talk;
}

/** Where `body` holds `words`: the places of its items that do, counted from the person's newest words `own`. */
const placeOf = (body, words) => itemsOf(body).flatMap((item, at) => (textOf(item).includes(words) ? [at] : []));
const wordsAt = (body, words) => placeOf(body, words).at(-1);

/** `next`'s request holds the stopped answer once, beside the person's words; `after`'s holds it at the same place. */
function toldOnce(next, after, own, told = NOTE) {
  for (const [where, body] of [["the next request", next], ["the request after", after]]) {
    const whole = JSON.stringify(body);
    assert.deepEqual([FIRST, SECOND, NOTE, NOBODYS_NOTE].map((words) => count(whole, words)), [1, 1, told === NOTE ? 1 : 0, told === NOTE ? 0 : 1], `${where} holds the stopped answer once: ${whole.slice(-3_000)}`);
    // The person stopped it: no process was lost, and the agent is not to carry on with what was stopped.
    assert.equal(count(whole, "[Recovery]"), 0, `${where} tells of no lost process`);
    assert.equal(count(whole, UNWORKED), 0, `${where} has its own note alone`);
  }
  const [note] = placeOf(next, told);
  assert.deepEqual(placeOf(next, FIRST), [note], "the words are in the note");
  assert.ok(wordsAt(next, own) - note >= 0 && wordsAt(next, own) - note <= 1, `beside the person's words: the note at ${note}, the words at ${wordsAt(next, own)}`);
  assert.deepEqual(placeOf(after, told), [note], "at the same place, never said again");
}

for (const [name, subject] of Object.entries(SUBJECTS)) {
  for (const [where, more] of [["in the runner", {}], ["in a run's own process", { childRuns: {} }]]) {
    test(`${name}, ${where}: the next message after a stopped answer tells the model, once, what it had written`, { timeout: 300_000, skip: subject.skip }, async (t) => {
      const talk = await talking(t, subject, more);
      await talk.stopped("tell the story");
      assert.ok((await talk.rows()).some((row) => row.kind === "user_message" && row.text === "tell the story"), "no turn is opened for the note");
      const asked = await talk.requests();
      const next = await talk.turn("shorter, please");
      assert.equal(await talk.requests(), asked + 1, "one request, the person's own");
      toldOnce(next, await talk.turn("thank you"), "shorter, please");
      assert.ok(!(await talk.rows()).some((row) => row.kind !== "final_answer" && row.kind !== "text_block" && row.text?.includes(SECOND)), "the Timeline gets no row of the note");
    });
  }

  for (const [how, run] of [["the terminal's Esc", false], ["the run's stop", true]]) {
    test(`${name}: a runner that took the run over after ${how} tells the model the same`, { timeout: 300_000, skip: subject.skip }, async (t) => {
      const talk = await talking(t, subject);
      await talk.stopped("tell the story", { run });
      await talk.takeOver();
      // The dead runner's claim runs out at once, not after its lease.
      if (!run) await loseClaim(talk.server.data, talk.id);
      const next = await talk.turn("go on from there", { api: true });
      toldOnce(next, await talk.turn("thank you", { api: true }), "go on from there");
    });
  }

  test(`${name}: a long stopped answer is told by its beginning and its end, saying how much is missing`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const talk = await talking(t, subject);
    await talk.stopped("tell a long one");
    const next = await talk.turn("shorter, please");
    const note = textOf(itemsOf(next)[placeOf(next, NOTE)[0]]);
    assert.ok(note, `the request holds the note: ${JSON.stringify(next).slice(-2_000)}`);
    assert.equal(LONG.length, 10_000);
    assert.ok(note.includes(LONG.slice(0, 1_000)) && !note.includes(LONG.slice(0, 1_001)), "its first 1,000 characters");
    assert.ok(note.includes(LONG.slice(-3_000)) && !note.includes(LONG.slice(-3_001)), "its last 3,000");
    assert.match(note, /6,000 characters left out/);
  });

  test(`${name}: a turn stopped before it wrote anything, and one that ended by itself, bring no note`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const talk = await talking(t, subject);
    assert.equal(count(JSON.stringify(await talk.turn("after one that ended")), NOTE), 0);
    await talk.stopped("think first");
    assert.equal(count(JSON.stringify(await talk.turn("after nothing was written")), NOTE), 0);
  });

  // A stop right after a message takes that message back (unbegun-messages.ts): the model was never asked, so the answer
  // stopped before it is still the last one.
  test(`${name}: a stop right after a message keeps the note of the answer stopped before it`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const talk = await talking(t, subject);
    await talk.stopped("tell the story");
    const said = talk.say("never mind that");
    await talk.stop();
    await said;
    await talk.idle("the message taken back");
    const next = JSON.stringify(await talk.turn("shorter, please"));
    assert.deepEqual([count(next, FIRST), count(next, NOTE)], [1, 1], next.slice(-3_000));
  });
}

for (const [how, lost, run] of [["", false, false], [", and the next runner has the run", true, false], [", by the run's stop", true, true]]) {
  test(`Codex: a message a person stopped is told as stopped: nothing was written${how}`, { timeout: 300_000 }, async (t) => {
    const talk = await talking(t, SUBJECTS.Codex);
    await talk.stopped("think first", { run });
    if (lost) {
      await talk.takeOver();
      if (!run) await loseClaim(talk.server.data, talk.id);
    }
    const asked = await talk.requests();
    const next = await talk.turn("and now?", { api: lost });
    assert.equal(await talk.requests(), asked + 1, "one request, the person's own");
    const places = placeOf(next, UNWORKED);
    assert.deepEqual(places, [wordsAt(next, "think first") + 1], "once, right after the message");
    assert.equal(wordsAt(next, "and now?"), places[0] + 1, "and before the next one");
    assert.deepEqual(placeOf(await talk.turn("thank you", { api: lost }), UNWORKED), places, "never said again");
    assert.ok(!JSON.stringify([await talk.rows(), talk.client.got]).includes(UNWORKED), "the person's page and terminal show none of it");
  });
}

const untold = (body) => [NOTE, UNWORKED, STOPPED_WORK].map((words) => count(JSON.stringify(body), words));

test("pi: a stop while a command runs brings no note", { timeout: 300_000, skip: SUBJECTS.pi.skip }, async (t) => {
  const talk = await talking(t, SUBJECTS.pi);
  await talk.stopped("run the command");
  const next = await talk.turn("and now?");
  assert.deepEqual(untold(next), [0, 0, 0]);
  assert.equal(count(JSON.stringify(next), "Tool bash was aborted"), 1, "the command's result says it");
});

for (const [how, lost, run] of [["", false, false], [", and the next runner has the run", true, false], [", by the run's stop", true, true]]) {
  test(`pi: what a person stopped is told as stopped: nothing was written${how}`, { timeout: 300_000, skip: SUBJECTS.pi.skip }, async (t) => {
    const talk = await talking(t, SUBJECTS.pi);
    const messages = run ? ["think first"] : ["think first", "think first again"];
    for (const words of messages) await talk.stopped(words, { run });
    if (lost) {
      await talk.takeOver();
      if (!run) await loseClaim(talk.server.data, talk.id);
    }
    const asked = await talk.requests();
    const next = await talk.turn("and now?", { api: lost });
    assert.equal(await talk.requests(), asked + 1, "one request, the person's own");
    const places = placeOf(next, UNWORKED);
    const from = wordsAt(next, "Answered.") + 1;
    assert.deepEqual(itemsOf(next).slice(from).map(textOf), [...messages.flatMap((words) => [words, UNWORKED]), "and now?"], "once, right after each message");
    assert.deepEqual(placeOf(await talk.turn("thank you", { api: lost }), UNWORKED), places, "never said again");
    assert.ok(!JSON.stringify([await talk.rows(), talk.client.got]).includes(UNWORKED), "the person's page and terminal show none of it");
  });
}

test("pi: what a person stopped is told as stopped: between two steps, and after an answer stopped before", { timeout: 300_000, skip: SUBJECTS.pi.skip }, async (t) => {
  const talk = await talking(t, SUBJECTS.pi);
  await talk.stopped("tell the story");
  await talk.stopped("think first");
  const before = await talk.requests();
  assert.equal(await talk.say("one step, then think"), undefined);
  await until(async () => (await talk.requests()) === before + 2, "the model asked again after its step");
  await talk.stop();
  await talk.idle("the stop between two steps");
  const next = await talk.turn("and now?");
  assert.deepEqual(untold(next), [1, 1, 1], JSON.stringify(next).slice(-3_000));
  assert.equal(wordsAt(next, UNWORKED), wordsAt(next, "think first") + 1);
  assert.equal(wordsAt(next, STOPPED_WORK), itemsOf(next).findLastIndex((item) => item.type === "function_call_output") + 1);
  assert.equal(wordsAt(next, "and now?"), wordsAt(next, STOPPED_WORK) + 1);
  assert.deepEqual(untold(await talk.turn("thank you")), [1, 1, 1], "never said again");
});

test("pi: what a person stopped is told as stopped: a trigger's message", { timeout: 300_000, skip: SUBJECTS.pi.skip }, async (t) => {
  const talk = await talking(t, SUBJECTS.pi);
  const origin = { kind: "trigger", trigger_id: "trigger-1", source: "webhook", owner: true };
  await talk.server.store.command(talk.id, { kind: "steer", body: { text: "think first", message_id: randomUUID(), answers: false, origin } });
  await until(async () => (await talk.askedWith("think first")).length > 0, "the model asked with the trigger's message");
  await talk.stop();
  await talk.idle("the stop of the trigger's message");
  const next = await talk.turn("and now?");
  assert.deepEqual(untold(next), [0, 1, 0], JSON.stringify(next).slice(-3_000));
  assert.equal(wordsAt(next, UNWORKED), wordsAt(next, "think first") + 1);
});

test("pi: a message sent with the stop is not told as stopped", { timeout: 300_000, skip: SUBJECTS.pi.skip }, async (t) => {
  const talk = await talking(t, SUBJECTS.pi);
  for (const round of [1, 2, 3, 4, 5]) {
    assert.equal(await talk.say(`think first ${round}`), undefined);
    await until(async () => (await talk.askedWith(`think first ${round}`)).length > 0, "the model asked");
    const stop = talk.stop();
    const next = talk.turn(`and now, ${round}?`);
    await stop;
    await next;
  }
  const last = (await talk.askedWith("and now, 5?"))[0];
  const texts = itemsOf(await talk.turn("thank you")).map(textOf);
  t.diagnostic(JSON.stringify(texts.slice(-24)));
  assert.ok(last);
  texts.forEach((text, at) => text === UNWORKED && assert.match(texts[at - 1], /think first/));
});

for (const name of ["pi", "Codex"]) for (const [who, body] of [["its host's stop", { by_host: true }], ["its host's pause", { pause: "question" }], ["its lead's stop", { by_team: true }]]) {
  test(`${name}: ${who} is told as no person's, and the message under way is still to be answered`, { timeout: 300_000, skip: SUBJECTS[name].skip }, async (t) => {
    const talk = await talking(t, SUBJECTS[name]);
    assert.equal(await talk.say("think first"), undefined);
    await until(async () => (await talk.askedWith("think first")).length > 0, "the model asked");
    await pause(1_000);
    await talk.server.store.command(talk.id, { kind: "stop", body });
    await until(() => journalOf(talk.server.data, talk.id).some(runEnd), "the run stopped");
    const request = await talk.turn("and now?", { api: true });
    assert.deepEqual(untold(request), [0, 0, 0]);
    assert.deepEqual(itemsOf(request).map(textOf).filter(Boolean).slice(-2), ["think first", "and now?"]);
  });
}

async function streamingStory(t, more) {
  const talk = await talking(t, SUBJECTS.pi, more);
  assert.equal(await talk.say("stream a story"), undefined);
  await until(() => talk.client.got.map((frame) => frame.live?.text).join("").includes(SECOND), "pi streaming the story");
  return talk;
}

const answerNote = (entry) => entry.kind === COMPUTER_NOTE && entry.data?.answer !== undefined;
const cutAnswer = (entry) => entry.kind === "pi.assistant" && entry.model?.[0]?.stopReason === "aborted";
const runEnd = (entry) => entry.kind === KINDS.end;

for (const [where, holds] of [
  ["before the note", answerNote],
  ["before the cut answer", cutAnswer],
  ["after the note, before the end", runEnd],
]) {
  test(`pi: runner lost ${where}`, { timeout: 300_000, skip: SUBJECTS.pi.skip }, async (t) => {
    let takeover;
    let talk;
    talk = await streamingStory(t, {
      failJournalCommit: (_n, batches) => {
        if (!talk || takeover || !batches.flat().some((write) => write.type === "entry" && holds(write.value))) return;
        // Kill synchronously, before this commit can land. The replacement waits for the claim to expire.
        takeover = talk.takeOver();
        return new Error("runner lost at the journal write");
      },
    });
    const { data, api } = talk.server;
    assert.equal((await api("POST", `/runs/${talk.id}/stop`)).status, 200);
    await until(() => takeover !== undefined, where);
    const before = journalOf(data, talk.id);
    const read = await talk.state();
    assert.equal(before.some(runEnd), false);
    assert.equal(before.some(answerNote), holds === runEnd);
    if (holds === cutAnswer) {
      assert.equal(read.state, "working");
      assert.equal(read.pending?.kind, undefined);
      assert.ok(!JSON.stringify(before).includes(FIRST), "the stream has left no words in the journal");
    } else {
      assert.equal(read.pending?.kind, "stopped");
      assert.ok(textOf(before.find(cutAnswer)?.model[0]).includes(SECOND));
    }
    await takeover;
    await loseClaim(data, talk.id);
    await until(() => journalOf(data, talk.id).some(runEnd), "the new runner ended the stopped run");
    const ended = journalOf(data, talk.id);
    assert.equal(ended.some(cutAnswer), holds !== cutAnswer);
    const next = await talk.turn("go on from there", { api: true });
    if (holds === cutAnswer) {
      assert.deepEqual(untold(next), [0, 1, 0], "no words of the answer are left");
      assert.equal(wordsAt(next, UNWORKED), wordsAt(next, "stream a story") + 1);
      assert.equal(count(JSON.stringify(next), FIRST), 0);
    } else {
      toldOnce(next, await talk.turn("thank you", { api: true }), "go on from there");
      assert.deepEqual(ended.filter(answerNote).map((entry) => entry.data.answer), [before.find(cutAnswer).id]);
    }
  });
}

for (const [name, subject] of Object.entries(SUBJECTS)) {
  const HOSTS = { by_host: true };
  const journal = async (talk) => {
    const db = await storeOf(talk.server.data);
    const entries = await db.all("SELECT record FROM pi_entries WHERE run_id = ? ORDER BY id", talk.id);
    await db.close();
    return entries.map(({ record }) => (typeof record === "string" ? JSON.parse(record) : record));
  };
  /** How the run's record says its cut turn ended: pi's own record says it, with no such row. */
  const cutTurns = async (talk) => (await journal(talk)).filter(({ kind, data }) => kind === KINDS.turnEnd && data.status === "interrupted").map(({ data }) => [data.byPerson, data.byOthers]);

  onEither(`${name}: an answer its host's stop cut is told once, naming no person`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    const talk = await talking(t, subject);
    await talk.stopped("tell the story", { run: HOSTS });
    if (name !== "pi") assert.deepEqual(await cutTurns(talk), [[true, true]]);
    const next = await talk.turn("go on from there", { api: true });
    toldOnce(next, await talk.turn("thank you", { api: true }), "go on from there", NOBODYS_NOTE);
  });

  onEither(`${name}: a turn its host stopped is not asked again under another runner, and its answer is told the same`, { timeout: 300_000, skip: subject.skip }, async (t) => {
    let [talk, takeover, stopping] = [];
    talk = await talking(t, subject, {
      failJournalCommit: (_n, batches) => {
        if (!stopping || takeover || !batches.flat().some((write) => write.type === "entry" && runEnd(write.value))) return;
        // Kill synchronously, before this commit can land. The replacement waits for the claim to expire.
        takeover = talk.takeOver();
        return new Error("runner lost at the journal write");
      },
    });
    const { data, store } = talk.server;
    assert.equal(await talk.say("tell the story"), undefined);
    await until(async () => (await talk.askedWith("tell the story")).length > 0, "the model asked");
    await pause(2_000);
    stopping = true;
    await store.command(talk.id, { kind: "stop", body: HOSTS });
    await until(() => takeover !== undefined, "the first runner lost");
    assert.equal((await journal(talk)).some(runEnd), false);
    await takeover;
    await loseClaim(data, talk.id);
    await until(async () => (await journal(talk)).some(runEnd), "the next runner ended the stopped run", 120_000);
    if (name !== "pi") assert.deepEqual(await cutTurns(talk), [[true, true]]);
    const next = await talk.turn("go on from there", { api: true });
    assert.equal((await talk.askedWith("tell the story")).length, 1, "the stopped turn is not asked again");
    toldOnce(next, await talk.turn("thank you", { api: true }), "go on from there", NOBODYS_NOTE);
  });
}

test("pi: runner lost mid-answer without a stop retries without a note", { timeout: 300_000, skip: SUBJECTS.pi.skip }, async (t) => {
  const talk = await streamingStory(t);
  await talk.takeOver();
  await loseClaim(talk.server.data, talk.id);
  const requests = () => talk.askedWith("stream a story");
  await until(async () => (await requests()).length > 1, "the new runner retried the request");
  assert.equal(count(JSON.stringify((await requests())[1]), NOTE), 0);
});
