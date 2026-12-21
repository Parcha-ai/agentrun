// No MCP tool call stays silent for 60 s: a stock Claude Code cuts one there (unless its MCP_TOOL_TIMEOUT raises that), and
// /v2/mcp answers each call whole, with no progress. So every tools/call and tasks/* answers within the endpoint's
// answer time (55 s), a tool past it in words that name it and say how to read what it did; computers_start answers
// `starting` with an idempotency_key (one it made when none was given) once its start outlives 50 s, and a retry with
// that key moves the same start on and never starts a second computer; computers_list lists a start still on its way;
// computers_call never asks the computer to wait more than 50 s. No write tool past the answer time is told to call it
// again unless a key makes that safe: runs_start, agents_create and runs_respond send an idempotency_key (one made when
// none was given) as their route's Idempotency-Key, and their words past it carry that key; every other write tool's
// say what to read.
//
// The served cases run on --faux's desktops, claimed through the runner's seam (computers-held-fixture.mjs) with the claim
// held until the test lets it go, and the endpoint's times shortened (serve's mcpTiming), so nothing is rented.
import assert from "node:assert/strict";
import { test } from "node:test";
import { claimSeam, memoryWalks, tableNow } from "./computers-held-fixture.mjs";
import { agent, scratch, serve } from "./support.mjs";

const { computerTools, EXEC_MS } = await import("../dist/mcp-computers.js");
const { WAIT_MS } = await import("../dist/computer-exec.js");
const { TOOLS } = await import("../dist/mcp.js");
const { lateResult } = await import("../dist/mcp-tool.js");
const { heldComputersRoute, WALK_MS } = await import("../dist/computers-held.js");

const MINTED = /^mcp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A 2026-07-28 caller of the endpoint that declares no extension, as Claude Code is. */
function caller(server) {
  let id = 0;
  return async (name, args) => {
    const res = await fetch(`${server.baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${server.token}`, "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": name },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } } }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, `${name}: ${text}`);
    const body = JSON.parse(text);
    assert.equal(body.error, undefined, `${name}: ${text}`);
    return body.result;
  };
}

/** A server whose claims wait until `open()`: a computer started on it stays on its way until then. */
async function slowServer(t, mcpTiming) {
  const seam = claimSeam(await scratch(t));
  let open;
  const gate = new Promise((resolve) => (open = resolve));
  const claim = seam.computerForClaim;
  seam.computerForClaim = async (launch, store) => {
    await gate;
    return claim(launch, store);
  };
  const server = await serve(t, { mcpRouteTable: tableNow(), computerForClaim: seam.computerForClaim, mcpTiming });
  return { server, seam, open };
}

const opened = (seam) => Object.values(seam.opened).reduce((sum, n) => sum + n, 0);

/** computers_start with `args` again until its computer is up; a retry past the answer time (still_working) is retried. */
async function untilUp(tool, args) {
  for (const end = Date.now() + 60_000; Date.now() < end; await sleep(100)) {
    const again = await tool("computers_start", args);
    if (again.isError && again.structuredContent.error?.code === "still_working") continue;
    assert.equal(again.isError, undefined, JSON.stringify(again.structuredContent));
    if (again.structuredContent.state !== "starting") return again.structuredContent;
  }
  assert.fail(`computers_start ${JSON.stringify(args)} never came up`);
}

test("computers_start not up within its answer time answers starting with the idempotency_key it made; computers_list lists the start; a retry with that key moves the same start on and starts no second computer", { timeout: 120_000 }, async (t) => {
  const { server, seam, open } = await slowServer(t, { startMs: 1_500, stepMs: 200, pollMs: 50 });
  const tool = caller(server);
  const at = Date.now();
  const first = await tool("computers_start", { kind: "desktop" });
  assert.ok(Date.now() - at < 10_000, `answered after ${Date.now() - at} ms`);
  const starting = first.structuredContent;
  assert.equal(first.isError, undefined, JSON.stringify(starting));
  assert.equal(starting.state, "starting", JSON.stringify(starting));
  assert.equal(typeof starting.id, "string");
  assert.ok(Number.isFinite(Date.parse(starting.expires_at)));
  assert.match(starting.idempotency_key, MINTED, "a key it made, answered");
  for (const words of ["computers_start", starting.idempotency_key, "computers_list"]) assert.ok(starting.next.includes(words), `its next says ${words}: ${starting.next}`);

  const listed = (await tool("computers_list", {})).structuredContent;
  assert.ok(listed.computers.some((one) => one.id === starting.id && one.state === "starting" && one.expires_at === starting.expires_at), `listed starting: ${JSON.stringify(listed)}`);

  open();
  const up = await untilUp(tool, { kind: "desktop", idempotency_key: starting.idempotency_key });
  assert.equal(up.id, starting.id, "the same computer");
  assert.equal(up.expires_at, starting.expires_at);
  const again = await untilUp(tool, { kind: "desktop", idempotency_key: starting.idempotency_key });
  assert.equal(again.id, starting.id);
  assert.equal(opened(seam), 1, "one computer, however many retries");
  // Its step wait is 200 ms here, so a slow box can answer "requested" first; its next says to call again.
  let released = await tool("computers_release", { id: starting.id });
  for (const end = Date.now() + 30_000; released.structuredContent.released === "requested" && Date.now() < end; await sleep(100)) {
    assert.ok(released.structuredContent.next.includes("computers_release"), JSON.stringify(released.structuredContent));
    released = await tool("computers_release", { id: starting.id });
  }
  assert.equal(released.structuredContent.released, true, JSON.stringify(released.structuredContent));
});

