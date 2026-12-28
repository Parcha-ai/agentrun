import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test } from "node:test";
import { randomBytes } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { reportedTurns } from "@parcha/agentrun-kernel";
import { FAL_LENGTH_RULES } from "../dist/fal-length-rule.js";
import { prepareLaunch } from "../dist/runs-over-store.js";
import { launchBody, readLaunchBody } from "../dist/run-launch.js";
import { sealRunLaunch } from "../dist/store/index.js";
import { keepPresence, mediaRunnersReady } from "../dist/runner/presence.js";
import { toolHost } from "../dist/tool-host.js";
import { createMediaLoop } from "../dist/runner/media-loop.js";
import { journalEntries } from "../dist/runner/journal-reader.js";
import { heldRedactor, keepText } from "../dist/runner/redact.js";
import { storeOn } from "./store-helpers.mjs";
import { mediaEffects } from "../dist/runner/media-effects.js";
import { MEDIA_MAX_CALLS, mediaFailureCause, mediaRunError } from "../dist/runner/media-failure.js";
import { keepWarmChild, SCRIPT_JAIL_ENV, SCRIPT_JAIL_PATH_ENV } from "../dist/runner/script-jail.js";
import { localWorkspace } from "../dist/workspace/index.js";
import web, { PNG } from "./fixtures/faux-web-files.mjs";

// fal's OpenAPI is never read here: an operator-priced job's quote before admission finds no default size for an input
// that names none, so the job is held at the operator's price and nothing leaves the test.
mock.method(FAL_LENGTH_RULES, "sizeFor", async () => ({ why: "is not read in this test" }));

