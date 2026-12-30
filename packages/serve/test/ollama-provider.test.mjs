// Ollama as a model provider (ollama-provider.ts): its models listed live from the Ollama on this machine (OLLAMA_HOST,
// read as the ollama CLI reads it, else 127.0.0.1:11434), each request on its native /api/chat with options.num_ctx the
// model's trained context up to 64k, every time. A model whose /api/show capabilities name `tools` takes them natively;
// any other takes them as text on the runner's translated route. Pi runs them, and so does every harness on Anthropic's
// Messages, on the same translation (messages-wire-ollama.test.mjs), at $0, and their requests never count toward the
// free-model limit (CapModel.local). With no key, the first Ollama model that calls tools is the
// default; any key wins. All against a fake Ollama on loopback (fixtures/fake-ollama.mjs), which counts only its own
// three paths; no real Ollama is asked.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fakeOllama, SYNTH_MODELS } from "./fixtures/fake-ollama.mjs";
import { ephemeralLow, freePort } from "./fixtures/ports.mjs";
import { messagesModule, MESSAGES_MODULE } from "./fixtures/messages-module.mjs";
import { agent, follow, journalOf, scratch, serve, withEnv } from "./support.mjs";
import { offlineOpenRouter } from "./fixtures/offline-openrouter.mjs";

// OpenRouter's public catalog, which a server started without --faux reads, is answered here, off the network.
const openrouter = offlineOpenRouter();

const { chooseModel, hostModel, providerModels, runModels } = await import("../dist/model.js");
const { routeOf } = await import("../dist/runner/model-route.js");
const { factsOf, HARNESS_MODULES_ENV } = await import("../dist/harness-table.js");
const { listOllama, ollamaAsking, ollamaBase, ollamaClock, ollamaForget, ollamaKept, ollamaModels, ollamaShown, OLLAMA_NUM_CTX, OLLAMA_TTL_MS } = await import("../dist/ollama-provider.js");

// The suites turn every Ollama off (support.mjs, OLLAMA_OFF_ENV); this file asks its own fakes alone.
delete process.env.AGENTRUN_SERVE_FAUX_NO_OLLAMA;

const PLAIN = "synth-plain:1b";
const TOOLS = "synth-tools:2b";
/** Every model key the default could come from, and the settings that would put another model first: none of them set. */
const KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "PARTICLE_API_KEY", "AGENT_MODEL", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_BASE_URL", "AGENT_MODEL_API_KEY", "ANTHROPIC_BASE_URL", "AGENTRUN_FREE_MODEL_REQUESTS"];

const READ = { name: "read", description: "Read a file.", input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } };
const REQUEST = { model: "route", max_tokens: 256, stream: true, system: "You review code.", tools: [READ], messages: [{ role: "user", content: "Review a.ts." }] };

