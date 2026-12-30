// A hosted run's browser is driven by pi-browser's raw-CDP driver, which takes actions only, so its `run` has no `code`
// input: a call that carries `code` fails the tool's schema before anything reaches the page, with or without actions
// beside it, and no code an agent writes runs in the server's own process or in the page
// (the Stagehand Playwright facade, which runs a call's code in Node, is the examples' and tests' alone). The driver's own
// refusal of code, behind the schema, is tested in pi-browser (cdp_driver.test.mjs). Checked as the
// runner binds the browser tool (tools.ts): on an agent's browser computer of each provider a hosted server offers
// (Browserbase, Kernel and the local Chrome) and on the tool plane's vendor (Browserbase, Kernel), with and without the
// test-only faux switch. The browser is pi-browser's fake CDP page, its provider a stand-in that hands over the page's URL;
// the model is pi-ai's faux. No network.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import * as faux from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { fakeAxPage } from "../../pi-browser/test/fixtures/fake-ax-page.mjs";
import { scratch } from "./support.mjs";

const { TOOLS, FAUX_BROWSER_ENV } = await import("../dist/tools.js");
const { FAUX_ENV } = await import("../dist/model.js");
const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
const { hostLifecycle } = await import("../dist/runner/adapter-loop.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const kernelCap = await import("../../run-adapters/dist/kernel/cap/index.js");

const FAUX_BROWSER = new URL("./fixtures/faux-browser.mjs", import.meta.url).pathname;
/** The code the agent sends: a marker that no CDP command may carry. */
const CODE = "return await page.evaluate(() => 'ran-in-node-or-page-7f3a')";

/** A browser provider's sessions as the claim hands them to the tool (resolve-computer.ts ClaimBrowser), each session
 *  `page`'s CDP URL, ended once it is closed. */
function claimBrowser(provider, page) {
  let closed = false;
  return { provider, maxLifetimeS: 3_600, features: {}, open: async () => "sess-1", find: async () => [], running: async () => !closed, cdp: async () => ({ url: page.url }), close: async () => void (closed = true) };
}

/** The run's ledger as the adapter loop hands it: the kernel cap's paid calls under a $5 cap. */
async function runLedger() {
  const sessions = memorySessionStore();
  const paid = await kernelCap.runCap({ sessions, capUsd: () => 5, now: () => Date.parse("2026-12-02T12:00:00Z"), modelOf: () => undefined }).tools(await sessions.open(kernelCap.TOOL_SESSION));
  return { paid };
}

/** The browser bound as the runner binds it, on `config` (the agent's computer's provider, or the plane's vendor) with
 *  `env`, on a Harness; one turn whose model sends `run` with code, then with code beside an action, then a snapshot, then stops. */
async function codeCall(t, config, env) {
  const page = await fakeAxPage();
  t.after(() => page.close());
  const dir = await scratch(t);
  const root = join(dir, "run");
  mkdirSync(join(root, "work"), { recursive: true });
  const lifecycle = hostLifecycle();
  const registry = createRegistry();
  const opened = [];
  const where = config.computer
    ? { browserComputer: claimBrowser(config.computer, page) }
    : { planeBrowsers: { held: { browserbase: true, kernel: true }, open: async (vendor) => (opened.push(vendor), claimBrowser(vendor, page)) } };
  const hostEnv = { ...(config.plane ? { [TOOL_PLANE_ENV]: JSON.stringify({ browser: config.plane }) } : {}), ...env };
  const host = { where: { root, work: join(root, "work"), ref: { id: "run-1" } }, env: hostEnv, redact: heldRedactor((text) => text), install: (extension) => registry.install(extension), ...lifecycle.register, ledger: await runLedger(), ...where };
  const binding = await TOOLS.browser.bind(host);
  const model = faux.fauxProvider({ models: [{ id: "faux-1" }] });
  const results = [];
  const turns = [faux.fauxToolCall("run", { code: CODE }), faux.fauxToolCall("run", { code: CODE, actions: [{ op: "wait", seconds: 1 }] }), faux.fauxToolCall("snapshot", {})];
  model.setResponses(Array.from({ length: 5 }, () => (context) => {
    const answered = context.messages.filter((m) => m.role === "toolResult");
    if (answered.length) results.push(answered.at(-1));
    const next = turns[answered.length];
    return next ? faux.fauxAssistantMessage([next], { stopReason: "toolUse" }) : faux.fauxAssistantMessage([faux.fauxText("done")], { stopReason: "stop" });
  }));
  const models = createModels();
  models.setProvider(model.provider);
  const harness = await Harness.open(new MemoryStorage(), { models, registry, onReport: () => {} }, ctx);
  t.after(() => harness.close(ctx).catch(() => undefined));
  const conversation = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" }, tools: binding.tools }, init: async (tx, id) => { for (const write of lifecycle.onConversation) await write(tx, Number(id)); } });
  for (const settle of lifecycle.beforeResume) await settle(harness);
  await (await conversation.submit({ type: "input", content: "Browse." }, ctx)).wait(ctx);
  for (const stop of lifecycle.beforeRelease) await stop(harness);
  return { results, page, opened };
}

const textOf = (result) => (result?.content ?? []).map((part) => part.text ?? "").join("");

/** Both `run` calls with code were refused by the schema, naming the field, and the code is in no CDP command. */
function codeRefused([coded, beside], page, name) {
  for (const result of [coded, beside]) {
    assert.equal(result.isError, true, `${name}: ${textOf(result)}`);
    assert.match(textOf(result), /Validation failed for tool "run"[^]*\bcode: unknown field/, name);
  }
  assert.ok(!JSON.stringify(page.calls).includes("ran-in-node-or-page-7f3a"), `${name}: the code reached no CDP command`);
}

const CONFIGS = [
  { name: "an agent's Browserbase browser computer", computer: "browserbase" },
  { name: "an agent's Kernel browser computer", computer: "kernel" },
  { name: "an agent's local Chrome browser computer", computer: "local-chrome" },
  { name: "the tool plane's Browserbase", plane: "browserbase" },
  { name: "the tool plane's Kernel", plane: "kernel" },
];
const ENVS = [
  { name: "as served", env: {} },
  { name: "with the faux model switch on", env: { [FAUX_ENV]: "faux" } },
];

for (const config of CONFIGS) {
  for (const { name, env } of ENVS) {
    test(`${config.name}, ${name}: run with code is refused before anything reaches the page, and the raw-CDP driver reads the page`, { timeout: 60_000 }, async (t) => {
      const { results, page, opened } = await codeCall(t, config, env);
      assert.equal(results.length, 3, JSON.stringify(results));
      codeRefused(results, page, config.name);
      const snapshot = results[2];
      // The same session's snapshot is read over CDP: the driver is the raw-CDP one, on the URL the provider handed over.
      assert.equal(snapshot.isError, false, textOf(snapshot));
      assert.ok(page.calls.some((call) => call.method === "Accessibility.getFullAXTree"), JSON.stringify(page.calls.map((call) => call.method)));
      assert.deepEqual(opened, config.plane ? [config.plane] : [], "the plane's vendor opened through the runner's plane, the computer's through its claim");
    });
  }
}

test("an agent's browser computer keeps the raw-CDP driver even where the faux browser is named: the faux browser stands in only for the plane's vendor on a faux run", { timeout: 60_000 }, async (t) => {
  for (const computer of ["browserbase", "kernel", "local-chrome"]) {
    const { results, page } = await codeCall(t, { computer }, { [FAUX_ENV]: "faux", [FAUX_BROWSER_ENV]: FAUX_BROWSER });
    codeRefused(results, page, computer);
    assert.ok(page.calls.some((call) => call.method === "Accessibility.getFullAXTree"), `${computer}: its snapshot read the page over CDP`);
  }
});
