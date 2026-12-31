// A learned workflow on the runner is held to the run's tool permissions, as main holds it (app.ts passes toolGate.policy
// and denyFrom to learnedWorkflowTool): the run's gate checks only learned_workflow itself, so each call node's tool is
// checked by the workflow, against the same gate (adapter-run-spec.ts adapterRunGate's permissions). A call node whose
// tool the agent was granted but set to deny is refused before any node runs, in the gate's words; one set to ask is
// refused too, since a call node can't wait for an approval; and one set to deny on the server after the run was claimed
// is refused as its call node runs, the server's settings read again from the store first. On pi and on a CLI harness.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { specFor } from "./runner-spec-support.mjs";
import { linkHarnesses } from "./support.mjs";
import { landWorkflows, promoteChecked, startAt } from "./learned-workflow-seed-support.mjs";

const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { cliRunSpecFromLaunch } = await import("../dist/runner/cli-run-spec.js");
const { OPENCODE_STANDIN_ENV } = await import("../dist/adapters.js");
const { LEARNED_WORKFLOW_TOOL } = await import("../dist/learned-workflow.js");
const { quotaNodeText } = await import("../dist/tool-quotas.js");

const AGENT = "agent-1";
const SEAL_KEY = Buffer.alloc(32, 7);
const STAND_IN = new URL("./fixtures/fake-opencode-serve.mjs", import.meta.url).pathname;
/** One call node: web_fetch on the input's url, at a loopback port nothing listens on (never reached in these tests). */
const FETCH = { v: 2, name: "fetch-one", schemas: { In: { type: "object", properties: { url: { type: "string" } }, required: ["url"] }, Page: { type: "object" } }, input: { schemaId: "In" }, output: { schemaId: "Page", path: "page" }, root: { node: "call", label: "fetch", via: "tool", tool: "web_fetch", args: { url: "{url}" }, out: "Page", as: "page", deadline_s: 30 } };
const FLOWS = [{ name: "fetch-one", description: "Fetches a page", workflow: FETCH }];
const GRANTED = ["read", "web_fetch"];
const ledger = { models: async () => ({ getModel: () => undefined, getModels: () => [], completeSimple: async () => ({}), streamSimple: () => ({}) }) };

/** The learned_workflow tool's answer to running fetch-one, from `spec`. */
async function callFetch(spec) {
  const tool = spec.session.tools.find((one) => one.name === LEARNED_WORKFLOW_TOOL);
  assert.ok(tool, `the run lists learned_workflow: ${JSON.stringify(spec.session.tools.map(({ name }) => name))}`);
  return tool.call({ name: "fetch-one", input: { url: "http://127.0.0.1:9/" } }, { callId: "c-1", signal: new AbortController().signal });
}

/** pi's spec for a run whose agent learned fetch-one, its revision's tool settings `toolSettings`, the server's `settings`. */
async function piSpec(t, { toolSettings, settings, flows = FLOWS, granted = GRANTED, toolQuotas } = {}) {
  const launch = toolQuotas ? { toolQuotas } : {};
  return specFor(t, {
    body: { learning: true, tools: granted, ...(toolSettings ? { toolSettings } : {}) },
    ...(settings ? { settings } : {}),
    launch,
    ledger,
    before: async (server, _key, dir) => {
      launch.learning = startAt(await landWorkflows(dir, AGENT, flows));
      await promoteChecked(server, AGENT, flows, launch);
    },
  });
}