test("a tool past the endpoint's answer time is a tool error naming it, saying its work may still be going and how to read it: computers_list, or computers_start with the same idempotency_key; a retry with that key starts no second computer", { timeout: 120_000 }, async (t) => {
  const { server, seam, open } = await slowServer(t, { answerMs: 800, startMs: 60_000, stepMs: 200, pollMs: 50 });
  const tool = caller(server);
  const at = Date.now();
  const late = await tool("computers_start", { kind: "desktop", idempotency_key: "job-7" });
  assert.ok(Date.now() - at < 5_000, `answered after ${Date.now() - at} ms`);
  assert.equal(late.isError, true, JSON.stringify(late));
  const error = late.structuredContent.error;
  assert.equal(error.code, "still_working", JSON.stringify(error));
  for (const words of ["computers_start", "may still be going", "computers_list", 'idempotency_key "job-7"']) assert.ok(error.message.includes(words), `it says ${words}: ${error.message}`);

  const minted = (await tool("computers_start", { kind: "desktop" })).structuredContent.error;
  const key = /idempotency_key "(mcp-[^"]+)"/.exec(minted.message)?.[1];
  assert.match(key ?? "", MINTED, `the key it made, named: ${minted.message}`);

  open();
  const up = await untilUp(tool, { kind: "desktop", idempotency_key: "job-7" });
  const other = await untilUp(tool, { kind: "desktop", idempotency_key: key });
  assert.notEqual(up.id, other.id);
  assert.equal((await untilUp(tool, { kind: "desktop", idempotency_key: "job-7" })).id, up.id);
  assert.equal(opened(seam), 2, "one computer a key");
  for (const id of [up.id, other.id]) await tool("computers_release", { id });
});

/** A tool (computers_call by default) over scripted routes: each request kept, each answered `answer(request)`. */
function scripted(answer, name = "computers_call") {
  const sent = [];
  const context = {
    call: async (request) => {
      sent.push(request);
      return { status: 200, headers: {}, bytes: Buffer.from(JSON.stringify(answer(request))), tooBig: false };
    },
    tool: async () => ({}), client: {}, origin: "http://serve.test", version: "0", requestId: "req_test",
  };
  const tool = [...TOOLS, ...computerTools()].find((one) => one.name === name);
  // An argument refused is answered by the endpoint (mcp.ts) as a 422 by field: the same here.
  const run = (args) => tool.run(args, context).catch((error) => {
    if (typeof error?.field !== "string") throw error;
    return { isError: true, structuredContent: { error: { code: "input_invalid", fields: [{ field: error.field, reason: error.reason, message: error.message }] } } };
  });
  return { sent, run };
}

