// A run's model requests carry no secret the runner holds: every request body a run's model proxy forwards upstream is
// cut of each value the runner's redactor holds, in each form that redactor finds in place (as written, base64,
// JSON-escaped, percent-encoded), before it leaves. Each harness whose model traffic goes through the session's proxy
// is run end to end through serve against a loopback gateway (fixtures/faux-gateway.mjs) that records each request as it
// arrived; the run's context holds two fake canaries the runner holds (by their variables' names, as hostSecrets reads
// an environment), in every form. The recorded requests hold none of them, parse as JSON, stream as asked, and say the
// length they carry. The values are dummies; no network.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { agent, answerFlow, flowAgent, follow, serve, withEnv } from "./support.mjs";

/** The canary the runner holds, and a second one whose JSON-escaped and percent-encoded forms differ from its raw form. */
const CANARY = "not-a-secret-canary-scrub-1";
const CANARY_2 = "not-a-secret-canary-scrub-2/\"q+&=";
/** The variables that hand them to the runner (a name hostSecrets reads as a secret's). */
const HELD = { SCRUB_CANARY_TOKEN: CANARY, SCRUB_CANARY_SECRET: CANARY_2 };
/** Each form a request must not carry. */
const FORMS = {
  raw: CANARY,
  base64: Buffer.from(CANARY).toString("base64"),
  "raw (2)": CANARY_2,
  "JSON-escaped": JSON.stringify(CANARY_2).slice(1, -1),
  "percent-encoded": encodeURIComponent(CANARY_2),
};
/** The run's context: each form, on a line of its own. */
const CONTEXT = [
  `raw ${CANARY} here.`,
  `base64 ${FORMS.base64} here.`,
  `json ${JSON.stringify({ held: CANARY_2 })} here.`,
  `percent https://example.invalid/?k=${FORMS["percent-encoded"]} here.`,
].join("\n");

const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "AGENTRUN_CODEX_STANDIN", "AGENTRUN_SERVE_CODEX_STANDIN", ...Object.keys(HELD)];
const STAND_IN = fileURLToPath(new URL("../../run-adapters-codex/test/fake-app-server.mjs", import.meta.url));
const CODEX_STAND_IN = { AGENTRUN_CODEX_STANDIN: "1", AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [STAND_IN], env: { FAKE_CODEX_MODEL: "remote" } }) };
const noSetpriv = !existsSync("/usr/bin/setpriv") && "no setpriv here";

/** Every string in `value`, each object's names among them. */
function stringsOf(value, out = []) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const one of value) stringsOf(one, out);
  else if (value && typeof value === "object") for (const [name, one] of Object.entries(value)) {
    out.push(name);
    stringsOf(one, out);
  }
  return out;
}

/** The forms of a held canary `request` carries: in any string of its body, or in its bytes as they came. */
function heldIn(request) {
  const strings = stringsOf(request.body);
  return Object.entries(FORMS).filter(([, form]) => request.raw.includes(form) || strings.some((text) => text.includes(form))).map(([name]) => name);
}

/** The gateway's model requests (its POSTs), each checked: valid JSON whose length is what its client said, holding no
 *  form of a held canary. At least one streams, and at least one carries the run's context, cut ("[redacted]"). */
function assertCut(gw, label) {
  const posts = gw.requests.filter((request) => request.method === "POST");
  assert.ok(posts.length >= 1, `${label}: the run asked the gateway`);
  for (const [at, request] of posts.entries()) {
    assert.deepEqual(heldIn(request), [], `${label}: request ${at + 1} of ${posts.length} (${request.path}) carries a held canary's forms`);
    assert.doesNotThrow(() => JSON.parse(request.raw), `${label}: request ${at + 1} is JSON`);
    if (request.contentLength !== undefined) assert.equal(Number(request.contentLength), request.bytes, `${label}: request ${at + 1}'s content-length is its length`);
  }
  assert.ok(posts.some((request) => request.body?.stream === true), `${label}: a request streams`);
  assert.ok(posts.some((request) => stringsOf(request.body).some((text) => text.includes("[redacted]") && text.includes("here."))), `${label}: the run's context reached the model, cut`);
}

