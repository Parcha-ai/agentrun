// GET /v2/capabilities in words its caller can act on (capability-words.ts). A remedy (save a key in Settings, set a
// variable where the server starts, the model gateway's address) is for whoever can change this server's keys: the
// secret-writer verdict's owner (secret-writes.ts), or anyone at all on a server that serves no one else
// (serves-others.ts). Every other caller (each one on an API-only server, whose backend in front holds the keys) reads
// the same facts with no remedy, no variable's name and no address. The document's schema fields that name variables
// (secrets, switches, composio_key_envs, a `needs` or `missing` list) are what the server reads, not words, and
// stay as they are.
import assert from "node:assert/strict";
import { test } from "node:test";
import { asOwner, serve, withEnv } from "./support.mjs";

const { readsRemedies } = await import("../dist/capability-words.js");

/** A hosted server's model and key setup: models through a gateway on loopback, and no vendor key of its own. */
const HOSTED_ENV = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:4000" };
const UNSET = ["TYPESAFE_API_KEY", "OPENROUTER_API_KEY", "PARALLEL_API_KEY", "BROWSERBASE_API_KEY", "BROWSERBASE_PROJECT_ID", "KERNEL_API_KEY", "FAL_KEY", "FIRECRAWL_API_KEY", "AGENT_MODEL_API_KEY", "AGENT_MODEL"];

/** A variable's name, a loopback address, or a remedy's words. */
const OPERATOR_WORDS = [
  /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/,
  /127\.0\.0\.1|\blocalhost\b|\[::1\]/,
  /where (?:the server|AgentRun) starts/,
  /Settings →/,
];

/** The schema fields that name what the server reads: kept as they are, for every caller. */
const STRUCTURAL = [/^\.secrets\b/, /^\.switches\b/, /^\.features\.mcp_client\.composio_key_envs\b/, /\.needs(?:\[|$)/, /\.missing(?:\[|$)/];

/** Every string field of `doc` with its path, but the structural ones. */
function wordFields(doc) {
  const out = [];
  const walk = (value, path) => {
    if (STRUCTURAL.some((field) => field.test(path))) return;
    if (Array.isArray(value)) value.forEach((item, at) => walk(item, `${path}[${at}]`));
    else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) walk(item, `${path}.${key}`);
    else if (typeof value === "string") out.push([path, value]);
  };
  walk(doc, "");
  return out;
}

const operatorWordsIn = (doc) => wordFields(doc).filter(([, text]) => OPERATOR_WORDS.some((words) => words.test(text)));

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
    assert.deepEqual(operatorWordsIn(doc), [], `${token ? "the token's" : "an unsigned"} read`);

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
  assert.deepEqual(operatorWordsIn(await capabilitiesOf(server)), [], "the token's read on the same server names none");
});