test("computers_call asks the computer to wait 50 s at most: exec.run's default is 50 s and a longer timeoutMs is refused, pointing to computers_exec; a command stopped there says it was killed; process.wait is capped, saying so; input.actions longer than 50 s is refused", async () => {
  assert.equal(WAIT_MS, 50_000);
  assert.equal(EXEC_MS, WAIT_MS, "exec.run's default is the cap");

  const stopped = scripted(() => ({ ok: true, value: { exitCode: null, signal: "TERM", stdout: "", stderr: "", timedOut: true, truncated: false } }));
  const ran = await stopped.run({ id: "run-1", method: "exec.run", params: { argv: ["sleep", "90"] } });
  assert.equal(stopped.sent[0].body.params.timeoutMs, 50_000);
  for (const words of ["stopped at 50 s", "SIGTERM", "SIGKILL", "computers_exec"]) assert.ok(ran.structuredContent.note?.includes(words), `its note says ${words}: ${JSON.stringify(ran.structuredContent)}`);

  const long = scripted(() => assert.fail("nothing is sent"));
  const refused = await long.run({ id: "run-1", method: "exec.run", params: { argv: ["make"], timeoutMs: 60_000 } });
  assert.equal(refused.isError, true);
  assert.deepEqual(refused.structuredContent.error.fields.map((one) => one.field), ["params.timeoutMs"], JSON.stringify(refused.structuredContent));
  assert.ok(refused.structuredContent.error.fields[0].message.includes("computers_exec"), JSON.stringify(refused.structuredContent));
  assert.equal(long.sent.length, 0);

  const waited = scripted(() => ({ ok: true, value: { running: true, exitCode: null, signal: null } }));
  const wait = await waited.run({ id: "run-1", method: "process.wait", params: { id: "p1", timeoutMs: 600_000 } });
  assert.equal(waited.sent[0].body.params.timeoutMs, 50_000);
  assert.ok(wait.structuredContent.note?.includes("50000"), JSON.stringify(wait.structuredContent));
  const short = await waited.run({ id: "run-1", method: "process.wait", params: { id: "p1", timeoutMs: 20_000 } });
  assert.equal(waited.sent[1].body.params.timeoutMs, 20_000);
  assert.equal(short.structuredContent.note, undefined, "a wait under the cap is sent as asked");

  const input = scripted(() => assert.fail("nothing is sent"));
  const batch = await input.run({ id: "run-1", method: "input.actions", params: { actions: [{ type: "wait", ms: 40_000 }, { type: "click", x: 1, y: 1 }, { type: "wait", ms: 20_000 }] } });
  assert.equal(batch.isError, true);
  assert.deepEqual(batch.structuredContent.error.fields.map((one) => one.field), ["params.actions"], JSON.stringify(batch.structuredContent));
  assert.equal(input.sent.length, 0);
});

test("ui.act's steps, its settle and its expect run one after the other: counted together (the expect's 5 s default and the 3 s settle included) against 50 s, one that does not fit is refused in words with nothing sent, never cut short", async () => {
  const refusedAs = async (params, field) => {
    const act = scripted(() => assert.fail("nothing is sent"));
    const answer = await act.run({ id: "run-1", method: "ui.act", params });
    assert.equal(answer.isError, true, JSON.stringify(answer));
    const [one] = answer.structuredContent.error.fields;
    assert.equal(one.field, field, JSON.stringify(answer.structuredContent));
    for (const words of ["one after the other", "50000", "Nothing was sent"]) assert.ok(one.message.includes(words), `it says ${words}: ${one.message}`);
    assert.equal(act.sent.length, 0);
    return one.message;
  };
  const drag = { drag: [[0, 0], [10, 10]], ms: 20_000 };
  // The settle with no window expect: up to 3 s for an app that came in front, 3 s for the act's own window.
  // A 20 s drag and its 400 ms wait for a sign, then an expect of 50 s: 76.4 s with the settle.
  const words = await refusedAs({ state: "s1", steps: [drag], expect: { text: "Done", timeoutMs: 50_000 } }, "params.expect.timeoutMs");
  assert.ok(words.includes("expect.timeoutMs 23600 or less") && words.includes("timeoutMs 44000 or less) to wait for the rest"), words);
  // An expect of 50 s alone: 56 s with the settle; one of 60 s too.
  await refusedAs({ steps: [], expect: { text: "Done", timeoutMs: 50_000 } }, "params.expect.timeoutMs");
  await refusedAs({ steps: [], expect: { text: "Done", timeoutMs: 60_000 } }, "params.expect.timeoutMs");
  // Drags of 42 s and an expect left out (5 s): the default counts.
  const defaulted = await refusedAs({ state: "s1", steps: [{ ...drag, ms: 42_000 }], expect: { text: "Done" } }, "params.expect.timeoutMs");
  assert.ok(defaulted.includes("its default") && defaulted.includes("expect.timeoutMs 1600 or less"), defaulted);
  // Drags that leave no room for the settle: the steps are split.
  await refusedAs({ state: "s1", steps: [{ ...drag, ms: 45_000 }] }, "params.steps");

  // What fits is sent as given, nothing capped, no note.
  for (const params of [{ state: "s1", steps: [drag], expect: { text: "Done", timeoutMs: 23_600 } }, { steps: [], expect: { text: "Done", timeoutMs: 44_000 } }, { state: "s1", steps: [{ ...drag, ms: 38_600 }], expect: { text: "Done" } }]) {
    const act = scripted(() => ({ ok: true, value: {} }));
    const answer = await act.run({ id: "run-1", method: "ui.act", params });
    assert.equal(answer.isError, undefined, JSON.stringify(answer));
    assert.deepEqual(act.sent[0].body.params, params);
    assert.equal(answer.structuredContent.note, undefined);
  }
});

