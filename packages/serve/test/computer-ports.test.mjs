// POST /v2/computers/held/{id}/ports (computer-ports.ts) and the MCP tool computers_port: a port of a held computer
// opened through its provider's own tunnel, sent to the run's runner over the computer call channel (PORT_OPEN), which
// asks the claim's provider (ClaimComputer.port) and answers its URL and guard. On --faux's computers, claimed through
// the runner's seam (computers-held-fixture.mjs), whose claim stands in for a provider's port: nothing is rented.
import assert from "node:assert/strict";
import { test } from "node:test";
import { claimSeam, heldServer } from "./computers-held-fixture.mjs";
import { scratch } from "./support.mjs";

const { runChannelCall } = await import("../dist/runner/computer-channel.js");
const { PORT_OPEN } = await import("../dist/computer-channel.js");

const TOKEN = "port-token-not-a-secret";

/** A provider's port as a claim has it: 8000 answers the tunnel and its guard, 22 is held by the vendor's own service. */
function tunnel() {
  const asked = [];
  const port = async (port, signal) => {
    asked.push({ port, signal: signal instanceof AbortSignal });
    if (port === 8080) return { ok: false, error: { code: "refused", message: "Nothing is listening on port 8080. Start the server first." } };
    if (port === 22) return { ok: false, error: { code: "refused", message: "something else listens on port 22 in the machine (the vendor's own service), so it is not opened" } };
    return { ok: true, value: { url: `https://${port}-box.edge.test`, auth: { type: "provider_token", header: "x-fake-token", value: TOKEN } } };
  };
  return { asked, port };
}

test("POST /computers/held/{id}/ports opens the port through the claim's provider and answers its URL and guard, no-store; it is the owner's call, moving the hold's until", { timeout: 240_000 }, async (t) => {
  const provider = tunnel();
  const { server } = await heldServer(t, { seam: claimSeam(await scratch(t), { port: provider.port }) });
  const got = (await server.api("POST", "/computers/held", { kind: "desktop" })).body;
  const before = (await server.api("GET", `/computers/held/${got.id}`)).body.until;
  await new Promise((resolve) => setTimeout(resolve, 50));
  const opened = await server.api("POST", `/computers/held/${got.id}/ports`, { port: 8000 });
  assert.deepEqual([opened.status, opened.body], [200, { id: got.id, port: 8000, url: "https://8000-box.edge.test", auth: { type: "provider_token", header: "x-fake-token", value: TOKEN } }], JSON.stringify(opened.body));
  assert.equal(opened.headers.get("cache-control"), "no-store");
  assert.deepEqual(provider.asked, [{ port: 8000, signal: true }], "the claim's provider, asked once, under the call's signal");
  const after = (await server.api("GET", `/computers/held/${got.id}`)).body.until;
  assert.ok(Date.parse(after) > Date.parse(before), `the owner's call moved the hold's until: ${before} then ${after}`);
  const again = await server.api("POST", `/computers/held/${got.id}/ports`, { port: 8000 });
  assert.equal(again.status, 200, "opened again, answered again");
});

test("the runner answers port.open from its computer's port, and the call's journal record keeps neither the URL nor the token; a computer with no port answers unsupported", async () => {
  const provider = tunnel();
  const ran = await runChannelCall({ kind: "sandbox", client: {}, port: provider.port }, { method: PORT_OPEN, params: { port: 8000 } }, AbortSignal.timeout(5_000));
  assert.deepEqual(ran.answer, { ok: true, value: { url: "https://8000-box.edge.test", auth: { type: "provider_token", header: "x-fake-token", value: TOKEN } } });
  assert.deepEqual([ran.record.method, ran.record.ok], [PORT_OPEN, true]);
  assert.ok(!JSON.stringify(ran.record).includes(TOKEN) && !JSON.stringify(ran.record).includes("edge.test"), JSON.stringify(ran.record));
  const none = await runChannelCall({ kind: "sandbox", client: {} }, { method: PORT_OPEN, params: { port: 8000 } }, AbortSignal.timeout(5_000));
  assert.deepEqual([none.answer.ok, none.answer.error?.code, none.record.code], [false, "unsupported", "unsupported"], JSON.stringify(none));
});

