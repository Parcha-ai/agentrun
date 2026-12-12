import assert from "node:assert/strict";
import { test } from "node:test";
import { claimSeam, mcpClient, tableNow } from "./computers-held-fixture.mjs";
import { scratch, serve } from "./support.mjs";
import { ofType, PRIVATE_OK, receiver, settled, verifies } from "./webhook-support.mjs";

test("a background command's exit reaches the signed webhook without a poll, once even when its end is read again on release", async (t) => {
  const hook = await receiver(t, (n) => n === 1 ? 503 : 200);
  const seam = claimSeam(await scratch(t));
  const server = await serve(t, { ...PRIVATE_OK, webhookRetryMs: [10], mcpRouteTable: tableNow(), computerForClaim: seam.computerForClaim });
  const { api, store } = server;
  const { body: set } = await api("PUT", "/settings/webhook", { url: hook.url });
  const { tool } = mcpClient(server);
  const { id, provider } = (await tool("computers_start", { kind: "desktop" })).structuredContent;
  const box = seam.boxes[0];
  const startedAt = Date.now();
  const first = { id: "p1", running: true, exitCode: null, signal: null, startedAt, endedAt: null };
  const second = { id: "p2", running: true, exitCode: null, signal: null, startedAt, endedAt: null };
  const finished = Promise.withResolvers();
  const killed = Promise.withResolvers();
  let count = 0;
  box.overrides["process.start"] = () => ({ id: `p${++count}`, pid: count });
  box.overrides["process.list"] = () => ({ processes: [first, second].slice(0, count), truncated: false, next: count });
  box.overrides["process.wait"] = ({ id }) => id === first.id ? finished.promise : killed.promise;
  box.overrides["process.signal"] = ({ signal }) => {
    killed.resolve(Object.assign(second, { running: false, signal, endedAt: Date.now() }));
    return {};
  };

  const exec = () => tool("computers_exec", { id, argv: ["make", "test"] });
  await exec();
  const until = async () => (await api("GET", `/computers/held/${id}`)).body.until;
  const before = await until();
  finished.resolve(Object.assign(first, { running: false, exitCode: 7, endedAt: Date.now() }));
  const exits = () => ofType(hook.got, "computer.process_exited");
  await hook.when(() => exits().length >= 2, "the process exit and its retry");
  assert.equal(await until(), before, "watching the process did not extend the owner's idle time");
  const [one, retry] = exits();
  assert.equal(one.headers["webhook-id"], retry.headers["webhook-id"]);
  assert.equal(one.body, retry.body);
  assert.deepEqual(JSON.parse(one.body).data, { id, process_id: "p1", exit_code: 7, signal: null, ended_by: "itself" });
  assert.equal((await api("GET", `/computers/held/${id}/exec/p1`)).body.exit_code, 7);

  await exec();
  await store.computerIntervals.opened({ runId: id, provider, providerId: "device", kind: "desktop", gpuType: "H100", gpuCount: 2, cpus: 4, memoryMb: 8192, diskGb: 10, startedAt });
  await store.computerIntervals.ended(provider, "device", startedAt + 5_000);
  await tool("computers_release", { id });
  await api("DELETE", `/computers/held/${id}`);
  const releases = () => ofType(hook.got, "computer.released");
  await hook.when(() => releases().length && exits().length >= 3 && ofType(hook.got, "run.ended").length, "both exits, release and run end");
  await settled(server.data);
  assert.equal(exits().length, 3, "one retry and one new exit");
  assert.deepEqual(JSON.parse(exits()[2].body).data, { id, process_id: "p2", exit_code: null, signal: "KILL", ended_by: "release" });
  assert.equal(releases().length, 1);
  assert.deepEqual(JSON.parse(releases()[0].body).data, { id, provider, ended_by: "release", gpu_seconds: 10, compute_seconds: 5 });
  for (const message of hook.got) assert.ok(verifies(set.signing_secret, message));
});

test("a lifetime cap sends the runner's process exit and release, with no usage when no interval was measured", async (t) => {
  const hook = await receiver(t);
  const seam = claimSeam(await scratch(t));
  const { api, data } = await serve(t, { ...PRIVATE_OK, mcpRouteTable: tableNow(), computerForClaim: seam.computerForClaim });
  await api("PUT", "/settings/webhook", { url: hook.url });
  const { id, provider } = (await api("POST", "/computers/held", { kind: "desktop", limits: { max_seconds: 6 } })).body;
  const box = seam.boxes[0];
  const process = { id: "p1", running: true, exitCode: null, signal: null, startedAt: Date.now(), endedAt: null };
  const killed = Promise.withResolvers();
  box.overrides["process.wait"] = () => killed.promise;
  box.overrides["process.list"] = () => ({ processes: [process], truncated: false, next: 1 });
  box.overrides["process.signal"] = ({ signal }) => {
    killed.resolve(Object.assign(process, { running: false, signal, endedAt: Date.now() }));
    return {};
  };
  assert.equal((await api("POST", `/computers/held/${id}/exec`, { argv: ["sleep", "60"] })).status, 200);
  await hook.when((got) => ofType(got, "run.ended").length, "the capped run's end");
  await settled(data);
  const messages = (type) => ofType(hook.got, type).map(({ body }) => JSON.parse(body).data);
  assert.deepEqual(messages("computer.released"), [{ id, provider, ended_by: "cap" }]);
  assert.deepEqual(messages("computer.process_exited"), [{ id, process_id: "p1", exit_code: null, signal: "KILL", ended_by: "cap" }]);
});
