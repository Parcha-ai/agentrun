import assert from "node:assert/strict";
import { test } from "node:test";
import { Harness } from "@earendil-works/pi-durable";
import { valueOf } from "../dist/computer-exec.js";
import { waitForExit } from "../dist/computers-held.js";
import { computerHold } from "../dist/workspace/computer-hold.js";
import { claimSeam, mcpClient, tableNow } from "./computers-held-fixture.mjs";
import { until } from "./runner-support.mjs";
import { scratch, secretWritePath, serve } from "./support.mjs";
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

test("an expired lifetime sends the runner's process exit (cap) and the computer's release (expired), with no usage when no interval was measured", async (t) => {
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
  assert.deepEqual(messages("computer.released"), [{ id, provider, ended_by: "expired" }]);
  assert.deepEqual(messages("computer.process_exited"), [{ id, process_id: "p1", exit_code: null, signal: "KILL", ended_by: "cap" }]);
});

secretWritePath(["DELETE"], /^\/settings\/webhook$/);

async function watchingDesktop(t) {
  const hook = await receiver(t);
  const seam = claimSeam(await scratch(t));
  const { api } = await serve(t, { ...PRIVATE_OK, mcpRouteTable: tableNow(), computerForClaim: seam.computerForClaim });
  const { id } = (await api("POST", "/computers/held", { kind: "desktop" })).body;
  const path = `/computers/held/${id}`;
  const box = seam.boxes[0];
  let starts = 0;
  box.overrides["process.start"] = () => ({ id: `p${++starts}`, pid: starts });
  const enable = () => api("PUT", "/settings/webhook", { url: hook.url });
  const exec = async () => assert.equal((await api("POST", `${path}/exec`, { argv: ["make"] })).status, 200);
  const exit = (pid) => until(() => ofType(hook.got, "computer.process_exited").some(({ body }) => JSON.parse(body).data.process_id === pid), `exit for ${pid} while held`);
  return { api, path, box, enable, exec, exit };
}

test("the server's exit wait skips the person's hold: a take-over goes through at once, and an exit while held is sent", async (t) => {
  const hook = await receiver(t);
  const seam = claimSeam(await scratch(t), { hold: () => computerHold() });
  const { api } = await serve(t, { ...PRIVATE_OK, mcpRouteTable: tableNow(), computerForClaim: seam.computerForClaim });
  const { id } = (await api("POST", "/computers/held", { kind: "desktop" })).body;
  const box = seam.boxes[0];
  const hold = seam.holds[0];
  const ended = Promise.withResolvers();
  box.overrides["process.start"] = () => ({ id: "p1", pid: 1 });
  box.overrides["process.wait"] = () => ended.promise;
  await api("PUT", "/settings/webhook", { url: hook.url });
  assert.equal((await api("POST", `/computers/held/${id}/exec`, { argv: ["make"] })).status, 200);
  await until(() => box.methods().includes("process.wait"), "the server's exit wait");
  assert.equal(hold.take(), true);
  assert.equal(hold.state(), "person", "the take is the person's at once, not pending behind the server's wait");
  const at = Date.now();
  ended.resolve({ id: "p1", running: false, exitCode: 0, signal: null, startedAt: at, endedAt: at });
  await until(() => ofType(hook.got, "computer.process_exited").length === 1, "the exit, sent while the person holds it");
  assert.equal(hold.state(), "person");
});

test("enabling and re-enabling the webhook follows commands started while it was off", async (t) => {
  const { api, enable, exec, exit } = await watchingDesktop(t);
  await exec();
  await enable();
  await exit("p1");
  assert.equal((await api("DELETE", "/settings/webhook")).status, 204);
  await exec();
  await enable();
  await exit("p2");
});

test("the exit watcher retries a failed connection after a delay while the computer stays up", async (t) => {
  const { box, enable, exec, exit } = await watchingDesktop(t);
  await enable();
  box.overrides["process.wait"] = { result: { ok: false, error: { code: "gone", message: "connection closed" } } };
  const start = Date.now();
  await exec();
  await until(() => box.methods().includes("process.wait"), "first wait");
  delete box.overrides["process.wait"];
  await exit("p1");
  assert.ok(Date.now() - start >= 500);
  assert.equal(box.methods().filter((method) => method === "process.wait").length, 2);
});

test("a permanent refusal, a release or a disabled webhook stops exit retries", async () => {
  const run = { run_id: "held", labels: {} };
  for (const stop of ["not_found", "release", "disabled"]) {
    const deps = { walks: { get: async () => ({ releasing: stop === "release" }) }, runOver: async () => false };
    let calls = 0;
    const wait = waitForExit(deps, run, "p1", async (method) => {
      assert.equal(++calls, 1);
      return valueOf(method, { ok: false, error: { code: stop === "not_found" ? stop : "timeout" } });
    }, () => !calls || stop !== "disabled");
    if (stop === "not_found") await assert.rejects(wait, /not_found/);
    else assert.equal(await wait, undefined);
  }
});

test("a failed watch write keeps its answer for the next channel commit without repeating the wait", async (t) => {
  const open = Harness.open;
  let writes = 0;
  t.mock.method(Harness, "open", async (...args) => {
    const harness = await open(...args);
    const commit = harness.commit.bind(harness);
    t.mock.method(harness, "commit", (change, context) => commit((tx) => change(new Proxy(tx, {
      get(target, key) {
        const method = Reflect.get(target, key, target);
        if (key !== "appendEntry") return typeof method === "function" ? method.bind(target) : method;
        return (conversation, entry) => {
          if (entry.kind === "computer.process_watch" && ++writes === 1) throw new Error("write failed");
          return method.call(target, conversation, entry);
        };
      },
    })), context));
    return harness;
  });
  const { api, path, box, enable, exec, exit } = await watchingDesktop(t);
  await enable();
  await exec();
  await until(() => writes === 1, "failed watch write");
  await api("POST", `${path}/call`, { method: "ping" });
  await exit("p1");
  assert.equal(writes, 2);
  assert.equal(box.methods().filter((method) => method === "process.wait").length, 1);
});