/** codex's spec for the same run, built for its claim as the dispatch builds it (no session opened). */
async function codexSpec(t, { toolSettings, toolQuotas }) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "runner-learned-workflow-gate-"));
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  let built;
  let harnessRun;
  t.after(async () => {
    await built?.release?.().catch(() => {});
    await harnessRun?.close(ctx).catch(() => {});
    await store.close().catch(() => {});
    await server.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  const sha = await landWorkflows(dir, AGENT, FLOWS);
  await server.agents.create({ id: AGENT, name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", harness: "codex", tools: GRANTED, learning: true, toolSettings } });
  await promoteChecked(server, AGENT, FLOWS, { toolQuotas });
  const launch = { input: { content: "Fetch it." }, title: "t", place: { mode: "runner" }, harness: "codex", model: { provider: "openai", modelId: "gpt-6.1-sol" }, learning: startAt(sha), ...(toolQuotas ? { toolQuotas } : {}) };
  await server.runs.create({ id: "run-1", agentId: AGENT, revisionId: "rev-1" }, { body: launch });
  await server.flush?.();
  await linkHarnesses(dir);
  const [claim] = await store.runs.claimMany("runner-a", 1, { leaseMs: 60_000 });
  const registry = createRegistry();
  let models = createModels();
  harnessRun = await Harness.open(store.journal(claim), { models: () => models, registry, onReport: () => {} }, ctx);
  await harnessRun.commit((tx) => tx.createRootConversation(), ctx);
  const env = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9", AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`, [OPENCODE_STANDIN_ENV]: JSON.stringify({ command: process.execPath, args: [STAND_IN] }) };
  const deps = { env, data: dir, journal: (c) => store.journal(c), store, sealKey: SEAL_KEY, routeOf: async () => assert.fail("no pi route"), computerForClaim: async () => ({ release: async () => {} }) };
  built = await cliRunSpecFromLaunch(launch, { redact: heldRedactor((text) => text), harness: harnessRun, registry, setModels: (given) => (models = given), ledger }, deps, claim);
  return built;
}

const DENIED = /The learned workflow fetch-one was not run: This workflow's call node calls web_fetch, which is set to deny for this agent\./;
const ASKED = /The learned workflow fetch-one was not run: This workflow's call node calls web_fetch, which is set to ask, and a workflow's call node can't wait for an approval/;

test("pi: a learned workflow whose call node's tool is set to deny for the agent is refused before any node runs, in the gate's words", async (t) => {
  const out = await callFetch((await piSpec(t, { toolSettings: { web_fetch: { permission: "deny" } } })).spec);
  assert.equal(out.isError, true, out.text);
  assert.match(out.text, DENIED);
});

test("pi: a learned workflow whose call node's tool is set to ask is refused: a call node can't wait for an approval", async (t) => {
  const out = await callFetch((await piSpec(t, { toolSettings: { web_fetch: { permission: "ask" } } })).spec);
  assert.equal(out.isError, true, out.text);
  assert.match(out.text, ASKED);
});

test("codex: a learned workflow whose call node's tool is set to deny or ask for the agent is refused, as on pi", async (t) => {
  for (const [permission, words] of [["deny", DENIED], ["ask", ASKED]]) {
    const out = await callFetch(await codexSpec(t, { toolSettings: { web_fetch: { permission } } }));
    assert.equal(out.isError, true, `${permission}: ${out.text}`);
    assert.match(out.text, words);
  }
});

// A run's tool quota (tool-quotas.ts) on a call node's tool: the node runs its tool's effect with no gate to count it
// against `most` or put it to a person for `ask`, so it is refused at the call in the quota's words, as a workflow run's
// node is (workflow-spec.ts), and nothing is fetched.
test("pi and codex: a learned workflow's call node of a tool a run's quota covers is refused at the call in the quota's words", async (t) => {
  for (const quota of [{ tools: ["web_fetch"], most: 5, reason: "five fetches a run" }, { tools: ["web_fetch"], ask: true }]) {
    for (const [harness, built] of [["pi", async () => (await piSpec(t, { toolSettings: { web_fetch: { permission: "allow" } }, toolQuotas: [quota] })).spec], ["codex", () => codexSpec(t, { toolSettings: { web_fetch: { permission: "allow" } }, toolQuotas: [quota] })]]) {
      const out = await callFetch(await built());
      assert.equal(out.isError, true, `${harness}: ${out.text}`);
      assert.ok(out.text.includes(quotaNodeText("web_fetch", quota)), `${harness}, in the quota's words: ${out.text}`);
    }
  }
});

test("pi: a tool the server sets to deny after the run was claimed is refused as the call node runs: the settings are read again first", async (t) => {
  const built = await piSpec(t, { settings: { web_fetch: { permission: "allow" } } });
  // Set while the run goes: no decision of the run's gate has read the store since its claim.
  await built.server.settings.put("tool-settings", { web_fetch: { permission: "deny" } });
  const out = await callFetch(built.spec);
  assert.equal(out.isError, true, out.text);
  assert.match(out.text, /The learned workflow fetch-one failed: .*web_fetch/, out.text);
  assert.match(out.text, /deny|denied/i, out.text);
});

// A call node's arguments are held as the agent's own call of its tool is: a path one names in the folder an MCP tool's
// file setting files its answers in is refused before the tool runs, in the gate's words (tool-gate.ts filedRefusal), as
// the agent's own read there is. pdf_pages is the one call node tool that opens a run file.
const PAGES = { v: 2, name: "pages-one", schemas: { In: { type: "object", properties: { path: { type: "string" } }, required: ["path"] }, Pages: { type: "object" } }, input: { schemaId: "In" }, output: { schemaId: "Pages", path: "pages" }, root: { node: "call", label: "draw", via: "tool", tool: "pdf_pages", args: { path: "{path}" }, out: "Pages", as: "pages", deadline_s: 30 } };
const FILED_KEY = "mcp:stripe/list_charges";
const FILED = { [FILED_KEY]: { file: { folder: "stripe/pages", show: ["has_more"] } } };

test("pi: a learned workflow's call node whose path is in a filed folder is refused before its tool runs, in the gate's words; one outside it runs", async (t) => {
  const { spec } = await piSpec(t, { toolSettings: FILED, flows: [{ name: "pages-one", description: "Draws a PDF's pages", workflow: PAGES }], granted: ["read", "pdf_pages"] });
  const tool = spec.session.tools.find((one) => one.name === LEARNED_WORKFLOW_TOOL);
  assert.ok(tool, `the run lists learned_workflow: ${JSON.stringify(spec.session.tools.map(({ name }) => name))}`);
  const call = (path, id) => tool.call({ name: "pages-one", input: { path } }, { callId: id, signal: new AbortController().signal });
  for (const [path, id] of [["stripe/pages/list_charges-1.json", "c-1"], ["Stripe/Pages/a.pdf", "c-2"], ["notes/../stripe/pages/a.pdf", "c-3"]]) {
    const out = await call(path, id);
    assert.equal(out.isError, true, out.text);
    assert.match(out.text, new RegExp(`pdf_pages can't be called: ${path.replace(/[.]/g, "\\.")} is in stripe/pages/, the folder this agent's setting for ${FILED_KEY} files that tool's answers in \\(its file setting\\)`), out.text);
  }
  // Outside the folder the tool runs: no such PDF here, in pdf_pages' own words.
  const outside = await call("notes/a.pdf", "c-4");
  assert.equal(outside.isError, true, outside.text);
  assert.doesNotMatch(outside.text, /can't be called/, outside.text);
  assert.match(outside.text, /pdf_pages/, outside.text);
});

// The gate holds a pdf_pages path as pdf_pages opens it (posix.normalize, then the Workspace's relative path), not as the
// agent's file tools read one: a `~` or `file:` prefix that normalizes away opens the filed folder, so it is refused; one
// that stays is a folder of that name, and `@` is no prefix to pdf_pages, so those run; an absolute path is pdf_pages' own
// refusal.
test("pi: a learned pdf_pages call node's path is held as pdf_pages opens it: a ~ or file: prefix that normalizes into the filed folder is refused", async (t) => {
  const { spec } = await piSpec(t, { toolSettings: FILED, flows: [{ name: "pages-one", description: "Draws a PDF's pages", workflow: PAGES }], granted: ["read", "pdf_pages"] });
  const tool = spec.session.tools.find((one) => one.name === LEARNED_WORKFLOW_TOOL);
  const call = (path, id) => tool.call({ name: "pages-one", input: { path } }, { callId: id, signal: new AbortController().signal });
  const refused = ["~skip/../stripe/pages/a.pdf", "file:skip/../stripe/pages/a.pdf", "~/../stripe/pages/a.pdf", "file:/../stripe/pages/a.pdf", "~skip/../Stripe/Pages/a.pdf"];
  for (const [i, path] of refused.entries()) {
    const out = await call(path, `p-${i}`);
    assert.equal(out.isError, true, out.text);
    assert.match(out.text, new RegExp(`pdf_pages can't be called: ${path.replace(/[.~]/g, "\\$&")} is in stripe/pages/, the folder this agent's setting for ${FILED_KEY} files that tool's answers in \\(its file setting\\)`), out.text);
  }
  // pdf_pages opens these outside the folder: it runs, and finds no such PDF here, in its own words.
  for (const [i, path] of ["~skip/stripe/pages/a.pdf", "file:x/stripe/pages/a.pdf", "@stripe/pages/a.pdf"].entries()) {
    const out = await call(path, `r-${i}`);
    assert.equal(out.isError, true, out.text);
    assert.doesNotMatch(out.text, /can't be called/, out.text);
    assert.match(out.text, /pdf_pages: no file/, out.text);
  }
  // An absolute path pdf_pages never opens: it is refused.
  const absolute = await call("/workspace/stripe/pages/a.pdf", "a-1");
  assert.equal(absolute.isError, true, absolute.text);
});