/** The Messages events `route`'s own translation answers REQUEST with. */
async function eventsOf(route) {
  const response = await route.fetch(`${route.provider.origin}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(REQUEST) });
  return (await response.text()).split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
}

// A pull ends while a listing asked before it is still under way: the forget after the pull (local-model.ts) must not
// be undone by that listing landing, or the pulled model stays out of the picker for OLLAMA_TTL_MS.
test("a listing asked before ollamaForget answers its caller but is never kept: the next ollamaModels asks again and has the pulled model", async (t) => {
  const pulled = { name: "synth-pulled:3b", capabilities: ["completion", "tools"], family: "synthpulled", context_length: 32_768 };
  const ollama = await fakeOllama(t, { pullable: { [pulled.name]: pulled } });
  const env = { OLLAMA_HOST: ollama.host };
  ollama.slowTags(400);
  const before = ollamaModels(env);
  while (ollama.got.tags < 1) await new Promise((r) => setTimeout(r, 10));
  const pull = await fetch(`${ollama.url}/api/pull`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: pulled.name }) });
  assert.match(await pull.text(), /"success"/);
  ollamaForget(env);
  assert.ok(!(await before).some((m) => m.name === pulled.name), "the listing from before the pull answers as it was");
  ollama.slowTags(0);
  const after = await ollamaModels(env);
  assert.ok(after.some((m) => m.name === pulled.name), JSON.stringify(after.map((m) => m.name)));
  assert.equal(ollama.got.tags, 2, "asked again after the forget");
});

test("providerModels lists exactly the chat models the Ollama here lists, from /api/tags and /api/show; a down Ollama lists none and throws nothing", async (t) => {
  const ollama = await fakeOllama(t);
  const models = await providerModels({ OLLAMA_HOST: ollama.host });
  const listed = models.getModels("ollama");
  assert.deepEqual(listed.map((model) => model.id), [PLAIN, TOOLS], "the fake's two chat tags, in its order; the embedding model is no chat model");
  assert.equal(ollama.got.tags, 1);
  assert.deepEqual(ollama.got.show, SYNTH_MODELS.map((model) => model.name), "each tag's capabilities asked of /api/show");
  const [plain, tools] = listed;
  assert.equal(plain.toolsAs, "text", "no `tools` capability: tools as text");
  assert.equal(tools.toolsAs, undefined, "a `tools` capability: native");
  assert.equal(tools.reasoning, true, "a `thinking` capability reasons");
  assert.equal(plain.reasoning, false);
  assert.ok(listed.every((model) => model.api !== "openai-responses" && model.api !== "anthropic-messages" && model.baseUrl === ollama.url));
  assert.deepEqual([plain.cost, tools.cost], [{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }], "$0");
  assert.ok(await models.getAuth(plain), "keyless: it runs with no key");

  const down = await providerModels({ OLLAMA_HOST: `127.0.0.1:${await freePort()}` });
  assert.deepEqual(down.getModels("ollama"), [], "nothing listening: no ollama models");
  assert.ok(down.getModels("openai").length > 0, "and every other provider as before");
});

test("a down address listed first leaves the next port-0 fake Ollama its own listing: the fake's models, asked of it", async (t) => {
  const down = await providerModels({ OLLAMA_HOST: `127.0.0.1:${await freePort()}` });
  assert.deepEqual(down.getModels("ollama"), [], "nothing listening: no ollama models");
  const ollama = await fakeOllama(t);
  const listed = (await providerModels({ OLLAMA_HOST: ollama.host })).getModels("ollama").map((model) => model.id);
  assert.deepEqual(listed, [PLAIN, TOOLS], "the fake's own chat models, never a down address's kept []");
  assert.equal(ollama.got.tags, 1, "the fake was asked");
});

test("a fake Ollama asked for no port takes one below the ephemeral range that this file never handed out before, so no listen(0) and no earlier fake shares its address", async (t) => {
  const low = ephemeralLow();
  const down = await freePort();
  const ports = [];
  for (let i = 0; i < 5; i++) {
    await t.test(`fake ${i}`, async (t2) => ports.push(Number((await fakeOllama(t2)).host.split(":").pop())));
  }
  for (const port of ports) assert.ok(port < low, `port ${port} lies below the ephemeral range, from ${low}`);
  assert.equal(new Set([down, ...ports]).size, ports.length + 1, `every port is new to this file: ${[down, ...ports].join(", ")}`);
});

test("a fake Ollama with no models, listed and closed, leaves the next fake its own listing: the next fake's models, asked of it", async (t) => {
  await t.test("the empty fake", async (t2) => {
    const empty = await fakeOllama(t2, { models: [] });
    assert.deepEqual((await providerModels({ OLLAMA_HOST: empty.host })).getModels("ollama"), [], "the empty fake lists no model");
  });
  const ollama = await fakeOllama(t);
  const listed = (await providerModels({ OLLAMA_HOST: ollama.host })).getModels("ollama").map((model) => model.id);
  assert.deepEqual(listed, [PLAIN, TOOLS], "the fake's own chat models, never a closed fake's kept []");
  assert.equal(ollama.got.tags, 1, "the fake was asked");
});

test("under the model gateway or the faux model, providerModels never asks Ollama and lists no Ollama model", async (t) => {
  const ollama = await fakeOllama(t);
  for (const env of [{ AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1", AGENT_MODEL: "synth-gateway" }, { AGENTRUN_SERVE_FAUX: "1" }]) {
    const models = await providerModels({ OLLAMA_HOST: ollama.host, ...env });
    assert.deepEqual(models.getModels("ollama"), [], Object.keys(env)[0]);
  }
  assert.equal(ollama.got.tags, 0, "the fake was never asked for its tags");
  assert.deepEqual(ollama.got.show, []);
});

test("a listing whose deadline passes while one /api/show is pending keeps the models shown before it", async (t) => {
  const ollama = await fakeOllama(t, { hangOn: (route, body) => route === "show" && body?.model === TOOLS });
  const listed = await listOllama({ OLLAMA_HOST: ollama.host }, { timeoutMs: 300 });
  assert.deepEqual(listed.map((model) => model.name), [PLAIN, "synth-embed:1b"], "the hung one left out, the others kept");
});

test("a run pinned to an Ollama model resolves it with its /api/show alone: a hung /api/tags is never waited on", async (t) => {
  const ollama = await fakeOllama(t, { hangOn: (route) => route === "tags" });
  const env = { OLLAMA_HOST: ollama.host };
  const route = await routeOf(`ollama/${TOOLS}`, env);
  assert.equal(route.like?.contextWindow, 65_536);
  const pinned = await runModels(env, { pinned: { provider: "ollama", modelId: TOOLS } });
  assert.equal(pinned.models.getModel("ollama", TOOLS)?.contextWindow, 65_536);
  assert.equal(ollama.got.tags, 0, "the listing never asked");
  assert.ok(ollama.got.show.length > 0 && ollama.got.show.every((name) => name === TOOLS), JSON.stringify(ollama.got.show));
});

test("a pinned tag's kept entry is reused only while fresh: past OLLAMA_TTL_MS its /api/show is asked again, and num_ctx follows the new context", async (t) => {
  let at = 1_000_000;
  ollamaClock(() => at);
  t.after(() => ollamaClock());
  const models = [{ name: "synth-resized:1b", capabilities: ["completion", "tools"], family: "synthresized", context_length: 16_384 }];
  const ollama = await fakeOllama(t, { models, reply: () => ({ text: "Fine." }) });
  const env = { OLLAMA_HOST: ollama.host };
  const sent = async () => {
    await eventsOf(await routeOf("ollama/synth-resized:1b", env));
    return ollama.got.chat.at(-1).options.num_ctx;
  };
  await ollamaModels(env);
  assert.equal(await sent(), 16_384, "context A, from the kept listing");
  // The model is now one with another context (pulled again, or a Modelfile's num_ctx changed).
  models[0].context_length = 8_192;
  const shown = ollama.got.show.length;
  assert.equal(await sent(), 16_384, "still fresh: the kept entry, no /api/show");
  assert.equal(ollama.got.show.length, shown);
  at += OLLAMA_TTL_MS + 1;
  assert.equal(await sent(), 8_192, "past the TTL: its /api/show asked again, context B sent");
  assert.ok(ollama.got.show.length > shown);
});

test("a start on another provider's model never asks Ollama: an OpenRouter key, the host default or a named model, with an Ollama that never answers", async (t) => {
  const ollama = await fakeOllama(t, { hang: true });
  const env = { OLLAMA_HOST: ollama.host, OPENROUTER_API_KEY: `not-a-secret-${"keyed-start"}` };
  const chosen = await chooseModel(env, undefined, "default", "pi");
  assert.equal(chosen.model?.provider, "openrouter", JSON.stringify(chosen));
  await runModels(env, undefined);
  await runModels(env, "openrouter/openai/gpt-6.1-sol");
  assert.equal(ollama.got.tags, 0, "no listing started, so none awaited");
  assert.deepEqual(ollama.got.show, []);
});

test("the suites' switch, AGENTRUN_SERVE_FAUX_NO_OLLAMA in the process's own environment, turns every Ollama off whatever env a caller passes", async (t) => {
  const ollama = await fakeOllama(t);
  process.env.AGENTRUN_SERVE_FAUX_NO_OLLAMA = "1";
  t.after(() => delete process.env.AGENTRUN_SERVE_FAUX_NO_OLLAMA);
  const env = { OLLAMA_HOST: ollama.host };
  assert.deepEqual(await listOllama(env), []);
  assert.deepEqual((await providerModels(env)).getModels("ollama"), []);
  assert.equal((await runModels(env, `ollama/${TOOLS}`).catch((error) => error)) instanceof Error, true, "a run on it finds no model");
  assert.equal(ollama.got.tags, 0);
  assert.deepEqual(ollama.got.show, []);
});

test("an Ollama cloud model (remote_model and remote_host, run on ollama.com) is never listed, so never local and never the default, even newest and with tools", async (t) => {
  const cloud = { name: "synth-cloud:20b-cloud", remote_model: "synth-cloud:20b", remote_host: "https://ollama.com", capabilities: ["completion", "tools", "thinking"], family: "synthcloud" };
  const ollama = await fakeOllama(t, { models: [cloud, ...SYNTH_MODELS] });
  const env = { OLLAMA_HOST: ollama.host };
  const models = await providerModels(env);
  assert.deepEqual(models.getModels("ollama").map((model) => model.id), [PLAIN, TOOLS], "the cloud model left out");
  assert.equal(hostModel(env, "default", "pi"), `ollama/${TOOLS}`, "the default is the first local model with tools");
  assert.ok(!ollama.got.show.includes(cloud.name), "its tag alone says it is a cloud model: no /api/show for it");
});

test("an Ollama that takes the request and never answers lists nothing once its timeout passes; that answer is never kept fresh, and no caller waits on it again", async (t) => {
  const ollama = await fakeOllama(t, { hang: true });
  const env = { OLLAMA_HOST: ollama.host };
  // Counted where listOllama sends, not where the fake receives: on a loaded machine the 50 ms deadline can abort the
  // request before it reaches the fake, and the answer is the same either way.
  const asked = [];
  const send = (url, init) => (asked.push(new URL(url).pathname), globalThis.fetch(url, init));
  assert.deepEqual(await listOllama(env, { fetch: send, timeoutMs: 50 }), [], "no models, no throw");
  assert.deepEqual(asked, ["/api/tags"], "it was asked once");
  assert.ok(ollama.got.tags <= 1, "and the fake saw at most that one request");
  const models = await providerModels(env);
  assert.deepEqual(models.getModels("ollama"), [], "providerModels takes the kept answer at once");
  assert.ok(ollamaAsking(env), "and asks the stuck Ollama again behind it, never waiting on it");
});

/** A test Ollama, as the process's own fetch (ollamaModels asks with it), for an address no socket is opened to: `mode`
 *  "up" answers /api/tags and /api/show with SYNTH_MODELS, "throws" throws as a missed deadline does, "wrong" answers
 *  /api/tags 200 with no models list (an Ollama mid-load, or something else on its port), "empty" /api/tags with a models
 *  list of none (an Ollama with nothing pulled yet). Counts each path it is asked. */
function testOllama(t) {
  const real = globalThis.fetch;
  const ollama = { mode: "up", tags: 0, show: 0 };
  globalThis.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/api/tags") ollama.tags += 1;
    if (path === "/api/show") ollama.show += 1;
    if (ollama.mode === "throws") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    if (ollama.mode === "wrong" && path === "/api/tags") return Response.json({ error: "loading" });
    if (ollama.mode === "empty" && path === "/api/tags") return Response.json({ models: [] });
    return synthAnswer(url, init);
  };
  t.after(() => void (globalThis.fetch = real));
  return ollama;
}

/** SYNTH_MODELS as a test fetch answers them: /api/tags, and /api/show for the model a request names. */
async function synthAnswer(url, init) {
  if (new URL(url).pathname === "/api/tags") return Response.json({ models: SYNTH_MODELS.map(({ name }) => ({ name })) });
  const model = SYNTH_MODELS.find((m) => m.name === JSON.parse(init.body).model);
  return Response.json({ capabilities: model.capabilities, model_info: { [`${model.family}.context_length`]: model.context_length } });
}

const NAMES = SYNTH_MODELS.map((model) => model.name);
const names = (models) => models.map((model) => model.name);

test("a listing that fails is never kept as fresh: the call after the one that asks again behind it gets the models, not none for OLLAMA_TTL_MS", async (t) => {
  let clock = 1_000_000;
  ollamaClock(() => clock);
  t.after(() => ollamaClock());
  const ollama = testOllama(t);
  const env = { OLLAMA_HOST: "127.0.0.1:59101" };
  ollama.mode = "throws";
  assert.deepEqual(await ollamaModels(env), [], "the first ask fails: none, nothing thrown");
  ollama.mode = "up";
  await ollamaModels(env);
  await ollamaAsking(env);
  assert.equal(ollama.tags, 2, "asked again at once, with no clock moved");
  assert.deepEqual(names(await ollamaModels(env)), NAMES, "the next call has the models");
});

test("a listing with no models is asked again after a few seconds, once and behind its caller; one with models is kept for OLLAMA_TTL_MS", async (t) => {
  let clock = 1_000_000;
  ollamaClock(() => clock);
  t.after(() => ollamaClock());
  const ollama = testOllama(t);
  const env = { OLLAMA_HOST: "127.0.0.1:59105" };
  ollama.mode = "empty";
  assert.deepEqual(await ollamaModels(env), [], "listed: nothing pulled yet");
  ollama.mode = "up";
  clock += 1_000;
  assert.deepEqual(await ollamaModels(env), []);
  assert.equal(ollamaAsking(env), undefined, "a second later: kept, nothing asked");
  clock += 4_000;
  assert.deepEqual(await ollamaModels(env), [], "the kept answer at once");
  assert.deepEqual(await ollamaModels(env), [], "and to the next caller, while the ask is out");
  await ollamaAsking(env);
  assert.equal(ollama.tags, 2, "asked again, once");
  assert.deepEqual(names(await ollamaModels(env)), NAMES, "then the models are there");
  clock += OLLAMA_TTL_MS - 1;
  assert.deepEqual(names(await ollamaModels(env)), NAMES);
  assert.equal(ollamaAsking(env), undefined, "models are kept for OLLAMA_TTL_MS");
  assert.equal(ollama.tags, 2);
});

test("a good listing, then a failed ask: callers keep the good models, and each failed ask is asked again", async (t) => {
  let clock = 1_000_000;
  ollamaClock(() => clock);
  t.after(() => ollamaClock());
  const ollama = testOllama(t);
  const env = { OLLAMA_HOST: "127.0.0.1:59102" };
  assert.deepEqual(names(await ollamaModels(env)), NAMES, "listed");
  clock += OLLAMA_TTL_MS + 1;
  for (const mode of ["throws", "wrong"]) {
    ollama.mode = mode;
    const tags = ollama.tags;
    assert.deepEqual(names(await ollamaModels(env)), NAMES, `${mode}: the kept models at once`);
    await ollamaAsking(env);
    assert.equal(ollama.tags, tags + 1, `${mode}: asked again behind the caller`);
    assert.deepEqual(names(await ollamaModels(env)), NAMES, `${mode}: the good models kept, never none`);
    await ollamaAsking(env);
    assert.equal(ollama.tags, tags + 2, `${mode}: and the failed ask is not fresh: asked again`);
  }
  // A run naming one model reads no failed listing as fresh: its own /api/show is asked.
  ollama.mode = "up";
  const shown = ollama.show;
  assert.equal((await ollamaShown(env, TOOLS))?.name, TOOLS);
  assert.equal(ollama.show, shown + 1, "its own /api/show");
});

test("a refused ask after a good listing keeps no models: a stopped Ollama's models leave the offers, and it is asked again at the next call", async (t) => {
  let clock = 1_000_000;
  ollamaClock(() => clock);
  t.after(() => ollamaClock());
  // An address nothing listens on, listed once by a test fetch, then asked with the real fetch: refused, as a stopped
  // Ollama's address is.
  const env = { OLLAMA_HOST: `127.0.0.1:${await freePort()}` };
  assert.deepEqual(names(await listOllama(env, { fetch: synthAnswer })), NAMES, "listed while it ran");
  assert.deepEqual(await listOllama(env), [], "refused: none, nothing thrown");
  assert.deepEqual(ollamaKept(env), [], "the earlier models are not kept for a refused address");
  assert.deepEqual(await ollamaModels(env), [], "the kept answer, none");
  assert.ok(ollamaAsking(env), "and it is not fresh: asked again behind the caller");
  await ollamaAsking(env);
});

test("a listing whose deadline passes during /api/show is not fresh: the models it missed come with the next ask", async (t) => {
  let clock = 1_000_000;
  ollamaClock(() => clock);
  t.after(() => ollamaClock());
  const ollama = testOllama(t);
  const env = { OLLAMA_HOST: "127.0.0.1:59103" };
  const loading = async (url, init) => {
    if (new URL(url).pathname === "/api/tags") return Response.json({ models: [{ name: TOOLS }] });
    // /api/show held until the listing's own deadline aborts it, as an Ollama loading a model holds it.
    return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
  };
  assert.deepEqual(await listOllama(env, { fetch: loading, timeoutMs: 1 }), [], "no /api/show answered: none");
  assert.deepEqual(await ollamaModels(env), [], "the kept answer at once");
  await ollamaAsking(env);
  assert.equal(ollama.tags, 1, "asked again behind the caller");
  assert.deepEqual(names(await ollamaModels(env)), NAMES, "the next call has the models");
});

test("a model trained on more than 64k runs at 64k: every /api/chat request carries options.num_ctx 65536, and its window is 65536", async (t) => {
  const ollama = await fakeOllama(t, { reply: () => ({ text: "Fine." }) });
  const env = { OLLAMA_HOST: ollama.host };
  const route = await routeOf(`ollama/${TOOLS}`, env);
  assert.equal(route.like?.contextWindow, OLLAMA_NUM_CTX, "pi's session compacts at the context Ollama is asked for");
  await eventsOf(route);
  await eventsOf(route);
  const models = await providerModels(env);
  const model = models.getModel("ollama", TOOLS);
  assert.equal(model.contextWindow, 65_536);
  const side = await models.completeSimple(model, { messages: [{ role: "user", content: "Hi.", timestamp: 0 }] });
  assert.equal(side.stopReason, "stop", side.errorMessage);
  assert.equal(ollama.got.chat.length, 3, "two route turns and one side request");
  for (const body of ollama.got.chat) assert.equal(body.options?.num_ctx, 65_536, JSON.stringify(body.options));
});

test("OLLAMA_CONTEXT_LENGTH, set to a whole number above 0, caps num_ctx and the window below 64k and the trained context; any other value is ignored", async (t) => {
  const ollama = await fakeOllama(t, { reply: () => ({ text: "Fine." }) });
  const capped = { OLLAMA_HOST: ollama.host, OLLAMA_CONTEXT_LENGTH: "32768" };
  const route = await routeOf(`ollama/${TOOLS}`, capped);
  assert.equal(route.like?.contextWindow, 32_768, "the user's own context length, below 64k and the trained 131072");
  await eventsOf(route);
  assert.equal(ollama.got.chat.at(-1).options?.num_ctx, 32_768);
  const models = await providerModels(capped);
  assert.equal(models.getModel("ollama", TOOLS).contextWindow, 32_768);
  assert.equal((await providerModels({ ...capped, OLLAMA_CONTEXT_LENGTH: "50000" })).getModel("ollama", PLAIN).contextWindow, 40_960, "above the trained context: the trained one");
  for (const ignored of ["0", "-1", "lots", "8192.5", ""]) {
    assert.equal((await providerModels({ ...capped, OLLAMA_CONTEXT_LENGTH: ignored })).getModel("ollama", TOOLS).contextWindow, 65_536, `${JSON.stringify(ignored)} ignored`);
  }
});

test("a model trained on less than 64k runs at its own context, in num_ctx and its window alike", async (t) => {
  const ollama = await fakeOllama(t, { reply: () => ({ text: "Fine." }) });
  const env = { OLLAMA_HOST: ollama.host };
  const model = (await providerModels(env)).getModel("ollama", PLAIN);
  assert.equal(model.contextWindow, 40_960);
  const route = await routeOf(`ollama/${PLAIN}`, env);
  assert.equal(route.like?.contextWindow, 40_960);
  await eventsOf(route);
  assert.equal(ollama.got.chat.at(-1).options?.num_ctx, 40_960);
});

test("a model whose /api/show names no context length runs at 64k", async (t) => {
  const ollama = await fakeOllama(t, { models: [{ name: "synth-nolength:1b", capabilities: ["completion", "tools"], family: "synthnolength" }], reply: () => ({ text: "Fine." }) });
  const env = { OLLAMA_HOST: ollama.host };
  assert.equal((await providerModels(env)).getModel("ollama", "synth-nolength:1b").contextWindow, 65_536);
  await eventsOf(await routeOf("ollama/synth-nolength:1b", env));
  assert.equal(ollama.got.chat.at(-1).options?.num_ctx, 65_536);
});

test("a model without the thinking capability that opens its answer with <think> has that part as thinking, up to </think>, as Ollama splits it for a thinking model", async (t) => {
  const texts = ["<think>\n\n</think>\nThe answer.", "<think>\nWeighing it.</think>\n\nThe answer.", "<thinking>kept</thinking> as said.", "A <think> later stays.", "<think>x"];
  const ollama = await fakeOllama(t, { reply: (_body, n) => ({ text: texts[(n - 1) % texts.length] }) });
  const models = await providerModels({ OLLAMA_HOST: ollama.host });
  const ask = async (id) => (await models.completeSimple(models.getModel("ollama", id), { messages: [{ role: "user", content: "Hi.", timestamp: 0 }] })).content.map((block) => [block.type, block.text ?? block.thinking]);
  assert.deepEqual(await ask(PLAIN), [["text", "The answer."]], "an empty think block: no thinking, and no tag in the answer");
  assert.deepEqual(await ask(PLAIN), [["thinking", "Weighing it."], ["text", "The answer."]]);
  assert.deepEqual(await ask(PLAIN), [["text", "<thinking>kept</thinking> as said."]], "<think> alone, no other tag form");
  assert.deepEqual(await ask(PLAIN), [["text", "A <think> later stays."]], "only where the answer opens with it");
  assert.deepEqual(await ask(PLAIN), [["thinking", "x"]], "a tag cut across two chunks (the fake sends each answer in two halves), and none closed by the end");
  assert.deepEqual(await ask(TOOLS), [["text", "<think>\n\n</think>\nThe answer."]], "a thinking model's content is Ollama's own split: left as it is");
});

test("a model without the tools capability gets its tools as text, no `tools` field, and a call in its text comes back a real call; a tools model gets native tools", async (t) => {
  const ollama = await fakeOllama(t, {
    reply: (body) => body.model === PLAIN
      ? { text: 'Reading.\n<function_calls>\n<invoke name="read">\n<parameter name="path" string="true">a.ts</parameter>\n</invoke>\n</function_calls>' }
      : { calls: [{ name: "read", arguments: { path: "b.ts" } }] },
  });
  const env = { OLLAMA_HOST: ollama.host };
  const route = await routeOf(`ollama/${PLAIN}`, env);
  assert.equal(route.provider.api, "anthropic-messages", "the translated route: Messages to the route's own fetch");
  const asText = await eventsOf(route);
  const plainBody = ollama.got.chat.at(-1);
  assert.equal(plainBody.model, PLAIN);
  assert.equal("tools" in plainBody, false, "no tools field");
  assert.equal(plainBody.messages[0].role, "system");
  assert.match(plainBody.messages[0].content, /You review code\.[\s\S]*<functions>\n\{"name":"read"/, "the tools in its system prompt");
  const textUse = asText.find((event) => event.type === "content_block_start" && event.content_block.type === "tool_use");
  assert.equal(textUse?.content_block.name, "read", JSON.stringify(asText));
  assert.equal(asText.find((event) => event.type === "content_block_delta" && event.delta.type === "input_json_delta").delta.partial_json, '{"path":"a.ts"}');
  assert.equal(asText.find((event) => event.type === "message_delta").delta.stop_reason, "tool_use");

  const native = await eventsOf(await routeOf(`ollama/${TOOLS}`, env));
  const toolsBody = ollama.got.chat.at(-1);
  assert.deepEqual(toolsBody.tools?.map((tool) => [tool.type, tool.function.name]), [["function", "read"]], "native tools");
  assert.doesNotMatch(toolsBody.messages[0].content, /<functions>/);
  const nativeUse = native.find((event) => event.type === "content_block_start" && event.content_block.type === "tool_use");
  assert.equal(nativeUse?.content_block.name, "read");
  assert.equal(native.find((event) => event.type === "content_block_delta" && event.delta.type === "input_json_delta").delta.partial_json, '{"path":"b.ts"}');
  assert.equal(native.find((event) => event.type === "message_delta").delta.stop_reason, "tool_use");
});

test("a run on an Ollama model books $0, and its requests never count toward the free-model limit", { timeout: 120_000 }, async (t) => {
  // The limit at 2: a free model's third request would be refused. The run makes four.
  withEnv(t, { AGENTRUN_FREE_MODEL_REQUESTS: "2" }, KEYS);
  const ollama = await fakeOllama(t, { reply: (_body, n) => (n <= 3 ? { calls: [{ name: "lookup", arguments: { n } }], usage: { input: 50, output: 5 } } : { text: "All done.", usage: { input: 60, output: 4 } }) });
  withEnv(t, { OLLAMA_HOST: ollama.host });
  const { api, data } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("local", { model: `ollama/${TOOLS}` }))).status, 201);
  const started = await api("POST", "/agents/local/runs", { input: { content: "Look it up three times." }, max_cost_usd: 1 });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 90_000 });
  const view = (await api("GET", `/runs/${started.body.run_id}`)).body;
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.equal(view.cost?.usd, 0, JSON.stringify(view.cost));
  assert.equal(ollama.got.chat.length, 4, "past the limit of 2, every request was sent");
  const requests = journalOf(data, started.body.run_id).filter((entry) => entry.kind === "runner.request").map((entry) => entry.data);
  assert.equal(requests.length, 4);
  assert.ok(requests.every((request) => request.freeRequest === undefined), "none counted toward the limit");
});

test("an agent's max_requests stops a run on an Ollama model at that many requests: local skips the server's limit alone, never the agent's", { timeout: 120_000 }, async (t) => {
  withEnv(t, {}, KEYS);
  // A model that calls a tool on every answer: with no limit the run would loop until its turns ran out.
  const ollama = await fakeOllama(t, { reply: (_body, n) => ({ calls: [{ name: "lookup", arguments: { n } }], usage: { input: 50, output: 5 } }) });
  withEnv(t, { OLLAMA_HOST: ollama.host });
  const { api, data } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("capped", { model: `ollama/${TOOLS}`, max_requests: 4 }))).status, 201);
  const started = await api("POST", "/agents/capped/runs", { input: { content: "Look it up until told to stop." }, max_cost_usd: 1 });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 90_000 });
  const view = (await api("GET", `/runs/${started.body.run_id}`)).body;
  assert.equal(view.status, "failed", JSON.stringify(view));
  assert.match(String(view.error?.message ?? view.error), /4-request limit/, JSON.stringify(view.error));
  assert.equal(ollama.got.chat.length, 4, "the fifth request was never sent");
  // Told to finish once 3 are left, as a run near the server's limit is: its local requests count down to it.
  assert.doesNotMatch(JSON.stringify(ollama.got.chat[0].messages), /free-model requests? left/, "4 left: not yet");
  assert.match(JSON.stringify(ollama.got.chat[1].messages), /3 free-model requests left in this run/, "after one local request, 3 left");
  const requests = journalOf(data, started.body.run_id).filter((entry) => entry.kind === "runner.request").map((entry) => entry.data);
  assert.ok(requests.every((request) => request.freeRequest === undefined), "none counted toward the server's limit");
});

test("a run on the host default books the Ollama model it ran on: its usage line names ollama and the tag, as the run page reads it", { timeout: 120_000 }, async (t) => {
  withEnv(t, {}, KEYS);
  const ollama = await fakeOllama(t);
  withEnv(t, { OLLAMA_HOST: ollama.host });
  const { api } = await serve(t, { faux: undefined });
  const named = agent("local");
  delete named.definition.model;
  assert.equal((await api("POST", "/agents", named)).status, 201);
  const started = await api("POST", "/agents/local/runs", { input: { content: "Hi." }, max_cost_usd: 1 });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 90_000 });
  const view = (await api("GET", `/runs/${started.body.run_id}`)).body;
  assert.equal(view.status, "completed", JSON.stringify(view.error));
  assert.equal(view.cost.tokens.requests, 1, "the run view's request count, which the run header reads the usage again on");
  assert.equal(ollama.got.chat[0].model, TOOLS, "it ran on the default");
  const usage = (await api("GET", `/runs/${started.body.run_id}/usage`)).body;
  const lines = usage.lines.filter((line) => line.meter === "tokens");
  assert.deepEqual(lines.map((line) => [line.provider, line.model, line.requests, line.usd]), [["ollama", TOOLS, 1, 0]], "provider/model is the id the console labels: ollama/<tag>");
  // The console's $0 receipt shows only for usage it reads as all free (apps/console/src/lib/receipt.ts usageAllFree):
  // a total of $0 with nothing unpriced, and no line above $0, unpriced, or with calls or requests no meter took or time
  // no claim held. A real local run's usage reads so; every receipt test of the console's builds its usage by hand.
  assert.deepEqual([usage.total?.usd, usage.total?.unpriced ?? 0], [0, 0], JSON.stringify(usage.total));
  for (const line of usage.lines) {
    const off = { usd: line.usd, basis: line.basis, unpriced: line.unpriced ?? 0, not_metered_calls: line.not_metered_calls ?? 0, unmetered_requests: line.unmetered_requests ?? 0, unheld_quantity: line.unheld_quantity ?? 0 };
    assert.ok(off.usd === 0 && off.basis !== "unpriced" && !off.unpriced && !off.not_metered_calls && !off.unmetered_requests && !off.unheld_quantity, `a line the receipt would read as not free: ${JSON.stringify(line)}`);
  }
});

test("with no key and Ollama up, the default is the first Ollama model that calls tools, listed in the picker and its free models, on pi and on every harness of a wire the route translates them onto (Anthropic's Messages, a harness module's too; OpenAI's Responses); any key wins", { timeout: 120_000 }, async (t) => {
  withEnv(t, {}, KEYS);
  const ollama = await fakeOllama(t);
  // A harness module on Anthropic's Messages beside the built-ins: offered as they are, by its wire alone.
  const module = messagesModule(await scratch(t));
  const modules = { [HARNESS_MODULES_ENV]: JSON.stringify([module]) };
  withEnv(t, { OLLAMA_HOST: ollama.host });
  const { api } = await serve(t, { faux: undefined, harnessModules: [module] });
  const caps = (await api("GET", "/capabilities")).body;
  assert.equal(caps.models.default, `ollama/${TOOLS}`, JSON.stringify(caps.models));
  assert.equal(caps.models.ready, true);
  const pi = caps.harnesses.find((harness) => harness.id === "pi");
  assert.equal(pi.default_model, `ollama/${TOOLS}`);
  for (const id of [`ollama/${PLAIN}`, `ollama/${TOOLS}`]) {
    assert.ok(pi.models.includes(id), `${id} in pi's models: ${pi.models}`);
    assert.ok(pi.free_models.some((model) => model.id === id), `${id} in pi's free models`);
  }
  assert.equal(pi.free_models.find((model) => model.id === `ollama/${PLAIN}`).context_window, 40_960);
  // Every other harness by its wire, never by its id: on Anthropic's Messages, the same models, free models and default as
  // pi; on OpenAI's Responses (codex, opencode), the same models and free models, and the host's default; on any other,
  // none of them.
  const onMessages = caps.harnesses.filter((h) => h.id !== "pi" && factsOf(modules, h.id)?.wire === "anthropic-messages");
  assert.ok(onMessages.length >= 2 && onMessages.some((h) => h.id === MESSAGES_MODULE), `the harnesses on Messages, the module's among them: ${onMessages.map((h) => h.id)}`);
  for (const harness of onMessages) {
    assert.equal(harness.available, true, `${harness.id}: ${harness.reason}`);
    for (const id of [`ollama/${PLAIN}`, `ollama/${TOOLS}`]) {
      assert.ok(harness.models.includes(id), `${id} in ${harness.id}'s models: ${harness.models}`);
      assert.ok(harness.free_models.some((model) => model.id === id), `${id} in ${harness.id}'s free models: ${JSON.stringify(harness.free_models)}`);
    }
    assert.equal(harness.default_model, `ollama/${TOOLS}`, `${harness.id}'s default`);
    assert.equal(hostModel({ OLLAMA_HOST: ollama.host, ...modules }, "default", harness.id), `ollama/${TOOLS}`, `${harness.id}: the host's default`);
  }
  const onResponses = caps.harnesses.filter((h) => h.id !== "pi" && factsOf(modules, h.id)?.wire === "openai-responses");
  assert.deepEqual(onResponses.map((h) => h.id).sort(), ["codex", "opencode"], "the harnesses on Responses");
  for (const harness of onResponses) {
    for (const id of [`ollama/${PLAIN}`, `ollama/${TOOLS}`]) {
      assert.ok(harness.models.includes(id), `${id} in ${harness.id}'s models: ${harness.models}`);
      assert.ok(harness.free_models.some((model) => model.id === id), `${id} in ${harness.id}'s free models: ${JSON.stringify(harness.free_models)}`);
    }
    assert.equal(hostModel({ OLLAMA_HOST: ollama.host, ...modules }, "default", harness.id), `ollama/${TOOLS}`, `${harness.id}: the host's default`);
  }
  for (const harness of caps.harnesses.filter((h) => h.id !== "pi" && !onMessages.includes(h) && !onResponses.includes(h))) {
    assert.ok(!(harness.models ?? []).some((id) => id.startsWith("ollama/")), `${harness.id}, on ${factsOf(modules, harness.id)?.wire}, never runs an Ollama model`);
    assert.ok(!String(harness.default_model ?? "").startsWith("ollama/"), `${harness.id} has no local default`);
    assert.deepEqual(harness.free_models ?? [], [], `${harness.id} has no free models`);
    assert.equal(hostModel({ OLLAMA_HOST: ollama.host, ...modules }, "default", harness.id), undefined, `${harness.id}: its wire takes no Ollama model, so the host gives it none`);
  }
  assert.equal(hostModel({ OLLAMA_HOST: ollama.host }, "default", "pi"), `ollama/${TOOLS}`);

  withEnv(t, { OPENROUTER_API_KEY: `not-a-secret-${"ollama-default"}` });
  const keyed = await serve(t, { faux: undefined });
  const withKey = (await keyed.api("GET", "/capabilities")).body;
  assert.equal(withKey.models.default, "openrouter/openai/gpt-6.1-terra", "a key's model wins over Ollama's");
  assert.ok(withKey.harnesses.find((h) => h.id === "pi").models.includes(`ollama/${TOOLS}`), "Ollama's models stay pickable");
});