test("input.actions counts the durations a driver takes when ms is left out (a long press's 800 ms, a swipe's 300, a pinch's 400 on a phone; a double tap's gap; the settle after a key): a batch over 50 s that way is refused in words with nothing sent; one within it is sent as given", async () => {
  const refused = async (actions) => {
    const input = scripted(() => assert.fail("nothing is sent"));
    const answer = await input.run({ id: "run-1", method: "input.actions", params: { actions } });
    assert.equal(answer.isError, true, `${JSON.stringify(actions).slice(0, 120)}: ${JSON.stringify(answer)}`);
    const [one] = answer.structuredContent.error.fields;
    assert.equal(one.field, "params.actions", JSON.stringify(answer.structuredContent));
    assert.equal(input.sent.length, 0);
    return one.message;
  };
  const sent = async (actions) => {
    const input = scripted(() => ({ ok: true, value: { done: actions.length } }));
    const answer = await input.run({ id: "run-1", method: "input.actions", params: { actions } });
    assert.equal(answer.isError, undefined, JSON.stringify(answer));
    assert.deepEqual(input.sent[0].body.params, { actions });
  };
  // Greptile's batch: 70 long presses with no ms, 56 s on a phone.
  const words = await refused(Array.from({ length: 70 }, () => ({ type: "long_press", at: [5, 5] })));
  for (const said of ["56000", "800", "left out", "50000"]) assert.ok(words.includes(said), `it says ${said}: ${words}`);
  // Each default counts: swipes and pinches with no ms, a double tap's gap, the settle after a key.
  await refused([{ type: "wait", ms: 49_000 }, ...Array.from({ length: 4 }, () => ({ type: "swipe", path: [[1, 1], [9, 9]] }))]);
  await refused([{ type: "wait", ms: 49_000 }, ...Array.from({ length: 3 }, () => ({ type: "pinch", at: [5, 5], scale: 2 }))]);
  await refused([{ type: "wait", ms: 49_950 }, { type: "tap", at: [5, 5], count: 2 }]);
  await refused([{ type: "key", keys: ["a"] }, { type: "key", keys: ["b"] }, { type: "wait", ms: 49_850 }]);
  // Within 50 s with the defaults: sent as given.
  await sent([{ type: "wait", ms: 49_000 }, ...Array.from({ length: 3 }, () => ({ type: "swipe", path: [[1, 1], [9, 9]] }))]);
  await sent([{ type: "key", keys: ["a"] }, { type: "wait", ms: 49_900 }]);
  await sent(Array.from({ length: 62 }, () => ({ type: "long_press", at: [5, 5] })));
});

test("ui.act counts a drag step's default ms (300 on a phone) when it names none: drags and an expect over 50 s that way are refused, nothing sent", async () => {
  const act = scripted(() => assert.fail("nothing is sent"));
  const drags = Array.from({ length: 10 }, () => ({ drag: [[0, 0], [10, 10]] }));
  // Ten drags of 300 ms, each with its 400 ms wait for a sign, the 6 s settle and a 38 s expect: 51 s.
  const answer = await act.run({ id: "run-1", method: "ui.act", params: { state: "s1", steps: drags, expect: { text: "Done", timeoutMs: 38_000 } } });
  assert.equal(answer.isError, true, JSON.stringify(answer));
  const [one] = answer.structuredContent.error.fields;
  assert.equal(one.field, "params.expect.timeoutMs");
  assert.ok(one.message.includes("steps 7000 ms") && one.message.includes("expect.timeoutMs 37000 or less"), one.message);
  assert.equal(act.sent.length, 0);
});