test("a ports body not right is 422 naming its field, the provider never asked; the call route takes no port.open; the provider's refusal is 424 in its words; once let go, 409", { timeout: 240_000 }, async (t) => {
  const provider = tunnel();
  const { server } = await heldServer(t, { seam: claimSeam(await scratch(t), { port: provider.port }) });
  const got = (await server.api("POST", "/computers/held", { kind: "desktop" })).body;
  for (const [body, field, reason] of [[{}, "port", "missing"], [{ port: 0 }, "port", "wrong_type"], [{ port: 65_536 }, "port", "wrong_type"], [{ port: "8000" }, "port", "wrong_type"], [{ port: 80.5 }, "port", "wrong_type"], [{ port: 8000, public: true }, "public", "not_allowed"]]) {
    const refused = await server.api("POST", `/computers/held/${got.id}/ports`, body);
    assert.deepEqual([refused.status, refused.body.error?.code, refused.body.error?.fields?.[0]?.field, refused.body.error?.fields?.[0]?.reason], [422, "input_invalid", field, reason], `${JSON.stringify(body)}: ${JSON.stringify(refused.body)}`);
  }
  const viaCall = await server.api("POST", `/computers/held/${got.id}/call`, { method: "port.open", params: { port: 8000 } });
  assert.deepEqual([viaCall.status, viaCall.body.error?.fields?.[0]?.field], [422, "method"], "port.open is no protocol method on the call route");
  assert.deepEqual(provider.asked, [], "the provider was never asked");

  const held = await server.api("POST", `/computers/held/${got.id}/ports`, { port: 22 });
  assert.deepEqual([held.status, held.body.error?.code, held.body.error?.details?.computer_error?.code], [424, "upstream_failed", "refused"], JSON.stringify(held.body));
  assert.match(held.body.error.message, /port 22 .*the vendor's own service/);

  await server.api("DELETE", `/computers/held/${got.id}`);
  const late = await server.api("POST", `/computers/held/${got.id}/ports`, { port: 8000 });
  assert.deepEqual([late.status, late.body.error?.code], [409, "computer_not_live"], JSON.stringify(late.body));
});

test("a port of a computer past its limits.max_seconds is refused by the route as a call's or an exec's is (409, its cap's words), the provider never asked", { timeout: 240_000 }, async (t) => {
  const provider = tunnel();
  const { server } = await heldServer(t, { seam: claimSeam(await scratch(t), { port: provider.port }) });
  const got = (await server.api("POST", "/computers/held", { kind: "desktop", limits: { max_seconds: 2 } })).body;
  const startedAt = Date.parse((await server.api("GET", `/runs/${got.id}`)).body.created_at);
  const before = await server.api("POST", `/computers/held/${got.id}/ports`, { port: 8000 });
  assert.equal(before.status, 200, JSON.stringify(before.body));
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, startedAt + 2_500 - Date.now())));
  const late = await server.api("POST", `/computers/held/${got.id}/ports`, { port: 8000 });
  assert.deepEqual([late.status, late.body.error?.code], [409, "computer_not_live"], JSON.stringify(late.body));
  assert.match(late.body.error.message, /reached its limits\.max_seconds of 2 s/);
  assert.deepEqual(provider.asked.map((one) => one.port), [8000], "asked once, before the cap");
});

test("a computer whose claim opens no port (its provider declares none) is 424 saying so; a run that is no held computer's is 404", { timeout: 240_000 }, async (t) => {
  const { server } = await heldServer(t);
  const got = (await server.api("POST", "/computers/held", { kind: "desktop" })).body;
  const none = await server.api("POST", `/computers/held/${got.id}/ports`, { port: 8000 });
  assert.deepEqual([none.status, none.body.error?.code, none.body.error?.details?.computer_error?.code], [424, "upstream_failed", "unsupported"], JSON.stringify(none.body));
  assert.match(none.body.error.message, /opens no port/);
  const missing = await server.api("POST", "/computers/held/run_nothere/ports", { port: 8000 });
  assert.equal(missing.status, 404, JSON.stringify(missing.body));
});