test("an Ollama whose models take no tools gives no default: they stay pickable, and pi still asks for a key", { timeout: 120_000 }, async (t) => {
  withEnv(t, {}, KEYS);
  const ollama = await fakeOllama(t, { models: SYNTH_MODELS.filter((model) => model.name !== TOOLS) });
  withEnv(t, { OLLAMA_HOST: ollama.host });
  const { api } = await serve(t, { faux: undefined });
  const caps = (await api("GET", "/capabilities")).body;
  assert.equal(caps.models.default, null, JSON.stringify(caps.models));
  assert.equal(caps.models.ready, false);
  const pi = caps.harnesses.find((harness) => harness.id === "pi");
  assert.equal(pi.default_model, null);
  assert.ok(pi.models.includes(`ollama/${PLAIN}`), String(pi.models));
});

test("an Ollama started after the server, with a model pulled, shows in capabilities with no wait for a TTL: the down answer is never kept fresh, so it is asked again behind the next answer and shows in the one after, with no restart and no key saved", { timeout: 120_000 }, async (t) => {
  withEnv(t, {}, KEYS);
  // Held still: nothing here waits for the kept listing to age.
  const clock = 1_000_000;
  ollamaClock(() => clock);
  t.after(() => ollamaClock());
  const port = await freePort();
  const env = { OLLAMA_HOST: `127.0.0.1:${port}` };
  withEnv(t, env);
  const { api } = await serve(t, { faux: undefined });
  assert.equal((await api("GET", "/capabilities")).body.models.default, null, "Ollama down: nothing listed");
  await ollamaAsking(env);
  const ollama = await fakeOllama(t, { port, models: [SYNTH_MODELS.find((model) => model.name === TOOLS)] });
  await api("GET", "/capabilities");
  await ollamaAsking(env);
  assert.equal(ollama.got.tags, 1, "the down answer asked again, behind the answer, with no clock moved");
  const caps = (await api("GET", "/capabilities")).body;
  assert.equal(caps.models.default, `ollama/${TOOLS}`, JSON.stringify(caps.models));
  assert.equal(caps.models.ready, true);
  assert.ok(caps.harnesses.find((harness) => harness.id === "pi").models.includes(`ollama/${TOOLS}`));
});

