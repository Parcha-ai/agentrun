// The run's process is started with its harness's name (run-child-host.ts RUN_HARNESS_ENV), which a run-as helper reads
// before anything of the run's has run: the launch's own, or its agent's where the launch names none, never what the
// runner's environment, the agent or the request says under that name.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";

const { childLoops, RUN_HARNESS_ENV } = await import("../dist/runner/run-child-host.js");
const { launchBody } = await import("../dist/run-launch.js");
const { heldRedactor } = await import("../dist/runner/redact.js");

for (const [who, launched, saved, told] of [
  ["the launch's", "codex", "pi", "codex"],
  ["its agent's, where the launch names none", undefined, "codex", "codex"],
  ["the default, where neither does", undefined, undefined, "pi"],
]) test(`a run's process is started with its harness's name: ${who}`, { timeout: 60_000 }, async (t) => {
  const { store, dir: data } = await storeOn(t);
  const planted = { env: { [RUN_HARNESS_ENV]: "muse" }, [RUN_HARNESS_ENV]: "muse" };
  await store.agents.create({ id: "agent", name: "Plain" }, { id: "rev", kind: "agentic", body: { instructions: "Answer.", ...planted, ...(saved ? { harness: saved } : {}) } });
  const { harness: _, ...body } = launchBody({ input: { content: "Answer." }, title: "Answer", place: { mode: "runner" }, harness: launched ?? "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" }, { body: { ...body, ...planted, ...(launched ? { harness: launched } : {}) } });
  const out = join(data, "said.json");
  const program = join(data, "program.mjs");
  writeFileSync(program, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env.${RUN_HARNESS_ENV} ?? null));\n`);
  const deps = { store, data, sealKey: Buffer.alloc(32, 7), env: { PATH: process.env.PATH, HOME: "/tmp", [RUN_HARNESS_ENV]: "muse" }, computerForClaim: async () => { throw new Error("no computer here"); } };
  const loop = childLoops({ deps, isolation: { kind: "process", why: "a test's runner" }, log: () => {}, argv: [process.execPath, program] })({
    signal: new AbortController().signal, journal: (claim) => store.journal(claim), flush: async () => {}, delivered: Promise.resolve(), redact: heldRedactor((text) => text),
  });
  await assert.rejects(loop.start(await store.claim("run", "fixture", { leaseMs: 60_000 })));
  assert.equal(JSON.parse(readFileSync(out, "utf8")), told);
});
