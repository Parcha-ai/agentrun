// The browser of a Codex or Claude Code run, whose sub-agents' calls run on the root conversation beside the lead's: the
// binding tools.ts makes tells them apart by the sub-agent each call is booked under, so each has a tab of its own in the
// run's one session, and one that has done its work leaves none. Bound as the CLI spec binds it, on the faux browser vendor
// and a fake Chrome with several tabs.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import * as faux from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { chrome } from "./fixtures/faux-browser-tabs.mjs";
import { scratch, toolLedger } from "./support.mjs";

const { FAUX_BROWSER_ENV } = await import("../dist/tools.js");
const { FAUX_ENV } = await import("../dist/model.js");
const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
const { hostLifecycle } = await import("../dist/runner/adapter-loop.js");
const { browserHostTools, hostToolCtxOf } = await import("../dist/runner/adapter-run-spec.js");
const { bookedIn } = await import("../dist/paid-calls.js");
const { priceEnvOf } = await import("../dist/browser-cost.js");
const { heldRedactor, runnerSecrets, secretRedactor } = await import("../dist/runner/redact.js");

const FIXTURE = new URL("./fixtures/faux-browser-tabs.mjs", import.meta.url).pathname;
const HOME = "https://home.test/";
const A = "https://a.test/";
const B = "https://b.test/";

test("a CLI run's sub-agents each browse in a tab of their own, in the run's one session, and one that ends closes its tab", { timeout: 60_000 }, async (t) => {
  const dir = await scratch(t);
  const work = join(dir, "run", "work");
  mkdirSync(work, { recursive: true });
  const env = { [FAUX_ENV]: "faux", [FAUX_BROWSER_ENV]: FIXTURE, [TOOL_PLANE_ENV]: JSON.stringify({ browser: "browserbase" }), [priceEnvOf("browserbase")]: "0.6", BROWSERBASE_API_KEY: "fake-test-key", BROWSERBASE_PROJECT_ID: "fake-project" };
  const lifecycle = hostLifecycle();
  const registry = createRegistry();
  const paid = await toolLedger(5);
  const host = { where: { root: join(dir, "run"), work, ref: { id: "run-1" } }, env, redact: heldRedactor(secretRedactor(runnerSecrets(env, []))), install: (extension) => registry.install(extension), ...lifecycle.register, ledger: { paid } };
  let harness;
  const run = { get harness() { return harness; } };
  const { tools } = await browserHostTools(host, ["browser"], { browser: "browserbase" }, hostToolCtxOf(run, ctx, new Map(), work));
  const models = createModels();
  models.setProvider(faux.fauxProvider({ models: [{ id: "faux-1" }] }).provider);
  harness = await Harness.open(new MemoryStorage(), { models, registry, onReport: () => {} }, ctx);
  let released;
  const release = () => (released ??= (async () => { for (const stop of lifecycle.beforeRelease) await stop(harness); })());
  t.after(async () => {
    await release().catch(() => undefined);
    await harness.close(ctx).catch(() => undefined);
    await chrome.close_server();
  });
  await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } }, init: async (tx, id) => { for (const write of lifecycle.onConversation) await write(tx, Number(id)); } });
  for (const settle of lifecycle.beforeResume) await settle(harness);

  let calls = 0;
  /** A call of `tool` as the adapter loop makes it: booked under the call, and under the sub-agent whose it is. */
  const call = async (child, tool, args) => {
    const id = `call-${(calls += 1)}`;
    const answer = await bookedIn({ call: id, ...(child ? { conversation: child } : {}), paid }, () => tools.find((one) => one.name === tool).call(args, { callId: id, signal: new AbortController().signal }));
    assert.equal(answer.isError, false, `${child ?? "lead"}'s ${tool}: ${answer.text}`);
    return answer.text;
  };
  const goto = (child, url) => call(child, "run", { actions: [{ op: "goto", url }] });
  const read = async (child) => (await call(child, "browser_read", { what: "url" })).match(/https:\/\/[a-z]+\.test\/|about:blank/g)?.at(-1);

  await goto(undefined, HOME);
  await goto("child-a", A);
  await goto("child-b", B);
  assert.equal(await read("child-a"), A);
  assert.equal(await read("child-b"), B);
  assert.equal(await read(undefined), HOME);

  for (const ended of lifecycle.childEnded) await ended(harness, "child-a");
  assert.deepEqual(chrome.addresses(), [B, HOME].sort());
  assert.equal(await read("child-b"), B);
  assert.equal(await read(undefined), HOME);
});