test("a listing that lands before a request that refreshes only the login reaches both the default and whether a run is ready: never the listing's default with ready false", { timeout: 120_000 }, async (t) => {
  withEnv(t, {}, KEYS);
  const clock = 1_000_000;
  ollamaClock(() => clock);
  t.after(() => ollamaClock());
  const port = await freePort();
  const env = { OLLAMA_HOST: `127.0.0.1:${port}` };
  withEnv(t, env);
  const { api } = await serve(t, { faux: undefined });
  assert.equal((await api("GET", "/capabilities")).body.models.default, null, "Ollama down: nothing listed");
  await ollamaAsking(env);
  await fakeOllama(t, { port, models: [SYNTH_MODELS.find((model) => model.name === TOOLS)] });
  // The listing lands between requests, as one asked behind an answer does on a loaded machine (the flake this was): the
  // down answer kept is answered at once, and the listing asked behind it.
  await ollamaModels(env);
  await ollamaAsking(env);
  // A save refreshes the login, not the listing, and makes the offers again from the new listing. Before, it left what a
  // run needs as it was, so every later answer listed the Ollama model as the default with ready false.
  const made = await api("POST", "/agents", { definition: { id: "desk", version: 1, name: "desk", instructions: "Answer.", skills: [], tools: [] } });
  assert.ok(made.status < 300, JSON.stringify(made.body));
  const caps = (await api("GET", "/capabilities")).body;
  assert.equal(caps.models.default, `ollama/${TOOLS}`, JSON.stringify(caps.models));
  assert.equal(caps.models.ready, true, JSON.stringify(caps.models));
});