// As in media-program, substitute only the launcher when no jail binary was supplied.
const dir = mkdtempSync(join(tmpdir(), "media-chain-"));
const launcher = join(dir, "launch");
writeFileSync(launcher, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o700 });
const saved = [SCRIPT_JAIL_ENV, SCRIPT_JAIL_PATH_ENV].map((key) => [key, process.env[key]]);
process.env[SCRIPT_JAIL_PATH_ENV] ||= launcher;
process.env[SCRIPT_JAIL_ENV] = "required";
after(() => {
  keepWarmChild(false);
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

const model = { id: "demo/edit", name: "Edit", category: "image-to-image" };
const upscale = { ...model, id: "demo/upscale/v2", name: "Upscale" };
const input_schema = { properties: { frame: { type: "string", contentMediaType: "image/png" } } };
const mime = "image/png";
const original = PNG.slice(0, 100);
const chain = `
  const page = await media.list({})
  const found = await media.search({q: page.models[0].name, cursor: page.next_cursor})
  const edit = await media.search({id: found.models[0].id})
  const photo = await media.upload({file_id: "photo"})
  const first = await media.run({model: edit.id, input: {frame: photo}})
  const last = await media.run({model: "demo/upscale/v2", input: {frame: first.files[0]}})
  return await media.save({file: last.files[0], path: "final.png"})
`;

function fixture(language = "javascript", { result, status, guard, log } = {}) {
  let now = 100;
  const root = mkdtempSync(join(dir, "files-"));
  const work = localWorkspace(root);
  const history = [], queries = [], uploads = [], submits = [], polls = [], bookings = [];
  const host = {
    runId: "example", signal: new AbortController().signal, cancelled: () => false,
    overrun: async () => false,
    allow: async () => {},
    persist: async (entry) => { history.push(structuredClone(entry)); },
    paid: {
      admit: async ({ id }) => { bookings.push(["admit", id]); return {}; },
      settle: async (id, usd) => { bookings.push(["settle", id, usd]); },
    },
    gateway: {
      work, guard: guard ?? web(), ...(log ? { log } : {}), route: "gateway", base: "https://gateway.example", key: () => "run-key",
      now: () => now, models: [model.id, upscale.id], prices: { prices: new Map([[model.id, 0.25], [upscale.id, 0.25]]) },
      fetch: async (url, init) => {
        assert.equal(init.headers.authorization, "Bearer run-key");
        const { pathname, searchParams } = new URL(url);
        if (pathname === "/fal-models") {
          queries.push(Object.fromEntries(searchParams));
          if (searchParams.has("id")) {
            const selected = searchParams.get("id") === upscale.id ? upscale : model;
            return Response.json({ models: [{ ...selected, input_schema }] });
          }
          return Response.json({ models: [model], loading: false, next_cursor: "more", note: "Partial results" });
        }
        if (pathname === "/grep/fal/upload") {
          if (typeof init.body === "string") {
            assert.deepEqual(JSON.parse(init.body), { source: { file_id: "photo" } });
            return new Response(original, { headers: { "content-type": mime } });
          }
          const bytes = new Uint8Array(await init.body.get("file").arrayBuffer());
          uploads.push(bytes);
          return Response.json({ url: `https://cdn.fal.media/${uploads.length}.png`, content_type: mime, size_bytes: bytes.length });
        }
        if (pathname === "/fal-submit/" + (submits.length ? upscale.id : model.id)) {
          submits.push(JSON.parse(init.body));
          return Response.json({ request_id: "request-" + submits.length }, { headers: { "x-litellm-response-cost": "0.125" } });
        }
        const app = submits.length === 1 ? "demo/edit" : "demo/upscale";
        const path = "/fal-requests/" + app + "/requests/request-" + submits.length;
        if (pathname === path + "/status") {
          polls.push(pathname);
          return Response.json({ status: status ? status() : "COMPLETED" });
        }
        assert.equal(pathname, path);
        return result ? result() : Response.json({ images: [{ url: "https://cdn.example/files/cat.png", content_type: mime }] });
      },
    },
  };
  const claim = (code, at = now) => {
    now = at;
    return mediaEffects({ code, language }, host, JSON.parse(JSON.stringify(history)));
  };
  return { root, host, claim, history, work, queries, uploads, submits, polls, bookings };
}

test("each paid call parks once and the next call stages the collected output using the exact schema", async () => {
  const f = fixture();
  const first = await f.claim(chain);
  assert.equal(first.state, "parked");
  assert.equal(f.submits.length, 1);
  const second = await f.claim(chain, first.wakeAt);
  assert.equal(second.state, "parked");
  assert.equal(f.submits.length, 2);
  assert.deepEqual(await f.claim(chain, second.wakeAt), {
    state: "ended", output: { run_id: "example", path: "media/final.png", mime, bytes: PNG.length },
  });
  assert.deepEqual(new Uint8Array(await f.work.read("media/final.png")), PNG);
  assert.deepEqual(f.queries, [{}, { q: "Edit", cursor: "more" }, { id: model.id }, { id: model.id }, { id: upscale.id }]);
  assert.deepEqual(f.uploads, [original, PNG]);
  assert.deepEqual(f.submits, [{ frame: "https://cdn.fal.media/1.png" }, { frame: "https://cdn.fal.media/2.png" }]);
  assert.deepEqual(f.bookings.map(([action]) => action), ["admit", "settle", "admit", "settle"]);
  assert.deepEqual(f.history.filter((e) => e.receipt).map((e) => e.receipt.request_id), ["request-1", "request-2"]);
  const answers = f.history.filter((e) => e.type === "answer").map((e) => e.record.result);
  assert.deepEqual(answers[2], { ...model, input_schema });
  assert.doesNotMatch(JSON.stringify(answers), /https:/);
});

test("Python hands the collected file to a second model across separate claims", async () => {
  const f = fixture("python");
  const code = `photo = await media.upload(file_id="photo")
first = await media.run(model="demo/edit", input={"frame":photo})
last = await media.run(model="demo/upscale/v2", input={"frame":first["files"][0]})
return await media.save(file=last["files"][0], path="python.png")`;
  const first = await f.claim(code);
  const second = await f.claim(code, first.wakeAt);
  assert.equal((await f.claim(code, second.wakeAt)).output.path, "media/python.png");
  assert.deepEqual(f.uploads, [original, PNG]);
  assert.equal(f.submits.length, 2);
});


test("paged search preserves the broker note alongside matches and the cursor", async () => {
  const f = fixture();
  assert.deepEqual(await f.claim('return await media.search({q:"Edit"})'), {
    state: "ended", output: { models: [model], next_cursor: "more", loading: false, note: "Partial results" },
  });
});

test("changing the outstanding input on restart cannot poll or resubmit the original request", async () => {
  const f = fixture();
  const code = 'return await media.run({model:"demo/edit",input:{prompt:"first"}})';
  const parked = await f.claim(code);
  assert.equal(parked.state, "parked");
  await assert.rejects(f.claim(code.replace("first", "changed"), parked.wakeAt), /diverged/);
  assert.deepEqual(f.polls, []);
  assert.deepEqual(f.submits, [{ prompt: "first" }]);
  assert.equal(f.bookings.length, 2);
});

// The input field is the model's own and is named; nothing is staged, held, sent or journaled as a job.
for (const [what, frame] of [["an empty value", '""'], ["an http address", '"http://private.example/a.png"'], ["an unknown object", '{asset:"private"}'], ["a disk reference with no path", '{disk_path:""}']]) {
  test(`${what} as a model's file input ends by name, with nothing held, sent or charged`, async () => {
    const f = fixture();
    await assert.rejects(f.claim(`return await media.run({model:"demo/edit",input:{frame:${frame}}})`), (error) => {
      assert.deepEqual(error.reason, { kind: "input_file", why: "form", field: "frame" }, error.message);
      assert.match(error.message, /^The input frame is empty or not in a form .* \{ file_id \}, .* public https:\/\/ address .* nothing was charged for this call\./);
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
    assert.deepEqual([f.uploads, f.submits, f.bookings, f.history.filter((e) => e.type === "job")], [[], [], [], []]);
  });
}

// What the service answers for a file reference: about the file, the caller's; about itself, ours.
for (const [status, why] of [[404, "unreadable"], [422, "unreadable"], [413, "too_large"], [400, undefined], [401, undefined], [403, undefined], [429, undefined], [503, undefined], [504, undefined]]) {
  test(`a file reference the service answers ${status} ends ${why ? "by name" : "as this server's failure"}, with nothing held or sent`, async () => {
    const f = fixture();
    const fetch = f.host.gateway.fetch;
    f.host.gateway.fetch = async (url, init) => new URL(url).pathname === "/grep/fal/upload" ? new Response("private words", { status }) : fetch(url, init);
    await assert.rejects(f.claim('return await media.run({model:"demo/edit",input:{frame:{file_id:"photo"}}})'), (error) => {
      assert.deepEqual(error.reason, why ? { kind: "input_file", why, field: "frame" } : undefined, error.message);
      assert.doesNotMatch(error.message, /private words/);
      return true;
    });
    assert.deepEqual([f.submits, f.bookings], [[], []]);
  });
}

test("revoking access while staging stops the job before admission", async () => {
  const f = fixture();
  f.host.allow = async () => { if (f.uploads.length) throw new Error("access revoked"); };
  await assert.rejects(f.claim('return await media.run({model:"demo/edit",input:{frame:{file_id:"photo"}}})'), /access revoked/);
  assert.deepEqual(f.uploads, [original]);
  assert.deepEqual(f.bookings, []);
  assert.deepEqual(f.submits, []);
});

test("a message cannot request a media launch and admission requires the run's own key and cap", async () => {
  const program = { version: 1, code: "return 1", language: "javascript" };
  const input = { content: "Hello", media_program: program };
  const body = { input, title: "ordinary", place: { mode: "runner" } };
  assert.equal(readLaunchBody(launchBody(body)).mediaProgram, undefined);
  const revision = { id: "rev", kind: "agentic", body: { tools: ["fal"], instructions: "Edit." } };
  const entry = { agent: { id: "agent", name: "Edit" }, revision, version: 1 };
  const deps = {
    runBodyIssues: () => [], pinnedOf: async () => ({ revision, version: 1 }),
    inputIssuesOf: async () => [], explainRun: async issues => issues,
    told: error => error, readyFiles: async () => {}, mediaReady: async () => false,
    fallbackPlace: async () => ({ mode: "runner" }),
  };
  const launch = { media_program: program, input: { content: "Media program" } };
  const capped = { ...launch, max_cost_usd: 1 };
  await assert.rejects(prepareLaunch(deps, entry, capped), /run key and a spending cap/);
  await assert.rejects(prepareLaunch(deps, entry, launch, { ownModelKey: true }), /run key and a spending cap/);
  await assert.rejects(prepareLaunch(deps, entry, capped, { ownModelKey: true }), /live runners/);
});

test("the VM budget survives a lost claim and a paid wait does not consume another pass", async () => {
  const f = fixture();
  const first = await f.claim(chain);
  const passes = () => f.history.filter(e => e.type === "script").length;
  assert.ok(passes() > 0);
  const { allowance } = f.history.findLast(e => e.type === "script");
  f.history.push({ type: "script", remaining: 0, allowance });
  const consumed = passes();
  const waiting = await f.claim(chain, first.wakeAt - 1);
  assert.equal(waiting.state, "parked");
  assert.equal(passes(), consumed);
  const spentAt = finished => error => {
    assert.deepEqual(error.reason, { kind: "time_limit", seconds: allowance / 1000, finished });
    return true;
  };
  const answered = f.history.filter(e => e.type === "answer").length;
  await assert.rejects(f.claim(chain, first.wakeAt), spentAt(answered + 1));
  assert.equal(f.submits.length, 1);
  assert.deepEqual(f.bookings.map(([action]) => action), ["admit", "settle"]);
  // The last of its time runs out inside a pass, before that pass's script can end.
  f.history.push({ type: "script", remaining: 5, allowance });
  await assert.rejects(f.claim(chain, first.wakeAt), spentAt(answered + 1));
});

// Several paid jobs, each with its file saved, then plain calls up to the limit: the call past it is never made, and no
// replay of the stopped program, from its end or from before its last pass, pays for a job again.
test("a program with several paid jobs that passes the call limit keeps every file and one charge a job, resumed too", async () => {
  const f = fixture();
  const jobs = 4;
  const code = `const file = await media.upload({file_id: "photo"})
    for (let i = 1; i <= ${jobs}; i++) {
      const made = await media.run({model: i === 1 ? "demo/edit" : "demo/upscale/v2", input: {frame: file}})
      await media.save({file: made.files[0], path: "shot-" + i + ".png"})
    }
    for (let i = ${1 + 2 * jobs}; i <= ${MEDIA_MAX_CALLS}; i++) await media.list({})
    return "done"`;
  const atLimit = error => {
    assert.deepEqual(error.reason, { kind: "call_limit", limit: MEDIA_MAX_CALLS, finished: MEDIA_MAX_CALLS });
    return true;
  };
  const stopped = async () => {
    assert.equal(f.history.filter(e => e.type === "answer").length, MEDIA_MAX_CALLS);
    assert.equal(f.submits.length, jobs);
    const ids = f.bookings.filter(([action]) => action === "admit").map(([, id]) => id);
    assert.equal(new Set(ids).size, jobs);
    assert.deepEqual(f.bookings, ids.flatMap(id => [["admit", id], ["settle", id, 0.125]]));
    for (let i = 1; i <= jobs; i++) assert.deepEqual(new Uint8Array(await f.work.read(`media/shot-${i}.png`)), PNG);
  };
  let at;
  for (let i = 0; i < jobs; i++) {
    const waiting = await f.claim(code, at);
    assert.equal(waiting.state, "parked");
    at = waiting.wakeAt;
  }
  await assert.rejects(f.claim(code, at), atLimit);
  await stopped();
  const sent = [f.queries.length, f.uploads.length, f.polls.length];
  await assert.rejects(f.claim(code, at), atLimit);
  // The claim was lost before its last pass was recorded.
  f.history.splice(f.history.findLastIndex(e => e.type === "answer") + 1);
  await assert.rejects(f.claim(code, at), atLimit);
  await stopped();
  assert.deepEqual([f.queries.length, f.uploads.length, f.polls.length], sent);
});

// A run started by a build that recorded no allowance, and allowed 32 calls in 90 s, resumes on this one: its answers
// replay, its used time stays used, and it gets the rest of today's allowance once, however often it is claimed again.
test("a program started under the smaller allowance resumes past its old limit and gains the difference once", async () => {
  const f = fixture();
  const code = `const file = await media.upload({file_id: "photo"})
    await media.run({model: "demo/edit", input: {frame: file}})
    for (let i = 2; i < 40; i++) await media.list({})
    return "done"`;
  const first = await f.claim(code);
  assert.equal(first.state, "parked");
  const allowance = f.history.findLast(e => e.type === "script").allowance;
  const used = 89_000;
  for (const entry of f.history) if (entry.type === "script") delete entry.allowance;
  f.history.push({ type: "script", remaining: 90_000 - used });
  const from = f.history.length;
  assert.deepEqual(await f.claim(code, first.wakeAt), { state: "ended", output: "done" });
  assert.equal(f.history.filter(e => e.type === "answer").length, 40);
  assert.equal(f.submits.length, 1);
  const spent = f.history.slice(from).filter(e => e.type === "script");
  assert.ok(spent[0].remaining <= allowance - used && spent[0].remaining >= allowance - used - 10_000, JSON.stringify(spent[0]));
  assert.ok(spent.every((e, i) => e.allowance === allowance && e.remaining <= allowance - used - Math.floor(i / 2)));
  // Claimed again from its middle, and once more after an entry of the older build: nothing is granted twice.
  const middle = f.history.slice(0, from + spent.length);
  middle.push({ type: "script", remaining: 0 });
  f.history.splice(0, f.history.length, ...middle.filter(e => e.type !== "answer" || e.record.index < 20));
  await assert.rejects(f.claim(code, first.wakeAt), error => error.reason?.kind === "time_limit");
});


test("a transient readiness write recovers on renewal and closing removes the marker", async t => {
  const { store } = await storeOn(t);
  const { settings, runners } = store;
  let attempts = 0;
  const published = Promise.withResolvers();
  const writes = {
    ...settings,
    async put(key, value) {
      if (++attempts === 1) throw new Error("store restarting");
      await settings.put(key, value);
      published.resolve(key);
    },
  };
  const presence = keepPresence(runners, "worker", null, { settings: writes, renewMs: 50 });
  try {
    const key = await Promise.race([published.promise, new Promise((_, reject) => {
      setTimeout(() => reject(new Error("marker not published")), 20_000).unref();
    })]);
    assert.equal(await mediaRunnersReady(runners, settings), true);
    await presence.close();
    assert.equal(await settings.get(key), undefined);
  } finally {
    await presence.close();
  }
});

test("a media start requires a live runner and matching builds across the pool", async () => {
  const settings = { all: async ({ prefix }) => [{ key: prefix + "process", value: "first" }] };
  const ready = (...rows) => mediaRunnersReady({ live: async () => rows }, settings, "current");
  const current = { version: "current", refused: null, runner: "first", incarnation: "process" };
  assert.equal(await ready(current), true);
  assert.equal(await ready({ ...current, incarnation: "replacement" }), false);
  assert.equal(await ready(current, { ...current, runner: "other" }), false);
  assert.equal(await ready(current, { ...current, runner: "other", refused: "offline" }), true);
  assert.equal(await ready(), false);
  assert.equal(await ready({ ...current, refused: "busy" }), false);
  assert.equal(await ready(current, { ...current, version: "earlier" }), false);
});

const twice = `
  const first = await media.run({model:"demo/edit",input:{prompt:"one"}})
  return await media.run({model:"demo/edit",input:{prompt:first.data.text}})
`;

async function durable(t, maxCostUsd = 1, { charge = 0.125, lose = false, refuse = false, log, unread = false, untyped = false, guarded = false, admission, mediaOutcomeHost, limits, grants, defaultTools, code = twice, unpriced = false } = {}) {
  const { store, dir, clock, file } = await storeOn(t);
  const id = "run-1", agentId = "agent-1", revisionId = "rev-1";
  const sealKey = randomBytes(32);
  const origin = "https://gateway.example";
  // `unpriced`: no operator price, and fal's pricing reads fail, so each job is held at the unpriced hold.
  const env = { AGENT_MODEL_BASE_URL: origin, ...(unpriced ? {} : { AGENT_FAL_PRICES: JSON.stringify({ [model.id]: 0.125 }) }) };
  const body = launchBody({
    title: "Media", place: { mode: "runner" }, input: { content: "Media program" }, maxCostUsd: maxCostUsd ?? undefined, limits, defaultTools,
    ...(guarded && { turnRates: limits?.rates ?? { "*": 1 } }),
    ...(admission && { features: { tool_admission_v1: true, ...(guarded ? { turn_budget_v1: true } : {}) } }),
    ...(guarded || admission ? { initialTurnId: "first", hostScope: {
      source: "example", kind: "scope", id: "test", version: "1" } } : {}),
    mediaProgram: { version: 1, language: "javascript", code },
  });
  const launch = readLaunchBody(body);
  if (guarded && !admission) {
    launch.features = { ...launch.features, turn_budget_v1: true };
    store.runs.turnBudget = async () => ({ turnId: "first", baselineSequence: 0, guardUsd: 1000, spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 });
  }
  assert.equal(body.place, undefined, "legacy launch readers require place and cannot dispatch this input");
  assert.deepEqual(body.media_place, { mode: "runner" });
  assert.equal(readLaunchBody({ ...body, place: body.media_place }), undefined);
  assert.equal(readLaunchBody({ ...body, media_program: undefined }), undefined);
  assert.equal(launch.mediaProgram.code, code);
  assert.equal(readLaunchBody({ ...body, media_program: { ...body.media_program, version: 0 } }), undefined);
  await store.agents.create({ id: agentId, name: "Edit" }, { id: revisionId, kind: "agentic", body: {
    instructions: "Edit.", ...(guarded ? { maxCostUsd: 5 } : {}), tools: grants ?? ["fal"], toolSettings: { fal: { models: [model.id] } },
  } });
  await store.runs.create({ id, agentId, revisionId }, {
    body, sealed: sealRunLaunch(sealKey, id, { model: { origin, key: "example-run-key" } }),
  });
  t.mock.method(Date, "now", () => clock.now);
  t.mock.method(FAL_LENGTH_RULES, "inputFor", async () => ({ fields: [{ name: "prompt", required: true }], open: false }));
  const steps = [], calls = [];
  let controller;
  let queued = false;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    calls.push(init.method + " " + pathname);
    assert.equal(init.headers.authorization, "Bearer example-run-key");
    if (pathname === "/fal-models") return Response.json({ models: [model] });
    if (unpriced && pathname.includes("pric")) return new Response("no price", { status: 500 });
    if (pathname === "/fal-submit/demo/edit") {
      steps.push(searchParams.get("media_step"));
      if (refuse) return new Response("invalid request", { status: 422 });
      if (lose) {
        controller.abort();
        throw new Error("lost connection after acceptance");
      }
      assert.equal(JSON.parse(init.body).prompt, steps.length === 1 ? "one" : "two");
      return Response.json({ request_id: "request-" + steps.length }, { headers: { "x-litellm-response-cost": String(charge) } });
    }
    if (pathname === "/fal-requests/media-receipts/" + steps[0]) {
      // An unpriced job the gateway states no charge for: its receipt names none.
      return Response.json({ model: model.id, step: steps[0], request_id: "request-1", usd: unpriced && !charge ? null : charge });
    }
    if (init.method === "PUT") return new Response(null, { status: 202 });
    if (pathname.endsWith("/status")) return Response.json({ status: queued ? "IN_QUEUE" : "COMPLETED" });
    if (unread) return Response.json({ detail: "bad request" }, { status: 400 });
    if (untyped) return Response.json({ file: { url: "https://cdn.example/files/out.bin", content_type: "application/x-unknown" } });
    return Response.json({ text: "two" });
  });
  let claim;
  async function start(cancel = false, beforeStart, deliver, runner = {}) {
    const command = cancel ? await store.command(id, { kind: "cancel" }) : undefined;
    claim = await store.claim(id, "runner-" + clock.now, { leaseMs: 60_000 });
    assert.ok(claim, "a fresh runner claimed the run");
    controller = new AbortController();
    const first = Promise.withResolvers();
    const deps = { store, data: dir, sealKey, env,
      ...(admission ? { mediaOutcomeHost, mediaTools: (_claim, _launch, gateway) => admission(store, claim, launch, clock, gateway) } : {}), ...(log ? { log } : {}), ...runner };
    const factory = (grants || defaultTools) && claim.epoch > 1
      ? await (await import("../dist/runner/harness-loops.js")).resolveRunnerLoop(deps, { keysCounted: true })("pi", launch, id)
      : createMediaLoop(launch, launch.mediaProgram, deps);
    const loop = factory({
      redact: heldRedactor(keepText), journal: (claim) => store.journal(claim), flush: () => store.flush(),
      delivered: first.promise, signal: controller.signal,
    });
    if (guarded && !admission) for (const row of await store.commands(id, 0)) {
      if (row.kind === "raise" && row.takenAt === null) await loop.command(row);
    }
    if (beforeStart) await beforeStart(loop);
    const answer = loop.start(claim);
    if (deliver) await deliver(loop);
    first.resolve();
    if (command) await loop.stop({ kind: "command", commandId: command.id, cancel: true });
    return answer;
  }
  async function release(end) {
    assert.equal(end.state, "parked", JSON.stringify({ end, calls }));
    if (!guarded || end.wakeAt !== undefined) assert.equal(end.again, true);
    await store.release(claim, { state: "parked", wakeAt: end.wakeAt });
    if (end.wakeAt !== undefined) clock.now = end.wakeAt + 1;
  }
  return { start, release, calls, steps, clock, store, file, abort: () => controller.abort(),
    async raise(capUsd) {
      await store.release(claim, { state: "parked" });
      await store.command(id, { kind: "raise", body: { capUsd } });
    },
    reopen: () => store.runs.reopen(id, { kind: "steer", body: { text: "Continue." } }, {
      launchSealed: sealRunLaunch(sealKey, id, { model: { origin, key: "example-run-key" } }),
    }), queue: () => { queued = true; }, complete: () => { queued = false; },
    row: () => store.runs.get(id), entries: () => journalEntries(store.readJournal(id), BACKGROUND_CONTEXT) };
}

test("a runner losing script support after admission explains the failure without sending a job", async (t) => {
  const f = await durable(t);
  const previous = process.env[SCRIPT_JAIL_ENV];
  try {
    delete process.env[SCRIPT_JAIL_ENV];
    const result = await f.start();
    assert.equal(result.state, "failed");
    assert.match(result.error.message, /script jail/);
    assert.equal(result.error.cause, "setup");
    assert.equal(f.steps.length, 0);
  } finally {
    process.env[SCRIPT_JAIL_ENV] = previous;
  }
});

test("losing a claim before parked release preserves its wake, receipt and cumulative cost", async (t) => {
  const f = await durable(t);
  const first = await f.start();
  assert.equal(first.state, "parked", JSON.stringify({ first, calls: f.calls }));
  assert.equal(first.again, true);
  assert.equal((await f.row()).state, "running");
  f.clock.now += 61_000;
  await f.release(await f.start());
  assert.equal((await f.start()).state, "ended");
  assert.equal((await f.row()).costUsd, 0.25);
  assert.equal(f.steps.length, 2);
  assert.equal(new Set(f.steps).size, 2);
  const receipts = (await f.entries()).filter(e => e.kind === "agentrun.media" && e.data.receipt);
  assert.deepEqual(receipts.map(e => e.data.receipt.step), f.steps);
});

// Unpriced gateway jobs in a media program: each is held at the unpriced hold ($3) and sent, and the gateway states no
// charge for it (it absorbs a job it can't price). The job's own submit marks its receipt (unpricedSubmit), and its
// collection books a completed result with no price evidence at $0, as an unpriced tool job's, so its hold leaves the cap:
// for the run's first MEDIA_UNPRICED_MARKS (5) such jobs; later ones keep their hold, so the cap still bounds the run.
// Before, a media step's receipt stayed unknown for good: ten such jobs held the run's whole cap, and the eleventh step
// was refused with "$0.00 available" on a run that had spent nothing.
const ELEVEN = `
  let r = await media.run({model:"demo/edit",input:{prompt:"one"}})
  for (let i = 1; i < 11; i++) r = await media.run({model:"demo/edit",input:{prompt:r.data.text}})
  return { done: r.data.text }
`;
async function drive(f, most = 60) {
  for (let i = 0; i < most; i++) {
    const end = await f.start();
    if (end.state !== "parked") return end;
    await f.release(end);
  }
  throw new Error("the run did not end");
}

test("eleven unpriced media jobs on a $28.60 cap with a $25.79 fal allowance all run: the first five free their holds", async (t) => {
  const limits = { timeUsd: 0, otherUsd: 2.805434, allowances: [{ provider: "fal", usd: 25.791849 }] };
  const f = await durable(t, 28.597283, { unpriced: true, charge: 0, limits, code: ELEVEN });
  const end = await drive(f);
  assert.equal(end.state, "ended", JSON.stringify(end));
  assert.equal(f.steps.length, 11, "every step was admitted and sent");
  assert.equal(new Set(f.steps).size, 11);
  // The first five are booked at $0, what the gateway billed, and free their holds; the six after them keep theirs
  // ($18 of the $28.60 cap), so the run fits.
  const answered = (await f.entries()).filter((e) => e.kind === "agentrun.media" && e.data.type === "answer" && e.data.receipt);
  assert.equal(answered.length, 11);
  assert.deepEqual(answered.map((e) => e.data.receipt.unpricedSubmit === true), [true, true, true, true, true, false, false, false, false, false, false]);
});

// Past the run's five marks, the cap bounds unpriced media work as before: on a $10 cap, five jobs free their holds, the
// next three hold $9, the ninth is admitted at the $1 left, and the tenth is refused at the cap.
test("past its five marks, a run's unpriced media jobs are bounded by its cap", async (t) => {
  const code = `
    let r = await media.run({model:"demo/edit",input:{prompt:"one"}})
    for (let i = 1; i < 12; i++) r = await media.run({model:"demo/edit",input:{prompt:r.data.text}})
    return { done: r.data.text }
  `;
  const f = await durable(t, 10, { unpriced: true, charge: 0, code });
  const end = await drive(f);
  assert.equal(end.state, "failed", JSON.stringify(end));
  assert.equal(end.error.cause, "limit", JSON.stringify(end));
  assert.match(end.error.message, /^Media submission refused\. This step needs a \$0\.01 hold and has \$0\.00 available\./);
  assert.equal(f.steps.length, 9, "five freed, three at $3, the ninth at the $1 left");
  const answered = (await f.entries()).filter((e) => e.kind === "agentrun.media" && e.data.type === "answer" && e.data.receipt);
  assert.equal(answered.filter((e) => e.data.receipt.unpricedSubmit === true).length, 5);
});

test("an unpriced media job whose submit answer was lost keeps its receipt unknown: the gateway's lookup is no mark", async (t) => {
  const f = await durable(t, 28.597283, { unpriced: true, charge: 0, lose: true, code: 'return await media.run({model:"demo/edit",input:{prompt:"one"}})' });
  assert.equal((await f.start()).state, "interrupted");
  f.clock.now += 61_000;
  const end = await drive(f);
  assert.equal(end.state, "ended", JSON.stringify(end));
  // Recovered by the gateway's receipt lookup, which names no charge: that receipt carries no mark.
  assert.equal(f.calls.filter((call) => call.includes("/media-receipts/")).length, 1);
  const receipts = (await f.entries()).filter((e) => e.kind === "agentrun.media" && e.data.receipt);
  assert.ok(receipts.length >= 1, JSON.stringify(receipts));
  assert.ok(receipts.every((e) => e.data.receipt.unpricedSubmit === undefined), JSON.stringify(receipts.map((e) => e.data.receipt)));
  // So its collection books nothing at $0: the job's charge stays unknown, and so does the run's cost.
  assert.notEqual((await f.row()).costUsd, 0);
});

test("a new claim cannot spend past the first job's remaining budget", async (t) => {
  const f = await durable(t, 0.15);
  await f.release(await f.start());
  const result = await f.start(false, async loop => {
    assert.ok("refused" in await loop.command({ kind: "raise", body: { capUsd: 5 } }));
  });
  assert.equal(result.state, "failed");
  assert.equal(result.error.cause, "limit");
  assert.match(result.error.message, /\$0\.125 hold and has \$0\.025 available/);
  assert.equal(f.steps.length, 1);
  assert.equal((await f.row()).costUsd, 0.125);
});

test("cancel an accepted job once, collect its result on wake and block the next job", async (t) => {
  const f = await durable(t);
  await f.release(await f.start());
  f.queue();
  await f.release(await f.start(true));
  f.complete();
  assert.equal((await f.start()).state, "stopped");
  assert.equal(f.steps.length, 1);
  assert.equal((await f.row()).costUsd, 0.125);
  assert.deepEqual(f.calls.filter(s => s.startsWith("PUT")), ["PUT /fal-requests/demo/edit/requests/request-1/cancel"]);
  assert.equal(f.calls.at(-1), "GET /fal-requests/demo/edit/requests/request-1");
});

for (const lose of [false, true]) {
  test("an above-hold " + (lose ? "recovered" : "live") + " settlement stops the script even without another admission", async (t) => {
    const f = await durable(t, 0.15, { charge: 0.25, lose });
    if (lose) {
      assert.equal((await f.start()).state, "interrupted");
      f.clock.now += 61_000;
    } else {
      await f.release(await f.start());
    }
    assert.equal((await f.start()).state, "failed");
    const row = await f.row();
    assert.equal(row.summary, "Media cap exceeded.");
    assert.equal(row.costUsd, 0.25);
    assert.equal(f.steps.length, 1);
    assert.equal(f.calls.filter(s => s.includes("/media-receipts/")).length, Number(lose));
    assert.equal(f.calls.at(-1), "GET /fal-requests/demo/edit/requests/request-1");
  });
}

test("a definite submit refusal books zero and does not look up an ambiguous receipt", async (t) => {
  const f = await durable(t, 1, { refuse: true });
  assert.equal((await f.start()).state, "failed");
  assert.match((await f.row()).summary, /submission refused/);
  assert.equal((await f.row()).costUsd, 0);
  assert.equal(f.calls.some(s => s.includes("/media-receipts/")), false);
});

test("a wake after the original program deadline cannot reset the budget", async () => {
  const f = fixture();
  const parked = await f.claim(chain);
  await assert.rejects(f.claim(chain, parked.wakeAt + 86_400_000), /time exhausted|expired/);
  assert.equal(f.submits.length, 1);
});

test("save cannot traverse a symlink inside the output folder", async () => {
  const f = fixture();
  const outside = mkdtempSync(join(dir, "outside-"));
  mkdirSync(join(f.root, "media"));
  symlinkSync(outside, join(f.root, "media", "alias"));
  const code = chain.replace("final.png", "alias/final.png");
  const a = await f.claim(code);
  const b = await f.claim(code, a.wakeAt);
  await assert.rejects(f.claim(code, b.wakeAt));
  assert.equal(existsSync(join(outside, "final.png")), false);
});

// A model the caller names that the catalog answers with no row for (none, a catalog still loading, or a stale one that
// left it out) is still sent: staged by the input schema fal's OpenAPI states for it and priced as any job is. Only a row that says
// fal retired it, or fal's own answer to the submit, ends the run on the model, each by its name.
const unread = { why: "not read in this test" };
const staged = 'const photo = await media.upload({file_id: "photo"})\nreturn await media.run({model: "demo/edit", input: {frame: photo}})';

function named({ catalog, schema = input_schema, submit } = {}) {
  const f = fixture();
  const reads = [], sent = [], held = [], settled = [];
  f.host.gateway.lengths = {
    ruleFor: async () => unread, sizeFor: async () => unread, worstFor: async () => unread, inputFor: async () => unread,
    schemaFor: async (endpoint) => { reads.push(endpoint); return schema ? { schema } : unread; },
  };
  f.host.paid = {
    admit: async ({ holdUsd, least }) => { held.push(least ? { holdUsd, least: least.usd } : { holdUsd }); return {}; },
    settle: async (_id, usd) => { settled.push(usd); },
  };
  const fetch = f.host.gateway.fetch;
  f.host.gateway.fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === "/fal-models" && searchParams.has("id") && catalog) return catalog();
    if (pathname.startsWith("/fal-submit/")) {
      sent.push(pathname.slice("/fal-submit/".length));
      if (submit) return submit();
    }
    return fetch(url, init);
  };
  return { ...f, reads, sent, held, settled };
}