test("ui.act with foreground counts what its steps hold the phone for: a right click's 800 ms touch, 60 ms between a click's taps, a scroll's swipes (its larger of dx, dy and 300 ms, plus 30): over 50 s that way is refused, nothing sent; without foreground they are the app's own actions and are sent", async () => {
  const refusedAs = async (params, field) => {
    const act = scripted(() => assert.fail("nothing is sent"));
    const answer = await act.run({ id: "run-1", method: "ui.act", params });
    assert.equal(answer.isError, true, `${JSON.stringify(params).slice(0, 120)}: ${JSON.stringify(answer)}`);
    const [one] = answer.structuredContent.error.fields;
    assert.equal(one.field, field, JSON.stringify(answer.structuredContent));
    assert.equal(act.sent.length, 0);
    return one.message;
  };
  const sent = async (params) => {
    const act = scripted(() => ({ ok: true, value: {} }));
    const answer = await act.run({ id: "run-1", method: "ui.act", params });
    assert.equal(answer.isError, undefined, `${JSON.stringify(params).slice(0, 120)}: ${JSON.stringify(answer)}`);
    assert.deepEqual(act.sent[0].body.params, params);
  };
  // Each step then waits up to 400 ms for the screen to show it landed (Settle.SIGN_MS), foreground or not.
  const right = { click: [5, 5], button: "right" };
  // The settle with no window expect and no set: 6 s (an app that came in front, then the act's own window).
  // Greptile's act: 70 right clicks in the foreground, 84 s of touches and sign waits, then the settle.
  const words = await refusedAs({ state: "s1", foreground: true, steps: Array.from({ length: 70 }, () => right) }, "params.steps");
  for (const said of ["steps 84000 ms", "800", "400", "50000", "Nothing was sent"]) assert.ok(words.includes(said), `it says ${said}: ${words}`);
  // 36 of them fit: 43.2 s and the settle.
  await sent({ state: "s1", foreground: true, steps: Array.from({ length: 36 }, () => right) });
  // Without foreground a right click is the app's long-click action, never a held touch: 70 are sent (28 s of sign waits).
  await sent({ state: "s1", steps: Array.from({ length: 70 }, () => ({ click: "e3", button: "right" })) });
  // Greptile's next act: 40 presses whose screen stays the same (16 s of sign waits), the settle and a 47 s expect.
  const presses = Array.from({ length: 40 }, () => ({ press: "e1" }));
  await refusedAs({ state: "s1", steps: presses, expect: { text: "Done", timeoutMs: 47_000 } }, "params.expect.timeoutMs");
  await sent({ state: "s1", steps: presses, expect: { text: "Done", timeoutMs: 28_000 } });
  // A triple click's two 60 ms gaps and its sign wait: 60 of them (31.2 s), the settle and a 12.9 s expect pass 50 s.
  const triple = Array.from({ length: 60 }, () => ({ click: [5, 5], count: 3 }));
  await refusedAs({ state: "s1", foreground: true, steps: triple, expect: { text: "Done", timeoutMs: 12_900 } }, "params.expect.timeoutMs");
  await sent({ state: "s1", foreground: true, steps: triple, expect: { text: "Done", timeoutMs: 12_800 } });
  // A scroll of 2000 swipes for 2030 ms at least, then its sign wait: 19 of them and the settle pass 50 s, 18 fit.
  const scroll = { scroll: [5, 5], dy: 2000 };
  await refusedAs({ state: "s1", foreground: true, steps: Array.from({ length: 19 }, () => scroll) }, "params.steps");
  await sent({ state: "s1", foreground: true, steps: Array.from({ length: 18 }, () => scroll) });
  // A short scroll's swipe is 300 ms at least, plus 30 and the sign wait: 50 of them (36.5 s), the settle and a 7.6 s
  // expect pass 50 s.
  const short = Array.from({ length: 50 }, () => ({ scroll: [5, 5], dx: -40 }));
  await refusedAs({ state: "s1", foreground: true, steps: short, expect: { text: "Done", timeoutMs: 7_600 } }, "params.expect.timeoutMs");
  await sent({ state: "s1", foreground: true, steps: short, expect: { text: "Done", timeoutMs: 7_500 } });
  // A type into a field waits up to 500 ms in the foreground for it to take the focus: 40 of them (36 s with their sign
  // waits), the settle and an 8.1 s expect pass 50 s; without foreground they are set by the app (16 s).
  const typed = Array.from({ length: 40 }, () => ({ type: "hi", into: "e2" }));
  await refusedAs({ state: "s1", foreground: true, steps: typed, expect: { text: "Done", timeoutMs: 8_100 } }, "params.expect.timeoutMs");
  await sent({ state: "s1", foreground: true, steps: typed, expect: { text: "Done", timeoutMs: 8_000 } });
  await sent({ state: "s1", steps: typed, expect: { text: "Done", timeoutMs: 28_000 } });
  // A verified set holds 500 ms and reads the final view again: 20 sets (8 s), 3 s for an app in front, 3 s, 500 ms and
  // 3 s again, and a 32.6 s expect pass 50 s.
  const sets = Array.from({ length: 20 }, () => ({ set: "e4", value: "x" }));
  await refusedAs({ state: "s1", steps: sets, expect: { text: "Done", timeoutMs: 32_600 } }, "params.expect.timeoutMs");
  await sent({ state: "s1", steps: sets, expect: { text: "Done", timeoutMs: 32_500 } });
  // A window expect settles the app's main window too (3 s more for each read) and follows no app in front: one set, then
  // 6 s, 500 ms and 6 s, and a 37.2 s expect pass 50 s.
  const windowed = (timeoutMs) => ({ state: "s1", steps: [sets[0]], expect: { window: { title: "Done" }, timeoutMs } });
  await refusedAs(windowed(37_200), "params.expect.timeoutMs");
  await sent(windowed(37_100));
});