// OLLAMA_HOST as the ollama CLI reads it: a scheme or none (http), a port or the default (11434 with no scheme; the
// scheme's own with one), 0.0.0.0 and :: (where `ollama serve` listens on every address) connecting to this machine.
test("OLLAMA_HOST unset: 127.0.0.1:11434", () => assert.equal(ollamaBase({}), "http://127.0.0.1:11434"));
test("OLLAMA_HOST 0.0.0.0: this machine, on 11434", () => assert.equal(ollamaBase({ OLLAMA_HOST: "0.0.0.0" }), "http://127.0.0.1:11434"));
test("OLLAMA_HOST 0.0.0.0:11434: this machine", () => assert.equal(ollamaBase({ OLLAMA_HOST: "0.0.0.0:11434" }), "http://127.0.0.1:11434"));
test("OLLAMA_HOST [::]:7000: this machine over IPv6", () => assert.equal(ollamaBase({ OLLAMA_HOST: "[::]:7000" }), "http://[::1]:7000"));
test("OLLAMA_HOST host:port with no scheme: http", () => assert.equal(ollamaBase({ OLLAMA_HOST: "127.0.0.1:7000" }), "http://127.0.0.1:7000"));
test("OLLAMA_HOST a host with no scheme and no port: 11434", () => assert.equal(ollamaBase({ OLLAMA_HOST: "localhost" }), "http://localhost:11434"));
test("OLLAMA_HOST http://host:port", () => assert.equal(ollamaBase({ OLLAMA_HOST: "http://[::1]:7000" }), "http://[::1]:7000"));
test("OLLAMA_HOST https://host: https's own port", () => assert.equal(ollamaBase({ OLLAMA_HOST: "https://ollama.example.test" }), "https://ollama.example.test"));
test("OLLAMA_HOST with a path keeps it", () => assert.equal(ollamaBase({ OLLAMA_HOST: "https://gpu.example.test/ollama/" }), "https://gpu.example.test/ollama"));