test("computers_port is the route: the port's URL and guard as structured content; a refusal is a result with isError", { timeout: 240_000 }, async (t) => {
  const provider = tunnel();
  const { server } = await heldServer(t, { seam: claimSeam(await scratch(t), { port: provider.port }) });
  const got = (await server.api("POST", "/computers/held", { kind: "desktop" })).body;
  const mcp = async (method, params) => {
    const res = await fetch(`${server.baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${server.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    assert.equal(res.status, 200, method);
    return res.json();
  };
  const tool = async (args) => (await mcp("tools/call", { name: "computers_port", arguments: args })).result;
  const opened = await tool({ id: got.id, port: 8000 });
  assert.equal(opened.isError, undefined, JSON.stringify(opened));
  assert.deepEqual(opened.structuredContent, { id: got.id, port: 8000, url: "https://8000-box.edge.test", auth: { type: "provider_token", header: "x-fake-token", value: TOKEN } });
  const refused = await tool({ id: got.id, port: 22 });
  assert.equal(refused.isError, true);
  assert.equal(refused.structuredContent?.error?.code, "upstream_failed");
  const empty = await server.api("POST", `/computers/held/${got.id}/ports`, { port: 8080 });
  assert.deepEqual([empty.status, empty.body.error?.code, empty.body.error?.details?.computer_error?.code], [424, "upstream_failed", "refused"]);
  assert.match(empty.body.error.message, /Nothing is listening on port 8080\. Start the server first\./);
  const failed = await tool({ id: got.id, port: 8080 });
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent.error.code, "upstream_failed");
  assert.equal(failed.structuredContent.error.message, empty.body.error.message);
  const listed = (await mcp("tools/list", {})).result.tools.find((one) => one.name === "computers_port");
  assert.deepEqual(listed.inputSchema.required, ["id", "port"]);
  assert.match(listed.description, /Start the server first/);
  assert.ok(listed.description.length < 300, `a short description: ${listed.description.length} chars`);
});

function launchMachine(provider, runId, name, deadline, ctx) {
  return provider.host.create({
    gpu: { type: "H100", count: 1 }, image: "lambda-stack", name, lifetimeMs: 3_600_000, backstopAt: deadline, egress: true,
    labels: { "agentrun.run": runId, "agentrun.epoch": "1", "agentrun.agent": "trainer",
      "agentrun.computer": "1", "agentrun.computer.name": name, "agentrun.computer.deadline": deadline },
  }, ctx);
}

// A child can commit its end while the runner still waits for its vendor's delete
// to disappear. SIGTERM sees no active runs then, but waits for the same claim.
test("after a held port and release, a stop cuts the vendor confirmation wait but sends the delete", { timeout: 60_000 }, async (t) => {
  const { serve } = await import("./support.mjs");
  const { fakeLambda } = await import("../../computer/test/fake-lambda.mjs");
  const { stopOnSignals } = await import("../dist/stop-signals.js");
  const { endingDeletes, figuresOf, intervalWrites } = await import("../dist/workspace/computer-intervals.js");
  const { sweepServerComputers } = await import("../dist/workspace/computer-janitor.js");
  const { PROVIDERS } = await import("@parcha/agentrun-computer");
  const { create } = await import("@parcha/agentrun-computer/lambda");
  const f = fakeLambda();
  const ctx = { timeoutMs: 30_000 };
  const name = "computer-0123456789ab";
  const deadline = new Date(f.now + 3_600_000).toISOString();
  const seam = claimSeam(await scratch(t));
  const polling = Promise.withResolvers();
  let release;
  const server = await serve(t, {
    childRuns: {},
    computerForClaim: async (launch, store, deps) => {
      const provider = await deps.providers.lambda({
        ...f.options, timeouts: { goneMs: 10_000 },
        fetch: async (url, init) => {
          if (f.killed.length && url.endsWith("/instances/1")) {
            polling.resolve();
            return Response.json({ data: { ...row, status: "terminating" } });
          }
          return f.options.fetch(url, init);
        },
      }, {});
      const { id } = await launchMachine(provider, launch.runId, name, deadline, ctx);
      const [row] = f.instances;
      const writes = intervalWrites(store);
      await writes.opened(provider.id, id, launch.runId, "sandbox", figuresOf({ gpu: { type: "H100", count: 1 } }));
      const metered = endingDeletes(provider, provider.id, writes);
      return {
        ...await seam.computerForClaim(launch, store),
        port: async (port) => ({ ok: true, value: await provider.host.port(id, port, ctx) }),
        release: () => release ??= metered.release({ id, name }, "delete"),
      };
    },
  });
  const got = await server.api("POST", "/computers/held", { kind: "desktop" });
  assert.equal(got.status, 201, got.body.error?.message);
  const path = `/computers/held/${got.body.id}`;
  const opened = await server.api("POST", path + "/ports", { port: 8765 });
  assert.equal((await fetch(opened.body.url)).status, 403);
  assert.equal((await server.api("DELETE", path)).body.released, true);
  await polling.promise;
  const exit = Promise.withResolvers();
  const stop = stopOnSignals({ close: server.stop, stopping: server.stopping, done: exit.resolve, say() {} });
  stop("SIGTERM");
  assert.equal(await exit.promise, 0);
  assert.deepEqual(f.killed, ["1"]);
  assert.equal((await release).error?.code, "aborted", "the runner stopped polling without claiming the instance was gone");
  await assert.rejects(fetch(opened.body.url), /fetch failed/);

  // The next runner sees an empty listing. Only a read of this id can confirm the end.
  const next = await serve(t, { data: server.data, runner: false });
  const interval = async () => (await next.store.computerIntervals.forRun(got.body.id))[0];
  const seconds = async () => (await next.api("GET", path)).body.gpu_seconds;
  const open = await interval();
  assert.equal(open.endedAt, null);
  assert.deepEqual(f.instances, []);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 120_000 });
  const before = await seconds();
  t.mock.timers.tick(10_000);
  assert.equal(await seconds(), before + 10, "the interrupted delete left the GPU meter running");
  f.reads.length = 0;
  const { bootSealKey } = await import("../dist/seal-key.js");
  const { providerSecretsOf } = await import("../dist/workspace/computer-providers.js");
  const seal = await bootSealKey(next.store, next.data, { role: "runner" });
  t.after(() => seal.release());
  const secrets = providerSecretsOf(next.store, seal.key, "lambda");
  const computers = {
    kinds: { PROVIDERS }, keyOf: async () => f.options.apiKey,
    providers: { lambda: () => create({ ...f.options, secrets, fetch: async (url, init) => {
      const response = await f.options.fetch(url, init);
      if (url.endsWith("/instances/1")) t.mock.timers.tick(3_000);
      return response;
    } }) },
  };
  await sweepServerComputers({ store: next.store, computers });
  const confirmed = Date.now();
  const after = await seconds();
  t.mock.timers.tick(60_000);
  assert.deepEqual({ endedAt: (await interval()).endedAt, seconds: await seconds() }, { endedAt: confirmed, seconds: after });
  assert.equal(after, before + 13);
  assert.deepEqual(f.reads.map(({ path }) => path), ["/instances", "/instances/1"]);
  assert.deepEqual(f.killed, ["1"]);
});

test("an expired drain keeps the Lambda session available to the held claim's final folder sync before delete", { timeout: 60_000 }, async (t) => {
  const { serve } = await import("./support.mjs");
  const { fakeLambda } = await import("../../computer/test/fake-lambda.mjs");
  const { storedFolder, holdSynced } = await import("../dist/workspace/synced-folder.js");
  const { FakeArchilDisk } = await import("./fixtures/archil-fake.mjs");
  const { archilWorkspace, runKey } = await import("../dist/workspace/index.js");
  const disk = new FakeArchilDisk();
  const root = runKey("acme", "r1");
  const synced = archilWorkspace(disk, root).syncStore();
  const seam = claimSeam(await scratch(t));
  const f = fakeLambda();
  const name = "computer-0123456789ab";
  const ctx = { timeoutMs: 30_000 };
  let beforeDelete, release;
  const server = await serve(t, {
    runnerTiming: { drainMs: 1 },
    computerForClaim: async (launch, store, deps) => {
      const claim = await seam.computerForClaim(launch, store);
      const provider = await deps.providers.lambda(f.options, {});
      const { id } = await launchMachine(provider, launch.runId, name, new Date(f.now + 3_600_000).toISOString(), ctx);
      const { client } = claim.computer.computer;
      // Every folder read needs the provisioned computer's session, including the last one.
      const folder = await holdSynced(synced, { ...client, call: async (...args) => {
        await provider.host.session(id, ctx);
        return client.call(...args);
      } }, await storedFolder(synced));
      const end = async () => {
        try {
          await folder.sync();
        } finally {
          beforeDelete = disk.files.get(root + "/late.log");
          await provider.release({ id, name }, "delete");
        }
      };
      return { ...claim, release: () => release ??= end() };
    },
  });
  const got = await server.api("POST", "/computers/held", { kind: "desktop" });
  assert.equal(got.status, 201, got.body.error?.message);
  seam.boxes[0].plant.file("/workspace/late.log", "last change");
  await server.closeRunner();
  assert.deepEqual(f.killed, ["1"]);
  assert.equal(beforeDelete && Buffer.from(beforeDelete).toString(), "last change");
});
