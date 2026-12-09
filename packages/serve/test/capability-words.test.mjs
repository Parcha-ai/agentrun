// GET /v2/capabilities in words its caller can act on (capability-words.ts). A remedy (save a key in Settings, set a
// variable where the server starts, the model gateway's address) is for whoever can change this server's keys: the
// secret-writer verdict's owner (secret-writes.ts), or anyone at all on a server that serves no one else
// (serves-others.ts). Every other caller (each one on an API-only server, whose backend in front holds the keys) reads
// the same facts with no remedy, no variable's name and no address. The schema fields that list the server's variables by
// name (secrets' names and condition, switches, composio_key_envs) are left out for that caller too: secrets keeps its
// handoff and limit, switches is empty, composio_key_envs an empty list. A `needs` or `missing` list (what an item lacks,
// by name) stays as it is for every caller.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { asOwner, serve, withEnv } from "./support.mjs";

const { readsRemedies, withoutRemedies, withoutServerNames } = await import("../dist/capability-words.js");

/** A hosted server's model and key setup: models through a gateway on loopback, and no vendor key of its own. */
const HOSTED_ENV = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:4000" };
const UNSET = ["TYPESAFE_API_KEY", "OPENROUTER_API_KEY", "PARALLEL_API_KEY", "BROWSERBASE_API_KEY", "BROWSERBASE_PROJECT_ID", "KERNEL_API_KEY", "FAL_KEY", "FIRECRAWL_API_KEY", "AGENT_MODEL_API_KEY", "AGENT_MODEL"];

/** What names the server's setup, by class: a variable's name, a loopback or private address, an absolute path on its
 *  host, or a remedy's words. */