test("OLLAMA_HOST plain http to another machine is refused, and a refused Ollama is never asked", async () => {
  for (const refused of ["http://10.0.0.5:11434", "10.0.0.5:11434", "ollama.example.test", "http://someone@127.0.0.1:11434", "ftp://127.0.0.1:11434"]) {
    assert.throws(() => ollamaBase({ OLLAMA_HOST: refused }), /OLLAMA_HOST/, refused);
    let asked = 0;
    const counting = async () => (asked += 1, new Response("{}"));
    assert.deepEqual(await listOllama({ OLLAMA_HOST: refused }, { fetch: counting }), [], refused);
    assert.equal(asked, 0, `${refused}: nothing sent`);
  }
});

/** Sends this process's requests to Ollama's default address (127.0.0.1:11434, localhost or [::1] on that port) to
 *  `ollama` in its place, so a test of the default never reaches an Ollama on the machine: the URLs so asked, by path. */
function defaultAddressTo(t, ollama) {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const own = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):11434(\/.*)?$/.exec(url);
    if (!own) return real(input, init);
    asked.push(own[1] ?? "/");
    return real(`http://${ollama.host}${own[1] ?? "/"}`, init);
  };
  t.after(() => void (globalThis.fetch = real));
  return asked;
}

/** What makes a test's server one owner's own (server.ts whyNotOwnMachine) unset, and every model key with them. */
const OWNER = [...KEYS, "OLLAMA_HOST", "AGENTRUN_RUN_USER", "AGENTRUN_STORE_URL"];
const ollamaIds = (caps) => caps.harnesses.find((harness) => harness.id === "pi").models.filter((id) => id.startsWith("ollama/"));

