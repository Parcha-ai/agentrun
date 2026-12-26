// pi through the adapter loop with clients attached to its session (AdapterRunSpec.attached, which a run's front sets): a
// client's stop (the session's interrupt, which the front's door.interrupt calls) ends the turn interrupted, and the run
// holds for its clients as a Codex run does. Their next message is its next turn, a person's stop meanwhile ends it
// stopped, and the request the stop cut is booked on the run. Every other end of a turn (a person's stop or cancel, the
// model's failure) ends an attached run as it ends one with no clients, and a run with no clients ends as it always has.
//
// The order is the origin's, never a timer's: its first request streams part of an answer, says so, and holds the answer
// open until the stop aborts it; every later request answers the newest person message back.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { closeOpenSessions, MODEL, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { cap, capRun, quiet, rootEntries, sleep, specCap } from "./adapter-pi-cap-support.mjs";
import { queuedInPi, until } from "./runner-support.mjs";

const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");
const { runUsageOverStore } = await import("../dist/run-usage.js");
const { runViewOverStore } = await import("../dist/store-view.js");
after(closeOpenSessions);

/** The faux model as the cap prices it, in this test only: free input, output at $100 a million (adapter-pi-cap-stop's). */
const PRICED = Object.freeze({ id: MODEL, api: "anthropic-messages", price: { input: 0, output: 100, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 16_384 });
const PER_TOKEN = 100 / 1e6;
const eight = (usd) => Math.round(usd * 1e8) / 1e8;
/** The stopped request's figure: the 14 bytes it streamed and the stop's allowance, at its price (adapter-pi-cap-stop). */
const STOPPED_USD = eight((14 + cap.STOP_ALLOWANCE_TOKENS) * PER_TOKEN);
/** Its `stopped_usd`: what it used, those 14 bytes counted as their 4 estimated tokens, with no allowance. */
const STOPPED_USED_USD = eight(4 * PER_TOKEN);
/** An answer's figure: the session's price of each request it books from the provider's usage. */
const ANSWER_USD = 0.002;
/** A client's message id, as its front writes the message (codex-run-front.ts attachMessage). */
const CLIENT_ID = "11111111-2222-4333-8444-555555555555";

/** An Anthropic origin whose first request streams "Half of one.md", resolves `streamed`, and stays open until it is
 *  aborted; every later one answers the newest person message back, but for one whose newest message says STALL, which stalls as
 *  the first does, and one that says WAIT, which is answered once `answerable` resolves. `failing`: the first request is refused instead, a model's failure; a promise: once it resolves. */
function firstStalls(sent, failing, answerable) {
  let said = () => {};
  const streamed = new Promise((resolve) => (said = resolve));
  const echo = scriptedOrigin(Array.from({ length: 8 }, () => ({})));
  const fetch = async (url, init = {}) => {
    const body = JSON.parse(String(init.body ?? "{}"));
    sent.push(body);
    if (/WAIT/.test(lastPerson(body))) await answerable;
    if (sent.length > 1 && !/STALL/.test(lastPerson(body))) return echo(url, init);
    said();
    if (failing instanceof Promise) await failing;
    if (failing) return new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }), { status: 401, headers: { "content-type": "application/json" } });
    const encoder = new TextEncoder();
    const frame = (event) => encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(frame({ type: "message_start", message: { id: "msg_0", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 1 } } }));
        controller.enqueue(frame({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
        controller.enqueue(frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Half of one.md" } }));
        const abort = () => controller.error(Object.assign(new Error("aborted"), { name: "AbortError" }));
        if (init.signal?.aborted) abort();
        else init.signal?.addEventListener("abort", abort, { once: true });
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  return { fetch, streamed };
}

/** Clients attached to the run's session as its front gives the loop (AdapterRunSpec.attached): held while `here`, each
 *  hold's start (used) counted. */
function clients(here = true) {
  const seen = { here, holds: 0 };
  return { seen, attached: { held: () => seen.here, used: () => void (seen.holds += 1) } };
}

/** A pi run under a $1 cap whose first request stalls (or fails: `failing`), with `attached` clients or none. Once that
 *  request streamed, `during(server, session, harness)` cuts it. Gives the run's row and its end entry, each request the
 *  provider got, the turn ends its session said (its turn_end events, which the run's trace reads), what its usage bills,
 *  and its commands. */
async function piRun(t, { attached, failing = false, answerable, wrap = (run) => run, during }) {
  let origin;
  let harness;
  const opened = Promise.withResolvers();
  const turnEnds = [];
  let requests;
  const { row, sent, server } = await capRun(t, {
    specOf: (sent) => {
      requests = sent;
      origin = firstStalls(sent, failing, answerable);
      return (_claim, run) => {
        harness = run.harness;
        const adapter = piAdapter({ redact: heldRedactor((text) => text), run: wrap(run), model: MODEL, provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => `not-a-secret-${"x"}` }, fetch: origin.fetch, price: () => ANSWER_USD });
        return {
          adapter: {
            ...adapter,
            open: async (spec, io) => {
              const session = await adapter.open(spec, { ...io, onEvent: (event) => (event.type === "turn_end" && turnEnds.push(event.status), io.onEvent(event)) });
              opened.resolve(session);
              return session;
            },
          },
          session: { key: "root", label: "root", system: ["Follow the script."], tools: [], context: "fresh" },
          input: "Take your time.",
          hooks: quiet,
          gate: () => "allow",
          ...(attached ? { attached } : {}),
        };
      };
    },
    cap: specCap(1),
    runCap: { capUsd: () => 1, modelOf: () => PRICED },
    during: async (server) => {
      await origin.streamed;
      await during(server, await opened.promise, harness, requests);
    },
  });
  // Whatever the run's end left untaken, a reopen among it, has had its runner's poll.
  await sleep(200);
  // The bill the run's end settled: its one tokens line. A run that never ended has none settled (no lines): its bill is
  // then the lines as read, which no test's expected bill matches, and each test checks the run's end before its bill.
  const usage = await runUsageOverStore(server, "run-1");
  const tokens = (usage?.lines ?? []).filter((line) => line.meter === "tokens");
  const billed = tokens.length === 1 ? { requests: tokens[0].requests, stopped: tokens[0].stopped_requests ?? 0, stoppedUsd: eight(tokens[0].stopped_usd ?? 0), usd: eight(usage.total?.usd ?? NaN) } : { lines: usage?.lines ?? null };
  const [end] = await rootEntries(server, KINDS.end);
  const said = (await rootEntries(server)).filter((entry) => entry.kind === "pi.user").map((entry) => textOf(entry.model?.[0]));
  return { row: await server.runs.get("run-1"), end, sent, turnEnds, billed, said, commands: await server.commands("run-1", 0) };
}

/** A pi run (piRun's `wrap`) whose root conversation answers these calls itself, each given the root it stands for. */
const rootWith = (calls) => (run) => {
  const over = (target, own) => new Proxy(target, { get: (on, key) => own[key] ?? (typeof on[key] === "function" ? on[key].bind(on) : on[key]) });
  const rootOf = async (...args) => {
    const root = await run.harness.root(...args);
    return over(root, Object.fromEntries(Object.entries(calls).map(([name, call]) => [name, (...given) => call(root, ...given)])));
  };
  return { ...run, harness: over(run.harness, { root: rootOf }) };
};

/** What the run reads as now, through its served view: its status and state. */
const served = async (server) => (await runViewOverStore(server, "run-1", { origin: "", serverSecrets: () => [], sealKey: undefined })).view;
/** The result a held run serves: from the hold's own row on, written just after the loop starts to hold (`holds`). */
const heldResult = async (server) => {
  let result = null;
  await until(async () => (result = (await served(server)).result) !== null, "the held run serves its turn's result", 10_000);
  return result;
};
const reads = async (server) => {
  const view = await served(server);
  return [view.status, view.state];
};

/** A message's text. */
const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((part) => part.text ?? "").join(""));
/** The newest person message's text in a request the provider got. */
const lastPerson = (body) => textOf([...(body.messages ?? [])].reverse().find((one) => one.role === "user"));
/** Sends a client's message and waits until it is queued in pi behind the turn in flight. */
const steer = async (server, text) => {
  const { id } = await sendCommand(server, "run-1", { kind: "steer", body: { text } });
  await queuedInPi(server, id, `"${text}" is queued in pi`, 10_000);
};
/** Each row's kind, whether it was taken, and why it was refused. */
const rows = ({ commands }) => commands.map((command) => [command.kind, command.takenAt !== null, command.refused]);
const TAKEN = ["steer", true, null];
/** A run's end as its row and its end entry say it. */
const endOf = ({ row, end }) => ({ state: row.state, summary: row.summary, outcome: row.outcome, cause: end?.cause });

test("a client's stop of an attached pi run ends its turn, not the run: it holds, the client's next message is its next turn, and the stopped request is booked", async (t) => {
  const { seen, attached } = clients();
  const ran = await piRun(t, {
    attached,
    during: async (server, session) => {
      // The front's door.interrupt: the session's interrupt.
      await session.interrupt();
      await until(() => seen.holds === 1, "the run holds for its clients", 10_000);
      assert.equal((await server.runs.get("run-1")).state, "running", "held, not ended");
      // Held, it reads between turns, as a Codex run its client holds does: never waiting on a person after the stop.
      assert.deepEqual(await reads(server), ["working", "idle"], "held after the client's stop: between turns");
      // The stopped turn finished no answer, so its result has none; the next turn's is served once that one holds.
      assert.deepEqual(await heldResult(server), { output: null, final_answer: null });
      await sendCommand(server, "run-1", { kind: "steer", body: { text: "Now say this.", message_id: CLIENT_ID } });
      await until(() => seen.holds === 2, "the run holds again after the client's turn", 10_000);
      assert.deepEqual(await reads(server), ["working", "idle"], "held after the client's turn: between turns");
      assert.match((await heldResult(server)).final_answer, /Now say this/);
      // The client leaves: the hold is over, and with nothing more to send, so is the run.
      seen.here = false;
    },
  });
  assert.deepEqual(endOf(ran), { state: "ended", summary: null, outcome: null, cause: undefined }, `the run ends on the client's turn: ${JSON.stringify(ran.row)}`);
  assert.deepEqual(ran.turnEnds, ["interrupted", "completed"], "the stopped turn ends interrupted, the client's completed");
  assert.equal(ran.sent.length, 2, "the stopped request and the client's turn: never sent again");
  // Its words first, the cap's note on the run's budget after them.
  assert.match(lastPerson(ran.sent[1]), /^Now say this\./, "the client's message is the run's next turn");
  assert.deepEqual(ran.commands.map((command) => [command.kind, command.takenAt !== null, command.refused]), [["steer", true, null]], "the client's row taken as its turn was placed");
  assert.equal(ran.row.epoch, 2, "claimed once and released: never opened again on the client's message");
  assert.deepEqual(ran.billed, { requests: 2, stopped: 1, stoppedUsd: STOPPED_USED_USD, usd: eight(STOPPED_USD + ANSWER_USD) }, "the stopped request billed at what it streamed and the stop's allowance, beside the client's turn");
});

test("a pi run's hold for its clients lasts until its next turn: pi's next person or client message ends it, as a CLI's turn start does", async () => {
  const { heldForClients } = await import("../dist/store-view.js");
  const { HELD_FOR_CLIENTS } = await import("../dist/runner/journal-kinds.js");
  const user = { kind: "pi.user", data: {} };
  const hold = { kind: "agentrun.phase", data: { summary: HELD_FOR_CLIENTS } };
  const turn = { kind: "runner.turn", data: {} };
  assert.equal(heldForClients([user, hold, turn]), true, "said after the stopped turn: held from it on");
  assert.equal(heldForClients([user, hold, turn, user]), false, "the client's next turn: that hold is over");
  assert.equal(heldForClients([user, turn]), false, "an interrupted turn with no hold said: none");
  assert.equal(heldForClients([user, hold, turn, { kind: "agentrun.input", data: {} }]), false, "a trigger's message, pi's turn under the host's kind: that hold is over");
  // A run's entries come a conversation at a time, the root's first: a subagent's own turns come after a hold they were before.
  const inRoot = [user, hold, turn].map((entry) => ({ ...entry, conversationId: "root" }));
  assert.equal(heldForClients([...inRoot, { ...user, conversationId: "child" }]), true, "a subagent's turn ends no hold of the run's");
});

for (const [kind, summary, outcome] of [["stop", "stopped by a person", "stopped"], ["cancel", "cancelled", "cancelled"]]) {
  test(`a person's ${kind} while an attached pi run holds after a client's stop ends it ${outcome}, its row taken and the stopped request booked`, async (t) => {
    const { seen, attached } = clients();
    const ran = await piRun(t, {
      attached,
      during: async (server, session) => {
        await session.interrupt();
        await until(() => seen.holds === 1, "the run holds for its clients", 10_000);
        await sendCommand(server, "run-1", { kind, body: {} });
      },
    });
    assert.deepEqual(endOf(ran), { state: "stopped", summary, outcome, cause: undefined }, JSON.stringify(ran.row));
    assert.deepEqual(ran.turnEnds, ["interrupted"]);
    assert.equal(ran.sent.length, 1, `no turn after the ${kind}`);
    assert.deepEqual(ran.commands.map((command) => [command.kind, command.takenAt !== null]), [[kind, true]], `the ${kind}'s row taken by the run's end`);
    assert.deepEqual(ran.billed, { requests: 1, stopped: 1, stoppedUsd: STOPPED_USED_USD, usd: STOPPED_USD });
  });
}

test("a client's stop of an attached pi run with no client left to hold for ends it stopped, as a Codex run's does, the stopped request booked", async (t) => {
  const { seen, attached } = clients(false);
  const ran = await piRun(t, { attached, during: (_server, session) => session.interrupt() });
  assert.deepEqual(endOf(ran), { state: "stopped", summary: "the turn was interrupted", outcome: "stopped", cause: undefined }, JSON.stringify(ran.row));
  assert.deepEqual(ran.turnEnds, ["interrupted"]);
  assert.equal(seen.holds, 1, "it looked for its clients once, and found none");
  assert.equal(ran.sent.length, 1);
  assert.deepEqual(ran.billed, { requests: 1, stopped: 1, stoppedUsd: STOPPED_USED_USD, usd: STOPPED_USD });
});

test("a message sent while the turn runs, then a client's stop: the run holds and the message is its next turn, once, and so is one sent after it", async (t) => {
  const { seen, attached } = clients();
  const ran = await piRun(t, {
    attached,
    during: async (server, session) => {
      await steer(server, "Queued words.");
      await session.interrupt();
      await until(() => seen.holds === 2, "the run holds after the queued message's turn", 10_000);
      assert.match((await heldResult(server)).final_answer, /Queued words/, "its answer is served");
      await sendCommand(server, "run-1", { kind: "steer", body: { text: "And then this.", message_id: CLIENT_ID } });
      await until(() => seen.holds === 3, "the run holds after the message sent after it", 10_000);
      seen.here = false;
    },
  });
  assert.deepEqual(endOf(ran), { state: "ended", summary: null, outcome: null, cause: undefined }, JSON.stringify(ran.row));
  assert.deepEqual(ran.said, ["Take your time.", "Queued words.", "And then this."], "each message is on the record once, in order");
  assert.deepEqual(ran.turnEnds, ["interrupted", "completed", "completed"]);
  assert.equal(ran.sent.length, 3);
  assert.deepEqual(rows(ran), [TAKEN, TAKEN]);
  assert.equal(ran.row.epoch, 2, "one claim: never opened again on either message");
  assert.deepEqual(ran.billed, { requests: 3, stopped: 1, stoppedUsd: STOPPED_USED_USD, usd: eight(STOPPED_USD + 2 * ANSWER_USD) });
});

test("two messages waiting at a client's stop run in the order they were sent, each once", async (t) => {
  const { seen, attached } = clients();
  const ran = await piRun(t, {
    attached,
    during: async (server, session) => {
      await steer(server, "First words.");
      await steer(server, "Second words.");
      await session.interrupt();
      await until(() => seen.holds === 2, "the run holds after both", 10_000);
      seen.here = false;
    },
  });
  assert.deepEqual(endOf(ran), { state: "ended", summary: null, outcome: null, cause: undefined }, JSON.stringify(ran.row));
  assert.deepEqual(ran.said, ["Take your time.", "First words.", "Second words."]);
  assert.deepEqual(ran.turnEnds, ["interrupted", "completed", "completed"]);
  assert.deepEqual(rows(ran), [TAKEN, TAKEN]);
});

test("a second client's stop, in the turn of a message the first one held back: what waits then still runs, after what waited before it", async (t) => {
  const { seen, attached } = clients();
  const ran = await piRun(t, {
    attached,
    during: async (server, session, _harness, sent) => {
      await steer(server, "STALL on this.");
      await steer(server, "Second words.");
      await session.interrupt();
      await until(() => sent.length === 2, "the first message's turn asks its model", 10_000);
      // Sent while "Second words." still waits its turn: never ahead of it.
      await sendCommand(server, "run-1", { kind: "steer", body: { text: "Third words." } });
      await sleep(700);
      await session.interrupt();
      await until(() => seen.holds === 3, "the run holds after every message's turn", 10_000);
      seen.here = false;
    },
  });
  assert.deepEqual(endOf(ran), { state: "ended", summary: null, outcome: null, cause: undefined }, JSON.stringify(ran.row));
  assert.deepEqual(ran.said, ["Take your time.", "STALL on this.", "Second words.", "Third words."]);
  assert.deepEqual(ran.turnEnds, ["interrupted", "interrupted", "completed", "completed"]);
  assert.deepEqual(rows(ran), [TAKEN, TAKEN, TAKEN]);
});

test("a message sent while others a client's stop held back wait their turn runs after them, never steered in ahead", async (t) => {
  const { seen, attached } = clients();
  const answer = Promise.withResolvers();
  const ran = await piRun(t, {
    attached,
    answerable: answer.promise,
    during: async (server, session, _harness, sent) => {
      await steer(server, "WAIT for this.");
      await steer(server, "Second words.");
      await session.interrupt();
      await until(() => sent.length === 2, "the first message's turn asks its model", 10_000);
      await sendCommand(server, "run-1", { kind: "steer", body: { text: "Third words." } });
      // The runner's next poll hands it over while that turn is still open.
      await sleep(700);
      answer.resolve();
      await until(() => seen.holds === 2, "the run holds after every message's turn", 10_000);
      seen.here = false;
    },
  });
  assert.deepEqual(ran.said, ["Take your time.", "WAIT for this.", "Second words.", "Third words."]);
  assert.deepEqual(rows(ran), [TAKEN, TAKEN, TAKEN]);
});

test("a message waiting at the stop of a client that then leaves is still answered before the run ends", async (t) => {
  const { seen, attached } = clients();
  const ran = await piRun(t, {
    attached,
    during: async (server, session) => {
      await steer(server, "Queued words.");
      seen.here = false;
      await session.interrupt();
    },
  });
  assert.deepEqual(endOf(ran), { state: "ended", summary: null, outcome: null, cause: undefined }, JSON.stringify(ran.row));
  assert.deepEqual(ran.said, ["Take your time.", "Queued words."]);
});

test("an attached pi run whose model fails as its client's stop comes ends failed, never held: the stop is not why its turn ended", async (t) => {
  const { seen, attached } = clients();
  const failed = Promise.withResolvers();
  // The stop reaches pi only once the model's failure ended the turn: the session is stopping, its turn failed.
  const wrap = rootWith({
    abort: async (root, ...given) => {
      failed.resolve();
      await root.waitForIdle(ctx);
      return root.abort(...given);
    },
  });
  const ran = await piRun(t, { attached, failing: failed.promise, wrap, during: (_server, session) => session.interrupt() });
  assert.deepEqual(endOf(ran), { state: "failed", summary: "the run gave no answer (failed)", outcome: null, cause: "model_error" }, JSON.stringify(ran.row));
  assert.deepEqual(ran.turnEnds, ["failed"]);
  assert.equal(seen.holds, 0, "never held for its clients");
});

// Each joins pi's queue as the stop empties it or just after: queued on a turn that is over, with no turn to read it.
for (const wait of [undefined, 1, 3]) test(`a message sent ${wait === undefined ? "in the same tick as" : `${wait} ms before`} a client's stop is the run's next turn, once, with one sent behind it`, { timeout: 60_000 }, async (t) => {
  const { seen, attached } = clients();
  const ran = await piRun(t, {
    attached,
    during: async (server, session, _harness, sent) => {
      const first = sendCommand(server, "run-1", { kind: "steer", body: { text: "Right at the stop." } });
      if (wait !== undefined) await sleep(wait);
      await session.interrupt();
      await first;
      await until(() => sent.length === 2, "the message's turn asks its model", 10_000);
      await until(() => seen.holds >= 1, "the run holds", 10_000);
      await sendCommand(server, "run-1", { kind: "steer", body: { text: "And then this." } });
      await until(() => sent.length === 3, "the next message's turn asks its model", 10_000);
      seen.here = false;
    },
  });
  assert.deepEqual(endOf(ran), { state: "ended", summary: null, outcome: null, cause: undefined }, JSON.stringify(ran.row));
  assert.deepEqual(ran.said, ["Take your time.", "Right at the stop.", "And then this."]);
  assert.deepEqual(rows(ran), [TAKEN, TAKEN]);
});

// Placed at once, the loop finds that turn already running; placed later, only once it has read the stopped turn's end.
for (const [when, wait] of [["as a client's stop lands", 0], ["just after a client's stop", 500]]) test(`a message pi places ${when} runs as its own turn, and a stop of that turn holds the run too`, async (t) => {
  const { seen, attached } = clients();
  const steering = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  // The steer reaches pi only once the stop has ended the turn it was sent in.
  const wrap = rootWith({
    submit: async (root, draft, ...rest) => {
      if (draft.whenBusy === "steer") {
        steering.resolve();
        await stopped.promise;
        await sleep(wait);
      }
      return root.submit(draft, ...rest);
    },
    abort: async (root, ...given) => {
      await root.abort(...given);
      stopped.resolve();
    },
  });
  const ran = await piRun(t, {
    attached,
    wrap,
    during: async (server, session, _harness, sent) => {
      await sendCommand(server, "run-1", { kind: "steer", body: { text: "STALL on this." } });
      await steering.promise;
      await session.interrupt();
      await until(() => sent.length === 2, "the message's own turn asks its model", 10_000);
      if (wait) await until(() => seen.holds === 1, "the loop waits on that turn", 10_000);
      await session.interrupt();
      const held = seen.holds;
      await until(() => seen.holds > held || seen.holds > 1, "the run holds after the second stop", 10_000);
      await sendCommand(server, "run-1", { kind: "steer", body: { text: "And then this.", message_id: CLIENT_ID } });
      await until(() => sent.length === 3, "the next message's turn asks its model", 10_000);
      seen.here = false;
    },
  });
  assert.deepEqual(endOf(ran), { state: "ended", summary: null, outcome: null, cause: undefined }, JSON.stringify(ran.row));
  assert.deepEqual(ran.said, ["Take your time.", "STALL on this.", "And then this."]);
  assert.deepEqual(rows(ran), [TAKEN, TAKEN]);
});

test("a message pi places and answers right after a client's stop, before the loop reads that stop's end: the run ends as its turn did, never as the stopped one", { timeout: 60_000 }, async (t) => {
  const { seen, attached } = clients();
  const steering = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  // The steer reaches pi the moment the stop has ended its turn, and pi answers it before the loop's wait for idle returns.
  const wrap = rootWith({
    submit: async (root, draft, ...rest) => {
      if (draft.whenBusy === "steer") {
        steering.resolve();
        await stopped.promise;
      }
      return root.submit(draft, ...rest);
    },
    abort: async (root, ...given) => {
      await root.abort(...given);
      stopped.resolve();
    },
  });
  const ran = await piRun(t, {
    attached,
    wrap,
    during: async (server, session, _harness, sent) => {
      await sendCommand(server, "run-1", { kind: "steer", body: { text: "Right after the stop." } });
      await steering.promise;
      await session.interrupt();
      await until(() => sent.length === 2, "the message's turn asks its model", 10_000);
      await sleep(500);
      seen.here = false;
    },
  });
  assert.deepEqual(endOf(ran), { state: "ended", summary: null, outcome: null, cause: undefined }, JSON.stringify(ran.row));
  assert.deepEqual(ran.said, ["Take your time.", "Right after the stop."]);
});

/** How each cut ends a pi run with no clients attached, as it did before attached runs held (pinned: unchanged), and
 *  what its one request is billed. The session's own stop, an abort of its conversation that is not the session's (pi's
 *  record says aborted, but no stop of the session's made it) and the model's failure end it failed with no answer; a
 *  person's stop or cancel ends it stopped in their words. Its turn ends failed every time, as its trace has said. */
const CUTS = {
  interrupt: { during: (_server, session) => session.interrupt(), end: { state: "failed", summary: "the run gave no answer (failed)", outcome: null, cause: "model_error" }, billed: { requests: 1, stopped: 1, stoppedUsd: STOPPED_USED_USD, usd: STOPPED_USD } },
  abort: { during: async (_server, _session, harness) => (await harness.root(ctx)).abort(ctx), end: { state: "failed", summary: "the run gave no answer (failed)", outcome: null, cause: "model_error" }, billed: { requests: 1, stopped: 1, stoppedUsd: STOPPED_USED_USD, usd: STOPPED_USD } },
  stop: { during: (server) => sendCommand(server, "run-1", { kind: "stop", body: {} }), end: { state: "stopped", summary: "stopped by a person", outcome: "stopped", cause: undefined }, billed: { requests: 1, stopped: 1, stoppedUsd: STOPPED_USED_USD, usd: STOPPED_USD } },
  cancel: { during: (server) => sendCommand(server, "run-1", { kind: "cancel", body: {} }), end: { state: "stopped", summary: "cancelled", outcome: "cancelled", cause: undefined }, billed: { requests: 1, stopped: 1, stoppedUsd: STOPPED_USED_USD, usd: STOPPED_USD } },
  failure: { failing: true, during: async () => {}, end: { state: "failed", summary: "the run gave no answer (failed)", outcome: null, cause: "model_error" }, billed: { requests: 1, stopped: 0, stoppedUsd: 0, usd: 0 } },
};

/** A cut's words in a test's name. */
const CUT_WORDS = { interrupt: "its session's interrupt", abort: "an abort of its conversation from outside its session", stop: "a person's stop", cancel: "a person's cancel", failure: "its model's failure" };

for (const [cut, { during, failing, end, billed }] of Object.entries(CUTS)) {
  test(`a pi run with no clients attached ends as it always has at ${CUT_WORDS[cut]}: ${end.state}, "${end.summary}"`, async (t) => {
    const ran = await piRun(t, { failing, during });
    assert.deepEqual(endOf(ran), end, JSON.stringify(ran.row));
    assert.deepEqual(ran.turnEnds, ["failed"], "its turn ends failed, as its trace has always said");
    assert.equal(ran.sent.length, 1);
    assert.deepEqual(ran.billed, billed);
  });
}

// Only the session's own stop holds an attached run: a person's stop or cancel ends it as it ends one with no clients,
// and a turn pi aborted with no stop of the session's, or one its model failed, fails it, never held.
for (const cut of ["abort", "stop", "cancel", "failure"]) {
  const { during, failing, end, billed } = CUTS[cut];
  test(`an attached pi run ends as one with no clients does at ${CUT_WORDS[cut]}, never held: ${end.state}, "${end.summary}"`, async (t) => {
    const { seen, attached } = clients();
    const ran = await piRun(t, { attached, failing, during });
    assert.deepEqual(endOf(ran), end, JSON.stringify(ran.row));
    assert.equal(seen.holds, 0, "never held for its clients");
    assert.equal(ran.sent.length, 1);
    assert.deepEqual(ran.billed, billed);
  });
}

/** Sends a client's message under CLIENT_ID and waits until pi's queue holds it behind the turn in flight. */
const queueInPi = async (server, harness, text, more = {}) => {
  await sendCommand(server, "run-1", { kind: "steer", body: { text, message_id: CLIENT_ID, ...more } });
  await until(async () => (await harness.inspect(ctx)).submissions.some((one) => one.type === "input" && one.status === "queued"), `"${text}" waits in pi`, 10_000);
};
/** What became of the message `text`: how often the model was asked it, and what the run's own read says it refused. */
const fateOf = async (server, sent, text) => {
  const { view } = await runViewOverStore(server, "run-1", { origin: "", serverSecrets: () => [], sealKey: undefined });
  return { asked: sent.filter((body) => lastPerson(body).includes(text)).length, refused: (view.refused_messages ?? []).map((one) => one.message_id) };
};

for (const terminal of [true, false]) {
  const where = terminal ? "a terminal attached" : "no terminal";

  // Sent for that turn alone (`reopens: false`), it goes with the turn and is named; any other is the run's next turn.
  for (const alone of [true, false]) test(`a message waiting in pi at a person's stop of the run, ${alone ? "sent for that turn alone, is named as refused and never asked" : "is asked once, as the next turn, and not refused"} (${where})`, async (t) => {
    const { seen, attached } = clients();
    let fate;
    await piRun(t, {
      ...(terminal ? { attached } : {}),
      during: async (server, _session, harness, sent) => {
        await queueInPi(server, harness, "Queued words.", alone ? { reopens: false } : {});
        seen.here = false;
        await sendCommand(server, "run-1", { kind: "stop", body: {} });
        await until(async () => ((fate = await fateOf(server, sent, "Queued words.")), fate.asked + fate.refused.length > 0), "the message is asked or refused", 5_000).catch(() => undefined);
        await sleep(300);
        fate = await fateOf(server, sent, "Queued words.");
      },
    });
    assert.deepEqual(fate, alone ? { asked: 0, refused: [CLIENT_ID] } : { asked: 1, refused: [] });
  });

  test(`a message waiting in pi at a cancel is named as refused and never asked (${where})`, async (t) => {
    const { attached } = clients();
    let fate;
    const ran = await piRun(t, {
      ...(terminal ? { attached } : {}),
      during: async (server, _session, harness, sent) => {
        await queueInPi(server, harness, "Queued words.");
        await sendCommand(server, "run-1", { kind: "cancel", body: {} });
        await until(async () => (await server.runs.get("run-1")).endedAt !== null, "the cancel's end", 10_000);
        fate = await fateOf(server, sent, "Queued words.");
      },
    });
    assert.equal(ran.row.outcome, "cancelled");
    assert.deepEqual(fate, { asked: 0, refused: [CLIENT_ID] });
  });
}

test("a message pi has placed, its turn then stopped by a person, was asked once: it is not refused and not asked again (a terminal attached)", async (t) => {
  const { attached } = clients();
  let fate;
  const ran = await piRun(t, {
    attached,
    during: async (server, session, harness, sent) => {
      await queueInPi(server, harness, "STALL Queued words.");
      // A client's stop of the first turn: the message is the next turn, which stalls.
      await session.interrupt();
      await until(() => sent.length === 2, "the model is asked the message", 10_000);
      await sendCommand(server, "run-1", { kind: "stop", body: {} });
      await until(async () => (await server.runs.get("run-1")).endedAt !== null, "the stop's end", 10_000);
      await sleep(300);
      fate = await fateOf(server, sent, "Queued words.");
    },
  });
  assert.deepEqual(fate, { asked: 1, refused: [] });
  assert.deepEqual(ran.said, ["Take your time.", "STALL Queued words."]);
  assert.equal(ran.row.state, "stopped");
});
