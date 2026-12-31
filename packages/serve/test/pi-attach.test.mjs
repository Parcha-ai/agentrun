// pi's hub (runner/adapters/pi-attach.ts): clients on a pi run's root conversation, served by the session of a pi adapter
// made with `attach`. Each case drives a real run: the runner and the adapter loop on a store, serve's pi adapter on the
// run's journal-backed Harness, the model a scripted origin. The door is a stand-in that records what reaches it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { CAP_FINAL } from "@parcha/agentrun-kernel/kernel/cap";
import { MODEL, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { queue, queuedInPi, sleep, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { piAttachHub, EMPTY, KEPT_MAX, NEW_RUN, NOT_OFFERED, TEXT_ONLY, UNREAD } = await import("../dist/runner/adapters/pi-attach.js");
const { screenClient } = await import("../dist/runner/claude-run-screen.js");
const { PI_SCREEN } = await import("../dist/runner/pi-run-screen.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");
const { stoppedLine } = await import("@parcha/agentrun-kernel/kernel");
const { HOST_PHASE } = await import("../dist/timeline/index.js");
const { TOO_LONG } = await import("../dist/too-long.js");

const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
const ctx = BACKGROUND_CONTEXT;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A bash-shaped host tool the test holds: it runs until `release()`, or until its call is stopped. */
function heldBash(name = "bash") {
  let release;
  const released = new Promise((resolve) => (release = resolve));
  let running;
  const started = new Promise((resolve) => (running = resolve));
  const tool = {
    name,
    description: "Run a bash command.",
    inputSchema: { type: "object", properties: { command: { type: "string" }, timeout: { type: "number" } }, required: ["command"] },
    replay: "never",
    call: async (args, call) => {
      running(call.callId);
      const stopped = new Promise((resolve) => call.signal?.addEventListener("abort", () => resolve("stopped"), { once: true }));
      return (await Promise.race([released, stopped])) === "stopped" ? { text: "stopped", isError: true } : { text: `ran: ${args.command}` };
    },
  };
  return { tool, started, release: () => release("done") };
}

/** A pi run on `script`, its adapter made with `attach` (unless `attach: false`). `onOpen(session, run)` runs as its
 *  session opens, before the loop places the input. With attach, the run holds after its turn as it does for a front's
 *  clients (spec.attached), until `ended()` lets it go and waits for its end. */
async function piRun(t, { script, requests, tools = [], attach = true, onOpen = () => {} }) {
  const { server, runners: [store] } = await stores({ runners: 1 });
  await queue(server, "run-1");
  let holding = attach;
  const createLoop = createAdapterLoop((_claim, run) => {
    const adapter = piAdapter({ run, redact: run.redact, model: MODEL, provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret" }, fetch: scriptedOrigin(script, requests), price: () => 0, ...(attach ? { attach: true } : {}) });
    const open = async (spec, io) => {
      const session = await adapter.open(spec, io);
      await onOpen(session, run);
      return session;
    };
    return {
      adapter: { ...adapter, open },
      session: { key: "root", label: "root", system: ["Follow the script."], tools, context: "fresh" },
      input: "List the files.",
      runCap: { capUsd: () => undefined, modelOf: () => undefined },
      hooks: quiet,
      gate: () => "allow",
      ...(attach ? { attached: { held: () => holding, used: () => {} } } : {}),
    };
  });
  const runner = startRunner({ store, createLoop, name: "runner-a", ...TIMING });
  t.after(async () => ((holding = false), await runner.close()));
  const ended = () => ((holding = false), until(async () => {
    const now = await server.runs.get("run-1");
    return ["ended", "failed", "stopped"].includes(now.state) && now.runner === null && now;
  }, "the run's end", 30_000));
  return { server, ended };
}

/** A client as the front is one: every frame it is sent, as JSON would carry it. `fails(frame)`: its send throws. */
function client(fails = () => false) {
  const frames = [];
  return {
    frames,
    send(frame) {
      if (fails(frame)) throw new Error("the socket is gone");
      frames.push(JSON.parse(JSON.stringify(frame)));
    },
    events: () => frames.filter((frame) => frame.message).map((frame) => frame.message),
    types: () => frames.filter((frame) => frame.message).map((frame) => frame.message.type),
    acks: () => frames.filter((frame) => frame.ack !== undefined),
    saw: (type) => frames.some((frame) => frame.message?.type === type),
  };
}

/** A door that records each call. `submit` and `interrupt` (each optional) answer them. */
function door({ submit, interrupt } = {}) {
  const calls = [];
  return {
    calls,
    submit: async (text, id, caller) => (calls.push({ submit: text, id, caller }), submit?.(text, id)),
    interrupt: async () => (calls.push({ interrupt: true }), interrupt?.()),
  };
}

/** Every message a client was sent, history and live alike, in the order it holds them: its role and text. */
const transcript = (one) => {
  const said = (message) => `${message.role}: ${typeof message.content === "string" ? message.content : message.content.map((part) => part.text ?? (part.type === "toolCall" ? `${part.name}(${JSON.stringify(part.arguments)})` : part.type)).join("")}`;
  return one.frames.flatMap((frame) => (frame.history ? frame.history.map(said) : frame.message?.type === "message_end" ? [said(frame.message.message)] : frame.message?.type === "tool_execution_end" ? [`toolResult: ${frame.message.result.content.map((part) => part.text).join("")}`] : []));
};

test("attach off, the default: a pi session has no attach, and its run ends as it always did", async (t) => {
  let opened;
  const run = await piRun(t, { attach: false, script: [{ say: "done" }], onOpen: (session) => void (opened = session) });
  const row = await run.ended();
  assert.equal(row.state, "ended");
  assert.equal("attach" in opened, false, "no attach point");
});

test("a client is sent the conversation, then each commit of the run as pi's events; a late joiner its history from the journal", async (t) => {
  const bash = heldBash();
  const first = client();
  // A client whose send throws on each message loses those alone: it is still sent every other frame.
  const flaky = client((frame) => frame.message?.type === "message_end");
  let session;
  let harness;
  const run = await piRun(t, {
    script: [{ call: "bash", args: { command: "ls -la", timeout: 30 } }, { say: "done" }],
    tools: [bash.tool],
    onOpen: (opened, piRunOf) => {
      session = opened;
      harness = piRunOf.harness;
      session.attach(first, door());
      session.attach(flaky, door());
    },
  });
  await bash.started;
  await until(() => first.saw("tool_execution_start"), "the call's start");
  // Joins mid-call: its history holds the turn so far, and it is sent what comes after.
  const late = client();
  session.attach(late, door());
  await until(() => late.frames.length > 0, "the late joiner's history");
  bash.release();
  await until(() => first.saw("agent_settled") && late.saw("agent_settled") && flaky.saw("agent_settled"), "the run settled for every client");

  assert.deepEqual(first.frames[0], { history: [], open: false, model: MODEL }, "the first frame is the history, before the input");
  assert.deepEqual(first.types(), ["agent_start", "message_end", "message_end", "tool_execution_start", "tool_execution_end", "message_end", "agent_settled"]);
  const [, user, asked, start, end, answer, settled] = first.events();
  assert.deepEqual(user.message.role, "user");
  assert.equal(user.message.content, "List the files.");
  const call = asked.message.content.find((part) => part.type === "toolCall");
  assert.deepEqual(start, { type: "tool_execution_start", toolCallId: call.id, toolName: "bash", args: { command: "ls -la", timeout: 30 } }, "the call's arguments, from the answer that made it");
  assert.equal(end.toolCallId, call.id);
  assert.equal(end.toolName, "bash");
  assert.equal(end.isError, false);
  assert.match(end.result.content[0].text, /^ran: ls -la/);
  assert.equal(answer.message.content[0].text, "done");
  assert.deepEqual(settled, { type: "agent_settled" });
  for (const message of [asked.message, answer.message]) assert.equal("cost" in message.usage, false, "pi's own price is never sent");

  assert.deepEqual(flaky.types(), ["agent_start", "tool_execution_start", "tool_execution_end", "agent_settled"], "only the frames its send threw on are lost");
  assert.deepEqual(late.frames[0].history.map((message) => message.role), ["user", "assistant"]);
  assert.equal(late.frames[0].open, true, "a run is working");
  assert.deepEqual(late.types(), ["tool_execution_end", "message_end", "agent_settled"]);
  assert.deepEqual(transcript(late), transcript(first), "each message once, history and live together");

  // After the turn: a joiner's history is the whole conversation, its user, assistant and tool result messages alone,
  // though the root holds pi's system entry and the host's own entries too.
  const after = client();
  session.attach(after, door());
  await until(() => after.frames.length > 0, "the history");
  const [{ history, open, model }] = after.frames;
  assert.deepEqual(history.map((message) => message.role), ["user", "assistant", "toolResult", "assistant"]);
  assert.equal(open, false);
  assert.equal(model, MODEL);
  assert.deepEqual(transcript(after), transcript(first));
  const root = await harness.root(ctx);
  const kinds = new Set((await root.entries({}, 200, undefined, ctx)).items.map((entry) => entry.kind));
  for (const kind of ["pi.system", "agentrun.phase", "agentrun.session.key", "agentrun.request_started"]) assert.ok(kinds.has(kind), `the root holds ${kind}: ${[...kinds]}`);
  const sent = JSON.stringify([first.frames, late.frames, after.frames]);
  for (const kept of ["Follow the script.", "toolsAdded", "runner-a", '"cost"']) assert.equal(sent.includes(kept), false, `no client is sent ${kept}`);
  assert.equal((await run.ended()).state, "ended");
});

test("a console message, a session's follow-up and a trigger's message reach every client as user messages, with the queue they wait in", async (t) => {
  const bash = heldBash();
  const one = client();
  const two = client();
  // A third client on a hub of its own whose watch keeps one entry: entries its window drops unseen are read back.
  const narrow = client();
  let session;
  let gapReads = 0;
  let narrowHub;
  const run = await piRun(t, {
    script: [{ call: "bash", args: { command: "ls" } }, { say: "steered" }, { say: "followed" }],
    tools: [bash.tool],
    onOpen: async (opened, piRunOf) => {
      session = opened;
      session.attach(one, door());
      session.attach(two, door());
      const root = await piRunOf.harness.root(ctx);
      const counted = new Proxy(root, {
        get(target, key) {
          if (key === "entries") return (query, ...rest) => ((gapReads += query.minEntryId === undefined ? 0 : 1), target.entries(query, ...rest));
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      narrowHub = await piAttachHub(counted, ctx, { min: 1, max: 1 });
      narrowHub.attach(narrow, door());
    },
  });
  await bash.started;
  const { server } = run;
  const steer = await sendCommand(server, "run-1", { kind: "steer", body: { text: "also check the README" } });
  await queuedInPi(server, steer.id, "the console's steer queued");
  await session.steer("then summarize", "follow-1", "followUp");
  await session.steer("from a trigger", "trigger-1", "steer", { origin: { trigger: "a-trigger-id" } });
  await until(() => one.events().filter((event) => event.type === "queue_update").length >= 3, "the queue as each message came");
  bash.release();
  await until(() => [one, two, narrow].every((each) => each.saw("agent_settled")), "the run settled");

  for (const each of [one, two]) {
    // pi decides the order the waiting messages go in; each goes in once.
    const users = each.events().filter((event) => event.type === "message_end" && event.message.role === "user").map((event) => event.message.content);
    assert.deepEqual([users[0], ...users.slice(1).sort()], ["List the files.", "also check the README", "from a trigger", "then summarize"]);
    const queues = each.events().filter((event) => event.type === "queue_update").map(({ steering, followUp }) => ({ steering, followUp }));
    assert.deepEqual(queues[0], { steering: ["also check the README"], followUp: [] });
    assert.deepEqual(queues.at(-1), { steering: [], followUp: [] }, "the drained queue is sent too");
    assert.ok(queues.some((queued) => queued.followUp.includes("then summarize")), JSON.stringify(queues));
    assert.equal(JSON.stringify(each.frames).includes("a-trigger-id"), false, "a trigger's message is its user message alone");
  }
  assert.deepEqual(one.frames, two.frames, "every client is sent every frame");
  assert.deepEqual(transcript(narrow), transcript(one), "a narrow window loses no message");
  assert.ok(gapReads > 0, "entries its window dropped were read back");
  await narrowHub.close();
  await run.ended();
});

test("a commit that lands while a client's history is read reaches it once: in the history or live, never both or neither", async (t) => {
  const bash = heldBash();
  const next = heldBash("next");
  const watcher = client();
  let piRunOf;
  let gate;
  const opened = new Promise((resolve) => (gate = resolve));
  let reading;
  const read = new Promise((resolve) => (reading = resolve));
  const run = await piRun(t, {
    script: [{ call: "bash", args: { command: "ls" } }, { call: "next", args: { command: "pwd" } }, { say: "done" }],
    tools: [bash.tool, next.tool],
    onOpen: (session, runOf) => void ((piRunOf = runOf), session.attach(watcher, door())),
  });
  await bash.started;
  await until(() => watcher.saw("tool_execution_start"), "the call's start");
  // A hub whose history read waits until the run has moved on: the call's result and the next answer land meanwhile.
  const root = await piRunOf.harness.root(ctx);
  const slow = new Proxy(root, {
    get(target, key) {
      if (key === "entries") return async (...args) => (reading(), await opened, target.entries(...args));
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const hub = await piAttachHub(slow, ctx);
  const joiner = client();
  hub.attach(joiner, door());
  await read;
  bash.release();
  await next.started;
  await until(() => watcher.events().filter((event) => event.type === "tool_execution_start").length === 2, "the next call's start");
  await sleep(50);
  gate();
  await until(() => joiner.frames.length > 0, "the joiner's history");
  next.release();
  await until(() => watcher.saw("agent_settled") && joiner.saw("agent_settled"), "the run settled");
  assert.deepEqual(joiner.frames[0].history.map((message) => message.role), ["user", "assistant"], "the history ends where the hub stood when the client joined");
  assert.deepEqual(transcript(joiner), transcript(watcher), "each message exactly once");
  await hub.close();
  await run.ended();
});

test("a history is read a page at a time, the latest 4 MiB of whole messages with `truncated`, cut of cost and signatures; one that cannot be read says so", async (t) => {
  let root;
  const run = await piRun(t, { script: [{ say: "done" }], onOpen: async (_session, runOf) => void (root = await runOf.harness.root(ctx)) });
  await until(() => root, "the session");
  const big = (id) => ({ id, kind: "pi.user", model: [{ role: "user", content: "x".repeat(1 << 20), timestamp: id }] });
  // Newest first, two to a page: 9 and 8, 7 and 6, 5 and 4, 3 and 2 (where the bound is reached), 1 never read.
  const entries = [
    { id: 1, kind: "pi.user", model: [{ role: "user", content: "the oldest", timestamp: 1 }] },
    big(2), big(3), big(4),
    { id: 5, kind: "pi.system", model: [{ role: "system", content: "", sections: { instructions: "the run's own" } }] },
    { id: 6, kind: "agentrun.session.key", data: { key: "the host's own" } },
    { id: 7, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "thinking", thinking: "hm", thinkingSignature: "opaque-1" }, { type: "text", text: "ok", textSignature: "opaque-2" }, { type: "toolCall", id: "c1", name: "bash", arguments: {}, thoughtSignature: "opaque-3" }], usage: { input: 1, output: 1, cost: { total: 9 } }, stopReason: "toolUse" }] },
    { id: 8, kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "listed" }], isError: false }] },
    big(9),
  ];
  let pages = 0;
  const served = (fails) => new Proxy(root, {
    get(target, key) {
      if (key === "entries") {
        return async (_query, _limit, cursor) => {
          if (fails) throw new Error("the store is gone");
          pages += 1;
          const from = cursor?.at ?? entries.length;
          return { items: entries.slice(Math.max(0, from - 2), from).reverse(), ...(from > 2 ? { next: { at: from - 2 } } : {}) };
        };
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const hub = await piAttachHub(served(false), ctx);
  const one = client();
  hub.attach(one, door());
  await until(() => one.frames.length > 0, "the history");
  const [{ history, truncated }] = one.frames;
  assert.deepEqual(history.map((message) => message.timestamp ?? message.role), [3, 4, "assistant", "toolResult", 9], "the latest whole messages, oldest first, no system or host entry");
  assert.equal(truncated, true);
  assert.equal(pages, 4, "read newest first, a page at a time, until the bound");
  assert.deepEqual(history[2].content, [{ type: "thinking", thinking: "hm" }, { type: "text", text: "ok" }, { type: "toolCall", id: "c1", name: "bash", arguments: {} }]);
  assert.deepEqual(history[2].usage, { input: 1, output: 1 });
  await hub.close();

  const unread = await piAttachHub(served(true), ctx);
  const two = client();
  unread.attach(two, door());
  await until(() => two.frames.length > 0, "the history");
  const { open, ...said } = two.frames[0];
  assert.deepEqual(said, { history: [], model: MODEL, error: UNREAD });
  assert.equal(typeof open, "boolean");
  await unread.close();
  await run.ended();
});

test("a client's turns go to the door, text alone, one after another; its abort to the door's stop; every other command is refused to it alone", async (t) => {
  const bash = heldBash();
  let session;
  const run = await piRun(t, { script: [{ call: "bash", args: { command: "ls" } }, { say: "done" }], tools: [bash.tool], onOpen: (opened) => void (session = opened) });
  await bash.started;
  let first;
  const held = new Promise((resolve) => (first = resolve));
  const refusal = Object.assign(new Error("the run's message check refused it"), { envelope: { error: { code: "forbidden", message: "refused" } } });
  let submits = 0;
  const own = door({ submit: async () => (submits += 1) === 1 ? held : submits === 4 ? Promise.reject(refusal) : submits === 5 ? Promise.reject(new Error("agentrun: the run is ending")) : undefined });
  const one = client();
  const other = client();
  const theirs = door();
  const attached = session.attach(one, own);
  session.attach(other, theirs);
  await until(() => one.frames.length > 0 && other.frames.length > 0, "the histories");

  attached.receive({ event: { type: "prompt", message: "first" }, ack: "a1" });
  attached.receive({ event: { type: "steer", message: "second" }, ack: "a2" });
  attached.receive({ event: { type: "follow_up", message: "third" }, ack: "a3" });
  await sleep(50);
  assert.equal(own.calls.length, 1, "a turn waits for the one before it");
  first();
  await until(() => one.acks().length === 3, "the three acks");
  assert.deepEqual(own.calls.map((call) => call.submit), ["first", "second", "third"]);
  assert.ok(own.calls.every((call) => UUID.test(call.id) && call.caller === undefined), JSON.stringify(own.calls));
  assert.equal(new Set(own.calls.map((call) => call.id)).size, 3, "each turn under an id of its own");
  assert.deepEqual(one.acks(), [{ ack: "a1" }, { ack: "a2" }, { ack: "a3" }]);

  attached.receive({ event: { type: "prompt", message: "refused" }, ack: "a4" });
  attached.receive({ event: { type: "prompt", message: "refused again" }, ack: "a5" });
  await until(() => one.acks().length === 5, "the refusals");
  assert.deepEqual(one.acks().slice(3), [{ ack: "a4", error: { message: "agentrun: the run's message check refused it", data: refusal.envelope } }, { ack: "a5", error: { message: "agentrun: the run is ending" } }]);

  // Not text alone, or no ack: nothing reaches the door.
  const calls = own.calls.length;
  attached.receive({ event: { type: "prompt", message: "look", images: [{ type: "image", data: "AAAA", mimeType: "image/png" }] }, ack: "i1" });
  attached.receive({ event: { type: "steer", message: [{ type: "text", text: "parts" }] }, ack: "i2" });
  attached.receive({ event: { type: "follow_up", message: "x", streamingBehavior: "steer" }, ack: "i3" });
  attached.receive({ event: { type: "prompt", message: "no ack" } });
  attached.receive({ event: { type: "prompt", message: "" }, ack: "e1" });
  attached.receive({ event: { type: "steer", message: " \n\t " }, ack: "e2" });
  const sessionOps = ["new_session", "switch_session", "fork", "clone", "get_tree", "navigate_tree", "set_session_name", "export_html"];
  const others = ["set_model", "cycle_model", "set_thinking_level", "compact", "bash", "get_state", "get_messages", "get_session_stats", "extension_ui_response", 7];
  sessionOps.forEach((type, i) => attached.receive({ event: { type }, ack: `s${i}` }));
  others.forEach((type, i) => attached.receive({ event: { type }, ack: `o${i}` }));
  attached.receive({ event: { type: "set_model" } });
  await until(() => one.acks().length === 5 + 5 + sessionOps.length + others.length, "the refusals");
  const refused = Object.fromEntries(one.acks().slice(5).map(({ ack, error }) => [ack, error?.message]));
  assert.deepEqual(refused, { i1: TEXT_ONLY, i2: TEXT_ONLY, i3: TEXT_ONLY, e1: EMPTY, e2: EMPTY, ...Object.fromEntries(sessionOps.map((_, i) => [`s${i}`, NEW_RUN])), ...Object.fromEntries(others.map((_, i) => [`o${i}`, NOT_OFFERED])) });
  assert.equal(own.calls.length, calls, "nothing refused reached the door");

  // Malformed frames are dropped, and throw nothing.
  for (const frame of [null, "prompt", [], {}, { event: "prompt", ack: "m1" }, { event: [], ack: "m2" }, { event: { type: "prompt", message: "x" }, ack: "bad ack" }, { event: { type: "prompt", message: "x" }, ack: 5 }, { event: { type: "prompt", message: "x" }, ack: "x".repeat(65) }]) attached.receive(frame);
  await sleep(50);
  assert.equal(own.calls.length, calls);

  // An abort is the door's stop, acked once called; without an ack, called and not answered.
  attached.receive({ event: { type: "abort" }, ack: "stop" });
  attached.receive({ event: { type: "abort" } });
  await until(() => own.calls.filter((call) => call.interrupt).length === 2 && one.acks().some((frame) => frame.ack === "stop"), "the stops");
  assert.deepEqual(one.acks().at(-1), { ack: "stop" });
  assert.equal(one.acks().length, 5 + 5 + sessionOps.length + others.length + 1, "one answer for each frame with an ack, none for a frame without");
  assert.deepEqual(other.acks(), [], "answers go to their own client alone");
  assert.deepEqual(theirs.calls, []);

  // A client that left reaches the door no more.
  const sent = own.calls.length;
  attached.close();
  attached.receive({ event: { type: "prompt", message: "gone" }, ack: "g1" });
  attached.receive({ event: { type: "abort" }, ack: "g2" });
  await sleep(50);
  assert.equal(own.calls.length, sent);
  bash.release();
  await run.ended();
});

test("an abort through the door stops the turn: clients see the call cut and the run settle aborted; after the session closes, a client is sent nothing", async (t) => {
  const bash = heldBash();
  let session;
  let closed = false;
  const watching = client();
  const onOpen = (opened) => {
    session = opened;
    const close = opened.close;
    opened.close = async () => (await close.call(opened), void (closed = true));
    session.attach(watching, door());
  };
  const run = await piRun(t, { script: [{ call: "bash", args: { command: "sleep 100" } }, { say: "never" }], tools: [bash.tool], onOpen });
  await bash.started;
  await until(() => watching.saw("tool_execution_start"), "the call's start");
  const stopper = client();
  const attached = session.attach(stopper, door({ interrupt: () => session.interrupt() }));
  attached.receive({ event: { type: "abort" }, ack: "esc" });
  await until(() => watching.saw("agent_settled") && stopper.saw("agent_settled"), "the run settled");
  assert.deepEqual(stopper.acks(), [{ ack: "esc" }]);
  const events = watching.events();
  assert.equal(events.find((event) => event.type === "tool_execution_end").isError, true);
  assert.deepEqual(events.at(-1), { type: "agent_settled", aborted: true });
  await run.ended();
  // The run is let go before its session closes.
  await until(() => closed, "the session closed");

  const after = client();
  const shut = door();
  session.attach(after, shut).receive({ event: { type: "prompt", message: "anyone?" }, ack: "late" });
  await sleep(100);
  assert.deepEqual(after.frames, []);
  assert.deepEqual(shut.calls, []);
});

/** A root conversation of the test's, for the hub alone: `entries` answers pages of `store` (the entries committed), and
 *  `watch` hands the hub `first`, then each view `emit(view)` gives it. `fails(query)`: that read throws. */
function fakeRoot({ store = [], first = { entries: [], docs: {} }, fails = () => false } = {}) {
  /** Set by `hold()`: every read waits for its release. */
  let held;
  let on;
  const queries = [];
  return {
    store,
    queries,
    hold() {
      let release;
      held = new Promise((resolve) => (release = resolve));
      return () => ((held = undefined), release());
    },
    entries: async (query, size, cursor) => {
      queries.push(query);
      await held;
      if (fails(query)) throw new Error("the store is away");
      const order = query.order ?? "descending";
      const items = store.filter((entry) => (query.minEntryId === undefined || entry.id >= query.minEntryId) && (query.maxEntryId === undefined || entry.id <= query.maxEntryId)).sort((a, b) => (order === "ascending" ? a.id - b.id : b.id - a.id));
      const from = cursor?.from ?? 0;
      return { items: items.slice(from, from + size), ...(from + size < items.length ? { next: { from: from + size } } : {}) };
    },
    watch: async () => ({ value: first, start: (call) => void (on = call), stop: async () => {} }),
    emit: (view) => on({ kind: "value", value: view }),
  };
}

const said = (id, text, kind = "pi.assistant") => ({ id, kind, model: [{ role: "assistant", content: [{ type: "text", text }] }] });

test("of every kind of entry a journal holds, a client is shown only pi's user, assistant and tool result messages and the host's input, each of its own role: in the history and live alike", async (t) => {
  const kinds = ["pi.agent", "pi.assistant", "pi.codemode.journal", "pi.codemode.run", "pi.codemode.store", "pi.compaction", "pi.durable.checkpoint", "pi.durable.entry", "pi.durable.phase", "pi.durable.phase.duration", "pi.durable.replay", "pi.durable.report", "pi.durable.reports", "pi.durable.submission", "pi.durable.submit", "pi.durable.tasks.active", "pi.generation", "pi.inbox", "pi.live", "pi.provider", "pi.reset", "pi.submission-settled", "pi.system", "pi.tool", "pi.tool-result", "pi.tool.nested-call", "pi.usage", "pi.user", ...Object.values(KINDS)];
  const roles = ["user", "assistant", "toolResult", "system", "custom"];
  const message = (role, text) => (role === "assistant" ? { role, content: [{ type: "text", text }] } : role === "toolResult" ? { role, toolCallId: "c1", toolName: "bash", content: [{ type: "text", text }], isError: false } : { role, content: text });
  let id = 0;
  const entriesOf = (where) => kinds.map((kind) => ({ id: ++id, kind, model: roles.map((role) => message(role, `${where} ${kind} ${role}`)) }));
  const shown = { "pi.user": "user", [KINDS.input]: "user", "pi.assistant": "assistant", "pi.tool-result": "toolResult" };
  const expected = (where) => kinds.filter((kind) => shown[kind]).map((kind) => `${shown[kind]}: ${where} ${kind} ${shown[kind]}`);
  const old = entriesOf("history");
  const root = fakeRoot({ store: [...old], first: { entries: [], before: id, docs: {} } });
  const hub = await piAttachHub(root, ctx);
  t.after(() => hub.close());
  const one = client();
  hub.attach(one, door());
  await until(() => one.frames.length === 1, "the history");
  const fresh = entriesOf("live");
  root.store.push(...fresh);
  await root.emit({ entries: fresh, docs: {} });
  assert.deepEqual(transcript(one), [...expected("history"), ...expected("live")]);
});

test("a message stopped before its turn began is shown stopped, as pi shows it, in the history and live alike, never in the record's own words; any other step of the host's is not shown", async (t) => {
  const user = (id, text) => ({ id, kind: "pi.user", model: [{ role: "user", content: text }] });
  const step = (id, model) => ({ id, kind: HOST_PHASE, data: { summary: "a step", at: id }, ...(model ? { model: [{ role: "user", content: [{ type: "text", text: stoppedLine(1) }], timestamp: id }] } : {}) });
  const root = fakeRoot({ store: [user(1, "one"), step(2, true), step(3, false)], first: { entries: [], before: 3, docs: {} } });
  const hub = await piAttachHub(root, ctx);
  t.after(() => hub.close());
  const one = client();
  hub.attach(one, door());
  await until(() => one.frames.length === 1, "the history");
  const stopped = { role: "assistant", content: [], stopReason: "aborted" };
  assert.deepEqual(one.frames[0].history, [{ role: "user", content: "one" }, stopped]);
  await root.emit({ entries: [user(4, "two"), step(5, true), step(6, false)], docs: {} });
  assert.deepEqual(one.frames.slice(1), [{ role: "user", content: "two" }, stopped].map((message) => ({ message: { type: "message_end", message } })));
});

test("a history and a window's read back each end exactly where the frames begin: no message twice, none missed", async (t) => {
  // The watch stands at 2 as the client joins; 3 is committed then, and comes live after the history.
  const root = fakeRoot({ store: [said(1, "one"), said(2, "two"), said(3, "three")], first: { entries: [said(1, "one"), said(2, "two")], docs: {} } });
  const hub = await piAttachHub(root, ctx);
  t.after(() => hub.close());
  const one = client();
  hub.attach(one, door());
  await until(() => one.frames.length === 1, "the history");
  await root.emit({ entries: [said(3, "three")], docs: {} });
  // A window that dropped 4 and 5 before the hub saw them: they are read back, and 6 comes in the window.
  root.store.push(said(4, "four"), said(5, "five"), said(6, "six"));
  await root.emit({ entries: [said(6, "six")], before: 5, docs: {} });
  assert.deepEqual(transcript(one), ["assistant: one", "assistant: two", "assistant: three", "assistant: four", "assistant: five", "assistant: six"]);
  assert.deepEqual(root.queries.map((query) => [query.minEntryId, query.maxEntryId]), [[undefined, 2], [4, 5]]);
});

test("entries a window dropped that cannot be read back: every client is told the conversation could not be read, then sent what comes after", async (t) => {
  const root = fakeRoot({ store: [said(1, "one"), said(2, "two")], first: { entries: [said(1, "one"), said(2, "two")], docs: {} }, fails: (query) => query.minEntryId !== undefined });
  const hub = await piAttachHub(root, ctx);
  t.after(() => hub.close());
  const one = client();
  hub.attach(one, door());
  await until(() => one.frames.length === 1, "the history");
  root.store.push(said(3, "three"), said(4, "four"), said(5, "five"));
  await root.emit({ entries: [said(5, "five")], before: 4, docs: {} });
  assert.deepEqual(one.frames.slice(1).map((frame) => frame.history ? frame : frame.message.type), [{ history: [], open: false, error: UNREAD }, "message_end"]);
  assert.deepEqual(transcript(one), ["assistant: one", "assistant: two", "assistant: five"]);
});

test("a client that joins while messages wait for the turn is sent them after its history; one that joins with none waiting is sent no queue", async (t) => {
  const inbox = { items: [{ mode: "steer", content: "go left" }, { mode: "followUp", content: [{ type: "text", text: "then right" }] }, { mode: "write", content: "a write" }] };
  const root = fakeRoot({ first: { entries: [], docs: { "pi.inbox": inbox, "pi.live": { run: { id: "r" } } } } });
  const hub = await piAttachHub(root, ctx);
  t.after(() => hub.close());
  const one = client();
  hub.attach(one, door());
  await until(() => one.frames.length > 0, "the history");
  assert.deepEqual(one.frames, [{ history: [], open: true }, { message: { type: "queue_update", steering: ["go left"], followUp: ["then right"] } }]);
  await root.emit({ entries: [], docs: { "pi.inbox": { items: [] }, "pi.live": { run: { id: "r" } } } });
  assert.deepEqual(one.frames.at(-1), { message: { type: "queue_update", steering: [], followUp: [] } });
  const two = client();
  hub.attach(two, door());
  await until(() => two.frames.length > 0, "the history");
  await sleep(20);
  assert.deepEqual(two.frames, [{ history: [], open: true }]);
});

test("a stop whose door answers that it found what it stops goes once, also with a turn the door still holds back", async (t) => {
  const hub = await piAttachHub(fakeRoot(), ctx);
  t.after(() => hub.close());
  let take;
  const taking = new Promise((resolve) => (take = resolve));
  const own = door({ submit: (text) => (text === "typed" ? taking : undefined), interrupt: () => true });
  const one = client();
  const attached = hub.attach(one, own);
  await until(() => one.frames.length === 1, "the history");
  attached.receive({ event: { type: "prompt", message: "typed" }, ack: "p1" });
  attached.receive({ event: { type: "abort" }, ack: "s1" });
  attached.receive({ event: { type: "prompt", message: "after" }, ack: "p2" });
  await until(() => one.acks().some((frame) => frame.ack === "s1"), "the stop's answer");
  take();
  await until(() => one.acks().length === 3, "every answer");
  assert.deepEqual(own.calls.map((call) => (call.submit !== undefined ? `submit ${call.submit}` : "interrupt")), ["submit typed", "interrupt", "submit after"]);
});

test("a stop the door answers as failed goes once, also with a turn the door still holds back: its client was told to stop again", async (t) => {
  const hub = await piAttachHub(fakeRoot(), ctx);
  t.after(() => hub.close());
  let take;
  const taking = new Promise((resolve) => (take = resolve));
  const own = door({ submit: (text) => (text === "typed" ? taking : undefined), interrupt: () => Promise.reject(new Error("agentrun: stop it again")) });
  const one = client();
  const attached = hub.attach(one, own);
  await until(() => one.frames.length === 1, "the history");
  attached.receive({ event: { type: "prompt", message: "typed" }, ack: "p1" });
  attached.receive({ event: { type: "abort" }, ack: "s1" });
  attached.receive({ event: { type: "prompt", message: "after" }, ack: "p2" });
  await until(() => one.acks().some((frame) => frame.ack === "s1"), "the stop's answer");
  assert.deepEqual(one.acks(), [{ ack: "s1", error: { message: "agentrun: stop it again" } }]);
  take();
  await until(() => one.acks().length === 3, "every answer");
  assert.deepEqual(own.calls.map((call) => (call.submit !== undefined ? `submit ${call.submit}` : "interrupt")), ["submit typed", "interrupt", "submit after"]);
});

test("a stop also stops the turns its client sent before it that the door takes after it, once taken, never one the door refused; the turns sent after it wait for it", async (t) => {
  const hub = await piAttachHub(fakeRoot(), ctx);
  t.after(() => hub.close());
  const shape = (call) => (call.submit !== undefined ? `submit ${call.submit}` : "interrupt");
  let take;
  let refuse;
  const taking = new Promise((resolve) => (take = resolve));
  const refusing = new Promise((_, reject) => (refuse = reject));
  const own = door({ submit: (text) => (text === "typed" ? taking : text === "refused" ? refusing : undefined) });
  const one = client();
  const attached = hub.attach(one, own);
  await until(() => one.frames.length === 1, "the history");

  attached.receive({ event: { type: "prompt", message: "typed" }, ack: "p1" });
  attached.receive({ event: { type: "abort" }, ack: "s1" });
  attached.receive({ event: { type: "prompt", message: "after" }, ack: "p2" });
  await until(() => one.acks().some((frame) => frame.ack === "s1"), "the stop's answer");
  assert.deepEqual(own.calls.map(shape), ["submit typed", "interrupt"], "the stop goes at once, and the turn sent after it waits");
  take();
  await until(() => one.acks().length === 3, "every answer");
  assert.deepEqual(own.calls.map(shape), ["submit typed", "interrupt", "interrupt", "submit after"], "the typed turn, taken after the stop, is stopped too");

  attached.receive({ event: { type: "prompt", message: "refused" }, ack: "p3" });
  attached.receive({ event: { type: "abort" }, ack: "s2" });
  attached.receive({ event: { type: "prompt", message: "later" }, ack: "p4" });
  await until(() => one.acks().some((frame) => frame.ack === "s2"), "the second stop's answer");
  refuse(new Error("the run's message check refused it"));
  await until(() => one.acks().length === 6, "every answer");
  assert.deepEqual(own.calls.slice(4).map(shape), ["submit refused", "interrupt", "submit later"], "no second stop for a turn the door refused");
  assert.deepEqual(one.acks().slice(3), [{ ack: "s2" }, { ack: "p3", error: { message: "agentrun: the run's message check refused it" } }, { ack: "p4" }]);

  // A stop the door takes its time over: the turn sent after it waits while it winds the running one down.
  let stop;
  const stopping = new Promise((resolve) => (stop = resolve));
  const slow = door({ interrupt: () => stopping });
  const two = client();
  const second = hub.attach(two, slow);
  await until(() => two.frames.length === 1, "the history");
  second.receive({ event: { type: "abort" }, ack: "s3" });
  second.receive({ event: { type: "prompt", message: "next" }, ack: "p5" });
  await sleep(30);
  assert.deepEqual(slow.calls.map(shape), ["interrupt"], "the turn waits for the stop");
  stop();
  await until(() => two.acks().length === 2, "both answers");
  assert.deepEqual(slow.calls.map(shape), ["interrupt", "submit next"]);
});

test("a request the provider refused for its length reaches a client in plain words, in the history and live; any other failure in its own", async (t) => {
  const failed = (id, errorMessage) => ({ id, kind: "pi.assistant", model: [{ role: "assistant", content: [], stopReason: "error", errorMessage }] });
  const long = "400 This model's maximum context length is 128000 tokens. raw provider detail";
  const old = [failed(1, long), failed(2, "500 The provider is away.")];
  const root = fakeRoot({ store: [...old], first: { entries: [], before: 2, docs: {} } });
  const hub = await piAttachHub(root, ctx);
  t.after(() => hub.close());
  const one = client();
  hub.attach(one, door());
  await until(() => one.frames.length === 1, "the history");
  assert.deepEqual(one.frames[0].history.map((message) => message.errorMessage), [TOO_LONG, "500 The provider is away."]);
  await root.emit({ entries: [failed(3, long)], docs: {} });
  assert.deepEqual(one.events().filter((event) => event.type === "message_end").map((event) => event.message.errorMessage), [TOO_LONG]);
  assert.equal(root.store[0].model[0].errorMessage, long, "the journal keeps the provider's words");
});

const CAP_PAUSED = "Paused at the run's cap.";
const CAP_STOPPED = "The run's cap stopped this request.";

test("a request refused at the run's spend cap reaches a client in plain words, in the history and live", async (t) => {
  const failed = (id, errorMessage) => ({ id, kind: "pi.assistant", model: [{ role: "assistant", content: [], stopReason: "error", errorMessage }] });
  const room = `400 {"error":{"type":"agentrun_proxy","code":"spend_cap_reached","message":"spend_cap_reached (out of budget): Not sent: this run has spent $0.44 of its $1 cap.${CAP_FINAL}"}}`;
  const bare = `400 {"error":{"type":"agentrun_proxy","code":"spend_cap_reached","message":"spend_cap_reached: Not sent: the next model request has no price here.${CAP_FINAL}"}}`;
  const root = fakeRoot({ store: [failed(1, room), failed(2, bare)], first: { entries: [], before: 2, docs: {} } });
  const hub = await piAttachHub(root, ctx);
  t.after(() => hub.close());
  const one = client();
  hub.attach(one, door());
  await until(() => one.frames.length === 1, "the history");
  assert.deepEqual(one.frames[0].history.map((message) => message.errorMessage), [CAP_PAUSED, CAP_STOPPED]);
  await root.emit({ entries: [failed(3, room), failed(4, bare)], docs: {} });
  assert.deepEqual(one.events().filter((event) => event.type === "message_end").map((event) => event.message.errorMessage), [CAP_PAUSED, CAP_STOPPED]);
});

test("a run stopped for good for another reason than its cap reaches a client as stopped, never the cap's doing, in the history and live", async (t) => {
  const stopped = `400 {"error":{"type":"agentrun_proxy","code":"spend_cap_reached","message":"refused before it was sent: computer_unavailable: the run's computer could not be started${CAP_FINAL}"}}`;
  const failed = (id) => ({ id, kind: "pi.assistant", model: [{ role: "assistant", content: [], stopReason: "error", errorMessage: stopped, agentrunRequestOutcome: { kind: "refused", category: "cap" } }] });
  const said = "The run stopped before this request was sent.";
  const root = fakeRoot({ store: [failed(1)], first: { entries: [], before: 1, docs: {} } });
  const hub = await piAttachHub(root, ctx);
  t.after(() => hub.close());
  const one = client();
  hub.attach(one, door());
  await until(() => one.frames.length === 1, "the history");
  assert.deepEqual(one.frames[0].history.map((message) => message.errorMessage), [said]);
  await root.emit({ entries: [failed(2)], docs: {} });
  assert.deepEqual(one.events().filter((event) => event.type === "message_end").map((event) => event.message.errorMessage), [said]);
});

test("a spend-cap refusal as a stream error, where the JSON is the whole text, reaches a client in plain words", async (t) => {
  const failed = (id, errorMessage) => ({ id, kind: "pi.assistant", model: [{ role: "assistant", content: [], stopReason: "error", errorMessage }] });
  const roomWrapped = '{"error":{"type":"agentrun_proxy","code":"spend_cap_reached","message":"spend_cap_reached (out of budget): Not sent: this run has spent $0.44 of its $1 cap."}}';
  const bareWrapped = '{"error":{"type":"agentrun_proxy","code":"spend_cap_reached","message":"spend_cap_reached: Not sent: the next model request has no price here."}}';
  const roomBare = '{"type":"agentrun_proxy","code":"spend_cap_reached","message":"spend_cap_reached (out of budget): Not sent: this run has spent $0.44 of its $1 cap."}';
  const bareBare = '{"type":"agentrun_proxy","code":"spend_cap_reached","message":"spend_cap_reached: Not sent: the next model request has no price here."}';
  const root = fakeRoot({ store: [failed(1, roomWrapped), failed(2, bareWrapped)], first: { entries: [], before: 2, docs: {} } });
  const hub = await piAttachHub(root, ctx);
  t.after(() => hub.close());
  const one = client();
  hub.attach(one, door());
  await until(() => one.frames.length === 1, "the history");
  assert.deepEqual(one.frames[0].history.map((message) => message.errorMessage), [CAP_PAUSED, CAP_STOPPED]);
  await root.emit({ entries: [failed(3, roomBare), failed(4, bareBare)], docs: {} });
  assert.deepEqual(one.events().filter((event) => event.type === "message_end").map((event) => event.message.errorMessage), [CAP_PAUSED, CAP_STOPPED]);
});

test("a cap refusal an older run keeps as plain words reaches a client in the words of today, in the history and live; the code inside another error does not", async (t) => {
  const failed = (id, errorMessage, more) => ({ id, kind: "pi.assistant", model: [{ role: "assistant", content: [], stopReason: "error", errorMessage, ...more }] });
  const bare = "spend_cap_reached: the next model request was not sent. It could cost more than is left.";
  const room = "spend_cap_reached (out of budget): Not sent: the next model request needs more than is left.";
  const quoted = "400 The upstream said: spend_cap_reached: the next model request was not sent.";
  const answer = { agentrunRequestOutcome: { kind: "answer" } };
  const root = fakeRoot({ store: [failed(1, bare), failed(2, room), failed(3, quoted), failed(4, bare, answer)], first: { entries: [], before: 4, docs: {} } });
  const hub = await piAttachHub(root, ctx);
  t.after(() => hub.close());
  const one = client();
  hub.attach(one, door());
  await until(() => one.frames.length === 1, "the history");
  assert.deepEqual(one.frames[0].history.map((message) => message.errorMessage), [CAP_STOPPED, CAP_PAUSED, quoted, bare]);
  await root.emit({ entries: [failed(5, bare), failed(6, room), failed(7, quoted), failed(8, bare, answer)], docs: {} });
  assert.deepEqual(one.events().filter((event) => event.type === "message_end").map((event) => event.message.errorMessage), [CAP_STOPPED, CAP_PAUSED, quoted, bare]);
});

test("another proxy refusal code and a provider error mentioning a cap reach a client unchanged", async (t) => {
  const failed = (id, errorMessage) => ({ id, kind: "pi.assistant", model: [{ role: "assistant", content: [], stopReason: "error", errorMessage }] });
  const otherProxy = '400 {"error":{"type":"agentrun_proxy","code":"model_stalled","message":"The provider stopped answering."}}';
  const providerJson = '400 {"error":{"type":"invalid_request_error","code":"spend_cap_reached","message":"Your account spend cap was reached."}}';
  const providerText = "429 You have reached your monthly spend cap.";
  const root = fakeRoot({ store: [failed(1, otherProxy), failed(2, providerJson), failed(3, providerText)], first: { entries: [], before: 3, docs: {} } });
  const hub = await piAttachHub(root, ctx);
  t.after(() => hub.close());
  const one = client();
  hub.attach(one, door());
  await until(() => one.frames.length === 1, "the history");
  assert.deepEqual(one.frames[0].history.map((message) => message.errorMessage), [otherProxy, providerJson, providerText]);
  await root.emit({ entries: [failed(4, otherProxy), failed(5, providerJson), failed(6, providerText)], docs: {} });
  assert.deepEqual(one.events().filter((event) => event.type === "message_end").map((event) => event.message.errorMessage), [otherProxy, providerJson, providerText]);
});

test("a stored spend-cap refusal message is unchanged after being sent to a client", async (t) => {
  const cap = '400 {"error":{"type":"agentrun_proxy","code":"spend_cap_reached","message":"spend_cap_reached (out of budget): Not sent: this run has spent $0.44 of its $1 cap."}}';
  const stored = { role: "assistant", content: [], stopReason: "error", errorMessage: cap };
  const before = structuredClone(stored);
  const root = fakeRoot({ store: [{ id: 1, kind: "pi.assistant", model: [stored] }], first: { entries: [], before: 1, docs: {} } });
  const hub = await piAttachHub(root, ctx);
  t.after(() => hub.close());
  const one = client();
  hub.attach(one, door());
  await until(() => one.frames.length === 1, "the history");
  assert.deepEqual(root.store[0].model[0], before);
  assert.equal(root.store[0].model[0].errorMessage, cap);
});

test("a cap-shaped upstream error marked as an answer reaches a client unchanged, while one marked as a cap refusal uses capSaid", async (t) => {
  const failed = (id, errorMessage, agentrunRequestOutcome) => ({ id, kind: "pi.assistant", model: [{ role: "assistant", content: [], stopReason: "error", errorMessage, agentrunRequestOutcome }] });
  const upstream = '400 {"error":{"type":"agentrun_proxy","code":"spend_cap_reached","message":"spend_cap_reached (out of budget): Not sent: upstream fixture message"}}';
  const refused = '400 {"error":{"type":"agentrun_proxy","code":"spend_cap_reached","message":"spend_cap_reached (out of budget): Not sent: this run has spent $0.44 of its $1 cap."}}';
  const root = fakeRoot({ store: [failed(1, upstream, { kind: "answer" }), failed(2, refused, { kind: "refused", category: "cap" })], first: { entries: [], before: 2, docs: {} } });
  const hub = await piAttachHub(root, ctx);
  t.after(() => hub.close());
  const one = client();
  hub.attach(one, door());
  await until(() => one.frames.length === 1, "the history");
  assert.deepEqual(one.frames[0].history.map((message) => message.errorMessage), [upstream, CAP_PAUSED]);
  await root.emit({ entries: [failed(3, upstream, { kind: "answer" }), failed(4, refused, { kind: "refused", category: "cap" })], docs: {} });
  assert.deepEqual(one.events().filter((event) => event.type === "message_end").map((event) => event.message.errorMessage), [upstream, CAP_PAUSED]);
});

test("live answer pieces from pi.live stream in order before message_end; thinking and tool input never appear; stale generation with commit is not re-sent", async (t) => {
  const root = fakeRoot({ first: { entries: [], docs: {} } });
  const hub = await piAttachHub(root, ctx);
  t.after(() => hub.close());
  const one = client();
  const two = client();
  hub.attach(one, door());
  hub.attach(two, door());
  await until(() => one.frames.length === 1 && two.frames.length === 1, "both histories");

  const run = { taskId: "task-1", turns: 0 };
  // Thinking alone sends no piece.
  await root.emit({ entries: [], docs: { "pi.live": { run, generation: { attempt: 1, message: { role: "assistant", content: [{ type: "thinking", thinking: "secret thought" }] } } } } });
  assert.deepEqual(one.frames.filter((f) => f.live), [], "thinking produces no live piece");

  // Text block at index 1 grows across updates; toolCall at index 2 produces no piece.
  await root.emit({ entries: [], docs: { "pi.live": { run, generation: { attempt: 1, message: { role: "assistant", content: [{ type: "thinking", thinking: "secret thought" }, { type: "text", text: "First part. " }] } } } } });
  await root.emit({ entries: [], docs: { "pi.live": { run, generation: { attempt: 1, message: { role: "assistant", content: [{ type: "thinking", thinking: "secret thought" }, { type: "text", text: "First part. Second part." }, { type: "toolCall", id: "tc1", name: "bash", arguments: { command: "echo tool-secret" } }] } } } } });

  const pieces = one.frames.filter((f) => f.live).map((f) => f.live);
  assert.equal(pieces.length, 2, `two text deltas: ${JSON.stringify(pieces)}`);
  assert.equal(pieces[0].id, pieces[1].id);
  assert.deepEqual(pieces.map((p) => [p.at, p.text]), [[1, "First part. "], [1, "Second part."]]);
  assert.deepEqual(two.frames.filter((f) => f.live), one.frames.filter((f) => f.live), "both clients receive the same pieces");
  assert.equal(JSON.stringify(pieces).includes("secret thought"), false);
  assert.equal(JSON.stringify(pieces).includes("tool-secret"), false);
  assert.equal(JSON.stringify(pieces).includes("bash"), false);

  // Assistant entry commits (even if pi.live still holds the same generation on that view): message_end follows and no extra live piece or clear is sent.
  const finalMsg = { id: 1, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "thinking", thinking: "secret thought" }, { type: "text", text: "First part. Second part." }, { type: "toolCall", id: "tc1", name: "bash", arguments: { command: "echo tool-secret" } }], stopReason: "toolUse" }] };
  root.store.push(finalMsg);
  await root.emit({ entries: [finalMsg], docs: { "pi.live": { run, generation: { attempt: 1, message: finalMsg.model[0] } } } });
  const liveAfter = one.frames.filter((f) => f.live);
  assert.equal(liveAfter.length, 2, "no duplicate live piece or clear on commit");
  const liveIdx = one.frames.findIndex((f) => f.live);
  const endIdx = one.frames.findIndex((f) => f.message?.type === "message_end");
  assert.ok(liveIdx >= 0 && liveIdx < endIdx, "live pieces precede message_end");
});

test("live answer clears on retry/new attempt, shrink, divergence, and settle without final message; a late joiner is sent the text so far", async (t) => {
  const root = fakeRoot({ first: { entries: [], docs: {} } });
  const hub = await piAttachHub(root, ctx);
  t.after(() => hub.close());
  const first = client();
  hub.attach(first, door());
  await until(() => first.frames.length === 1, "first history");

  const run = { taskId: "task-1", turns: 0 };
  await root.emit({ entries: [], docs: { "pi.live": { run, generation: { attempt: 1, message: { role: "assistant", content: [{ type: "text", text: "Attempt one" }] } } } } });
  const firstId = first.frames.find((f) => f.live)?.live.id;
  assert.ok(firstId, "first client got attempt 1 piece");

  // Client joining mid-answer is sent the text so far, then what follows.
  const late = client();
  hub.attach(late, door());
  await until(() => late.frames.length === 2, "late history and the text so far");
  await root.emit({ entries: [], docs: { "pi.live": { run, generation: { attempt: 1, message: { role: "assistant", content: [{ type: "text", text: "Attempt one more" }] } } } } });
  assert.deepEqual(late.frames.filter((f) => f.live).map((f) => f.live.text), ["Attempt one", " more"], "late joiner catches up");

  // Retry (attempt 2): clears attempt 1 for first client and starts a new id for both present clients.
  await root.emit({ entries: [], docs: { "pi.live": { run, generation: { attempt: 2, message: { role: "assistant", content: [{ type: "text", text: "Attempt two" }] } } } } });
  const firstLive = first.frames.filter((f) => f.live).map((f) => f.live);
  assert.deepEqual(firstLive[2], { id: firstId, clear: true }, "attempt 1 cleared");
  const secondId = firstLive[3]?.id;
  assert.ok(secondId && secondId !== firstId, "attempt 2 uses fresh id");
  assert.equal(firstLive[3].text, "Attempt two");
  assert.deepEqual(late.frames.filter((f) => f.live).map((f) => f.live).slice(2), [{ id: firstId, clear: true }, { id: secondId, at: 0, text: "Attempt two" }], "late joiner is cleared and gets the new attempt");

  // Shrink resets to a fresh id.
  await root.emit({ entries: [], docs: { "pi.live": { run, generation: { attempt: 2, message: { role: "assistant", content: [{ type: "text", text: "Att" }] } } } } });
  const afterShrink = first.frames.filter((f) => f.live).map((f) => f.live);
  assert.deepEqual(afterShrink[4], { id: secondId, clear: true }, "shrink clears previous id");
  const thirdId = afterShrink[5]?.id;
  assert.ok(thirdId && thirdId !== secondId);
  assert.equal(afterShrink[5].text, "Att");

  // Divergence resets to a fresh id.
  await root.emit({ entries: [], docs: { "pi.live": { run, generation: { attempt: 2, message: { role: "assistant", content: [{ type: "text", text: "Different words" }] } } } } });
  const afterDiverge = first.frames.filter((f) => f.live).map((f) => f.live);
  assert.deepEqual(afterDiverge[6], { id: thirdId, clear: true }, "divergence clears previous id");
  const fourthId = afterDiverge[7]?.id;
  assert.ok(fourthId && fourthId !== thirdId);
  assert.equal(afterDiverge[7].text, "Different words");

  // Settle/abort without final pi.assistant message: clears before agent_settled, and no piece after.
  await root.emit({ entries: [], docs: { "pi.live": { runFailure: { reason: "aborted" } } } });
  const clearIdx = first.frames.findIndex((f) => f.live?.id === fourthId && f.live?.clear === true);
  const settledIdx = first.frames.findIndex((f) => f.message?.type === "agent_settled");
  assert.ok(clearIdx >= 0 && clearIdx < settledIdx, "clear arrives before agent_settled");
  assert.equal(first.frames.slice(settledIdx + 1).some((f) => f.live), false, "no piece after agent_settled");
});

test("an attempt already under way when the hub starts is never streamed; a client that joins in an attempt's thinking or its text is sent what every other is", async (t) => {
  // Part 1: generation key already active (thinking-only) in the hub's initial snapshot is never streamed.
  const initRun = { taskId: "task-0", turns: 0 };
  const initRoot = fakeRoot({
    first: {
      entries: [],
      docs: {
        "pi.live": {
          run: initRun,
          generation: { attempt: 1, message: { role: "assistant", content: [{ type: "thinking", thinking: "already thinking" }] } },
        },
      },
    },
  });
  const initHub = await piAttachHub(initRoot, ctx);
  t.after(() => initHub.close());
  const initialClient = client();
  initHub.attach(initialClient, door());
  await until(() => initialClient.frames.length === 1, "initial hub history");
  await initRoot.emit({
    entries: [],
    docs: {
      "pi.live": {
        run: initRun,
        generation: { attempt: 1, message: { role: "assistant", content: [{ type: "thinking", thinking: "already thinking" }, { type: "text", text: "from initial generation" }] } },
      },
    },
  });
  assert.deepEqual(initialClient.frames.filter((f) => f.live), [], "attempt already active in initial snapshot never streams");
  // Next attempt on that same hub streams normally.
  await initRoot.emit({
    entries: [],
    docs: {
      "pi.live": {
        run: initRun,
        generation: { attempt: 2, message: { role: "assistant", content: [{ type: "text", text: "next attempt streams" }] } },
      },
    },
  });
  assert.deepEqual(initialClient.frames.filter((f) => f.live).map((f) => f.live.text), ["next attempt streams"]);

  // Part 2 & 3: a client attaching during a thinking-only update, or mid-text, is sent the attempt's text.
  const root = fakeRoot({ first: { entries: [], docs: {} } });
  const hub = await piAttachHub(root, ctx);
  t.after(() => hub.close());
  const early = client();
  hub.attach(early, door());
  await until(() => early.frames.length === 1, "early history");

  const run = { taskId: "task-1", turns: 0 };
  // Generation starts thinking-only.
  await root.emit({ entries: [], docs: { "pi.live": { run, generation: { attempt: 1, message: { role: "assistant", content: [{ type: "thinking", thinking: "plan..." }] } } } } });
  assert.deepEqual(early.frames.filter((f) => f.live), [], "no live frame for thinking");

  // Late terminal attaches during the thinking-only phase.
  const lateDuringThinking = client();
  hub.attach(lateDuringThinking, door());
  await until(() => lateDuringThinking.frames.length === 1, "lateDuringThinking history");

  // Text arrives under the same generation key: only early receives it.
  await root.emit({ entries: [], docs: { "pi.live": { run, generation: { attempt: 1, message: { role: "assistant", content: [{ type: "thinking", thinking: "plan..." }, { type: "text", text: "First answer" }] } } } } });
  assert.deepEqual(early.frames.filter((f) => f.live).map((f) => f.live.text), ["First answer"]);
  assert.deepEqual(lateDuringThinking.frames.filter((f) => f.live), early.frames.filter((f) => f.live), "joined in the thinking: every piece");

  // Another late terminal attaches mid-text, then text shrinks and diverges under the SAME generation key.
  const lateMidText = client();
  hub.attach(lateMidText, door());
  await until(() => lateMidText.frames.length === 2, "lateMidText history and the text so far");

  await root.emit({ entries: [], docs: { "pi.live": { run, generation: { attempt: 1, message: { role: "assistant", content: [{ type: "thinking", thinking: "plan..." }, { type: "text", text: "Fir" }] } } } } });
  await root.emit({ entries: [], docs: { "pi.live": { run, generation: { attempt: 1, message: { role: "assistant", content: [{ type: "thinking", thinking: "plan..." }, { type: "text", text: "Diverged" }] } } } } });
  // Also empty text block then text again under the SAME generation key.
  await root.emit({ entries: [], docs: { "pi.live": { run, generation: { attempt: 1, message: { role: "assistant", content: [{ type: "thinking", thinking: "plan..." }] } } } } });
  await root.emit({ entries: [], docs: { "pi.live": { run, generation: { attempt: 1, message: { role: "assistant", content: [{ type: "thinking", thinking: "plan..." }, { type: "text", text: "After empty" }] } } } } });

  assert.deepEqual(lateDuringThinking.frames.filter((f) => f.live), early.frames.filter((f) => f.live), "through shrink, divergence and empty under the same key");
  assert.deepEqual(lateMidText.frames.filter((f) => f.live), early.frames.filter((f) => f.live), "joined mid-text: the same pieces");
  const earlyTexts = early.frames.filter((f) => f.live && !f.live.clear).map((f) => f.live.text);
  assert.deepEqual(earlyTexts, ["First answer", "Fir", "Diverged", "After empty"]);
});

test("record-mode hub (Grok/Muse) never sends live pieces", async (t) => {
  const root = fakeRoot({ first: { entries: [], docs: {} } });
  const hub = await piAttachHub(root, ctx, undefined, { model: "grok-4.7" });
  t.after(() => hub.close());
  const one = client();
  hub.attach(one, door());
  await until(() => one.frames.length === 1, "history");
  await root.emit({ entries: [], docs: { "pi.live": { run: { taskId: "t1", turns: 0 }, generation: { attempt: 1, message: { role: "assistant", content: [{ type: "text", text: "should not stream" }] } } } } });
  assert.deepEqual(one.frames.filter((f) => f.live), [], "record mode sends no live pieces");
});

/** A view of an answer being written: `texts`, its text blocks so far, each after a thinking block. */
const writing = (texts, attempt = 1) => ({ entries: [], docs: { "pi.live": { run: { taskId: "task-1", turns: 0 }, generation: { attempt, message: { role: "assistant", content: texts.flatMap((text) => [{ type: "thinking", thinking: "plan" }, { type: "text", text }]) } } } } });
const piecesOf = (one) => one.frames.filter((frame) => frame.live).map((frame) => frame.live);
/** What a client's screen holds of the answer: each block's pieces joined, the blocks cleared gone. */
const drawn = (pieces) => {
  const answers = new Map();
  for (const piece of pieces) {
    if (piece.clear) answers.delete(piece.id);
    else {
      const blocks = answers.get(piece.id) ?? new Map();
      answers.set(piece.id, blocks.set(piece.at, (blocks.get(piece.at) ?? "") + piece.text));
    }
  }
  return [...answers.values()].flatMap((blocks) => [...blocks]);
};

/** A hub on a fake root, one client there before any answer. */
async function midway(t) {
  const root = fakeRoot();
  const hub = await piAttachHub(root, ctx);
  t.after(() => hub.close());
  const early = client();
  hub.attach(early, door());
  await until(() => early.frames.length === 1, "the early history");
  /** A client joining now, its history read at once unless the test holds it. */
  const join = () => {
    const one = client();
    hub.attach(one, door());
    return one;
  };
  return { root, hub, early, join };
}

test("a client that joins after half an answer has the first half right after its history, then the rest, and the joined pieces are the whole text", async (t) => {
  const { root, early, join } = await midway(t);
  await root.emit(writing(["The first "]));
  await root.emit(writing(["The first half. "]));
  const late = join();
  await until(() => late.frames.length === 2, "the history and the text so far");
  assert.ok(late.frames[0].history, "its history first");
  const { id } = piecesOf(early)[0];
  assert.deepEqual(late.frames[1], { live: { id, at: 1, text: "The first half. " } });
  await root.emit(writing(["The first half. The second half."]));
  assert.deepEqual(piecesOf(late).map((piece) => piece.text), ["The first half. ", "The second half."]);
  assert.deepEqual(drawn(piecesOf(late)), [[1, "The first half. The second half."]]);
  assert.deepEqual(piecesOf(early), ["The first ", "half. ", "The second half."].map((text) => ({ id, at: 1, text })), "the early client sees no change");
});

test("a client that joins while messages wait is sent the answer so far right after its history, before the queue", async (t) => {
  const { root, join } = await midway(t);
  const view = writing(["So far "]);
  view.docs["pi.inbox"] = { items: [{ mode: "steer", content: "go left" }] };
  await root.emit(view);
  const late = join();
  await until(() => late.frames.length === 3, "every frame");
  assert.deepEqual(late.frames.map((frame) => (frame.history ? "history" : frame.live ? "live" : frame.message.type)), ["history", "live", "queue_update"]);
});

test("an answer that grows while a joining client's history is read: nothing twice, nothing missing", async (t) => {
  const { root, join } = await midway(t);
  await root.emit(writing(["One. "]));
  const release = root.hold();
  const late = join();
  await root.emit(writing(["One. Two. "]));
  await root.emit(writing(["One. Two. Three."]));
  assert.deepEqual(late.frames, [], "nothing before its history");
  release();
  await until(() => piecesOf(late).length === 3, "the pieces");
  assert.ok(late.frames[0].history);
  assert.deepEqual(piecesOf(late).map((piece) => piece.text), ["One. ", "Two. ", "Three."]);
});

test("an answer that ends while a joining client's history is read reaches it once, whole, with no piece", async (t) => {
  const { root, early, join } = await midway(t);
  await root.emit(writing(["One. "]));
  const release = root.hold();
  const late = join();
  await root.emit(writing(["One. Two."]));
  const answer = said(1, "One. Two.");
  root.store.push(answer);
  await root.emit({ entries: [answer], docs: { "pi.live": { run: { taskId: "task-1", turns: 0 } } } });
  release();
  await until(() => late.saw("message_end"), "the answer");
  assert.deepEqual(piecesOf(late), []);
  assert.deepEqual(transcript(late), ["assistant: One. Two."]);
  assert.deepEqual(piecesOf(early).map((piece) => piece.text), ["One. ", "Two."]);
});

test("an answer retried and then ended while a joining client's history is read reaches it once, whole, with no piece of either attempt", async (t) => {
  const { root, join } = await midway(t);
  await root.emit(writing(["First try "]));
  const release = root.hold();
  const late = join();
  await root.emit(writing(["Second try."], 2));
  const answer = said(1, "Second try.");
  root.store.push(answer);
  await root.emit({ entries: [answer], docs: { "pi.live": { run: { taskId: "task-1", turns: 0 } } } });
  release();
  await until(() => late.saw("message_end"), "the answer");
  assert.deepEqual(piecesOf(late), []);
  assert.deepEqual(transcript(late), ["assistant: Second try."]);
});

test("a client that joins in an answer's second text block is sent both, each at its own place", async (t) => {
  const { root, join } = await midway(t);
  await root.emit(writing(["Block one. "]));
  await root.emit(writing(["Block one. ", "Block "]));
  const late = join();
  await until(() => piecesOf(late).length === 2, "both blocks");
  await root.emit(writing(["Block one. ", "Block two."]));
  assert.deepEqual(drawn(piecesOf(late)), [[1, "Block one. "], [3, "Block two."]]);
});

test("a retry after a join: a clear, then the new pieces", async (t) => {
  const { root, join } = await midway(t);
  await root.emit(writing(["First try "]));
  const late = join();
  await until(() => piecesOf(late).length === 1, "the text so far");
  await root.emit(writing(["Second try "], 2));
  const [before, cleared, after] = piecesOf(late);
  assert.deepEqual(cleared, { id: before.id, clear: true });
  assert.notEqual(after.id, before.id);
  assert.deepEqual(drawn(piecesOf(late)), [[1, "Second try "]]);
});

test("a held value written before a join is in no piece the joining client's screen sends, also when the join falls in the middle of it", async (t) => {
  const secret = "hold-me-0123456789-abcdefghij";
  const redact = (text) => text.replaceAll(secret, "[redacted]");
  const filler = "and then some more ordinary words follow it here. ".repeat(20);
  for (const cut of [secret.length, 14]) {
    const { root, hub } = await midway(t);
    const before = `${filler}The key is ${secret.slice(0, cut)}`;
    await root.emit(writing([before]));
    const sent = [];
    screenClient({ rules: PI_SCREEN, session: hub, door: door(), redact, held: () => [secret], sendMax: 1 << 24, over: () => {}, askedMax: 1, withheld: "withheld", used: () => {}, send: (text) => (sent.push(JSON.parse(text)), true) });
    await until(() => sent.some((frame) => frame.live), "the text so far, screened");
    await root.emit(writing([`${filler}The key is ${secret} ${filler}`]));
    const text = sent.filter((frame) => frame.live).map((frame) => frame.live.text).join("");
    assert.ok(text.startsWith(filler), "from the block's beginning");
    assert.ok(text.includes("The key is [redacted] "), `covered: ${text}`);
    assert.equal(text.includes("hold-me"), false, "no part of the value");
  }
});

test("a joining client whose kept frames outgrow their bound is told so, and sent no more of the answer it joined", async (t) => {
  const { root, join } = await midway(t);
  await root.emit(writing(["Start. "]));
  const release = root.hold();
  const late = join();
  const long = "Start. " + "x".repeat(KEPT_MAX);
  await root.emit(writing([long]));
  release();
  await until(() => late.frames.length === 1, "what it is told");
  await root.emit(writing([`${long} End.`]));
  assert.deepEqual(late.frames, [{ history: [], open: true, error: UNREAD }], "no piece without the text before it");
  await root.emit(writing(["Another answer. "], 2));
  assert.deepEqual(drawn(piecesOf(late)), [[1, "Another answer. "]], "the next answer streams");
});

const row = { command: "pwd", output: "shell-proof\n", durationMs: 20, exitCode: 0 };
const shellText = "<user_shell_command>\n<command>\npwd\n</command>\n<result>\nExit code: 0\nDuration: 0.0200 seconds\nOutput:\nshell-proof\n\n</result>\n</user_shell_command>";
const shellsOf = (one) => one.events().map((event) => event.message).filter((message) => message?.role === "bashExecution");

test("an idle Pi write starts no turn, reaches each terminal once and precedes the next input once", async (t) => {
  const requests = [], first = client(), second = client();
  let session;
  const run = await piRun(t, { requests, script: [{ say: "ready" }, { say: "done" }], onOpen(opened) {
    session = opened;
    session.attach(first, door());
    session.attach(second, door());
  } });
  await until(() => first.saw("agent_settled"), "idle");
  await session.record(shellText, row, "command-1");
  await session.record(shellText, row, "command-1");
  await until(() => shellsOf(second).length, "second saw the write");
  assert.deepEqual(shellsOf(first), shellsOf(second));
  assert.equal(shellsOf(first).length, 1);
  assert.equal(shellsOf(first)[0].id, "command-1");
  assert.equal(requests.length, 1);
  assert.equal(first.types().filter((type) => type === "agent_start").length, 1);
  const late = client();
  session.attach(late, door());
  await until(() => late.frames.length, "joined");
  assert.deepEqual(late.frames[0].history.at(-1), shellsOf(first)[0]);
  await sendCommand(run.server, "run-1", { kind: "steer", body: { text: "next question" } });
  await until(() => requests.length === 2, "next request");
  const text = JSON.stringify(requests[1].messages);
  assert.equal(text.split("shell-proof").length, 2);
  assert.ok(text.indexOf("shell-proof") < text.indexOf("next question"));
  assert.ok(text.includes(JSON.stringify(shellText).slice(1, -1)));
  await run.ended();
});

for (const abort of [false, true]) test("a shell write waits behind a tool result" + (abort ? " and survives Esc" : ""), async (t) => {
  const bash = heldBash(), requests = [], one = client();
  let session;
  const run = await piRun(t, { requests, script: [{ call: "bash", args: { command: "ls" } }, { say: "done" }], tools: [bash.tool], onOpen(opened) {
    session = opened;
    session.attach(one, door());
  } });
  await bash.started;
  try {
    await session.record(shellText, row, "command-2");
    assert.deepEqual(shellsOf(one), []);
    if (abort) await session.interrupt();
  } finally { bash.release(); }
  if (abort) {
    await until(() => one.saw("agent_settled"), "stopped");
    await sendCommand(run.server, "run-1", { kind: "steer", body: { text: "after stop" } });
  }
  await until(() => requests.length >= 2, "next request");
  const text = JSON.stringify(requests[1].messages);
  assert.equal(text.split("shell-proof").length, 2);
  assert.ok(text.indexOf("tool_use") >= 0 && text.indexOf("tool_use") < text.indexOf("tool_result") && text.indexOf("tool_result") < text.indexOf("shell-proof"), text);
  if (abort) assert.ok(text.indexOf("shell-proof") < text.indexOf("after stop"));
  await run.ended();
});

test("a Pi shell record leaves a well formed request after manual compaction", async (t) => {
  const requests = [], one = client();
  let session, harness, summariseAll;
  const run = await piRun(t, { requests, script: [{ say: "ready" }, { say: "summary" }, { say: "done" }], onOpen(opened, run) {
    session = opened;
    harness = run.harness;
    summariseAll = run.summariseAll;
    session.attach(one, door());
  } });
  await until(() => one.saw("agent_settled"), "idle");
  await session.record(shellText, row, "before-compaction");
  const root = await harness.root(ctx);
  // Use the runner's full summary mode to trigger a real cut on a short transcript.
  summariseAll(true);
  const task = await root.compact(undefined, ctx);
  const { outcome } = (await harness.waitForTask(task, ctx)).state;
  assert.equal(outcome.status, "completed");
  assert.ok(outcome.result.submissionId, JSON.stringify(outcome.result));
  const placed = await (await harness.submission(outcome.result.submissionId, ctx)).wait(ctx);
  assert.equal(placed.status, "done");
  const before = requests.length;
  await sendCommand(run.server, "run-1", { kind: "steer", body: { text: "after compacting" } });
  await until(() => requests.length > before, "request after compaction");
  const messages = requests[before].messages;
  assert.ok(messages.every((m) => ["user", "assistant"].includes(m.role) && m.content.length));
  assert.equal(messages.at(-1).role, "user");
  assert.match(JSON.stringify(messages.at(-1)), /after compacting/);
  assert.match(JSON.stringify(messages), /summary|shell-proof/);
  await run.ended();
});