test("a shared server (here one with no runner beside it) never asks the default address: with Ollama up there and no OLLAMA_HOST, none is listed", { timeout: 60_000 }, async (t) => {
  withEnv(t, {}, OWNER);
  const ollama = await fakeOllama(t);
  const asked = defaultAddressTo(t, ollama);
  const { api, ollamaHost } = await serve(t, { faux: undefined, runner: false, runnerApart: true });
  const caps = (await api("GET", "/capabilities")).body;
  assert.deepEqual(ollamaIds(caps), [], JSON.stringify(caps.models));
  assert.notEqual(caps.models.default, `ollama/${TOOLS}`);
  assert.equal(ollamaHost, undefined, "its runner is told no address either");
  assert.deepEqual(asked, [], "the default address never asked");
  assert.equal(ollama.got.tags, 0);
});

test("a shared server lists the Ollama OLLAMA_HOST names", { timeout: 60_000 }, async (t) => {
  withEnv(t, {}, OWNER);
  const ollama = await fakeOllama(t);
  withEnv(t, { OLLAMA_HOST: ollama.host });
  const { api, ollamaHost } = await serve(t, { faux: undefined, runner: false, runnerApart: true });
  const caps = (await api("GET", "/capabilities")).body;
  assert.deepEqual(ollamaIds(caps).sort(), [`ollama/${PLAIN}`, `ollama/${TOOLS}`]);
  assert.equal(caps.models.default, `ollama/${TOOLS}`);
  assert.equal(ollamaHost, ollama.host);
});