const SETUP = {
  variable: /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/,
  address: /\b127\.\d{1,3}\.\d{1,3}\.\d{1,3}\b|\blocalhost\b|\[?::1\]|\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b|\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b|\b192\.168\.\d{1,3}\.\d{1,3}\b/,
  path: /(?:^|[\s"'(=:,])\/(?:home|srv|var|tmp|opt|etc|usr|root|Users|data|mnt|private|run|proc|nix|workspace)\/\S/,
  remedy: /where (?:the server|AgentRun) starts|Settings →/,
};
const OPERATOR_WORDS = Object.values(SETUP);

/** The schema fields that say what an item lacks, by name: kept as they are, for every caller. */
const STRUCTURAL = [/\.needs(?:\[|$)/, /\.missing(?:\[|$)/];
/** The variables an API-only server's backend reads by name with its token to do its work (its switches, its Composio
 *  key variables): kept for a caller that signed, never for one that did not. */
const SIGNED = [/^\.switches\b/, /^\.features\.mcp_client\.composio_key_envs\b/];

/** Every string field of `doc` with its path, but the structural ones (and, `signed`, the signed caller's). */
function wordFields(doc, { signed = false } = {}) {
  const out = [];
  const kept = signed ? [...STRUCTURAL, ...SIGNED] : STRUCTURAL;
  const walk = (value, path) => {
    if (kept.some((field) => field.test(path))) return;
    if (Array.isArray(value)) value.forEach((item, at) => walk(item, `${path}[${at}]`));
    else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) walk(item, `${path}.${key}`);
    else if (typeof value === "string") out.push([path, value]);
  };
  walk(doc, "");
  return out;
}

const operatorWordsIn = (doc, options) => wordFields(doc, options).filter(([, text]) => OPERATOR_WORDS.some((words) => words.test(text)));

async function capabilitiesOf(server, { token = true } = {}) {
  const res = await fetch(`${server.url}/v2/capabilities`, { headers: token ? { authorization: `Bearer ${server.token}` } : {} });
  assert.equal(res.status, 200);
  return res.json();
}

test("remedy words go to the owner, or to anyone on a server that serves no one else", () => {
  assert.equal(readsRemedies({ servesOthers: false, writesSecrets: false }), true, "a personal server: whoever reaches it is the person on the machine");
  assert.equal(readsRemedies({ servesOthers: true, writesSecrets: true }), true, "the owner of a server that serves others");
  assert.equal(readsRemedies({ servesOthers: true, writesSecrets: false }), false, "anyone else on a server that serves others");
});

test("an API-only server's capabilities name no variable, no address and no remedy in any of their words", async (t) => {
  withEnv(t, HOSTED_ENV, UNSET);
  const server = await serve(t, { apiOnly: true, publicUrl: "https://agentrun.example.test", runner: false });
  for (const token of [true, false]) {
    const doc = await capabilitiesOf(server, { token });
    assert.deepEqual(operatorWordsIn(doc, { signed: token }), [], `${token ? "the token's" : "an unsigned"} read`);
    if (!token) assert.deepEqual([doc.switches, doc.features.mcp_client.composio_key_envs], [{}, []], "an unsigned read names no switch and no Composio key variable");

    // The fields that said so before, each by name.
    const browser = doc.tools.find((tool) => tool.name === "browser");
    assert.equal(browser.available, false, "no browser key here: still unavailable, as a fact");
    assert.ok(browser.reason, "it still says why");
    for (const harness of Object.keys(browser.resolves)) {
      assert.match(browser.resolves[harness], /^unavailable: /, `browser resolves on ${harness}: still unavailable`);
      assert.ok(browser.why[harness], `browser why on ${harness}`);
    }
    const fal = doc.tools.find((tool) => tool.name === "fal");
    assert.match(fal.summary, /\{ model, input \}/, "fal's summary keeps its call's shape");
    const providers = doc.workflows.decisions.providers;
    assert.equal(providers.find((offer) => offer.id === "jev").available, true, "Jev runs here");
    for (const id of ["parallel", "openrouter"]) {
      const offer = providers.find((one) => one.id === id);
      assert.equal(offer.available, false, `${id}: unavailable`);
      assert.ok(offer.reason, `${id}: still says why`);
    }
  }
});

test("a server that serves no one else keeps the remedy words its operator acts on", async (t) => {
  withEnv(t, HOSTED_ENV, UNSET);
  const server = await serve(t, { runner: false });
  const doc = await capabilitiesOf(server);
  const browser = doc.tools.find((tool) => tool.name === "browser");
  assert.match(browser.reason, /set BROWSERBASE_API_KEY and BROWSERBASE_PROJECT_ID where the server starts/);
  assert.match(doc.tools.find((tool) => tool.name === "fal").summary, /AGENT_MODEL_BASE_URL/);
  const parallel = doc.workflows.decisions.providers.find((offer) => offer.id === "parallel");
  assert.match(parallel.reason, /set PARALLEL_API_KEY where the server starts/);
});

test("on a server that serves others, its owner reads the remedies and its token reads none", async (t) => {
  withEnv(t, HOSTED_ENV, UNSET);
  const server = await serve(t, { accounts: true, openSetup: true, publicUrl: "https://agentrun.example.test", runner: false });
  const owned = await asOwner(server)("GET", "/capabilities");
  assert.equal(owned.status, 200);
  const browser = owned.body.tools.find((tool) => tool.name === "browser");
  assert.match(browser.reason, /set BROWSERBASE_API_KEY and BROWSERBASE_PROJECT_ID where the server starts/, "the owner reads what to set");
  assert.match(owned.body.workflows.decisions.providers.find((offer) => offer.id === "jev").note, /127\.0\.0\.1:4000/, "and the gateway Jev goes through");
  assert.deepEqual(operatorWordsIn(await capabilitiesOf(server), { signed: true }), [], "the token's read on the same server names none");
});

test("a caller reads each item's strings through an allowlist: a field no list names is left out, a fact kept, a reason made from the item", () => {
  const doc = {
    harnesses: [{ id: "pi", label: "Pi", available: false, reason: "set PI_KEY where the server starts", hint: "export PI_KEY=...", max_concurrent_runs: 4, free_models: [], extra: [] }],
    tools: [
      { name: "browser", summary: "Drive a hosted browser.", available: false, reason: "set BROWSERBASE_API_KEY", setup: "save one in Settings → API Keys", resolves: { pi: "unavailable: no browser key: set BROWSERBASE_API_KEY" }, why: { pi: "it needs BROWSERBASE_API_KEY" }, harnesses: ["pi"] },
      { name: "web_search", summary: "Search the web.", available: true, resolves: { pi: "firecrawl" }, why: { pi: "Firecrawl, picked in settings; Jev off (AGENTRUN_WEB_JEV_OFF)" }, harnesses: ["pi"] },
    ],
    places: { default_reason: "start AgentRun with AGENTRUN_BOXES=docker", allow: ["registry.npmjs.org"], boxes: [
      { id: "docker", available: false, reason: "start AgentRun with AGENTRUN_BOXES=docker", fix: "AGENTRUN_BOXES=docker" },
      { id: "daytona", available: true, state: "ready", reason: "configured; not probed at start", network: "none", network_reason: "AGENTRUN_BOX_ALLOW is none", host_addresses: ["10.0.0.7"] },
    ] },
    learning_model: { location: "server", ready: true, model: "m", needs: null, reason: "on the gateway at http://127.0.0.1:4000" },
    workflows: { decisions: { providers: [{ id: "jev", available: true, route: "gateway", note: "http://127.0.0.1:4000/typesafe; set TYPESAFE_API_KEY", models: ["jev-latest"], hint: "TYPESAFE_API_KEY" }] } },
    runner_refused: "set AGENTRUN_RUNNER_X",
    secrets: { names: ["TYPESAFE_API_KEY"], handoff: "pipe", condition: "the gateway's behind AGENT_MODEL_BASE_URL", limit: "a host at 0 exposes the secrets" },
    switches: { AGENTRUN_MCP_ALLOW_LOOPBACK: { on: false, value: null, allows: "an MCP server on 127.0.0.1" } },
    features: { mcp_client: { transports: ["streamable-http"], composio_key_envs: ["COMPOSIO_API_KEY", "AGENTRUN_COMPOSIO_API_KEY"], composio_max_tools: 20 } },
  };
  const read = withoutRemedies(doc);
  // A string field no list names is left out, whatever it says.
  assert.equal("hint" in read.harnesses[0], false, "harness: an unlisted string");
  assert.deepEqual([read.harnesses[0].free_models, read.harnesses[0].extra], [[], []], "an empty list says nothing, and is kept (the schema requires free_models)");
  assert.equal("setup" in read.tools[0], false, "tool: an unlisted string");
  assert.equal("fix" in read.places.boxes[0], false, "box: an unlisted string");
  assert.equal("hint" in read.workflows.decisions.providers[0], false, "decision provider: an unlisted string");
  assert.equal("note" in read.workflows.decisions.providers[0], false, "decision provider: its note");
  // Facts are kept: the listed strings, and every field that is not a string.
  assert.deepEqual([read.harnesses[0].id, read.harnesses[0].label, read.harnesses[0].available, read.harnesses[0].max_concurrent_runs], ["pi", "Pi", false, 4]);
  assert.deepEqual([read.tools[0].name, read.tools[0].summary, read.tools[0].harnesses], ["browser", "Drive a hosted browser.", ["pi"]]);
  assert.deepEqual([read.workflows.decisions.providers[0].route, read.workflows.decisions.providers[0].models], ["gateway", ["jev-latest"]]);
  // The fields that list the server's variables by name: the secrets' none, for this caller; the switches and the Composio
  // key variables for a caller that signed (an API-only server's backend, whose saves read them), none for one that did not.
  assert.deepEqual(read.secrets, { handoff: "pipe" }, "secrets: how they are handed over, not which, nor the host's limits");
  assert.deepEqual([read.switches, read.features], [doc.switches, doc.features], "a signed caller's switches and Composio key variables as they are");
  const unsigned = withoutServerNames(read);
  assert.deepEqual(unsigned.switches, {}, "unsigned: no switch named");
  assert.deepEqual(unsigned.features.mcp_client, { transports: ["streamable-http"], composio_key_envs: [], composio_max_tools: 20 }, "unsigned: no Composio key variable; the rest of mcp_client as it was");
  assert.deepEqual(operatorWordsIn(unsigned), [], "an unsigned caller's read names no variable at all");
  // Words are made from the item.
  assert.equal(read.harnesses[0].reason, "Pi can't run on this server.");
  assert.equal(read.tools[0].reason, "browser isn't available on this server.");
  assert.deepEqual([read.tools[0].resolves.pi, read.tools[0].why.pi], ["unavailable: not offered on this server", "browser isn't available on this server."]);
  assert.equal(read.places.default_reason, "This server has no default box for a new agent: name its place.");
  assert.equal(read.places.boxes[0].reason, "docker is not offered on this server.");
  // A box that is ready reads ready, and its network in words from its own field; its host's addresses are left out.
  assert.deepEqual([read.places.boxes[1].available, read.places.boxes[1].state, read.places.boxes[1].reason, read.places.boxes[1].network_reason], [true, "ready", "daytona is offered on this server.", "daytona's network here is none."]);
  assert.equal("host_addresses" in read.places.boxes[1], false, "a list of strings no list names is left out too");
  assert.deepEqual(read.places.allow, ["registry.npmjs.org"], "a listed list is kept");
  // A tool that runs: its why says what it resolves to, not how the server is set.
  assert.equal(read.tools[1].why.pi, "web_search resolves to firecrawl on this server.");
  assert.equal(read.learning_model.reason, null, "learning that is ready: no reason (the schema's null)");
  assert.equal(read.runner_refused, "No runner here can take a run now.");
  assert.deepEqual(operatorWordsIn(read, { signed: true }), []);
});

test("every surface that serves the capabilities answer to a caller who can't write secrets serves it without remedies: the route (token, unsigned) and MCP's whoami", async (t) => {
  withEnv(t, HOSTED_ENV, UNSET);
  // MCP is served off the API-only profile alone: a server that serves others by its public URL.
  const server = await serve(t, { accounts: true, openSetup: true, publicUrl: "https://agentrun.example.test", runner: false });
  const surfaces = {
    "GET /v2/capabilities, the token": await capabilitiesOf(server),
    "GET /v2/capabilities, unsigned": await capabilitiesOf(server, { token: false }),
    "MCP whoami": await (async () => {
      const res = await fetch(`${server.baseUrl}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${server.token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }) });
      const { result } = await res.json();
      assert.equal(Boolean(result.isError), false, JSON.stringify(result));
      return result;
    })(),
  };
  // The address the caller itself reached the server at (whoami's base_url and console_url) is no address of the
  // server's setup: a test reaches it on loopback, a hosted caller at its public host.
  const own = new URL(server.url).origin;
  const said = (answer) => JSON.parse(JSON.stringify(answer).replaceAll(own, "https://caller.example.test"));
  for (const [surface, answer] of Object.entries(surfaces)) assert.deepEqual(operatorWordsIn(said(answer), { signed: !surface.endsWith("unsigned") }), [], surface);
});

test("a personal server that has made an API key serves others from then on: the key's read gets no remedy, the owner's still does", async (t) => {
  withEnv(t, { ...HOSTED_ENV, AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") }, UNSET);
  const server = await serve(t, { accounts: true, openSetup: true, runner: false });
  const owner = asOwner(server);
  const before = await capabilitiesOf(server);
  assert.ok(operatorWordsIn(before).length > 0, "before any API key: a personal server, the operator's words for every caller");
  const made = await owner("POST", "/settings/api-keys", { name: "app" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const res = await fetch(`${server.url}/v2/capabilities`, { headers: { authorization: `Bearer ${made.body.api_key}` } });
  assert.equal(res.status, 200);
  const keyHolder = await res.json();
  assert.deepEqual(operatorWordsIn(keyHolder, { signed: true }), [], "the key holder reads no remedy");
  assert.deepEqual(Object.keys(keyHolder.secrets), ["handoff"], "nor the secrets' names, condition or limit");
  assert.ok(Object.keys(keyHolder.switches).length > 0 && keyHolder.features.mcp_client.composio_key_envs.length > 0, "its saves still read the switches and the Composio key variables");
  const anyone = await (await fetch(`${server.url}/v2/capabilities`)).json();
  assert.deepEqual([Object.keys(anyone.secrets), anyone.switches, anyone.features.mcp_client.composio_key_envs], [["handoff"], {}, []], "an unsigned read names none of them");
  const own = (await owner("GET", "/capabilities")).body;
  assert.ok(operatorWordsIn(own).length > 0, "the owner still reads them");
  assert.ok(own.secrets.names.length > 0 && typeof own.secrets.condition === "string", "the owner reads the secrets' names and condition");
  assert.ok(Object.keys(own.switches).length > 0 && own.features.mcp_client.composio_key_envs.length > 0, "and each switch and Composio key variable by name");
});

// Each class of setup the scan looks for, put into the owner's view by a server set up for it, so the scan is known to see
// it there before it finds none in a caller's view of the same server. No setup puts a path on the server's host into
// this document; the path class is checked on a planted string instead, and still scanned in every caller's view.
const SETUPS = [
  { name: "a variable ending in _KEY (no browser key)", env: {}, owner: /BROWSERBASE_API_KEY/ },
  { name: "a variable ending in _TOKEN (a Vercel box with no token)", env: { AGENTRUN_BOXES: "vercel" }, owner: /\bVERCEL_TOKEN\b/ },
  { name: "an AGENTRUN_ variable (no box set up)", env: {}, owner: /\bAGENTRUN_BOXES\b/ },
  { name: "127.0.0.1 (a gateway on loopback)", env: { AGENT_MODEL_BASE_URL: "http://127.0.0.1:4000" }, owner: /127\.0\.0\.1:4000/ },
  { name: "localhost", env: { AGENT_MODEL_BASE_URL: "http://localhost:4000" }, owner: /localhost:4000/ },
  { name: "::1", env: { AGENT_MODEL_BASE_URL: "http://[::1]:4000" }, owner: /\[::1\]:4000/ },
  { name: "10.0.0.0/8", env: { AGENT_MODEL_BASE_URL: "https://10.20.30.40:4000" }, owner: /10\.20\.30\.40/ },
  { name: "172.16.0.0/12", env: { AGENT_MODEL_BASE_URL: "https://172.20.1.1:4000" }, owner: /172\.20\.1\.1/ },
  { name: "192.168.0.0/16", env: { AGENT_MODEL_BASE_URL: "https://192.168.77.5:4000" }, owner: /192\.168\.77\.5/ },
];

/** Every string the answer holds at any depth (an item's nested schemas, promises and holds among them), but the
 *  structural fields', with the address the caller reached the server at said as a public host. */
function everyString(doc, own, options) {
  return wordFields(JSON.parse(JSON.stringify(doc).replaceAll(own, "https://caller.example.test")), options);
}

test("the scan sees each class of setup where the owner reads it, and finds none of any class in a caller's read of the same server", async (t) => {
  for (const setup of SETUPS) {
    await t.test(setup.name, async (tt) => {
      withEnv(tt, { ...HOSTED_ENV, ...setup.env }, [...UNSET, "AGENTRUN_BOXES"]);
      const server = await serve(tt, { accounts: true, openSetup: true, publicUrl: "https://agentrun.example.test", runner: false });
      const own = new URL(server.url).origin;
      const owned = await asOwner(server)("GET", "/capabilities");
      assert.ok(everyString(owned.body, own).some(([, text]) => setup.owner.test(text)), `the owner's read holds it: ${setup.owner}`);
      for (const [who, doc] of [["the token", await capabilitiesOf(server)], ["unsigned", await capabilitiesOf(server, { token: false })]]) {
        const found = everyString(doc, own, { signed: who === "the token" }).flatMap(([path, text]) => Object.entries(SETUP).filter(([, words]) => words.test(text)).map(([kind]) => `${kind} at ${path}: ${text.slice(0, 160)}`));
        assert.deepEqual(found, [], `${who}'s read`);
      }
    });
  }
});

test("the path class matches a path on the server's host wherever it is nested, and not a path a run sees", () => {
  const planted = { tools: [{ name: "x", input_schema: { properties: { a: { description: "kept at /srv/agentrun/data/store.db" } } } }], held: [{ why: "see /home/user/.claude" }] };
  assert.deepEqual(wordFields(planted).filter(([, text]) => SETUP.path.test(text)).map(([path]) => path), [".tools[0].input_schema.properties.a.description", ".held[0].why"]);
  assert.equal(SETUP.path.test("Read a file in the run's work/; a render in /tmp)."), false, "a word like /tmp) is no host path");
});