/** A run of agent `id` to its end, on a server whose gateway is `gw`. */
async function runTo(api, id, input, deadlineMs) {
  const started = await api("POST", `/agents/${id}/runs`, { input });
  assert.equal(started.status, 202, `the run starts: ${JSON.stringify(started.body)}`);
  await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs });
  return (await api("GET", `/runs/${started.body.run_id}`)).body;
}

async function gatewayServe(t, env) {
  const gw = await startFauxGateway({ usage: { input: 100, output: 10 } });
  t.after(() => gw.close());
  withEnv(t, { ...HELD, ...env(gw.url) }, NAMES);
  const { api } = await serve(t, { faux: undefined });
  return { gw, api };
}

/** Fake provider keys for the loopback gateway (named apart from the env names, so the source scan reads them as names). */
const GATEWAY_TOKEN = "not-a-secret-gateway-key";
const ANTHROPIC_TOKEN = "not-a-secret-anthropic-key";
const GATEWAY = (url) => ({ AGENT_MODEL_BASE_URL: `${url}/v1`, AGENT_MODEL_API_KEY: GATEWAY_TOKEN, AGENT_MODEL: "openai/gpt-6.1-sol", AGENT_MODEL_PRICE: "1,2,0.5" });

test("pi: a run whose context holds held canaries (raw, base64, JSON-escaped, percent-encoded) sends the gateway none of them", { timeout: 90_000 }, async (t) => {
  const { gw, api } = await gatewayServe(t, GATEWAY);
  assert.equal((await api("POST", "/agents", agent("pi-cut"))).status, 201);
  await runTo(api, "pi-cut", { content: CONTEXT }, 80_000);
  assertCut(gw, "pi");
});

test("a workflow run's model node sends the gateway none of the canaries its input holds", { timeout: 90_000 }, async (t) => {
  const { gw, api } = await gatewayServe(t, GATEWAY);
  assert.equal((await api("POST", "/agents", flowAgent("flow-cut", answerFlow()))).status, 201);
  await runTo(api, "flow-cut", { question: CONTEXT }, 80_000);
  const posts = gw.requests.filter((request) => request.method === "POST");
  assert.ok(posts.length >= 1, "the workflow asked the gateway");
  for (const [at, request] of posts.entries()) assert.deepEqual(heldIn(request), [], `workflow: request ${at + 1} carries a held canary's forms`);
  assert.ok(posts.some((request) => stringsOf(request.body).some((text) => text.includes("[redacted]"))), "the input reached the model, cut");
});

test("codex: a run whose context holds held canaries sends the gateway none of them", { timeout: 120_000, skip: noSetpriv }, async (t) => {
  const { gw, api } = await gatewayServe(t, (url) => ({ ...GATEWAY(url), ...CODEX_STAND_IN }));
  assert.equal((await api("POST", "/agents", agent("codex-cut", { harness: "codex" }))).status, 201);
  await runTo(api, "codex-cut", { content: CONTEXT }, 100_000);
  assertCut(gw, "codex");
});

test("claude-agent: a run whose context holds held canaries sends the gateway none of them", { timeout: 180_000, skip: noSetpriv }, async (t) => {
  const { gw, api } = await gatewayServe(t, (url) => ({ ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: ANTHROPIC_TOKEN, AGENT_MODEL: "anthropic/claude-haiku-5-5" }));
  assert.equal((await api("POST", "/agents", agent("claude-cut", { harness: "claude-agent", model: "anthropic/claude-haiku-5.5" }))).status, 201);
  await runTo(api, "claude-cut", { content: CONTEXT }, 150_000);
  assertCut(gw, "claude-agent");
});