test("one owner's own server lists the Ollama at the default address with no OLLAMA_HOST, and tells its runner that address", { timeout: 60_000 }, async (t) => {
  withEnv(t, {}, OWNER);
  const ollama = await fakeOllama(t);
  const asked = defaultAddressTo(t, ollama);
  const { api, ollamaHost } = await serve(t, { faux: undefined, runner: false });
  const caps = (await api("GET", "/capabilities")).body;
  assert.deepEqual(ollamaIds(caps).sort(), [`ollama/${PLAIN}`, `ollama/${TOOLS}`]);
  assert.equal(caps.models.default, `ollama/${TOOLS}`);
  assert.equal(ollamaHost, "127.0.0.1:11434");
  assert.ok(asked.includes("/api/tags"), JSON.stringify(asked));
});

test("a refused OLLAMA_HOST is said in one log line at the start, never with its user or password", { timeout: 60_000 }, async (t) => {
  withEnv(t, {}, OWNER);
  const refused = new URL("http://10.0.0.5:11434");
  refused.username = "synthuser";
  refused.password = `not-a-secret-${"ollama-host"}`;
  withEnv(t, { OLLAMA_HOST: refused.href });
  const lines = [];
  const { api } = await serve(t, { faux: undefined, runner: false, log: (line) => lines.push(line) });
  await api("GET", "/capabilities");
  await api("GET", "/capabilities");
  const said = lines.filter((line) => line.includes("event=ollama_host_refused"));
  assert.equal(said.length, 1, lines.join("\n"));
  assert.match(said[0], /OLLAMA_HOST/);
  assert.ok(!said[0].includes("synthuser") && !said[0].includes("not-a-secret"), said[0]);
});

test("a save resolves its tools on the Ollama default its run takes, as capabilities do, even before anything here has listed that Ollama", { timeout: 60_000 }, async (t) => {
  withEnv(t, {}, KEYS);
  const { blockersOf } = await import("../dist/runnable.js");
  // A fresh address: nothing in this process has listed it yet.
  const ollama = await fakeOllama(t);
  const env = { OLLAMA_HOST: ollama.host };
  const blockers = await blockersOf(env, { kind: "agentic", instructions: "Answer.", harness: "pi", tools: ["web_search"] }, { web_search: { provider: "native" } });
  const search = blockers.find((blocker) => blocker.message.includes("web_search"));
  assert.match(search?.message ?? "", new RegExp(`no native search for ollama/${TOOLS}`), JSON.stringify(blockers));
});

test("nothing above reached openrouter.ai: its catalog was answered here", () => {
  assert.deepEqual(openrouter.refused, []);
});