const row = { ...model, input_schema };
const misses = {
  "holds no row for it": () => Response.json({ models: [], loading: false }),
  "is still loading": () => Response.json({ models: [], loading: true }),
  "is stale and left it out": () => Response.json({ models: [], loading: false, note: "The catalog may be stale." }),
};

test("a priced model with its exact row is held and settled as before, reading no OpenAPI", async () => {
  const f = named({ catalog: () => Response.json({ models: [row] }) });
  assert.equal((await f.claim(staged)).state, "parked");
  assert.deepEqual(f.sent, ["demo/edit"]);
  assert.deepEqual(f.held, [{ holdUsd: 0.25 }]);
  assert.deepEqual(f.settled, [0.125]);
  assert.deepEqual(f.reads, []);
});

for (const [when, catalog] of Object.entries(misses)) {
  test(`a named model whose catalog ${when} is staged by fal's OpenAPI and sent, billed as with its row`, async () => {
    const f = named({ catalog });
    assert.equal((await f.claim(staged)).state, "parked");
    assert.deepEqual(f.reads, ["demo/edit"]);
    assert.deepEqual(f.sent, ["demo/edit"]);
    // Staged as the row's schema stages it: the file went to fal's storage and its URL was sent.
    assert.equal(f.uploads.length, 1);
    assert.match(f.submits[0].frame, /^https:\/\/cdn\.fal\.media\//);
    assert.deepEqual(f.held, [{ holdUsd: 0.25 }]);
    assert.deepEqual(f.settled, [0.125]);
  });
}

test("a deprecated model fal still serves, with a row and no retirement date, is sent as any listed one", async () => {
  const f = named({ catalog: () => Response.json({ models: [{ ...row, note: "deprecated" }] }) });
  assert.equal((await f.claim(staged)).state, "parked");
  assert.deepEqual(f.sent, ["demo/edit"]);
  assert.deepEqual(f.held, [{ holdUsd: 0.25 }]);
  assert.deepEqual(f.settled, [0.125]);
});

test("a named model with no catalog row and no operator price is held at fal's live price for its input", async () => {
  const f = named({ catalog: misses["holds no row for it"] });
  f.host.gateway.prices = undefined;
  f.host.gateway.base = "https://gateway-live.example";
  const fetch = f.host.gateway.fetch;
  f.host.gateway.fetch = async (url, init) => new URL(url).pathname === "/fal-pricing"
    ? Response.json({ prices: [{ endpoint_id: "demo/edit", unit_price: 0.003, unit: "megapixels", currency: "USD" }] })
    : fetch(url, init);
  const sized = 'return await media.run({model: "demo/edit", input: {prompt: "a zebra", image_size: "square_hd", num_images: 2}})';
  assert.equal((await f.claim(sized)).state, "parked");
  assert.deepEqual(f.sent, ["demo/edit"]);
  // square_hd is one megapixel, two images at $0.003 each; settled at the gateway's stated charge.
  assert.equal(f.held.length, 1);
  assert.ok(Math.abs(f.held[0].holdUsd - 0.006) < 1e-9, JSON.stringify(f.held));
  assert.deepEqual(f.settled, [0.125]);
});

// No operator price and no price fal's pricing gives: held at the unpriced hold, booked at the charge the model gateway
// states for the job (what it bills the run's key), else recorded as unknown.
for (const [stated, usd] of [["states its charge", 0.125], ["states none", null]]) {
  test(`an unpriced named model with no catalog row is sent and booked at the gateway's charge where it ${stated}`, async () => {
    const f = named({
      catalog: misses["holds no row for it"],
      submit: () => Response.json({ request_id: "request-1" }, usd ? { headers: { "x-litellm-response-cost": String(usd) } } : {}),
    });
    f.host.gateway.prices = undefined;
    f.host.gateway.estimate = true;
    const fetch = f.host.gateway.fetch;
    f.host.gateway.fetch = async (url, init) => new URL(url).pathname.includes("pric")
      ? new Response("no price", { status: 500 }) : fetch(url, init);
    assert.equal((await f.claim(staged)).state, "parked");
    assert.deepEqual(f.sent, ["demo/edit"]);
    assert.equal(f.held.length, 1);
    assert.equal(f.held[0].holdUsd, 3);
    assert.deepEqual(f.settled, [usd]);
  });
}

// The gateway's refusal of a model fal does not serve, in LiteLLM's error shape.
const notServed = (status) => () => Response.json({ error: { message: "fal does not serve it", type: "fal_not_served", param: null, code: String(status) } }, { status });
for (const [why, catalog, submit, kind, sends] of [
  ["a row says fal retired it", () => Response.json({ models: [{ ...row, retires_at: "1970-01-01T00:00:00Z" }] }), undefined, "model_unknown", 0],
  ["the gateway answers 404 fal_not_served to its submit", misses["holds no row for it"], notServed(404), "model_unserved", 1],
  ["the gateway answers 410 fal_not_served to its submit", misses["is still loading"], notServed(410), "model_unserved", 1],
]) {
  test(`a named model ends by its name, never internal, where ${why}`, async () => {
    const f = named({ catalog, submit });
    await assert.rejects(f.claim(staged), (error) => {
      assert.equal(error.reason?.kind, kind, error.message);
      // A refused submit is free for this call only: calls before it may still be charged.
      if (kind === "model_unserved") assert.match(error.message, /No job was made and nothing was charged for this call\./);
      return true;
    });
    assert.equal(f.sent.length, sends);
    // A refused submit makes no job and books nothing.
    assert.deepEqual(f.settled, sends ? [0] : []);
  });
}

// No hold may sit on a job whose gateway is failing: a catalog that does not answer ends the run before any, by name.
for (const [how, answer] of [["answers 503", () => new Response("catalog unavailable", { status: 503 })], ["answers an unreadable page", () => new Response("<html>", { status: 200 })], ["fails to connect", () => { throw new TypeError("fetch failed"); }]]) {
  test(`a catalog that ${how} ends the run as catalog_unavailable, with nothing read, held or sent`, async () => {
    const f = named({ catalog: answer });
    await assert.rejects(f.claim(staged), (error) => {
      assert.equal(error.reason?.kind, "catalog_unavailable", error.message);
      return true;
    });
    assert.deepEqual([f.reads, f.sent, f.held, f.settled], [[], [], [], []]);
  });
}

// A program's own catalog call (media.list, media.search) reads the catalog alone: every other path it would reach is a
// vendor call or a charge, and none may happen.
function looked(answer) {
  const f = named();
  const other = [];
  const fetch = f.host.gateway.fetch;
  f.host.gateway.fetch = async (url, init) => {
    if (new URL(url).pathname === "/fal-models") return answer();
    other.push(new URL(url).pathname);
    return fetch(url, init);
  };
  return { ...f, other };
}

test("media.search({ id }) while the catalog is still loading with no row for it ends as catalog_loading, retryable, with nothing sent", async () => {
  const f = looked(misses["is still loading"]);
  await assert.rejects(f.claim('return await media.search({id: "demo/edit"})'), (error) => {
    assert.equal(error.reason?.kind, "catalog_loading", error.message);
    assert.equal(mediaRunError(error.reason)?.retryable, true);
    assert.match(error.message, /still loading/);
    return true;
  });
  assert.deepEqual([f.other, f.reads, f.sent, f.held, f.settled], [[], [], [], [], []]);
});

test("media.search({ id }) for a model a loaded catalog has no row for still ends as model_unknown", async () => {
  for (const answer of [misses["holds no row for it"], misses["is stale and left it out"]]) {
    const f = looked(answer);
    await assert.rejects(f.claim('return await media.search({id: "demo/edit"})'), (error) => {
      assert.equal(error.reason?.kind, "model_unknown", error.message);
      return true;
    });
    assert.deepEqual([f.other, f.sent, f.held], [[], [], []]);
  }
});

test("media.search({ id }) while the catalog is still loading returns the model's row where it has one", async () => {
  const f = looked(() => Response.json({ models: [row], loading: true }));
  const end = await f.claim('return await media.search({id: "demo/edit"})');
  assert.equal(end.state, "ended");
  assert.equal(end.output.id, "demo/edit");
});

// list, search({ q }) and search({ id }) against a catalog that does not answer end by name, never internal.
for (const [how, answer] of [["answers 503", () => new Response("catalog unavailable", { status: 503 })], ["answers an unreadable page", () => new Response("<html>", { status: 200 })], ["fails to connect", () => { throw new TypeError("fetch failed"); }]]) {
  for (const call of ['media.list({})', 'media.search({q: "edit"})', 'media.search({id: "demo/edit"})']) {
    test(`${call} against a catalog that ${how} ends as catalog_unavailable, with nothing sent`, async () => {
      const f = looked(answer);
      await assert.rejects(f.claim(`return await ${call}`), (error) => {
        assert.equal(error.reason?.kind, "catalog_unavailable", error.message);
        assert.equal(mediaRunError(error.reason)?.retryable, true);
        return true;
      });
      assert.deepEqual([f.other, f.sent, f.held], [[], [], []]);
    });
  }
}

// Each way the catalog can fail, by whether the same call may go through in a moment. One that does not answer for now
// ends retryable as catalog_unavailable; one that refuses the call ends as catalog_refused, and one that rejects the
// call's query (a stale cursor, a search field it does not take) as catalog_query, neither retryable, with no "run
// again" in its words. Only a refusal sends the reader to the operator; a rejected query is the program's to change.
// Either way nothing is held or sent.
const big = "x".repeat(300 * 1024);
const failing = {
  catalog_unavailable: {
    "answers 500": () => new Response("down", { status: 500 }),
    "answers 503": () => new Response("down", { status: 503 }),
    "answers 429": () => new Response("slow down", { status: 429 }),
    "answers 408": () => new Response("timed out", { status: 408 }),
    "answers an unreadable page": () => new Response("<html>", { status: 200 }),
    "answers a page with no models": () => Response.json({ loading: false }),
    "answers 200 with no body": () => new Response(null, { status: 200 }),
    "fails to connect": () => { throw new TypeError("fetch failed"); },
    "times out": () => { throw new DOMException("The operation timed out.", "TimeoutError"); },
  },
  catalog_refused: {
    "answers 401": () => new Response("no", { status: 401 }),
    "answers 403": () => new Response("no", { status: 403 }),
    "answers 404": () => new Response("no", { status: 404 }),
    "states a page larger than a call takes": () => new Response(big, { status: 200, headers: { "content-length": String(big.length) } }),
    "sends a page larger than a call takes": () => new Response(big, { status: 200 }),
  },
  catalog_query: {
    "answers 400": () => new Response("bad cursor", { status: 400 }),
    "answers 422": () => new Response("bad field", { status: 422 }),
  },
};
const operator = { catalog_unavailable: false, catalog_refused: true, catalog_query: false };
for (const [kind, ways] of Object.entries(failing)) {
  for (const [how, answer] of Object.entries(ways)) {
    for (const code of ['return await media.search({id: "demo/edit"})', 'return await media.list({})',
      'return await media.run({model: "demo/edit", input: {prompt: "a cat"}})']) {
      test(`${code.match(/media\.\w+/)[0]} against a catalog that ${how} ends as ${kind}`, async () => {
        const f = looked(answer);
        await assert.rejects(f.claim(code), (error) => {
          assert.equal(error.reason?.kind, kind, error.message);
          const said = mediaRunError(error.reason);
          assert.equal(said?.retryable, kind === "catalog_unavailable");
          assert.equal(/run again/i.test(said?.message ?? ""), kind === "catalog_unavailable", said?.message);
          assert.equal(/operator/i.test(said?.message ?? ""), operator[kind], said?.message);
          if (kind === "catalog_query") assert.match(said.message, /first page/);
          return true;
        });
        assert.deepEqual([f.other, f.reads, f.sent, f.held], [[], [], [], []]);
      });
    }
  }
}

// A run with no key for the media gateway, or not on the gateway route, is refused the same way, with no call made.
for (const [why, unset] of [["no key", (gateway) => { gateway.key = () => undefined; }], ["no gateway route", (gateway) => { gateway.route = "direct"; }]]) {
  test(`media.search({ id }) for a run with ${why} ends as catalog_refused, with no call made`, async () => {
    const f = looked(() => Response.json({ models: [row] }));
    let asked = 0;
    const fetch = f.host.gateway.fetch;
    f.host.gateway.fetch = async (url, init) => { asked++; return fetch(url, init); };
    unset(f.host.gateway);
    await assert.rejects(f.claim('return await media.search({id: "demo/edit"})'), (error) => {
      assert.equal(error.reason?.kind, "catalog_refused", error.message);
      assert.equal(mediaRunError(error.reason)?.retryable, false);
      return true;
    });
    assert.equal(asked, 0);
  });
}

// A 404 that does not say fal does not serve the model (a gateway without the submit route) is the server's, never the
// model's: it is not named as one the caller should change. It ends as this server's refusal (gateway_refused), of the
// class `platform`, and says its status on the runner's log.
test("a bare 404 to the submit stays the server's refusal, not the model's", async () => {
  const f = named({ catalog: misses["holds no row for it"], submit: () => new Response("Not Found", { status: 404 }) });
  await assert.rejects(f.claim(staged), (error) => {
    assert.deepEqual(error.reason, { kind: "gateway_refused" }, error.message);
    assert.equal(mediaFailureCause(error.reason), "platform");
    assert.equal(error.refusedAs, "The gateway refused the media submission (404). No job was made.");
    assert.match(error.message, /^Media submission refused/);
    return true;
  });
  assert.deepEqual([f.sent, f.settled], [["demo/edit"], [0]]);
});

test("with no catalog row and no OpenAPI schema, a prompt is sent and a file field ends by name with nothing sent", async () => {
  const prompt = named({ catalog: misses["holds no row for it"], schema: null });
  assert.equal((await prompt.claim('return await media.run({model: "demo/edit", input: {prompt: "a cat"}})')).state, "parked");
  assert.deepEqual(prompt.sent, ["demo/edit"]);
  assert.deepEqual(prompt.submits, [{ prompt: "a cat" }]);

  // A file given as an asset, as a file reference in a field no name marks, or as a link: none is staged or sent.
  for (const code of [staged, 'return await media.run({model: "demo/edit", input: {frame: {file_id: "photo"}}})',
    'return await media.run({model: "demo/edit", input: {frame: "https://example.com/cat.png"}})']) {
    const file = named({ catalog: misses["holds no row for it"], schema: null });
    await assert.rejects(file.claim(code), (error) => {
      assert.equal(error.reason?.kind, "model_schema", error.message);
      return true;
    });
    // Only the program's own media.upload reaches fal's storage; staging the run's input uploads nothing.
    assert.deepEqual([file.sent, file.held, file.uploads.length], [[], [], code === staged ? 1 : 0], code);
  }
});

const once = `
  const photo = await media.upload({file_id: "photo"})
  const first = await media.run({model: "demo/edit", input: {frame: photo}})
  return await media.save({file: first.files[0], path: "once.png"})
`;

test("an output refused on collection ends the run there as a typed failure, its reason journaled, never collected again", async () => {
  const lines = [];
  // The file host answers a page where fal named an image: refused, and refused the same on any later collection.
  let downloads = 0;
  const guard = { ...web(), fetchImpl: async () => (downloads++, new Response("<!doctype html><p>gone</p>", { status: 200, headers: { "content-type": "image/png" } })) };
  const f = fixture("javascript", { guard, log: (line) => lines.push(line) });
  const end = await f.claim(once);
  assert.equal(end.state, "parked", "parked on its submit");
  const error = await f.claim(once, end.wakeAt).then(() => assert.fail("ended"), (thrown) => thrown);
  assert.deepEqual(error.reason, { kind: "output_unsaved" });
  assert.equal(error.message, mediaRunError({ kind: "output_unsaved" }).message);
  assert.deepEqual(error.detail, ["refused: the host says image/png, but the bytes are not image/png"]);
  assert.equal(downloads, 1, "one collection, one download");
  const jobs = f.history.filter((entry) => entry.type === "job" && entry.job.unsaved);
  assert.deepEqual(jobs.map((entry) => [entry.job.saveFailures, entry.job.unsaved]), [[1, error.detail]]);
  assert.deepEqual(lines, [], "nothing parked");
  assert.doesNotMatch(JSON.stringify([jobs, error.detail]), /https?:|cdn\.example/);
});

test("an output whose download failed is collected again on a later claim, and its file lands", async () => {
  const lines = [];
  let downloads = 0;
  const served = web();
  const guard = { ...served, fetchImpl: async (url) => (++downloads === 1 ? new Response("busy", { status: 503, headers: { "content-type": "text/plain" } }) : served.fetchImpl(url)) };
  const f = fixture("javascript", { guard, log: (line) => lines.push(line) });
  let end = await f.claim(once);
  assert.equal(end.state, "parked", "parked on its submit");
  end = await f.claim(once, end.wakeAt);
  assert.equal(end.state, "parked", "parked again: its download failed");
  assert.deepEqual(f.history.filter((entry) => entry.type === "job" && entry.job.unsaved).map((entry) => [entry.job.saveFailures, entry.job.unsaved]), [[1, ["error: the host answered 503"]]]);
  assert.match(lines[0], /media run example job 2 collected again later \(1 of 3\): unsaved=\["error: the host answered 503"\]/);
  assert.deepEqual(await f.claim(once, end.wakeAt), { state: "ended", output: { run_id: "example", path: "media/once.png", mime, bytes: PNG.length } });
  assert.deepEqual(new Uint8Array(await f.work.read("media/once.png")), PNG);
  assert.equal(f.submits.length, 1, "collected, never sent again");
});

test("an output whose download keeps failing ends the run as a typed failure on its fourth collection", async () => {
  const guard = { ...web(), fetchImpl: async () => new Response("busy", { status: 503, headers: { "content-type": "text/plain" } }) };
  const f = fixture("javascript", { guard });
  let end = await f.claim(once);
  for (let n = 1; n <= 3; n++) {
    end = await f.claim(once, end.wakeAt);
    assert.equal(end.state, "parked", `collection ${n} parks`);
  }
  await assert.rejects(f.claim(once, end.wakeAt), (error) => error.reason?.kind === "output_unsaved");
  assert.deepEqual(f.history.filter((entry) => entry.type === "job" && entry.job.unsaved).map((entry) => entry.job.saveFailures), [1, 2, 3, 4]);
  assert.equal(f.submits.length, 1);
});

test("failed result reads and failed saves are counted apart: four reads made again leave all three saves", async () => {
  // fal's result reads 503 four times (each made again, failures 1 to 4 of at most 5), then answers; its output's download
  // then fails every time. The saves get their own three tries: the run ends output_unsaved on the fourth save.
  let reads = 0;
  const result = () => (++reads <= 4 ? new Response("busy", { status: 503 }) : Response.json({ images: [{ url: "https://cdn.example/files/cat.png", content_type: mime }] }));
  const guard = { ...web(), fetchImpl: async () => new Response("busy", { status: 503, headers: { "content-type": "text/plain" } }) };
  const f = fixture("javascript", { result, guard });
  let end = await f.claim(once);
  for (let n = 1; n <= 7; n++) {
    end = await f.claim(once, end.wakeAt);
    assert.equal(end.state, "parked", `claim ${n} parks`);
  }
  await assert.rejects(f.claim(once, end.wakeAt), (error) => error.reason?.kind === "output_unsaved");
  const jobs = f.history.filter((entry) => entry.type === "job" && entry.job.request_id);
  assert.deepEqual(jobs.map((entry) => [entry.job.failures ?? 0, entry.job.saveFailures ?? 0]).slice(-8),
    [[1, 0], [2, 0], [3, 0], [4, 0], [4, 1], [4, 2], [4, 3], [4, 4]]);
  assert.equal(reads, 8, "four failed reads, then one read for each of the four saves");
  assert.equal(f.submits.length, 1);
});

test("a failed result read after a failed save keeps the save's count", async () => {
  // A save fails, then the next collection's read fails: the read's park carries the save's count on, so the saves left
  // are two, not three again.
  let reads = 0;
  const result = () => (++reads === 2 ? new Response("busy", { status: 503 }) : Response.json({ images: [{ url: "https://cdn.example/files/cat.png", content_type: mime }] }));
  const guard = { ...web(), fetchImpl: async () => new Response("busy", { status: 503, headers: { "content-type": "text/plain" } }) };
  const f = fixture("javascript", { result, guard });
  let end = await f.claim(once);
  for (let n = 1; n <= 4; n++) end = await f.claim(once, end.wakeAt);
  await assert.rejects(f.claim(once, end.wakeAt), (error) => error.reason?.kind === "output_unsaved");
  const jobs = f.history.filter((entry) => entry.type === "job" && entry.job.request_id);
  assert.deepEqual(jobs.map((entry) => [entry.job.failures ?? 0, entry.job.saveFailures ?? 0]).slice(-5), [[0, 1], [1, 1], [1, 2], [1, 3], [1, 4]]);
});

// A read that failed on its way (pi-browser public-fetch.ts unreadError) is no refusal: the same file may read whole on a
// later collection, so the job is collected again, as after any failed download, and the run ends output_unsaved (the
// platform's, media-loop.ts) on the fourth. A refusal (a private address) still ends the run on the first.
const short = PNG.subarray(0, 100);
const unreadReads = [
  ["a body that ends short of its stated length", () => ({ ...web(), fetchImpl: async () => new Response(short, { status: 200, headers: { "content-type": "image/png", "content-length": String(PNG.length) } }) }),
    `error: the file ended at ${short.length} of the ${PNG.length} bytes its host stated`],
  ["a name that resolves to no address", () => ({ ...web(), lookup: async () => [] }), "error: cdn.example resolved to no address"],
];
for (const [what, guardOf, reason] of unreadReads) {
  test(`an output whose download meets ${what} is collected again three times, then ends the run output_unsaved`, async () => {
    const lines = [];
    const served = guardOf();
    let reads = 0;
    const guard = { ...served, lookup: async (host) => (reads++, served.lookup(host)) };
    const f = fixture("javascript", { guard, log: (line) => lines.push(line) });
    let end = await f.claim(once);
    assert.equal(end.state, "parked", "parked on its submit");
    for (let n = 1; n <= 3; n++) {
      end = await f.claim(once, end.wakeAt);
      assert.equal(end.state, "parked", `collection ${n} parks`);
    }
    const error = await f.claim(once, end.wakeAt).then(() => assert.fail("ended"), (thrown) => thrown);
    assert.deepEqual(error.reason, { kind: "output_unsaved" });
    assert.deepEqual(error.detail, [reason]);
    assert.equal(reads, 4, "four collections, four downloads");
    assert.deepEqual(f.history.filter((entry) => entry.type === "job" && entry.job.unsaved).map((entry) => entry.job.saveFailures), [1, 2, 3, 4]);
    assert.deepEqual(lines.map((line) => line.match(/collected again later \((\d) of 3\)/)?.[1]), ["1", "2", "3"]);
    assert.equal(f.submits.length, 1, "collected, never sent again");
  });

  test(`an output whose download meets ${what} once lands on the next collection`, async () => {
    const failing = guardOf();
    const served = web();
    // Each collection looks its host up once: the first meets the failure, every later one the file whole.
    let lookups = 0;
    const guard = { lookup: (host) => (++lookups === 1 ? failing : served).lookup(host), fetchImpl: (url, init) => (lookups === 1 ? failing : served).fetchImpl(url, init) };
    const f = fixture("javascript", { guard });
    let end = await f.claim(once);
    end = await f.claim(once, end.wakeAt);
    assert.equal(end.state, "parked", "parked again: its download failed");
    assert.deepEqual(f.history.filter((entry) => entry.type === "job" && entry.job.unsaved).map((entry) => [entry.job.saveFailures, entry.job.unsaved]), [[1, [reason]]]);
    assert.deepEqual(await f.claim(once, end.wakeAt), { state: "ended", output: { run_id: "example", path: "media/once.png", mime, bytes: PNG.length } });
    assert.deepEqual(new Uint8Array(await f.work.read("media/once.png")), PNG);
  });
}

test("an output on a host that resolves to a private address is refused on the first collection, never collected again", async () => {
  let reads = 0;
  const PRIVATE = "10.0.0.5"; // key-gate: denylist the private address a name resolves to, which the guard must refuse
  const guard = { ...web(), lookup: async () => (reads++, [PRIVATE]) };
  const f = fixture("javascript", { guard });
  const end = await f.claim(once);
  const error = await f.claim(once, end.wakeAt).then(() => assert.fail("ended"), (thrown) => thrown);
  assert.deepEqual([error.reason, error.detail], [{ kind: "output_unsaved" }, ["refused: cdn.example is not a public host"]]);
  assert.equal(reads, 1);
});

test("a failed save, then a pending answer, then a failed save, ... ends the run on the fourth save, the save count kept through each pending park", async () => {
  // fal's status alternates: COMPLETED (the result is read and its output's download fails), then IN_PROGRESS (pending).
  // The pending park starts the read count again, never the save count: four downloads in all, then output_unsaved.
  let statuses = 0, downloads = 0;
  const status = () => (++statuses % 2 === 1 ? "COMPLETED" : "IN_PROGRESS");
  const guard = { ...web(), fetchImpl: async () => (downloads++, new Response("busy", { status: 503, headers: { "content-type": "text/plain" } })) };
  const f = fixture("javascript", { status, guard });
  let end = await f.claim(once);
  let error;
  for (let n = 0; n < 20 && !error; n++) {
    end = await f.claim(once, end.wakeAt).catch((thrown) => (error = thrown, end));
  }
  assert.equal(error?.reason?.kind, "output_unsaved", "the run ends");
  assert.equal(downloads, 4, "four saves made, never more");
  const jobs = f.history.filter((entry) => entry.type === "job" && entry.job.request_id);
  assert.deepEqual(jobs.map((entry) => entry.job.saveFailures ?? 0).filter((count, i, all) => count !== all[i - 1]), [0, 1, 2, 3, 4]);
  // The pending parks (no unsaved words: made from the intent) between the saves carry the count on.
  assert.deepEqual(jobs.filter((entry) => entry.job.unsaved === undefined && entry.job.saveFailures !== undefined).map((entry) => entry.job.saveFailures), [1, 2, 3]);
  assert.equal(f.submits.length, 1);
});

test("a PNG fal calls image/jpeg lands under its bytes' type across separate claims, and the program saves it", async () => {
  const f = fixture("javascript", { result: () => Response.json({ images: [{ url: "https://cdn.example/files/cat.png", content_type: "image/jpeg" }] }) });
  // Each claim starts from the journal alone, as a new runner's would.
  let end = await f.claim(once);
  assert.equal(end.state, "parked");
  end = await f.claim(once, end.wakeAt);
  assert.deepEqual(end, { state: "ended", output: { run_id: "example", path: "media/once.png", mime, bytes: PNG.length } });
  assert.deepEqual(new Uint8Array(await f.work.read("media/once.png")), PNG);
  assert.equal(f.history.some((entry) => entry.type === "job" && entry.job.unsaved), false);
});

test("a media run that fails on an unexpected error says on the runner's log what threw and where, by its run id", async (t) => {
  const lines = [];
  // The job's result answers a refusal no later read changes: its collection throws, of no kind the host names.
  const f = await durable(t, 1, { log: (line) => lines.push(line), unread: true });
  await f.release(await f.start());
  const result = await f.start();
  assert.equal(result.state, "failed", JSON.stringify(result));
  assert.equal(result.error.cause, "internal");
  assert.doesNotMatch(result.error.message, /collection failed/, "the run's error says the host's sentence alone");
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.match(lines[0], /^media run run-1 failed: cause=internal kind=none error=Error: Media collection failed\. The submitted job has a receipt and was not sent again\. at=.*driveMediaJob/);
  assert.doesNotMatch(lines[0], /https?:/);
});

test("a media run whose output is refused fails as the platform's, its run error typed and its reason on the runner's log", async (t) => {
  const lines = [];
  const f = await durable(t, 1, { log: (line) => lines.push(line), untyped: true });
  await f.release(await f.start());
  const result = await f.start();
  assert.equal(result.state, "failed", JSON.stringify(result));
  assert.equal(result.error.cause, "platform");
  assert.equal(result.error.message, mediaRunError({ kind: "output_unsaved" }).message);
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.match(lines[0], /^media run run-1 failed: cause=platform kind=output_unsaved error=Error: fal finished this media job.* unsaved=\["refused: not saved: fal says it is application\/x-unknown/);
  assert.doesNotMatch(lines[0], /https?:|cdn\.example| at=/);
});

async function followUp(t, f) {
  const { raw } = await import("./store-target.mjs");
  const { consumeUsageEndCut } = await import("../dist/store/usage-snapshots.js");
  const { store, clock, file } = f;
  const runId = "run-1", turnId = "first";
  const old = await store.claim(runId, "earlier", { leaseMs: 30000 });
  await store.runs.update(old, { state: "ended", summary: "Done.", costUsd: 0 });
  const end = await store.runs.get(runId);
  const usage = store.usageSnapshots;
  for (const source of ["compute_time", "browser_time", "journal", "tools", "gateway"]) {
    const sample = { runId, turnId, source, revision: (await usage.head(runId)).sequence + 1, claimEpoch: end.epoch,
      observedThrough: new Date(end.endedAt).toISOString(), complete: true, lines: [] };
    if (source.endsWith("_time")) assert.equal(await usage.recordTimeSample(sample), "stored");
    else await usage.recordSource({ ...sample, unmatched: [], ...(source === "gateway" ? { validUntil: new Date(clock.now + 5000).toISOString() } : {}) });
  }
  const tx = await raw(file);
  try {
    await tx.exec("BEGIN");
    await consumeUsageEndCut(tx, { runId, turnId, completedTurn: end.epoch + "." + end.endedAt, nextTurnId: "second" });
    await tx.exec("COMMIT");
  } finally {
    await tx.close();
  }
  await f.reopen();
}

for (const status of ["pending", "empty", "fit", "raise", "raise_limits", "balance_during_budget", "wrong_turn", "follow_up"]) {
  const balanceDuringBudget = status === "balance_during_budget";
  const raising = status === "raise" || status === "raise_limits";
  const scenario = status === "fit" ? "pause_budget until room returns" : status;
  test("protected media loop keeps the original input through " + scenario, async t => {
    const { capOf, runnerLedger } = await import("../dist/runner/runner-ledger.js");
    const inputs = [], sends = [], decisions = [];
    let budgetAvailable = false;
    const limits = status === "raise_limits" ? { timeUsd: 0, otherUsd: 0.1, allowances: [] } : undefined;
    const mediaOutcomeHost = { async toolOutcome(e) { return { call_id: e.call_id, sequence: e.sequence }; } };
    const f = await durable(t, raising ? 0.1 : 1, { limits, mediaOutcomeHost, log: value => t.diagnostic(value), async admission(store, claim, launch, clock) {
      const cap = capOf(launch.maxCostUsd, await store.commands(claim.runId, 0));
      const key = { host_scope: launch.hostScope, run_id: claim.runId, claim_epoch: claim.epoch,
        turn_id: status === "wrong_turn" ? "other" : status === "follow_up" ? "second" : "first" };
      const until = new Date(clock.now + 60_000).toISOString();
      return {
        key, journal: store.toolAdmissions, runner: runnerLedger(store, claim, launch.maxCostUsd), now: () => clock.now, roomRevision: () => 1,
        read: async () => ({ turnId: key.turn_id, stopped: false, complete: true, usageSequence: 1,
          capRemainingMicros: Math.round(cap * 1e6), validUntil: until }),
        adapter: {
          async preflight(k, model, input) {
            inputs.push(input);
            return { call_id: k.call_id, carrier: "fal", provider: "fal", operation: model, route: "gateway",
              input_digest: "a".repeat(64), quote_id: "quote-" + inputs.length, quote_basis: "live",
              provider_micros: 125000, estimated: false, valid_until: until };
          },
          async dispatchTool(c) {
            sends.push(c);
            return [{ ...key, decision_id: c.decision_id, call_id: c.call_id, input_digest: c.input_digest, quote_id: c.quote_id,
              outcome: "accepted", record_id: "accept", provider_request_id: "provider-01" }];
          },
        },
        host: {
          async assessTool(c) {
            decisions.push(c);
            const ok = raising ? c.cap_remaining_micros >= 125000
              : status === "fit" ? budgetAvailable : decisions.length > 1 || status === "follow_up";
            return { decision_id: c.decision_id, room_revision: 1, valid_until: until, coverage_status: ok || balanceDuringBudget || raising ? "fit" : status,
              rated_cost_micros: 125000, rated_cash_micros: 125000, covered_provider_micros: 0,
              provider_ceiling_micros: ok ? 125000 : 0, reserved_provider_micros: ok ? 125000 : 0 };
          },
          ...mediaOutcomeHost,
        },
      };
    } });
    if (status === "follow_up") {
      await followUp(t, f);
      assert.equal((await f.start()).state, "parked");
      assert.deepEqual(sends.map(c => c.turn_id), ["second"]);
      assert.equal((await f.entries()).find(e => e.kind === "agentrun.media").data.turn_id, "second");
      return;
    }
    const end = await f.start();
    assert.equal(sends.length, 0);
    if (status === "wrong_turn") return assert.equal(inputs.length, 0);
    assert.equal(end.state, "parked");
    if (raising) {
      assert.equal((await f.entries()).at(-1).data.reason, "pause_budget");
      await f.release(end);
      const body = { capUsd: 5, ...(limits && { limits: { time_usd: 0, other_usd: 5 } }) };
      const raise = await f.store.command("run-1", { kind: "raise", body });
      const deliver = async loop => {
        assert.ok("refused" in await loop.command({ ...raise, kind: "steer" }));
        assert.ok("refused" in await loop.command({ ...raise, body: { capUsd: 0.05 } }));
        if (limits) assert.ok("refused" in await loop.command({ ...raise, body: { ...body, capUsd: 6 } }));
        assert.deepEqual(await loop.command(raise), { taken: true });
      };
      const next = limits ? await f.start(false, undefined, deliver) : await f.start(false, deliver);
      const taken = (await f.store.commands("run-1", 0)).find(row => row.id === raise.id);
      assert.notEqual(taken.takenAt, null);
      assert.equal(taken.refused, null);
      assert.equal((await f.entries()).find(e => e.kind === "agentrun.raise").data.capUsd, 5);
      assert.deepEqual(decisions.map(c => c.cap_remaining_micros), [100000, 5000000]);
      assert.equal(decisions[0].call_id, decisions[1].call_id);
      assert.deepEqual(sends, [decisions[1]]);
      assert.equal(next.state, "parked");
      return;
    }
    if (status === "empty" || balanceDuringBudget) {
      let funding = end;
      if (balanceDuringBudget) {
        assert.equal(end.wakeAt, f.clock.now + 5000);
        await f.release(end);
        await f.store.command("run-1", { kind: "balance_pause", body: { pause_id: "pause", turn_id: "first" } });
        funding = await f.start();
        assert.equal(funding.state, "parked");
        assert.deepEqual([decisions.length, sends.length], [1, 0]);
      }
      assert.equal(funding.wakeAt, undefined);
      const waits = (await f.entries()).filter(e => e.kind === "agentrun.media.wait");
      assert.equal(waits.at(-1).data.reason, "pause_balance");
      return;
    }
    if (status === "fit") {
      // No command arrives. The store's wake queue alone must let a fresh
      // claim assess the same step after room returns.
      let paused = end;
      const delays = [5000, 10000, 20000, 40000, 60000, 60000];
      for (const delay of delays) {
        assert.equal(paused.wakeAt, f.clock.now + delay);
        const waits = (await f.entries()).filter(e => e.kind === "agentrun.media.wait");
        assert.equal(waits.at(-1).data.reason, "pause_budget");
        assert.equal(waits.at(-1).data.wakeAt, paused.wakeAt);
        assert.equal(sends.length, 0);
        await f.release(paused);
        budgetAvailable = waits.length === delays.length;
        paused = await f.start();
      }
      assert.equal(paused.state, "parked");
      assert.equal(decisions.length, delays.length + 1);
      assert.equal(new Set(decisions.map(c => c.decision_id)).size, decisions.length);
      assert.equal(new Set(decisions.map(c => c.call_id)).size, 1);
      assert.deepEqual(sends, [decisions.at(-1)]);
      const accepted = (await f.entries()).findLast(e => e.kind === "agentrun.media" && e.data.type === "job");
      assert.equal(accepted.data.job.request_id, "provider-01");
      assert.equal(accepted.data.job.wakeAt, paused.wakeAt);
      assert.deepEqual(inputs, decisions.map(() => ({ prompt: "one" })));
      assert.equal(f.steps.length, 0);
      return;
    }
    assert.equal(end.wakeAt, f.clock.now + 5000);
    await f.release(end);
    assert.equal((await f.start()).state, "parked");
    assert.deepEqual(inputs, [{ prompt: "one" }, { prompt: "one" }]);
    assert.notEqual(decisions[0].decision_id, decisions[1].decision_id);
    assert.equal(sends.length, 1);
    assert.equal(f.steps.length, 0);
  });
}

const receiptHost = respond => toolHost({ url: "https://example.org/tools", secret: "whsec_" + Buffer.alloc(32, 2).toString("base64") },
  async (_, init) => respond(JSON.parse(init.body).body));

test("protected media refuses setup without a receipt sink before dispatch", async t => {
  let setups = 0;
  const logs = [];
  const f = await durable(t, 1, { admission() { setups++; }, log: line => logs.push(line) });
  assert.equal((await f.start()).state, "failed");
  assert.equal(setups, 0);
  assert.match(logs.join(" "), /receipt sink/);
  assert.deepEqual(f.calls, []);
  assert.ok(!(await f.entries()).some(e => e.data?.type === "job"));
});

// An address whose host can't answer for now: no kind, as any failed download. The runner's next claim asks it again, and
// the job is made and booked once.
for (const status of [408, 425, 429, 500, 503, 504]) {
  test(`an input's address that answers ${status} ends as a failed download, and a later claim sends and books once`, async () => {
    const f = fixture();
    const code = 'return (await media.run({model:"demo/edit",input:{frame:"https://cdn.example/files/cat.png"}})).files[0].mime';
    const guard = f.host.gateway.guard;
    f.host.gateway.guard = { ...guard, fetchImpl: async () => new Response("later", { status }) };
    await assert.rejects(f.claim(code), (error) => {
      assert.deepEqual([error.reason, error.message], [undefined, "Cannot read this media source. Check access and the 50 MiB file limit."]);
      return true;
    });
    assert.deepEqual([f.uploads, f.submits, f.bookings, f.history.filter((e) => e.type === "job")], [[], [], [], []]);
    f.host.gateway.guard = guard;
    const parked = await f.claim(code);
    assert.equal(parked.state, "parked");
    assert.equal((await f.claim(code, parked.wakeAt)).output, mime);
    assert.equal(f.submits.length, 1);
    assert.deepEqual(f.bookings.map(([action]) => action), ["admit", "settle"]);
  });
}

// A protected run journals the call before it reads its input, so its job list has an entry for a file it then refuses.
async function protectedMedia(t, frame, address) {
  const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
  const { mediaJobsOf } = await import("../dist/store-reads/media-jobs.js");
  const asked = [], sent = [];
  const { toolOutcome } = receiptHost(e => Response.json({ call_id: e.call_id, sequence: e.sequence }));
  const f = await durable(t, 1, {
    mediaOutcomeHost: { toolOutcome }, code: `return (await media.run({model:"demo/edit",input:{frame:${JSON.stringify(frame)}}})).data.text`,
    admission(store, claim, launch, clock, gateway) {
      gateway.guard = { lookup: async () => ["93.184.216.40"], fetchImpl: async () => address() };
      const key = { host_scope: launch.hostScope, run_id: claim.runId, claim_epoch: claim.epoch, turn_id: "first" };
      const until = new Date(clock.now + 60000).toISOString();
      return {
        key, journal: store.toolAdmissions, runner: runnerLedger(store, claim, 1), now: () => clock.now, roomRevision: () => 1,
        read: async () => ({ turnId: "first", stopped: false, complete: true, usageSequence: 1, capRemainingMicros: 1000000, validUntil: until }),
        host: { toolOutcome, assessTool: async c => {
          asked.push(c.decision_id);
          return { decision_id: c.decision_id, room_revision: 1, valid_until: until, coverage_status: "fit", rated_cost_micros: 125000,
            rated_cash_micros: 125000, covered_provider_micros: 0, provider_ceiling_micros: 125000, reserved_provider_micros: 125000 };
        } },
        adapter: {
          preflight: async (k, model) => ({ call_id: k.call_id, carrier: "fal", provider: "fal", operation: model, route: "gateway",
            input_digest: "a".repeat(64), quote_id: "quote-one", quote_basis: "live", provider_micros: 125000, estimated: false, valid_until: until }),
          async dispatchTool(c) {
            sent.push({ ...key, decision_id: c.decision_id, call_id: c.call_id, input_digest: c.input_digest, quote_id: c.quote_id,
              outcome: "accepted", provider_request_id: "provider-01", record_id: "accept" });
            return sent;
          },
          lookup: async () => [],
        },
      };
    },
  });
  // The run's own upload of a staged file; every other request is the fixture's.
  const rest = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) => new URL(url).pathname === "/grep/fal/upload"
    ? Response.json({ url: "https://cdn.fal.media/1.png", content_type: mime, size_bytes: PNG.length }) : rest(url, init));
  const schema = t.mock.method(FAL_LENGTH_RULES, "schemaFor", async () => ({ schema: input_schema }));
  return { ...f, asked, sent, schema,
    jobs: async () => mediaJobsOf(await f.entries()).map(({ row }) => [row.status, row.reason]),
    // Nothing assessed, held, sent or booked for the call, and nothing left open.
    async untouched() {
      assert.deepEqual([asked, sent], [[], []]);
      assert.deepEqual((await f.store.settings.get("runner-ledger.run-1"))?.open ?? {}, {});
      assert.equal(await f.store.toolAdmissions.hasUnsettledTools("run-1"), false);
      assert.ok(!f.calls.some(s => s.includes("/fal-submit/")));
      assert.ok(reportedTurns(await f.entries()).every(e => !e.data.usd));
    },
  };
}

for (const restart of [false, true]) {
  test(`a protected run's wrong file input lists its call as refused${restart ? ", also when the runner was lost before it read the input" : ""}`, async t => {
    const f = await protectedMedia(t, "");
    if (restart) {
      f.schema.mock.mockImplementationOnce(async () => { f.abort(); throw new Error("runner lost"); });
      assert.equal((await f.start()).state, "interrupted");
      const [entry, ...others] = (await f.entries()).filter(e => e.data?.type === "job");
      assert.deepEqual([others, entry.data.job.decision_id, entry.data.job.request_id], [[], undefined, undefined]);
      assert.deepEqual(await f.jobs(), [["running", undefined]]);
      f.clock.now += 61000;
    }
    const end = await f.start();
    assert.equal(end.state, "failed");
    assert.match(end.error.message, /^The input frame is empty .* No job was made and nothing was charged for this call\./);
    assert.deepEqual(await f.jobs(), [["refused", "input_file"]]);
    await f.untouched();
  });
}

test("a protected run's input address that answers 503 is no wrong input", async t => {
  const f = await protectedMedia(t, "https://cdn.example/files/cat.png", () => new Response("later", { status: 503 }));
  const end = await f.start();
  assert.deepEqual([end.state, end.error.cause], ["failed", "internal"]);
  assert.doesNotMatch(end.error.message, /input/);
  assert.deepEqual(await f.jobs(), [["unknown", undefined]]);
  await f.untouched();
});

test("a protected run whose runner is lost while its input's address is busy sends and books the job once", async t => {
  let lost = false;
  const f = await protectedMedia(t, "https://cdn.example/files/cat.png", () => {
    if (lost) return new Response(PNG, { headers: { "content-type": mime } });
    lost = true;
    f.abort();
    return new Response("later", { status: 503 });
  });
  assert.equal((await f.start()).state, "interrupted");
  await f.untouched();
  f.clock.now += 61000;
  await f.release(await f.start());
  assert.deepEqual([f.asked.length, f.sent.length], [1, 1]);
  await f.start();
  assert.deepEqual([f.asked.length, f.sent.length, (await f.jobs()).length], [1, 1, 1]);
  // One decision in the ledger, taken by the one job, and no hold of the first claim's beside it.
  const history = await f.store.toolAdmissions.history(f.sent[0]);
  assert.deepEqual(history.map(e => [e.decision_id, e.outcome]), [[f.asked[0], "accepted"]]);
  assert.deepEqual(Object.keys((await f.store.settings.get("runner-ledger.run-1")).open).filter(id => !id.startsWith(f.asked[0])), []);
});

for (const mode of ["extra grants", "default web", "sink", "sink-retry", "tools", "refusal", "no-route", "cancel", "intent", "retirement",
    "reject-lost-403", "reject-lost-422", "reject-live", "reject-no-job", "reject-before-settle", "reject-live-before-settle",
    "rejection", "reject-poll", "reject-403", "reject-crash-403", "reject-crash-422", "cancel-timeout", "cancel-unsent"]) {
  test("protected media recovery after dispatch: " + mode, async t => {
    const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
    const posts = [], logs = [], sent = [];
    let lookups = 0, found = false;
    const conflict = mode === "retirement" || mode === "intent";
    const denied = mode === "rejection" || mode.startsWith("reject-");
    const lost = mode.startsWith("reject-lost") || mode === "reject-live" || mode === "reject-no-job";
    const timeout = mode.startsWith("cancel-");
    let loop, stopped;
    const { toolOutcome } = receiptHost(e => {
      if (mode === "sink-retry" && !found && e.outcome === "metered") return new Response(null, { status: 503 });
      posts.push(e.outcome);
      if (conflict && e.outcome === "unsent") return new Response(null, { status: 409 });
      if (denied) return new Response(null, { status: mode.endsWith("403") ? 403 : 422 });
      return Response.json({ call_id: e.call_id, sequence: e.sequence });
    });
    const f = await durable(t, 1, {
      grants: mode === "extra grants" ? ["fal", "web_search"] : undefined,
      defaultTools: mode === "default web" ? ["web_search", "web_fetch"] : undefined,
      code: denied ? twice : 'return (await media.run({model:"demo/edit",input:{prompt:"one"}})).data.text',
      log: line => logs.push(line), mediaOutcomeHost: { toolOutcome },
      admission(store, claim, launch, clock) {
        const key = { host_scope: launch.hostScope, run_id: claim.runId, claim_epoch: claim.epoch, turn_id: "first" };
        const until = new Date(clock.now + 60000).toISOString();
        return {
          key, journal: store.toolAdmissions, runner: runnerLedger(store, claim, 1), now: () => clock.now, roomRevision: () => 1,
          read: async () => ({ turnId: "first", stopped: false, complete: true, usageSequence: 1, capRemainingMicros: 1000000, validUntil: until }),
          host: { toolOutcome, assessTool: async c => ({ decision_id: c.decision_id, room_revision: 1, valid_until: until,
            coverage_status: "fit", rated_cost_micros: 125000, rated_cash_micros: 125000, covered_provider_micros: 0,
            provider_ceiling_micros: 125000, reserved_provider_micros: 125000 }) },
          adapter: {
            preflight: async (k, model) => ({ call_id: k.call_id, carrier: "fal", provider: "fal", operation: model, route: "gateway",
              input_digest: "a".repeat(64), quote_id: "quote-one", quote_basis: "live", provider_micros: 125000, estimated: false, valid_until: until }),
            async dispatchTool(c) {
              const event = { ...key, decision_id: c.decision_id, call_id: c.call_id, input_digest: c.input_digest, quote_id: c.quote_id };
              sent.push({ ...event, outcome: "accepted", provider_request_id: "provider-01", record_id: "accept" });
              if (lost) throw new Error("submit reply lost");
              if (timeout) {
                const command = await store.command(claim.runId, { kind: "cancel" });
                stopped = loop.stop({ kind: "command", commandId: command.id, cancel: true });
                throw new Error("timeout");
              }
              return conflict ? [{ ...event, outcome: "unsent", reason: "stale_quote", billable: false, record_id: "fal:" + c.decision_id + ":unsent" }] : sent;
            },
            async lookup(candidate) {
              if (lost && !found) {
                assert.equal(candidate.decision_id, sent[0].decision_id);
                if (lookups++ === 0) return [];
                if (lookups === 2) throw new Error("lookup unavailable");
                found = true;
                if (mode === "reject-no-job") {
                  const { provider_request_id, ...event } = sent[0];
                  return [{ ...event, outcome: "not_charged", record_id: "no-job", billable: false }];
                }
                return [sent[0]];
              }
              if ((conflict || timeout) && !found) return [];
              if (mode === "cancel-unsent") {
                const { provider_request_id, ...event } = sent[0];
                return [{ ...event, outcome: "unsent", reason: "gateway_refused", billable: false, record_id: "fal:" + event.decision_id + ":unsent" }];
              }
              if ((conflict || timeout) && !lookups++) return [sent[0]];
              if (!f.calls.some(s => s.endsWith("/provider-01"))) return [];
              return [{ ...sent[0], outcome: "metered", record_id: "meter", actual_provider_micros: 125000 },
                { ...sent[0], outcome: "credited", record_id: "credit", credit_provider_micros: 25000 }];
            },
          },
        };
      },
    });
    if (mode.endsWith("before-settle")) {
      const journal = f.store.toolAdmissions;
      const record = journal.record.bind(journal);
      t.mock.method(journal, "record", async (...args) => {
        const saved = await record(...args);
        if (saved.outcome === "accepted") throw new Error("stopped before local settlement");
        return saved;
      });
    }
    if (mode.startsWith("reject-crash-") || mode === "reject-before-settle" || (lost && mode !== "reject-live")) {
      const journal = f.store.toolAdmissions;
      const park = journal.parkOutcome.bind(journal);
      const saved = t.mock.method(journal, "parkOutcome", async (event, status) => {
        await park(event, status);
        f.abort();
        // Fence the old writer before it can journal the handle and failedCall.
        f.clock.now += 61000;
        assert.ok(await f.store.claim("run-1", "replacement", { leaseMs: 60000 }));
      });
      assert.equal((await f.start()).state, "interrupted");
      assert.equal(saved.mock.callCount(), 1);
      saved.mock.restore();
      const intent = (await f.entries()).findLast(e => e.data?.type === "job").data;
      assert.equal(intent.failedCall, undefined);
      assert.equal(intent.job.request_id, undefined);
      assert.equal(intent.job.decision_id, sent[0].decision_id);
      assert.deepEqual(await journal.rejectedCalls(sent[0]), [sent[0].call_id]);
      f.clock.now += 61000;
    }
    const childCharges = async () => reportedTurns(await f.entries()).filter(e => e.kind === "runner.turn").map(e => e.data.usd);
    if (mode === "reject-live-before-settle") await f.release(await f.start());
    if (lost) {
      if (mode === "reject-live") await f.release(await f.start());
      for (const ms of [5000, 10000]) {
        const wait = await f.start();
        assert.equal(wait.state, "parked");
        assert.equal(wait.wakeAt, f.clock.now + (mode === "reject-live" ? 2 * ms : ms));
        assert.equal((await f.row()).endedAt, null);
        assert.equal(await f.store.toolAdmissions.hasUnsettledTools("run-1"), true);
        const { open } = await f.store.settings.get("runner-ledger.run-1");
        assert.equal(open[sent[0].decision_id + ":0"]?.usd, 125000);
        assert.deepEqual(await childCharges(), [null]);
        assert.deepEqual(posts, ["uncertain"]);
        assert.equal(sent.length, 1);
        await f.release(wait);
      }
      if (mode === "reject-no-job") {
        const end = await f.start();
        assert.equal(end.state, "failed");
        assert.equal(end.error.cause, "platform");
        assert.deepEqual((await f.store.toolAdmissions.history(sent[0])).map(e => e.outcome), ["uncertain", "not_charged"]);
        assert.equal(await f.store.toolAdmissions.hasUnsettledTools("run-1"), false);
        assert.deepEqual(await childCharges(), [0]);
        assert.deepEqual((await f.store.settings.get("runner-ledger.run-1")).open, {});
        assert.deepEqual(posts, ["uncertain"]);
        assert.equal(sent.length, 1);
        assert.ok(!f.calls.some(s => s.includes("/fal-requests/")));
        return;
      }
    }
    const first = await f.start(false, value => { loop = value; });
    if (timeout) {
      await stopped;
      assert.equal(first.state, "parked");
      assert.equal((await f.row()).endedAt, null);
      assert.ok((await f.store.commands("run-1", 0))[0].takenAt);
    }
    if (conflict || timeout) assert.equal(first.wakeAt, f.clock.now + 5000);
    await f.release(first);
    if (conflict || timeout) {
      for (const ms of [10000, 20000, 40000, 60000, 60000]) {
        const wait = await f.start();
        assert.equal(wait.wakeAt, f.clock.now + ms);
        await f.release(wait);
      }
      assert.deepEqual(posts, [timeout ? "uncertain" : "unsent"]);
    }
    if (["tools", "cancel", "intent", "refusal", "no-route"].includes(mode)) {
      const mediaTools = mode === "refusal" ? async () => { throw new Error("private configuration"); }
        : mode === "no-route" ? async () => undefined : undefined;
      for (const ms of [5000, 10000, 20000, 40000, 60000, 60000]) {
        const wait = await f.start(mode === "cancel" && ms === 5000, undefined, undefined, { mediaOutcomeHost: undefined, mediaTools });
        assert.equal(wait.state, "parked");
        assert.equal(wait.wakeAt, f.clock.now + ms);
        assert.equal((await f.row()).endedAt, null);
        await f.release(wait);
      }
      assert.equal(logs.filter(s => s.includes("run-1") && s.includes("unavailable")).length, 6);
      assert.ok(!logs.some(s => s.includes("private configuration")));
      if (mode === "cancel") assert.ok((await f.store.commands("run-1", 0))[0].takenAt);
    }
    if (conflict || timeout) {
      found = true;
      if (mode === "cancel-unsent") {
        assert.equal((await f.start()).state, "stopped");
        assert.deepEqual(posts, ["uncertain", "unsent"]);
        assert.equal(sent.length, 1);
        assert.equal((await f.store.toolAdmissions.lookup(sent[0])).state, "unsent");
        return;
      }
      await f.release(await f.start());
    }
    if (mode === "reject-poll") {
      f.queue();
      await f.release(await f.start());
      f.complete();
    }
    if (mode === "sink-retry") {
      const retry = await f.start(false, undefined, undefined, { mediaOutcomeHost: undefined });
      assert.equal(retry.wakeAt, f.clock.now + 5000);
      await f.release(retry);
      const saved = f.calls.slice();
      const wait = await f.start(false, undefined, undefined, { mediaOutcomeHost: undefined, mediaTools: undefined });
      assert.equal(wait.wakeAt, f.clock.now + 10000);
      assert.equal(logs.filter(s => s.includes("run-1") && s.includes("unavailable")).length, 1);
      assert.deepEqual(f.calls, saved);
      await f.release(wait);
      found = true;
    }
    const end = await f.start(false, undefined, undefined, mode === "sink" ? { mediaOutcomeHost: undefined } : {});
    assert.equal(end.state, denied ? "failed" : mode === "cancel" || timeout ? "stopped" : "ended");
    if (denied) assert.equal(end.error.cause, "platform");
    assert.equal(sent.length, 1);
    assert.equal(f.calls.filter(s => s.endsWith("/provider-01")).length, 1);
    const outcomes = [...(timeout || lost ? ["uncertain"] : []), "accepted", "metered", "credited"];
    assert.deepEqual(posts, [...(conflict ? ["unsent"] : []), ...(denied ? [outcomes[0]] : outcomes)]);
    if (mode.endsWith("403")) await assert.rejects(f.store.toolAdmissions.lookup(sent[0]), { status: 403 });
    assert.deepEqual((await f.store.toolAdmissions.history(sent[0])).map(e => e.outcome), outcomes);
    if (lost || mode.endsWith("before-settle")) {
      const history = await f.store.toolAdmissions.history(sent[0]);
      assert.equal(history.reduce((n, r) => n + (r.actual_provider_micros ?? 0) - (r.credit_provider_micros ?? 0), 0), 100000);
      assert.deepEqual(await childCharges(), [0]);
      assert.equal((await f.entries()).filter(e => e.kind === "runner.charge").length, 1);
    } else {
      assert.deepEqual((await f.entries()).filter(e => e.kind === "runner.turn").map(e => e.data.usd), [0]);
    }
  });
}

for (const scenario of ["503", "cancel", "setup", "crash", "abort", "403", "422", "ack", "408", "425", "429",
    "cancel-rejected", "mixed-422", "mixed-ack", "mixed-refresh", "mid-cancel", "mid-retry", "mid-rejected",
    "crash-403", "crash-422", "mixed-crash", "mid-crash"]) {
  test("final media receipts survive an outage without another collection: " + scenario, async t => {
    const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
    const sent = [], delivered = [], logs = [];
    let lookups = 0, failure = 503, setups = 0;
    const mixed = scenario.startsWith("mixed-");
    const crashAfterDenial = scenario.startsWith("crash-") || scenario === "mixed-crash";
    const mid = scenario.startsWith("mid-");
    let rejections = 0;
    const { toolOutcome } = receiptHost(e => {
      if (failure && e.outcome !== "accepted") {
        if (failure === "abort") f.abort();
        if (failure === "ack") return Response.json({ call_id: e.call_id, sequence: e.sequence + 1 });
        if (failure === "mixed" || (scenario === "mixed-refresh" && sent.length === 2)) {
          if (e.call_id === sent[1].call_id) {
            rejections++;
            return scenario !== "mixed-ack" ? new Response(null, { status: 422 })
              : Response.json({ call_id: e.call_id, sequence: e.sequence + 1 });
          }
          return new Response(null, { status: 503 });
        }
        return new Response(null, { status: failure === "abort" ? 503 : failure });
      }
      delivered.push(e);
      return Response.json({ call_id: e.call_id, sequence: e.sequence });
    });
    const f = await durable(t, 1, {
      code: mixed ? twice : 'return (await media.run({model:"demo/edit",input:{prompt:"one"}})).data.text',
      log: message => logs.push(message),
      mediaOutcomeHost: { toolOutcome },
      admission(store, claim, launch, clock) {
        if (++setups > 2 && scenario === "setup") throw new Error("Media route unavailable.");
        const key = { host_scope: launch.hostScope, run_id: claim.runId, claim_epoch: claim.epoch, turn_id: "first" };
        const until = new Date(clock.now + 60000).toISOString();
        return {
          key, journal: store.toolAdmissions, runner: runnerLedger(store, claim, 1), now: () => clock.now, roomRevision: () => 1,
          read: async () => ({ turnId: "first", stopped: false, complete: true, usageSequence: 1, capRemainingMicros: 1000000, validUntil: until }),
          adapter: {
            async preflight(k, model) {
              return { call_id: k.call_id, carrier: "fal", provider: "fal", operation: model, route: "gateway",
                input_digest: "a".repeat(64), quote_id: "quote-" + setups, quote_basis: "live", provider_micros: 125000, estimated: false, valid_until: until };
            },
            async dispatchTool(c) {
              const receipt = { ...key, decision_id: c.decision_id, call_id: c.call_id, input_digest: c.input_digest,
                quote_id: c.quote_id, provider_request_id: "provider-0" + (sent.length + 1) };
              sent.push(receipt);
              if (mid && sent.length === 1) {
                const { provider_request_id, ...event } = receipt;
                return [{ ...event, outcome: "unsent", reason: "stale_quote", billable: false, record_id: "fal:" + c.decision_id + ":unsent" }];
              }
              return [{ ...receipt, outcome: "accepted", record_id: "accept" }];
            },
            async lookup(c) {
              if (++lookups % 2) return [];
              const event = sent.find(s => s.call_id === c.call_id);
              return [{ ...event, outcome: "metered", record_id: "meter", actual_provider_micros: 125000 },
                { ...event, outcome: "credited", record_id: "credit", credit_provider_micros: 25000 }];
            },
          },
          host: {
            async assessTool(c) {
              return { decision_id: c.decision_id, room_revision: 1, valid_until: until, coverage_status: "fit",
                rated_cost_micros: 125000, rated_cash_micros: 125000, covered_provider_micros: 0,
                provider_ceiling_micros: 125000, reserved_provider_micros: 125000 };
            },
            toolOutcome,
          },
        };
      },
    });
    const history = async () => (await f.entries()).filter(e => e.kind === "agentrun.media" || e.kind === "agentrun.media.wait");
    const receipts = f.store.toolAdmissions;
    async function interruptAfterDenial() {
      // Stop after the terminal reply commits, before the next wait or end.
      const park = receipts.parkOutcome.bind(receipts);
      const saved = t.mock.method(receipts, "parkOutcome", async (event, status) => {
        await park(event, status);
        f.abort();
      });
      const interrupted = await f.start();
      assert.equal(interrupted.state, "interrupted");
      assert.equal(saved.mock.callCount(), 1);
      saved.mock.restore();
      assert.equal((await f.row()).endedAt, null);
      f.clock.now += 61000;
    }
    if (mid) {
      failure = 429;
      for (const ms of [5000, 10000, 20000, 40000, 60000, 60000]) {
        const park = await f.start(scenario === "mid-cancel" && ms === 10000);
        assert.equal(park.wakeAt, f.clock.now + ms);
        assert.equal(sent.length, 1);
        await f.release(park);
      }
      if (scenario === "mid-crash") {
        failure = 422;
        await interruptAfterDenial();
        failure = 0;
        const resumed = await f.start();
        assert.equal(resumed.state, "failed");
        assert.equal(resumed.error.cause, "platform");
        assert.equal(sent.length, 1);
        assert.deepEqual(delivered, []);
        return;
      }
      failure = scenario === "mid-rejected" ? 422 : 0;
      const next = await f.start();
      if (scenario === "mid-cancel") {
        assert.equal(next.state, "stopped");
        assert.deepEqual(delivered.map(e => e.outcome), ["unsent"]);
        assert.equal(sent.length, 1);
        return;
      }
      assert.equal(next.state, failure ? "failed" : "parked");
      assert.deepEqual(delivered.map(e => e.outcome), failure ? [] : ["unsent", "accepted"]);
      assert.equal(sent.length, failure ? 1 : 2);
      return;
    }
    await f.release(await f.start());
    if (mixed) await f.release(await f.start());
    if (scenario === "crash") {
      const flush = f.store.flush.bind(f.store);
      t.mock.method(f.store, "flush", async () => {
        await flush();
        if ((await history()).at(-1)?.data.type === "delivery") f.abort();
      });
    }
    const waiting = await f.start();
    if (scenario === "crash") {
      f.store.flush.mock.restore();
      assert.equal(waiting.state, "interrupted");
      assert.ok(!(await f.entries()).some(e => e.kind === "agentrun.media.delivery"));
      f.clock.now += 61000;
    } else {
      assert.equal(waiting.wakeAt, f.clock.now + 5000);
      await f.release(waiting);
    }
    assert.equal((await f.row()).endedAt, null);
    assert.deepEqual((await receipts.pending(sent[0])).map(e => e.record_id),
      mixed && scenario !== "mixed-refresh" ? ["meter", "credit", "meter", "credit"] : ["meter", "credit"]);
    const reads = f.calls.slice();
    const saved = await history();
    assert.equal(saved.filter(e => e.data.type === "answer").length, mixed && scenario !== "mixed-refresh" ? 2 : 1);
    assert.equal(saved.at(-1).data.type, "delivery");
    assert.equal(saved.at(-1).data.turn_id, "first");
    if (scenario === "503") {
      assert.equal(lookups, 2, "meter and credit appeared on the final refresh");
      assert.ok(reads.some(line => line.endsWith("/provider-01")), "the result was already read");
    }
    if (scenario === "abort") failure = "abort";
    if (mixed) failure = "mixed";
    if (["408", "425", "429"].includes(scenario)) failure = Number(scenario);
    if (crashAfterDenial) {
      if (!mixed) failure = Number(scenario.slice("crash-".length));
      await interruptAfterDenial();
      assert.deepEqual((await receipts.pending(sent[0])).map(e => e.call_id), mixed ? [sent[0].call_id, sent[0].call_id] : []);
    }
    const retry = crashAfterDenial ? undefined : await f.start(scenario === "cancel");
    assert.equal((await f.row()).endedAt, null);
    if (scenario === "abort") {
      assert.equal(retry.state, "interrupted");
      assert.ok(!logs.some(line => line.includes("media run run-1 failed")));
      f.clock.now += 61000;
    } else if (!crashAfterDenial) {
      assert.equal(retry.state, "parked");
      if (scenario === "cancel") {
        const [command] = await f.store.commands("run-1", 0);
        assert.ok(command.takenAt);
        assert.equal(command.refused, null);
        assert.equal((await history()).at(-1).data.type, "cancel");
      }
      if (scenario === "503") assert.equal(retry.wakeAt, f.clock.now + 10000);
      await f.release(retry);
    }
    if (scenario === "503") {
      for (const ms of [20000, 40000, 60000, 60000]) {
        const park = await f.start();
        assert.equal(park.wakeAt, f.clock.now + ms);
        await f.release(park);
      }
    }
    if (mixed) {
      failure = 0;
      assert.equal((await f.start()).state, "failed");
      assert.equal(rejections, 1);
      assert.deepEqual(delivered.filter(e => e.call_id === sent[0].call_id).map(e => e.outcome), ["accepted", "metered", "credited"]);
      assert.deepEqual(delivered.filter(e => e.call_id === sent[1].call_id).map(e => e.outcome), ["accepted"]);
      assert.equal((await receipts.pending(sent[0])).length, scenario === "mixed-ack" ? 2 : 0);
      assert.deepEqual([sent.length, lookups, setups], [2, 4, 3]);
      assert.deepEqual(f.calls, reads);
      return;
    }
    const permanent = crashAfterDenial || ["403", "422", "ack", "cancel-rejected"].includes(scenario);
    failure = scenario === "ack" ? "ack" : ["403", "422"].includes(scenario) ? Number(scenario) : 0;
    if (scenario === "cancel-rejected") failure = 422;
    const result = await f.start(scenario === "cancel-rejected");
    assert.equal(result.state, permanent ? "failed" : scenario === "cancel" ? "stopped" : "ended");
    const entries = await f.entries();
    const ends = entries.filter(e => e.kind === "agentrun.end");
    assert.equal(ends.length, 1);
    const end = ends[0].data;
    if (permanent) {
      assert.equal(result.error.cause, "platform");
      assert.match(result.error.message, /completed.*receipts/);
      assert.equal((await receipts.pending(sent[0])).length, scenario === "ack" ? 2 : 0);
      assert.deepEqual((await receipts.history(sent[0])).map(e => e.record_id), ["accept", "meter", "credit"]);
    } else {
      if (scenario === "cancel") assert.equal(end.outcome, "cancelled");
      else assert.equal(end.output, "two");
      assert.deepEqual(await f.store.toolAdmissions.pending(sent[0]), []);
      // The host owns the gateway charge. The local booking closes exactly once at zero.
      assert.equal(delivered[1].actual_provider_micros - delivered[2].credit_provider_micros, 100000);
      assert.deepEqual(entries.filter(e => e.kind === "runner.turn").map(e => e.data.usd), [0]);
      assert.equal(end.costUsd, 0);
      assert.equal((await f.row()).costUsd, end.costUsd);
    }
    assert.deepEqual((await history()).filter(e => e.data.type !== "cancel"), saved);
    assert.deepEqual(delivered.map(e => e.record_id), permanent ? ["accept"] : ["accept", "meter", "credit"]);
    assert.deepEqual(f.calls, reads);
    assert.deepEqual([sent.length, lookups, setups], [1, 2, 2]);
  });
}

test("protected media retries an unsent job when a fresh usage cut arrives", async t => {
  const { UsageCutUnavailable } = await import("../dist/store/usage-snapshots.js");
  const f = await durable(t, 1, { guarded: true });
  const error = new UsageCutUnavailable("run-1");
  const failures = [error, Object.assign(new Error(error.message), { name: error.name })];
  t.mock.method(f.store.runs, "turnBudget", async () => { throw failures.shift(); }, { times: 2 });
  for (let i = 0; i < 2; i++) {
    const wait = await f.start();
    assert.equal(wait.state, "parked");
    assert.ok(wait.wakeAt);
    assert.equal(f.steps.length, 0);
    await f.release(wait);
  }
  assert.equal((await f.start()).state, "parked");
  assert.equal(f.steps.length, 1);
});

test("an abort during admission interrupts protected media without a budget pause", async t => {
  const f = await durable(t, 0.15, { guarded: true });
  await f.release(await f.start());
  const read = f.store.runs.turnBudget;
  f.store.runs.turnBudget = async () => { f.abort(); return read(); };
  assert.equal((await f.start()).state, "interrupted");
  assert.equal((await f.entries()).some(e => e.kind === "agentrun.budget"), false);
  assert.equal(f.steps.length, 1);
});

test("protected media waits for a raise and rechecks only the proven unsent job", async (t) => {
  const f = await durable(t, 0.15, { guarded: true });
  await f.release(await f.start());
  const pause = await f.start();
  assert.equal(pause.state, "parked", JSON.stringify(pause));
  assert.equal(f.steps.length, 1);
  const mark = (await f.entries()).find(e => e.kind === "agentrun.budget");
  assert.equal(mark.data.pending.limit, "user");
  assert.equal(mark.data.pending.spent_usd, 0.125);
  await f.raise(0.30);
  const raise = (await f.store.commands("run-1", 0)).find(c => c.kind === "raise");
  await f.release(await f.start(false, loop => loop.command(raise)));
  assert.equal((await f.entries()).filter(e => e.kind === "agentrun.raise").length, 1);
  assert.equal((await f.start()).state, "ended");
  assert.equal(new Set(f.steps).size, 2);
  assert.equal(f.steps.length, 2);
  assert.equal((await f.row()).costUsd, 0.25);
});

for (const mode of ["cap", "cap then provider", "provider", "balance", "cash", "old turn", "paid refusal", "guard", "lookup", "receipt"]) {
  test("keyed media with a turn budget: " + mode, async t => {
    const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
    const { readTurnLimits } = await import("../dist/store/turn-limits.js");
    const sent = [], assessed = [], log = [];
    const mediaOutcomeHost = { async toolOutcome(e) {
      if (mode === "receipt") throw new Error("temporarily unavailable");
      return { call_id: e.call_id, sequence: e.sequence };
    } };
    const runId = "run-1", turnId = "first";
    const cap = mode === "guard" ? null : ["provider", "paid refusal", "lookup", "receipt"].includes(mode) ? 1 : 0.1;
    const limits = cap === null ? undefined : { timeUsd: 0, otherUsd: cap, allowances: [], rates: { fal: 1 } };
    const f = await durable(t, cap, { guarded: true, limits, mediaOutcomeHost, log: line => log.push(line),
      async admission(store, claim, launch, clock) {
        const key = { host_scope: launch.hostScope, run_id: runId, claim_epoch: claim.epoch, turn_id: turnId };
        const until = new Date(clock.now + 60000).toISOString();
        const usage = store.usageSnapshots;
        for (const source of ["journal", "gateway", "tools", "compute_time", "browser_time"]) {
          const sample = { runId, turnId, claimEpoch: claim.epoch, revision: (await usage.head(runId)).sequence + 1,
            source, observedThrough: new Date(clock.now).toISOString(), complete: true, lines: [] };
          if (source.endsWith("_time")) await usage.recordTimeSample(sample);
          else {
            const line = { turnId, provider: "fal", charged_by: "fal", meter: "tools" };
            const lines = source === "gateway" ? [{ ...line, sourceLineId: "charged", billable: true, providerMicros: mode === "guard" ? 999930000 : 30000 }] : [];
            const unmatched = source === "tools" ? [{ ...line, callId: "other", reservedProviderMicros: 20000 }] : [];
            assert.equal(await usage.recordSource({ ...sample, lines, unmatched }), "stored");
          }
        }
        const runner = runnerLedger(store, claim, cap ?? undefined, undefined, undefined, () => store.runs.turnBudget(claim));
        if (mode === "paid refusal" && !assessed.length) {
          const paid = runner.over();
          await paid.admit({ id: "earlier", name: "earlier", holdUsd: 0.9, basis: "quote" });
          await paid.settle("earlier", 0.9);
        }
        return {
          key, journal: store.toolAdmissions, read: readTurnLimits, roomRevision: () => 1, now: () => clock.now, runner,
          adapter: {
            async preflight(k, model, input) {
              assert.equal(input.prompt, "one");
              return { call_id: k.call_id, carrier: "fal", provider: "fal", route: "gateway", operation: model,
                input_digest: "a".repeat(64), quote_id: "quote-" + claim.epoch, quote_basis: "live",
                provider_micros: 125000, estimated: false, valid_until: until };
            },
            async dispatchTool(c) {
              sent.push(c);
              if (mode === "lookup") throw new Error("lost after dispatch");
              const event = { ...key, call_id: c.call_id, decision_id: c.decision_id, input_digest: c.input_digest, quote_id: c.quote_id };
              if (mode === "receipt") return [{ ...event, outcome: "unsent", reason: "stale_quote", billable: false,
                record_id: "fal:" + c.decision_id + ":unsent" }];
              return [{ ...event, outcome: "accepted", record_id: "accept", provider_request_id: "provider-01" }];
            },
          },
          host: { ...mediaOutcomeHost, async assessTool(c) {
            assessed.push(c);
            if (mode === "cap" && assessed.length === 1) {
              // A later cut cannot replace the figures the decision used.
              await usage.recordSource({ runId, turnId, claimEpoch: claim.epoch, revision: c.usage_sequence + 1,
                source: "tools", observedThrough: new Date(clock.now).toISOString(), complete: true, lines: [], unmatched: [] });
            }
            const blocked = Math.min(c.cap_remaining_micros ?? Infinity, c.guard_remaining_micros) < 125000 ||
              mode.includes("provider") && assessed.length < (mode === "provider" ? 2 : 3);
            return { decision_id: c.decision_id, room_revision: 1, valid_until: until,
              coverage_status: mode === "balance" ? "empty" : mode === "cash" ? "positive_shortfall" : "fit",
              rated_cost_micros: 125000, rated_cash_micros: 125000, covered_provider_micros: 0,
              provider_ceiling_micros: blocked ? 0 : 125000, reserved_provider_micros: blocked ? 0 : 125000 };
          } },
        };
      } });
    const first = await f.start();
    const entries = async kind => (await f.entries()).filter(e => e.kind === "agentrun." + kind);
    if (mode === "lookup" || mode === "receipt") {
      assert.equal(sent.length, 1);
      assert.equal(first.state, "parked", log.join(" "));
      assert.equal(first.wakeAt, f.clock.now + 5000);
      assert.equal((await entries("budget")).length, 0);
      assert.equal((await entries("media.wait")).at(-1).data.reason, mode);
      return;
    }
    assert.equal(sent.length, 0);
    if (mode === "cash") {
      assert.equal(first.state, "failed");
      assert.equal((await entries("budget")).length, 0);
      return;
    }
    assert.equal(first.state, "parked", log.join(" "));
    if (mode === "balance" || mode === "provider") {
      assert.equal((await entries("budget")).length, 0);
      assert.equal((await entries("media.wait")).at(-1).data.reason, mode === "balance" ? "pause_balance" : "pause_budget");
      assert.equal(first.wakeAt, mode === "balance" ? undefined : f.clock.now + 5000);
      return;
    }
    assert.equal(first.wakeAt, undefined);
    assert.equal((await entries("media.wait")).length, 0);
    const marks = await entries("budget");
    assert.equal(marks.length, 1);
    const pending = marks[0].data.pending;
    const spent = mode === "guard" ? 999.93 : mode === "paid refusal" ? 0.93 : 0.03;
    assert.deepEqual([pending.spent_usd, pending.held_usd, pending.needs_usd], [spent, 0.02, 0.125]);
    if (mode === "guard") {
      assert.equal(pending.limit, "guard");
      return;
    }
    await f.release(first);
    const body = { capUsd: 2, ceilingUsd: 4, limits: { time_usd: 0, other_usd: 2, rates: { fal: 1 } } };
    const { epoch, state } = await f.row();
    const raise = await f.store.command(runId, { kind: "raise", body }, {
      turnRaise: { expectedTurnId: turnId, epoch, state,
        key: { scope: "turn." + runId, key: "raise", lifetimeMs: null, fingerprint: "raise" },
        acknowledge: () => ({ status: 200, body: {} }) },
    });
    if (mode === "old turn") {
      const head = await f.store.usageSnapshots.head(runId);
      t.mock.method(f.store.usageSnapshots, "head", async () => ({ ...head, turnId: "second" }));
      assert.equal((await f.start(false, loop => loop.command(raise))).state, "failed");
      assert.match(log.join(" "), /Media (turn binding changed|pause does not match the unsent intent)/);
      assert.equal(sent.length, 0);
      assert.equal((await entries("raise")).length, 0);
      return;
    }
    let retry = await f.start(false, async loop => {
      for (const amount of [0.01, 6, 1.0000001]) {
        const invalid = { ...body, capUsd: amount, limits: { ...body.limits, other_usd: amount } };
        assert.ok("refused" in await loop.command({ ...raise, body: invalid }));
      }
      assert.ok("refused" in await loop.command({ ...raise, body: { ...body, limits: { ...body.limits, rates: { fal: 2 } } } }));
      assert.deepEqual(await loop.command(raise), { taken: true });
      await loop.command(raise);
    });
    if (mode === "cap then provider") {
      assert.equal(retry.wakeAt, f.clock.now + 5000);
      assert.equal(sent.length, 0);
      await f.release(retry);
      retry = await f.start();
    }
    assert.equal(retry.state, "parked", log.join(" "));
    assert.equal((await entries("budget")).length, 1);
    const taken = await entries("raise");
    assert.equal(taken.length, 1);
    assert.equal(taken[0].data.pause, String(marks[0].id));
    assert.equal(taken[0].data.ceilingUsd, 4);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].cap_remaining_micros, 1950000);
    assert.equal(sent[0].call_id, assessed[0].call_id);
    assert.notEqual(sent[0].decision_id, assessed[0].decision_id);
    await f.release(retry);
    const after = await f.start(false, async loop => assert.deepEqual(await loop.command(raise), { taken: true }));
    assert.equal(after.state, "parked");
    assert.equal((await entries("raise")).length, 1);
    assert.equal(sent.length, 1);
  });
}