/** An attempt of walk `first` on the plan daytona then docker, its k-th (0 the first), as GET /runs lists it. */
const walk = (first, k, status, created) => ({ run_id: k === 0 ? first : `${first}.${k}`, status, created_at: created, labels: { "agentrun.mcp": "computer", "agentrun.computer.walk": first, "agentrun.computer.plan": "daytona docker" } });
const ago = (ms) => new Date(Date.now() - ms).toISOString();
/** computers_list over scripted routes: `runs` its walks' runs, w-up.1 held; any step fails the test. */
/** A start on its way as computers_list says it: its job's fields too (no limits asked, no GPU-seconds yet), and its age
 *  from its first attempt's create, `ago` ms back (to the second, give or take the test's own time). */
const starting = (id, provider, ago) => ({ id, provider, state: "starting", name: null, limits: null, expires_at: null, age_s: ago / 1000, gpu: null, size: null, size_text: null, gpu_seconds: 0 });
/** `computers` with each age_s within a second of what `want` says, read as it. */
const aged = (computers, want) => computers.map((one, i) => (typeof one.age_s === "number" && typeof want[i]?.age_s === "number" && one.age_s >= want[i].age_s && one.age_s <= want[i].age_s + 1 ? { ...one, age_s: want[i].age_s } : one));
const listOver = (runs) => scripted((request) => {
  if (request.method === "GET" && request.path === "/computers/held") return { computers: [{ id: "w-up.1", provider: "docker", kind: "sandbox", state: "waiting", until: null }] };
  if (request.method === "GET" && request.path === "/runs") return { runs, next_cursor: null };
  return assert.fail(`no step: ${request.method} ${request.path}`);
}, "computers_list");

test("computers_list leaves out a start past its deadline (WALK_MS from its first attempt's create) with no computer up, as every read of the walk ends it there: one still queued, one whose next attempt's create was refused, one whose later attempt is recent", async () => {
  const late = WALK_MS + 5_000;
  const runs = [
    walk("w-queued", 0, "queued", ago(late)),
    // Its first provider failed and the next attempt's create was refused: no second run, and nothing more is made.
    walk("w-refused", 0, "failed", ago(late)),
    walk("w-moved", 0, "failed", ago(late)), walk("w-moved", 1, "queued", ago(10_000)),
    walk("w-fresh", 0, "failed", ago(30_000)),
  ];
  const answer = await listOver(runs).run({});
  const want = [{ id: "w-up.1", provider: "docker", kind: "sandbox", state: "waiting", until: null }, starting("w-fresh", "docker", 30_000)];
  assert.deepEqual(aged(answer.structuredContent.computers, want), want, "only the start within its deadline");
});

test("computers_list shows a failed attempt alongside its pending fallback under the original start id", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const runs = [walk("w-retry", 0, "failed", ago(30_000)), walk("w-retry", 1, "failed", ago(10_000))];
  for (const run of runs) run.labels["agentrun.computer.plan"] = "first second third";
  const ended = runs.map((run, i) => ({ id: run.run_id, provider: i ? "second" : "first", state: "ended", ended_by: "start_failed" }));
  const list = scripted(({ method, path }) => {
    if (method === "GET" && path === "/computers/held") return { computers: ended };
    if (method === "GET" && path === "/runs") return { runs, next_cursor: null };
    assert.fail(`unexpected step: ${method} ${path}`);
  }, "computers_list");
  const answer = await list.run({});
  assert.deepEqual(answer.structuredContent.computers, [...ended, starting("w-retry", "third", 30_000)]);
});

test("computers_list counts a run once when GET /runs's offset pages list it twice (a start made between two pages pushes the last row of one onto the next): a failed first attempt with a provider left stays starting, on that provider", async () => {
  const row = walk("w-between", 0, "failed", ago(59_000));
  const list = scripted((request) => {
    if (request.method === "GET" && request.path === "/computers/held") return { computers: [] };
    if (request.method === "GET" && request.path === "/runs") return request.query?.cursor === "p2" ? { runs: [row], next_cursor: null } : { runs: [walk("w-new", 0, "queued", ago(1_000)), row], next_cursor: "p2" };
    return assert.fail(`no step: ${request.method} ${request.path}`);
  }, "computers_list");
  const answer = await list.run({});
  assert.deepEqual(list.sent.map((one) => `${one.method} ${one.path}${one.query?.cursor ? ` ${one.query.cursor}` : ""}`), ["GET /computers/held", "GET /runs", "GET /runs p2"]);
  const want = [starting("w-new", "daytona", 1_000), starting("w-between", "docker", 59_000)];
  assert.deepEqual(aged(answer.structuredContent.computers, want), want);
});

