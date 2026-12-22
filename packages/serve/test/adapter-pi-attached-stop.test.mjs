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
import { until } from "./runner-support.mjs";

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
/** An answer's figure: the session's price of each request it books from the provider's usage. */
const ANSWER_USD = 0.002;
/** A client's message id, as its front writes the message (codex-run-front.ts attachMessage). */
const CLIENT_ID = "11111111-2222-4333-8444-555555555555";

/** An Anthropic origin whose first request streams "Half of one.md", resolves `streamed`, and stays open until it is
 *  aborted; every later one answers the newest person message back. `failing`: the first request is refused instead, a
 *  model's failure. */
function firstStalls(sent, failing) {
  let said = () => {};
  const streamed = new Promise((resolve) => (said = resolve));
  const echo = scriptedOrigin(Array.from({ length: 8 }, () => ({})));
  const fetch = async (url, init = {}) => {
    const body = JSON.parse(String(init.body ?? "{}"));
    sent.push(body);
    if (sent.length > 1) return echo(url, init);
    said();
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
async function piRun(t, { attached, failing = false, during }) {
  let origin;
  let harness;
  const opened = Promise.withResolvers();
  const turnEnds = [];
  const { row, sent, server } = await capRun(t, {
    specOf: (sent) => {
      origin = firstStalls(sent, failing);
      return (_claim, run) => {
        harness = run.harness;
        const adapter = piAdapter({ redact: heldRedactor((text) => text), run, model: MODEL, provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => `not-a-secret-${"x"}` }, fetch: origin.fetch, price: () => ANSWER_USD });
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
      await during(server, await opened.promise, harness);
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
  return { row: await server.runs.get("run-1"), end, sent, turnEnds, billed, commands: await server.commands("run-1", 0) };
}

/** What the run reads as now, through its served view: its status and state. */
const served = async (server) => (await runViewOverStore(server, "run-1", { origin: "", serverSecrets: () => [], sealKey: undefined })).view;
const reads = async (server) => {
  const view = await served(server);
  return [view.status, view.state];
};

/** The newest person message's text in a request the provider got. */
const lastPerson = (body) => {
  const message = [...(body.messages ?? [])].reverse().find((one) => one.role === "user");
  return typeof message?.content === "string" ? message.content : (message?.content ?? []).map((part) => part.text ?? "").join("");
};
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
      assert.deepEqual((await served(server)).result, { output: null, final_answer: null });
      await sendCommand(server, "run-1", { kind: "steer", body: { text: "Now say this.", message_id: CLIENT_ID } });
      await until(() => seen.holds === 2, "the run holds again after the client's turn", 10_000);
      assert.deepEqual(await reads(server), ["working", "idle"], "held after the client's turn: between turns");
      assert.match((await served(server)).result.final_answer, /Now say this/);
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
  assert.deepEqual(ran.billed, { requests: 2, stopped: 1, stoppedUsd: STOPPED_USD, usd: eight(STOPPED_USD + ANSWER_USD) }, "the stopped request billed at what it streamed and the stop's allowance, beside the client's turn");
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
    assert.deepEqual(ran.billed, { requests: 1, stopped: 1, stoppedUsd: STOPPED_USD, usd: STOPPED_USD });
  });
}

test("a client's stop of an attached pi run with no client left to hold for ends it stopped, as a Codex run's does, the stopped request booked", async (t) => {
  const { seen, attached } = clients(false);
  const ran = await piRun(t, { attached, during: (_server, session) => session.interrupt() });
  assert.deepEqual(endOf(ran), { state: "stopped", summary: "the turn was interrupted", outcome: "stopped", cause: undefined }, JSON.stringify(ran.row));
  assert.deepEqual(ran.turnEnds, ["interrupted"]);
  assert.equal(seen.holds, 1, "it looked for its clients once, and found none");
  assert.equal(ran.sent.length, 1);
  assert.deepEqual(ran.billed, { requests: 1, stopped: 1, stoppedUsd: STOPPED_USD, usd: STOPPED_USD });
});

/** How each cut ends a pi run with no clients attached, as it did before attached runs held (pinned: unchanged), and
 *  what its one request is billed. The session's own stop, an abort of its conversation that is not the session's (pi's
 *  record says aborted, but no stop of the session's made it) and the model's failure end it failed with no answer; a
 *  person's stop or cancel ends it stopped in their words. Its turn ends failed every time, as its trace has said. */
const CUTS = {
  interrupt: { during: (_server, session) => session.interrupt(), end: { state: "failed", summary: "the run gave no answer (failed)", outcome: null, cause: "model_error" }, billed: { requests: 1, stopped: 1, stoppedUsd: STOPPED_USD, usd: STOPPED_USD } },
  abort: { during: async (_server, _session, harness) => (await harness.root(ctx)).abort(ctx), end: { state: "failed", summary: "the run gave no answer (failed)", outcome: null, cause: "model_error" }, billed: { requests: 1, stopped: 1, stoppedUsd: STOPPED_USD, usd: STOPPED_USD } },
  stop: { during: (server) => sendCommand(server, "run-1", { kind: "stop", body: {} }), end: { state: "stopped", summary: "stopped by a person", outcome: "stopped", cause: undefined }, billed: { requests: 1, stopped: 1, stoppedUsd: STOPPED_USD, usd: STOPPED_USD } },
  cancel: { during: (server) => sendCommand(server, "run-1", { kind: "cancel", body: {} }), end: { state: "stopped", summary: "cancelled", outcome: "cancelled", cause: undefined }, billed: { requests: 1, stopped: 1, stoppedUsd: STOPPED_USD, usd: STOPPED_USD } },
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
