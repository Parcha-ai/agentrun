// What the Archil and MCP proxies add to each call (design section 7): the same calls made by a runner on the store
// (the disk called directly, the MCP server called by the runner's own gateway) and by a runner in remote mode (each call
// through the runner API's TLS hop to the server, which makes it), over the same fakes on loopback, in one process. The
// medians and 95th percentiles are reported as diagnostics; the bound asserted is loose, a guard against a proxy that
// waits on something, never a benchmark. Loopback hides network time: in a cluster add one hop's round trip (1-3 ms).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { apiOver } from "./runner-api-support.mjs";
import { stores } from "./runner-support.mjs";
import { archilOn, claimedVia, portOf, scratchDir } from "./runner-api-proxies-support.mjs";

const { remoteArchilClaim } = await import("../dist/runner/remote-archil.js");
const { remoteMcp } = await import("../dist/runner/remote-mcp.js");
const { mcpForClaim, mcpForRemoteClaim } = await import("../dist/runner/mcp-run.js");
const { mcpServersOverStore } = await import("../dist/mcp-servers-store.js");
const { heldRedactor, keepText } = await import("../dist/runner/redact.js");
const { archilWorkspace } = await import("../dist/workspace/index.js");

/** The most a proxied call's median may add over the direct one's on loopback before this fails (ms). */
const ADDED_MAX_MS = 250;
const PATH = { PATH: process.env.PATH ?? "/usr/bin:/bin" };

/** `n` timings of `fn` (ms), after two warm-up calls. */
async function timed(n, fn) {
  await fn(-1);
  await fn(-2);
  const out = [];
  for (let i = 0; i < n; i++) {
    const at = performance.now();
    await fn(i);
    out.push(performance.now() - at);
  }
  return out.sort((a, b) => a - b);
}
const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
const shown = (ms) => `${ms.toFixed(2)} ms`;

/** Reports `name`'s direct and proxied timings and what the proxy adds, and holds the median it adds under the bound. */
function report(t, name, direct, proxied) {
  const added = pct(proxied, 50) - pct(direct, 50);
  t.diagnostic(`${name}: direct p50 ${shown(pct(direct, 50))} p95 ${shown(pct(direct, 95))}; through the server p50 ${shown(pct(proxied, 50))} p95 ${shown(pct(proxied, 95))}; added p50 ${shown(added)}`);
  assert.ok(added < ADDED_MAX_MS, `${name}: the proxy adds ${shown(added)} at the median`);
}

test("latency: an Archil file call and an exec through the server, beside the same calls on the disk directly", { timeout: 120_000 }, async (t) => {
  const { server } = await stores({ runners: 0 });
  await server.agents.create({ id: "agent-l", name: "Agent L" }, { id: "rev-l", kind: "agentic", body: { instructions: "Answer." } });
  const archil = await archilOn(t, server);
  const api = await apiOver(t, server, { opens: archil.opens, proxies: archil.proxies });
  const port = portOf(t, api);
  const claim = await claimedVia(server, port, "run-l", { agentId: "agent-l", revisionId: "rev-l" });
  const remote = (await remoteArchilClaim(port, claim, () => {})).disk;
  const fake = archil.disks.get(remote.id);
  // Archil's listing pages hold up to 1,000 keys; the fake's default of 2 would time many pages, not one call.
  fake.pageSize = 1_000;
  const direct = archilWorkspace(fake, "agents/agent-l/runs/direct/work");
  const proxied = archilWorkspace(remote, "agents/agent-l/runs/proxied/work");
  const body = randomBytes(4096);
  for (const [name, n, call] of [
    ["write (4 KiB)", 40, (ws, i) => ws.write(`f-${i}.bin`, body)],
    ["read (4 KiB)", 40, (ws, i) => ws.read(`f-${Math.max(i, 0)}.bin`)],
    ["list", 40, (ws) => ws.list("")],
    ["exec", 10, (ws) => ws.exec(["true"], { env: PATH, timeoutMs: 20_000 })],
  ]) {
    report(t, `Archil ${name}`, await timed(n, (i) => call(direct, i)), await timed(n, (i) => call(proxied, i)));
  }
});

test("latency: an MCP tool call through the server, beside the same call by a runner on the store", { timeout: 120_000 }, async (t) => {
  const { server } = await stores({ runners: 0 });
  const key = randomBytes(32);
  const registry = mcpServersOverStore(server, { AGENTRUN_SEAL_KEY: key.toString("base64") }, "test");
  registry.attach("http://127.0.0.1:9", "http://127.0.0.1:9", true); // key-gate: loopback-rule a local install's own address in a test, never an endpoint
  t.after(() => registry.close());
  const token = `not-a-secret-${"latency-bearer-0001"}`;
  const fake = await startFakeMcp({ token });
  t.after(() => fake.close());
  await registry.save("fake", { url: fake.url, auth: { type: "bearer", token } });
  const row = await server.mcp.server("fake");
  const pin = { fake: { url: row.url, tools: row.tools.map(({ input_schema, ...tool }) => ({ ...tool, inputSchema: input_schema })) } };
  await server.agents.create({ id: "agent-l", name: "Agent L" }, { id: "rev-l", kind: "agentic", body: { instructions: "Answer.", tools: ["mcp:fake/add"] }, mcpPin: pin });
  const data = scratchDir(t);
  const api = await apiOver(t, server, { opens: { sealKey: key, env: {}, data }, proxies: { mcp: { loopback: true } } });
  const port = portOf(t, api);
  const common = { harness: { commit: async () => undefined }, work: () => data, redact: heldRedactor(keepText) };
  // A runner on the store: its own gateway, the credential opened with the seal key.
  await server.runs.create({ id: "run-direct", agentId: "agent-l", revisionId: "rev-l" });
  const held = await server.claim("run-direct", "runner-direct", { leaseMs: 600_000 });
  const direct = await mcpForClaim({ ...common, loopback: true, claim: held, store: server, sealKey: key, grants: ["mcp:fake/add"] });
  t.after(() => direct.release());
  // A runner in remote mode: its gateway over the server's proxy.
  const claim = await claimedVia(server, port, "run-proxied", { agentId: "agent-l", revisionId: "rev-l" });
  const forwarder = remoteMcp(port, claim);
  const proxied = await mcpForRemoteClaim({ ...common, claim, step: forwarder.step, send: forwarder.send });
  t.after(() => proxied.release());
  const add = (mcp) => (i) => mcp.tools.find((tool) => tool.name === "mcp__fake__add").call({ a: i, b: 1 }, { callId: `call-${randomBytes(4).toString("hex")}`, signal: new AbortController().signal });
  report(t, "MCP tool call", await timed(40, add(direct)), await timed(40, add(proxied)));
});
