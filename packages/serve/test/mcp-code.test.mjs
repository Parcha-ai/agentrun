// The MCP endpoint's code mode (mcp-code.ts): computers_search answers the typed `computers` API rendered from the
// computer tools, and computers_code runs a script over it, each call the computer tool of its name run with the
// caller's context (its route, in process, with the caller's token). And the surface around it (mcp.ts): whoami's commit
// and tools/list hash, and a number argument that arrives as a string refused in words naming that hash.
//
// The served cases run on --faux's desktops, claimed through the runner's seam (computers-held-fixture.mjs): nothing is
// rented.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { claimSeam, heldServer, letGoSeen, mcpClient } from "./computers-held-fixture.mjs";
import { heldClock } from "./held-clock.mjs";
import { scratch, withEnv } from "./support.mjs";

const { computerTools } = await import("../dist/mcp-computers.js");
const { codeTools, MAX_SCRIPTS } = await import("../dist/mcp-code.js");
const { ownResult, READ, WRITE } = await import("../dist/mcp-tool.js");

const tool = (name) => computerTools().find((one) => one.name === name);
const CALLS = ["providers", "start", "call", "exec", "push", "volumes", "volume_delete", "port", "list", "release"];
const answered = (body, status = 200) => ({ status, headers: {}, bytes: Buffer.from(JSON.stringify(body)), tooBig: false });
/** A tool's context whose every route call is recorded and answered by `answer` (a 200 {} by default). */
const recording = (answer = () => answered({}), timing) => {
  const sent = [];
  return { sent, context: { call: async (request) => (sent.push(request), answer(request)), client: {}, origin: "http://serve.test", version: "0", requestId: "req_test", ...(timing ? { timing } : {}) } };
};
const textOf = (result) => result.content.filter((one) => one.type === "text").map((one) => one.text).join("\n");

const NOTES = {
  prefix: "notes_", binding: { name: "notes", owner: "the notes API", members: "calls" },
  search: "notes_search", code: "notes_code", searchTitle: "Search notes", codeTitle: "Run a script over notes",
  example: '`await notes.get({id: "a"})`', queryExample: '"save a note"',
};
const noteId = { type: "string" };
const notes = [
  {
    name: "notes_get", title: "Read a note", description: "Read a note by id.", annotations: READ,
    inputSchema: { type: "object", required: ["id"], properties: { id: noteId } },
    run: async ({ id }) => id === "a" ? ownResult({ id, body: "first" }) : ownResult({ error: { message: "no such note" } }, true),
  },
  {
    name: "notes_put", title: "Save a note", description: "Save the note's body.", annotations: WRITE,
    inputSchema: { type: "object", required: ["id", "body"], properties: { id: noteId, body: { type: "string" } } },
    run: async ({ id, body }) => ownResult({ saved: id, body }),
  },
];

test("codeTools defaults to the computers API", () => {
  assert.deepEqual(codeTools([tool("computers_list")]).map((one) => one.name), ["computers_search", "computers_code"]);
});