test("GET /computers/held lists a computer once when GET /runs's offset pages list its run twice", async () => {
  const held = { run_id: "w-up.1", status: "queued", created_at: ago(5_000), labels: { "agentrun.mcp": "computer", "agentrun.computer.walk": "w-up" }, computer: { provider: "docker", kind: "sandbox", held: { state: "waiting", agent: false, until: null } } };
  const fresh = { ...held, run_id: "w-new", labels: { "agentrun.mcp": "computer", "agentrun.computer.walk": "w-new" } };
  const reply = (body) => ({ status: 200, headers: {}, bytes: Buffer.from(JSON.stringify(body)), tooBig: false });
  const runs = async ({ method, path, query }) => {
    if (method === "GET" && path === "/runs") return reply(query?.cursor === "p2" ? { runs: [held], next_cursor: null } : { runs: [fresh, held], next_cursor: "p2" });
    if (method === "GET" && path === `/runs/${held.run_id}`) return reply(held);
    if (method === "GET" && path === `/runs/${fresh.run_id}`) return reply(fresh);
    return assert.fail(`no step: ${method} ${path}`);
  };
  const deps = { now: () => new Date(), walks: memoryWalks(), runnerEnds: async () => ({}), intervals: async () => [] };
  const got = await heldComputersRoute("listHeldComputers", runs, deps, { query: new URLSearchParams() });
  assert.deepEqual(got.body.computers.map((one) => one.id), ["w-new", "w-up.1"]);
});

test("computers_list only reads: a start on its way is listed starting from its stored runs, on the provider it is on, with no step made (no GET /computers/held/{id}, nothing created); one whose attempt is up is listed as held; its read-only hint holds", async () => {
  // Every walk made a minute ago, well within its start's deadline.
  const runs = [
    walk("w-coming", 0, "queued", ago(60_000)),
    walk("w-between", 0, "failed", ago(59_000)),
    walk("w-up", 0, "failed", ago(58_000)), walk("w-up", 1, "running", ago(57_000)),
    walk("w-over", 0, "failed", ago(56_000)), walk("w-over", 1, "failed", ago(55_000)),
    walk("w-gone", 0, "cancelled", ago(54_000)),
  ];
  const list = listOver(runs);
  const answer = await list.run({});
  assert.deepEqual(list.sent.map((one) => `${one.method} ${one.path}`), ["GET /computers/held", "GET /runs"]);
  const want = [{ id: "w-up.1", provider: "docker", kind: "sandbox", state: "waiting", until: null }, starting("w-coming", "daytona", 60_000), starting("w-between", "docker", 59_000)];
  assert.deepEqual(aged(answer.structuredContent.computers, want), want);
  const tool = computerTools().find((one) => one.name === "computers_list");
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.doesNotMatch(tool.description, /moved on by the read/);
  assert.match(tool.description, /only reads/);
});

test("past the answer time only a read, or a write under its idempotency_key, is retryable: runs_start, agents_create, runs_respond and computers_start take a key, and their words carry it; every other write tool is told what to read, never to call it again", () => {
  const all = [...TOOLS, ...computerTools()];
  const keyed = all.filter((tool) => tool.inputSchema.properties?.idempotency_key !== undefined).map((tool) => tool.name).sort();
  assert.deepEqual(keyed, ["agents_create", "computers_start", "runs_respond", "runs_start"], "a key wherever the route takes Idempotency-Key");
  const args = { agent_id: "calc", run_id: "run-1", id: "run-1", kind: "desktop", method: "exec.run", argv: ["true"] };
  for (const tool of all) {
    const reads = tool.annotations.readOnlyHint === true;
    const error = lateResult(tool, args, 55_000, "req_test").structuredContent.error;
    assert.equal(error.code, "still_working");
    assert.equal(error.retryable, reads, `${tool.name} with no key: ${JSON.stringify(error)}`);
    assert.equal(error.idempotency_key, undefined, tool.name);
    if (reads) continue;
    assert.doesNotMatch(error.message, new RegExp(`call ${tool.name} again`, "i"), `${tool.name} with no key: ${error.message}`);
    assert.match(error.message, /\bread\b/i, `${tool.name} says what to read: ${error.message}`);
    if (!keyed.includes(tool.name)) continue;
    const under = lateResult(tool, { ...args, idempotency_key: "job-7" }, 55_000, "req_test").structuredContent.error;
    assert.equal(under.retryable, true, `${tool.name} under a key: ${JSON.stringify(under)}`);
    assert.equal(under.idempotency_key, "job-7");
    for (const words of [`Call ${tool.name} again`, 'idempotency_key "job-7"']) assert.ok(under.message.includes(words), `${tool.name} says ${words}: ${under.message}`);
  }
});

test("runs_start, agents_create and runs_respond send their idempotency_key as the route's Idempotency-Key, never in the body; a key over 255 characters is refused on the field with nothing sent", async () => {
  const created = (request) => ({ run_id: "run-1", status: "queued", agent: request.body?.definition });
  for (const [name, args, body] of [
    ["runs_start", { agent_id: "calc", input: { content: "hi" }, idempotency_key: "job-7" }, { input: { content: "hi" } }],
    ["agents_create", { name: "Calc", instructions: "Answer.", idempotency_key: "job-7" }, { definition: { name: "Calc", instructions: "Answer." } }],
    ["runs_respond", { run_id: "run-1", content: "Ireland.", idempotency_key: "job-7" }, { content: "Ireland." }],
  ]) {
    const sent = scripted(created, name);
    await sent.run(args);
    assert.equal(sent.sent[0].headers?.["idempotency-key"], "job-7", name);
    assert.deepEqual(sent.sent[0].body, body, name);
    const long = scripted(() => assert.fail("nothing is sent"), name);
    const refused = await long.run({ ...args, idempotency_key: "k".repeat(256) });
    assert.deepEqual(refused.structuredContent.error?.fields?.map((one) => one.field), ["idempotency_key"], `${name}: ${JSON.stringify(refused)}`);
    assert.equal(long.sent.length, 0);
  }
});

/** A gate for the server's beforeKeep seam: `reached` with the answer once a create under `path` made it, held there,
 *  its answer not yet kept under its key, until `release`. */
function holdAt(path) {
  const hold = { armed: true };
  hold.reached = new Promise((resolve) => (hold.reach = resolve));
  hold.held = new Promise((resolve) => (hold.release = resolve));
  hold.beforeKeep = async (at, answer) => {
    if (at !== path || !hold.armed) return;
    hold.armed = false;
    hold.reach(answer);
    await hold.held;
  };
  return hold;
}

test("runs_start past the answer time answers the idempotency_key it sent (one it made when none was given), retryable; a retry with that key answers the same run and starts no second one", { timeout: 120_000 }, async (t) => {
  const hold = holdAt("/agents/calc/runs");
  const server = await serve(t, { runner: false, beforeKeep: hold.beforeKeep, mcpTiming: { answerMs: 500 } });
  assert.equal((await server.api("POST", "/agents", agent("calc"))).status, 201);
  const tool = caller(server);
  const start = { agent_id: "calc", input: { content: "What is six times seven?" } };

  // The start is held once its run is made, before its answer is kept under its key: let go here, whatever is asserted.
  let made;
  try {
    const late = await tool("runs_start", start);
    assert.equal(late.isError, true, JSON.stringify(late));
    const error = late.structuredContent.error;
    assert.deepEqual([error.code, error.retryable], ["still_working", true], JSON.stringify(error));
    assert.match(error.idempotency_key ?? "", MINTED, `the key it made, answered: ${JSON.stringify(error)}`);
    for (const words of ["runs_start", `idempotency_key "${error.idempotency_key}"`, "runs_get"]) assert.ok(error.message.includes(words), `it says ${words}: ${error.message}`);
    made = { key: error.idempotency_key, run_id: (await hold.reached).run_id };

    // The first start is still at work under the key: a retry is told so, and starts nothing.
    const busy = await tool("runs_start", { ...start, idempotency_key: made.key });
    assert.equal(busy.structuredContent.error?.code, "idempotency_in_progress", JSON.stringify(busy));
  } finally {
    hold.release();
  }
  let again;
  for (const end = Date.now() + 30_000; Date.now() < end; await sleep(100)) {
    again = await tool("runs_start", { ...start, idempotency_key: made.key });
    if (again.structuredContent.error?.code !== "idempotency_in_progress") break;
  }
  assert.equal(again.isError, undefined, JSON.stringify(again));
  assert.equal(again.structuredContent.run_id, made.run_id, "the run the first call started");
  const runs = (await server.api("GET", "/runs?limit=100")).body.runs.map((run) => run.run_id);
  assert.deepEqual(runs, [made.run_id], "one run, however many retries");
});