test("a second API has its own search, declarations and examples", async () => {
  const [search, code] = codeTools(notes, NOTES);
  assert.deepEqual([search.name, code.name], ["notes_search", "notes_code"]);
  assert.deepEqual([search.title, code.title], [NOTES.searchTitle, NOTES.codeTitle]);
  assert.ok(search.inputSchema.properties.query.description.includes(NOTES.queryExample));
  assert.ok(code.description.includes(NOTES.example));
  assert.doesNotMatch(search.description + code.description, /computer|billed|release/i);
  const { context } = recording();
  const all = textOf(await search.run({}, context));
  assert.match(all, /^declare const notes: \{/m);
  assert.match(all, /^\s*get\(args/m);
  assert.match(all, /^\s*put\(args/m);
  const save = textOf(await search.run({ query: "save" }, context));
  assert.match(save, /^\s*put\(args/m);
  assert.doesNotMatch(save, /^\s*get\(args/m);
  const none = await search.run({ query: "zzqx" }, context);
  assert.match(none.structuredContent.error.message, /the notes API.*get, put.*notes_search/);
});

test("notes_code answers the calls' values, together too, and a refusal throws its words", async () => {
  const [, notesScript] = codeTools(notes, NOTES);
  const { context } = recording();
  const run = async (script, language) => {
    const result = await notesScript.run({ code: script, language }, context);
    assert.equal(result.isError, undefined, textOf(result));
    assert.doesNotMatch(textOf(result), /Still held/);
    return textOf(result);
  };
  const first = { id: "a", body: "first" };
  assert.deepEqual(JSON.parse(await run('return await notes.get({id: "a"});')), first);
  assert.deepEqual(JSON.parse(await run('return await Promise.all([notes.get({id: "a"}), notes.put({id: "b", body: "second"})]);')), [first, { saved: "b", body: "second" }]);
  assert.match(await run('try { await notes.get({id: "b"}); } catch (error) { return "threw: " + error.message; }'), /^threw: .*no such note/);
  assert.equal(await run('note = await notes.get(id="a")\nnote["body"]', "python"), "first");
});

test("another API's start holds no computer and its call leaves an image's name alone", async () => {
  const [, notesScript] = codeTools([
    { ...notes[0], name: "notes_start", run: async ({ id }) => ownResult({ id }) },
    {
      ...notes[0], name: "notes_call", inputSchema: { type: "object", properties: { method: { type: "string" } } },
      run: async () => ({ structuredContent: { value: { data: "cover" } }, content: [{ type: "image", mimeType: "image/png", data: "YQ==" }] }),
    },
  ], NOTES);
  const result = await notesScript.run({ code: 'await notes.start({id: "a"}); return (await notes.call({method: "screen.shot"})).value.data;' }, recording().context);
  assert.equal(textOf(result), "cover");
});

test("computers_search answers the computers API as TypeScript, rendered from the tools: without a query every call, with one the calls that match it, each with its tool's docs", async () => {
  const search = tool("computers_search");
  assert.equal(search.annotations.readOnlyHint, true);
  const all = textOf(await search.run({}, recording().context));
  assert.match(all, /^declare const computers: \{/m);
  for (const name of CALLS) assert.match(all, new RegExp(`^\\s*${name}\\(args`, "m"), `computers.${name} is declared:\n${all}`);
  // The argument types are the tools' input schemas: computers.start's kind is the held kinds.
  assert.match(all, /kind: "sandbox" \| "desktop" \| "phone"/);
  // The detail cut from computers_start's listing is its docs, answered here.
  const start = tool("computers_start");
  assert.ok(start.description.length < 400, `computers_start's listing is short: ${start.description.length} characters`);
  assert.match(start.docs, /idempotency_key: a retry with the same key/);
  assert.ok(all.includes("idempotency_key: a retry with the same key"), "its docs are in the API's declarations");
  for (const name of ["computers_providers", "computers_call", "computers_exec", "computers_release"]) assert.ok(tool(name).description.length < 400 && tool(name).docs.length > tool(name).description.length, name);
  // The short listing and the code reference both cover clients without MCP Tasks.
  const call = tool("computers_call");
  for (const words of [call.description, call.docs]) {
    assert.match(words, /short calls only/i);
    assert.match(words, /55 s.*computers_exec.*MCP Tasks.*tasks\/get.*process\.wait.*process\.read/);
  }
  assert.match(all, /Short calls only .*55 s.*computers_exec.*MCP Tasks.*tasks\/get.*process\.wait.*process\.read/);
  // The release's processes (how each computers_exec command ended) is in its short listing, and its docs say the rest.
  assert.match(tool("computers_release").description, /processes.*ended_by/);
  assert.match(tool("computers_release").docs, /\{task_id, process_id, argv, started_at, exit_code, signal, ended_by: "itself" or "release"\}/);

  const background = textOf(await search.run({ query: "run a long command in the background" }, recording().context));
  assert.match(background, /^\s*exec\(args/m, background);
  const none = await search.run({ query: "zzqx" }, recording().context);
  assert.equal(none.isError, true);
  assert.match(none.structuredContent.error.message, /its calls are providers, start, call, exec, push, volumes, volume_delete, port, list, release/);
});

test("computers_search narrows to the calls a query names, then those its short description matches, then its docs, and a call never matches through another call's name in its docs", async () => {
  const search = tool("computers_search");
  const declared = async (query) => [...textOf(await search.run({ query }, recording().context)).matchAll(/^\s*(\w+)\(args/gm)].map((match) => match[1]);
  // Each word that is a call's name, in the query's order, and no other call: every call's docs name the others.
  assert.deepEqual(await declared("start call release"), ["start", "call", "release"]);
  assert.deepEqual(await declared("release start"), ["release", "start"]);
  // providers answers what each provider offers, its GPU types and its sizes catalog; start only takes gpu and size.
  const gpu = await declared("GPU sizes");
  assert.equal(gpu[0], "providers", gpu.join(", "));
  // exec's description starts a long command, call's sends exec.run: either leads.
  const command = await declared("run a command");
  assert.ok(["exec", "call"].includes(command[0]), command.join(", "));
  // A call's name in another call's text is not a match: call's description names files.list, start's docs computers_list.
  assert.deepEqual(await declared("list"), ["list"]);
  // No query: all of them, in the tools' order.
  assert.deepEqual(await declared(undefined), CALLS);
  const none = await search.run({ query: "zzqx qqzz" }, recording().context);
  assert.equal(none.isError, true);
  assert.match(none.structuredContent.error.message, /matches "zzqx qqzz"/);
});

test("computers_code: each call of the script is its computer tool's route call with the caller's context, and the script sees no network, process, environment or keys", async () => {
  const { sent, context } = recording((request) => answered(request.path === "/computers/held" ? { computers: [{ id: "run-1" }] } : {}));
  const result = await tool("computers_code").run({ code: "const held = await computers.list({});\nreturn [held.computers.map((one) => one.id), typeof fetch, typeof process, typeof require, typeof globalThis.env, Object.keys(computers).sort()];" }, context);
  assert.equal(result.isError, undefined, textOf(result));
  assert.deepEqual(JSON.parse(textOf(result)), [["run-1"], "undefined", "undefined", "undefined", "undefined", [...CALLS].sort()]);
  assert.deepEqual(sent.map((one) => [one.method, one.path]), [["GET", "/computers/held"], ["GET", "/runs"]], "computers.list is computers_list: its two reads");

  // A call that fails throws its words; one the API doesn't have says what it has.
  const refused = recording(() => answered({ error: { code: "not_found", message: "no computer run-9" } }, 404));
  const thrown = await tool("computers_code").run({ code: "try { await computers.release({ id: 'run-9' }); } catch (error) { return 'threw: ' + error.message; }" }, refused.context);
  assert.match(textOf(thrown), /^threw: .*no computer run-9/);
  const missing = await tool("computers_code").run({ code: "return await computers.nothing({});" }, recording().context);
  assert.equal(missing.isError, true);
  assert.match(textOf(missing), /The script read computers\.nothing, which the computers API doesn't have\. Its calls are: providers, start, call, exec, push, volumes, volume_delete, port, list, release\./);
  const language = await tool("computers_code").run({ code: "1", language: "ruby" }, recording().context).catch((error) => error);
  assert.equal(language.field, "language");
});

test("computers_code: a screen shot is an image the script holds, its pixels in it; returned, it is the answer's image, the text naming it without its data", async () => {
  const png = Buffer.from("\x89PNG\r\n\x1a\nfake pixels of a screen");
  const { context } = recording((request) => answered(request.path === "/computers/held/run-1/call" ? { ok: true, value: { data: png.toString("base64"), size: png.length, eof: true, width: 4, height: 3 } } : {}));
  const result = await tool("computers_code").run({ code: "const shot = await computers.call({ id: 'run-1', method: 'screen.shot' });\nconsole.log(shot.value.type, shot.value.width, shot.value.data.length);\nreturn shot.value;" }, context);
  assert.equal(result.isError, undefined, textOf(result));
  const images = result.content.filter((one) => one.type === "image");
  assert.deepEqual(images, [{ type: "image", data: png.toString("base64"), mimeType: "image/png" }], JSON.stringify(result.content.map((one) => ({ ...one, data: one.data?.slice(0, 20) }))));
  const [said, value] = textOf(result).split("\n");
  assert.equal(said, `image 4 ${png.toString("base64").length}`, "the script read the pixels");
  assert.deepEqual(JSON.parse(value), { type: "image", mimeType: "image/png", size: png.length, eof: true, width: 4, height: 3 }, "its text names the image, its data in the image");

  // In Python too.
  const python = await tool("computers_code").run({ language: "python", code: "shot = await computers.call(id='run-1', method='screen.shot')\nshot['value']" }, context);
  assert.deepEqual(python.content.filter((one) => one.type === "image").map((one) => one.data), [png.toString("base64")], textOf(python));
});

test("computers_code: a JavaScript script's calls run as it makes them, so Promise.all fans them out (all four in flight at once)", async () => {
  let inFlight = 0;
  let most = 0;
  const release = [];
  const { context } = recording(async (request) => {
    if (request.path !== "/computers/held/run-1/call") return answered({});
    inFlight += 1;
    most = Math.max(most, inFlight);
    // Each waits until all four are in flight: answered one at a time, the first would wait for good.
    await new Promise((resolve) => (release.push(resolve), release.length === 4 && release.forEach((go) => go())));
    inFlight -= 1;
    return answered({ ok: true, value: { exitCode: 0, stdout: Buffer.from(`${request.body.params.argv[2]}\n`).toString("base64"), stderr: "" } });
  }, { answerMs: 10_000, startMs: 9_000, stepMs: 1_000 });
  const code = "const outs = await Promise.all(['a', 'b', 'c', 'd'].map((word) => computers.call({ id: 'run-1', method: 'exec.run', params: { argv: ['sh', '-c', word] } })));\nreturn outs.map((one) => one.value.stdout.trim()).join('');";
  const result = await tool("computers_code").run({ code }, context);
  assert.equal(result.isError, undefined, textOf(result));
  assert.equal(textOf(result), "abcd");
  assert.equal(most, 4);
});

/** A route answer held back until `go` is called: a call on it hangs until then. */
const gated = () => {
  let go;
  const gate = new Promise((resolve) => (go = resolve));
  return { go, until: (value) => gate.then(() => value) };
};
/** A few ticks for a call let go to end, and its script's place to come free. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

test("computers_code: a script has the endpoint's answer time less a margin; a start its end cut, and a computer it left held, are named in the answer", async (t) => {
  // The start's route doesn't answer: the script's deadline, passed on the test's clock once the start is in the route,
  // ends it (before the start's own 1.5 s).
  const route = gated(), entered = Promise.withResolvers();
  const hung = recording((request) => {
    if (request.path !== "/computers/held" || request.method !== "POST") return answered({});
    entered.resolve();
    return route.until(answered({ id: "run-6", state: "starting" }, 202));
  }, { answerMs: 1_000, startMs: 2_000, stepMs: 500 });
  const clock = heldClock(t);
  const result = tool("computers_code").run({ code: "await computers.start({ kind: 'sandbox', idempotency_key: 'job-1' });" }, hung.context);
  let cut;
  try {
    await Promise.race([entered.promise, result.then((early) => assert.fail(textOf(early)))]);
    assert.deepEqual(clock.waiting(), [900, 1_500], "the script's deadline, and the start's own time after it");
    clock.tick(900);
    cut = await result;
  } finally {
    clock.restore();
    route.go();
  }
  await settle();
  assert.equal(cut.isError, true, textOf(cut));
  assert.match(textOf(cut), /ran past 900 ms/);
  assert.match(textOf(cut), /Still held, and billed until released: a start under idempotency_key "job-1"/);

  const up = recording((request) => answered(request.method === "POST" ? { id: "run-7", provider: "modal", kind: "sandbox" } : { id: "run-7", released: true }, request.method === "POST" ? 201 : 200));
  const kept = await tool("computers_code").run({ code: "const box = await computers.start({ kind: 'sandbox' });\nreturn box.id;" }, up.context);
  assert.match(textOf(kept), /^run-7\nStill held, and billed until released: run-7 \(modal\)\. Release each with computers_release/);
  const released = await tool("computers_code").run({ code: "const box = await computers.start({ kind: 'sandbox' });\nawait computers.release({ id: box.id });\nreturn 'done';" }, up.context);
  assert.equal(textOf(released), "done", "nothing left held: no line");
});

const JAILED = process.env.AGENTRUN_SCRIPT_JAIL === "required" && process.env.AGENTRUN_SCRIPT_JAIL_PATH ? process.env.AGENTRUN_SCRIPT_JAIL_PATH : undefined;
/** The jail, its child ready only once `ready()` is called: a cold engine start that ends when the test says. */
async function slowJail(t) {
  const dir = await scratch(t);
  const path = join(dir, "slow-jail"), go = join(dir, "go");
  await writeFile(path, `#!/bin/sh\nwhile [ ! -e ${JSON.stringify(go)} ]; do sleep 0.05; done\nexec ${JSON.stringify(JAILED)} "$@"\n`, { mode: 0o755 });
  return { path, ready: () => writeFileSync(go, "") };
}

test("computers_code: a script's time counts from the call, its engine's start in it, so a cold start still answers before the endpoint's cut, naming what it left held; a start that takes all of it says so", { skip: JAILED ? false : "needs the script jail (AGENTRUN_SCRIPT_JAIL=required): a cold start is the jailed child's" }, async (t) => {
  const timing = { answerMs: 3_000, startMs: 6_000, stepMs: 500 };
  withEnv(t, { AGENTRUN_SCRIPT_JAIL_PATH: JAILED });
  const { keepWarmChild, ScriptChild } = await import("../dist/runner/script-jail.js");
  // No idle child is kept: each script starts its own, cold.
  keepWarmChild(false);
  t.after(() => keepWarmChild(true));
  // Monty bounds its own time in the child by the real clock, which no test clock moves: the bound it was sent is kept,
  // and the child is given room.
  const bounds = [];
  const send = ScriptChild.prototype.send;
  t.mock.method(ScriptChild.prototype, "send", function (line) {
    if (line.t !== "py") return send.call(this, line);
    bounds.push(line.limits.maxFeedDurationSecs);
    send.call(this, { ...line, limits: { ...line.limits, maxFeedDurationSecs: 600 } });
  });
  // One call on the test's clock, the endpoint's cut on it too: `drive` moves the clock once the engine is starting.
  async function beforeCut(language, code, context, drive) {
    const clock = heldClock(t);
    const began = Date.now();
    const endpoint = Promise.withResolvers();
    const timer = setTimeout(endpoint.resolve, timing.answerMs);
    try {
      const starting = clock.armed();
      const result = tool("computers_code").run({ code, language }, context);
      const running = (step) => Promise.race([step, result.then((early) => assert.fail(`${language}: ${textOf(early)}`))]);
      await running(starting);
      assert.deepEqual(clock.waiting(), [timing.answerMs, 2_700], `${language}: the engine has the script's time to start in`);
      await drive(clock, running);
      const answer = await Promise.race([result, endpoint.promise]);
      assert.notEqual(answer, undefined, `${language}: the script must answer before the endpoint's cut`);
      assert.ok(Date.now() - began < timing.answerMs, `${language}: answered ${Date.now() - began} ms in`);
      return answer;
    } finally {
      clearTimeout(timer);
      clock.restore();
    }
  }
  for (const language of ["js", "python"]) {
    // Ready 600 ms in, longer than the 300 ms margin: the script has the 2100 ms left to start the held call.
    let slow = await slowJail(t);
    process.env.AGENTRUN_SCRIPT_JAIL_PATH = slow.path;
    const route = gated(), entered = Promise.withResolvers();
    const hung = recording((request) => {
      if (request.path !== "/computers/held" || request.method !== "POST") return answered({});
      entered.resolve();
      return route.until(answered({ id: "run-3", state: "starting" }, 202));
    }, timing);
    const code = language === "js" ? "await computers.start({ kind: 'sandbox', idempotency_key: 'cold-1' });" : "await computers.start(kind='sandbox', idempotency_key='cold-1')";
    let cut;
    try {
      cut = await beforeCut(language, code, hung.context, async (clock, running) => {
        clock.tick(600);
        slow.ready();
        await running(entered.promise);
        // The endpoint's cut, the script's deadline, and the start's own time (startMs less a step), which ends after both.
        assert.deepEqual(clock.waiting(), [timing.answerMs, 2_100, 5_500], `${language}: the deadline is armed with what the engine's start left`);
        clock.tick(2_100);
      });
    } finally {
      route.go();
      await settle();
    }
    assert.equal(cut.isError, true, textOf(cut));
    assert.match(textOf(cut), /ran past 2700 ms/, `${language}: ${textOf(cut)}`);
    assert.match(textOf(cut), /Still held, and billed until released: a start under idempotency_key "cold-1"/, `${language}: ${textOf(cut)}`);

    // Not ready within the whole of the script's time: nothing ran, in words that say why.
    slow = await slowJail(t);
    process.env.AGENTRUN_SCRIPT_JAIL_PATH = slow.path;
    const cold = await beforeCut(language, "return 1;", recording(undefined, timing).context, (clock) => clock.tick(2_700));
    assert.equal(cold.isError, true, textOf(cold));
    assert.match(textOf(cold), /did not start: its engine was not ready within the 2700 ms the script had \(a cold start\); nothing ran: call again/, `${language}: ${textOf(cold)}`);
  }
  assert.deepEqual(bounds, [2.1], "the Python engine's own bound is what the start left too");
});

test(`computers_code: at most ${MAX_SCRIPTS} scripts run at once, a script's place held until every call it made has ended (waited on or not); one more is refused, retryable`, async (t) => {
  const route = gated();
  t.after(route.go);
  // computers.list's reads wait on the gate; any other route answers at once. The row counts places: its scripts are given
  // time enough that none is cut.
  const hung = recording((request) => (request.path === "/computers/held" ? route.until(answered({ computers: [] })) : answered({})), { answerMs: 600_000, startMs: 600_000, stepMs: 300_000 });
  // Half wait on their call; half return while it runs. A call the script makes after it has the host answering it
  // (jailed, a script that returns at once may end before its call ever reaches the host: no call, nothing left running).
  const waiting = Array.from({ length: MAX_SCRIPTS / 2 }, () => tool("computers_code").run({ code: "await computers.list({}); return 'waited';" }, hung.context));
  const raced = await Promise.all(Array.from({ length: MAX_SCRIPTS / 2 }, () => tool("computers_code").run({ code: "const slow = computers.list({});\nawait computers.providers({}).catch(() => {});\nreturn await Promise.race([slow, 'quick']);" }, hung.context)));
  assert.deepEqual(raced.map(textOf), Array(MAX_SCRIPTS / 2).fill("quick"));
  const refused = await tool("computers_code").run({ code: "return 1;" }, hung.context);
  assert.equal(refused.isError, true, textOf(refused));
  assert.deepEqual([refused.structuredContent.error.code, refused.structuredContent.error.retryable], ["too_many_scripts", true]);
  route.go();
  assert.deepEqual((await Promise.all(waiting)).map(textOf), Array(MAX_SCRIPTS / 2).fill("waited"));
  await settle();
  assert.equal(textOf(await tool("computers_code").run({ code: "return 1;" }, hung.context)), "1", "once their calls ended, one runs");
});

// This case controls the call cut. The cold-start case above covers time spent getting a child ready.
async function readyPython(t, signal) {
  if (JAILED) {
    const { ScriptChild, keepWarmChild, scriptChild, scriptChildDone } = await import("../dist/runner/script-jail.js");
    const { CODEMODE_CPU_SECONDS } = await import("../dist/runner/meta-tools.js");
    const ready = Promise.withResolvers();
    const keepsAlive = ScriptChild.prototype.keepsAlive;
    const watch = t.mock.method(ScriptChild.prototype, "keepsAlive", function (on) {
      keepsAlive.call(this, on);
      if (!on && this.language === "python") ready.resolve(this.ready);
    });
    t.after(() => { keepWarmChild(false); keepWarmChild(true); });
    try {
      scriptChildDone(await scriptChild(JAILED, "python", CODEMODE_CPU_SECONDS, signal), JAILED, CODEMODE_CPU_SECONDS);
      await ready.promise;
    } finally {
      watch.mock.restore();
    }
    return;
  }
  const { Monty } = await import("@pydantic/monty");
  const pool = await Monty.create({ minProcesses: 1, maxProcesses: 1, maxCheckoutsPerWorker: 1 });
  const create = Monty.create;
  let taken = false;
  t.mock.method(Monty, "create", (options) => {
    if (taken) return create.call(Monty, options);
    taken = true;
    return Promise.resolve(pool);
  });
  t.after(() => { if (!taken) return pool.close(); });
}

test("computers_code in Python: a call past the script's deadline is cut there, so it answers in time, naming the start it cut", { timeout: 15_000 }, async (t) => {
  const stop = new AbortController(), deadline = new AbortController();
  t.after(() => stop.abort());
  await readyPython(t, stop.signal);
  const route = gated(), entered = Promise.withResolvers();
  let posts = 0;
  const hung = recording((request) => {
    if (request.path !== "/computers/held" || request.method !== "POST") return answered({});
    posts++;
    entered.resolve();
    return route.until(answered({ id: "run-8", provider: "modal", kind: "sandbox" }, 201));
  }, { answerMs: 1_000, startMs: 4_000, stepMs: 500 });
  let now = Date.now(), armed = 0;
  const timeout = AbortSignal.timeout;
  const clock = t.mock.method(Date, "now", () => now);
  const timer = t.mock.method(AbortSignal, "timeout", (ms) => {
    if (ms !== 900) return timeout(ms);
    armed++;
    return deadline.signal;
  });
  const result = tool("computers_code").run({ language: "python", code: "await computers.start(kind='sandbox', idempotency_key='job-py')" }, { ...hung.context, signal: stop.signal });
  try {
    await Promise.race([entered.promise, result.then((cut) => assert.fail(textOf(cut)))]);
    assert.equal(armed, 1, "the Python script arms its 900 ms deadline");
    now += 900;
    deadline.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    const cut = await result;
    assert.equal(cut.isError, true, textOf(cut));
    assert.match(textOf(cut), /ran past 900 ms/);
    assert.match(textOf(cut), /Still held, and billed until released: a start under idempotency_key "job-py"/);
    assert.equal(posts, 1, "exactly one start entered the fake route");
  } finally {
    route.go();
    stop.abort();
    clock.mock.restore();
    timer.mock.restore();
    await result.catch(() => undefined);
  }
});

test("computers_code: a start that answered starting stays named when a retry under its key fails", async () => {
  let posts = 0;
  const { context } = recording((request) => {
    if (request.path !== "/computers/held" || request.method !== "POST") return answered({});
    posts += 1;
    return posts === 1 ? answered({ id: "run-5", state: "starting", idempotency_key: "job-2" }, 202) : answered({ error: { code: "idempotency_key_reused", message: "job-2 was used for other arguments" } }, 422);
  });
  const code = "await computers.start({ kind: 'sandbox', idempotency_key: 'job-2' });\ntry { await computers.start({ kind: 'desktop', idempotency_key: 'job-2' }); } catch (error) { return 'caught'; }";
  const result = await tool("computers_code").run({ code }, context);
  assert.equal(posts, 2);
  assert.match(textOf(result), /^caught\nStill held, and billed until released: a start under idempotency_key "job-2"/);
});

test("computers_code in Python: the API is the module computers, its calls one after another", async () => {
  const { sent, context } = recording((request) => answered(request.path === "/computers/held" ? { computers: [{ id: "run-1" }, { id: "run-2" }] } : {}));
  const result = await tool("computers_code").run({ language: "python", code: "held = await computers.list()\nprint(len(held['computers']))\n[one['id'] for one in held['computers']]" }, context);
  assert.equal(result.isError, undefined, textOf(result));
  assert.equal(textOf(result), '2\n["run-1","run-2"]');
  assert.equal(sent[0].path, "/computers/held");
});

test("served: one computers_code call starts a desktop, runs four commands on it at once, releases it and returns a summary; nothing is left held", { timeout: 240_000 }, async (t) => {
  const seam = claimSeam(await scratch(t));
  const { server } = await heldServer(t, { seam });
  const mcp = mcpClient(server);
  const code = [
    "const box = await computers.start({ kind: 'desktop', minutes: 5 });",
    "try {",
    "  const runs = await Promise.all([1, 2, 3, 4].map((n) => computers.call({ id: box.id, method: 'exec.run', params: { argv: ['sh', '-c', `echo ${n}`] } })));",
    "  return { provider: box.provider, out: runs.map((one) => one.value.stdout.trim()) };",
    "} finally {",
    "  await computers.release({ id: box.id });",
    "}",
  ].join("\n");
  const result = await mcp.tool("computers_code", { code });
  const summary = JSON.parse(textOf(result));
  assert.deepEqual(summary, { provider: "faux-dial", out: ["ran sh -c echo 1", "ran sh -c echo 2", "ran sh -c echo 3", "ran sh -c echo 4"] }, textOf(result));
  assert.equal(seam.boxes[0].calls.filter(([method]) => method === "exec.run").length, 4, "four commands ran on the computer");
  // computers_list shows those let go in the last day too: its one computer, ended by its release.
  assert.deepEqual((await mcp.tool("computers_list", {})).structuredContent.computers.map((one) => [one.state, one.ended_by]), [["ended", "release"]], "nothing left held");
  const runs = (await server.api("GET", "/runs?label=agentrun.mcp:computer")).body.runs;
  assert.deepEqual(runs.map((one) => one.status), ["cancelled"], "its one run ended");
  assert.ok(await letGoSeen(seam, runs[0].run_id), "the claim let the computer go");
});

test("served: whoami says the deployed commit and the hash of tools/list; a number argument that arrives as a string is refused in words naming that hash, and nothing starts", { timeout: 120_000 }, async (t) => {
  withEnv(t, { AGENTRUN_COMMIT: "0123456789abcdef0123456789abcdef01234567" }, ["RENDER_GIT_COMMIT"]);
  const { server } = await heldServer(t);
  const mcp = mcpClient(server);
  const { tools } = (await mcp.request("tools/list")).result;
  const schema = createHash("sha256").update(JSON.stringify(tools)).digest("hex").slice(0, 12);
  assert.ok(tools.every((one) => one.docs === undefined), "docs stay out of tools/list");
  const me = (await mcp.tool("whoami", {})).structuredContent;
  assert.deepEqual([me.commit, me.schema], ["0123456789abcdef0123456789abcdef01234567", schema]);

  for (const [args, field] of [[{ kind: "desktop", minutes: "5" }, "minutes"], [{ kind: "sandbox", gpu: { type: "H100", count: "2" } }, "gpu.count"], [{ kind: "sandbox", gpu: [{ type: "H100" }, { type: "A100", count: "2" }] }, "gpu[1].count"], [{ kind: "desktop", cpus: " 4 " }, "cpus"]]) {
    const refused = (await mcp.tool("computers_start", args, { ok: false })).structuredContent;
    assert.equal(refused.error.code, "input_invalid", JSON.stringify(refused));
    assert.equal(refused.error.fields[0].field, field);
    assert.match(refused.error.fields[0].message, new RegExp(`arrived as a string .*this client's tool list is older than the server's \\(schema ${schema}\\); reconnect`));
  }
  // A string that is no number is the route's own refusal, as before.
  assert.equal((await mcp.tool("computers_start", { kind: "desktop", minutes: "soon" }, { ok: false })).structuredContent.error.fields[0].field, "minutes");
  assert.equal((await server.api("GET", "/runs?label=agentrun.mcp:computer")).body.runs.length, 0, "nothing started");
});
