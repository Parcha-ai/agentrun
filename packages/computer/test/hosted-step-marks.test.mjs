// A hosted create's step marks (CreateContext.mark): the caller's hook is told each awaited step of the create by name and
// length, in order, so a run's log can say where a vendor's create spent its time. A hook that throws is never the
// create's failure, and a create given none runs as ever. Against the one fake host (test/fake-host.mjs): no vendor.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fakeHost, NETWORK_DESCRIPTOR } from "./fake-host.mjs";
import { API, fakeOrgoApi, fakeOrgoChannel, KEY, WORKSPACE } from "./fake-orgo.mjs";

const { HostedProvider } = await import("../dist/hosted/provider.js");
const { create: orgoProvider } = await import("../dist/orgo.js");

const SPEC = { image: "img", lifetimeMs: 600_000, network: "none" };
const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, listedStableMs: 0, mountMs: 2_000 };
/** Orgo's, as its own tests give them (orgo-provider.test.mjs). */
const ORGO_TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 500, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5 };
const dir = mkdtempSync(join(tmpdir(), "computer-step-marks-"));
const DAEMON_PATH = join(dir, "computerd");
writeFileSync(DAEMON_PATH, Buffer.from("a stand-in for computerd, linux/amd64\n"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

/** The steps a hosted create on a host whose daemon the adapter installs and starts says, in order: the request's list,
 *  the vendor's create, then the machine made ready (its daemon uploaded, then installed and started in one command,
 *  init; its hello, the probe inside, its daemon's reads first). An Archil computer's install is a command of its own,
 *  and marked install (hosted-provider.test.mjs). The listing's check runs after create answers: no step. */
const SERIAL = ["list", "daemon_read", "create", "running", "upload", "init", "hello", "inside.reads", "inside"];
/** inside's parts, each told as it ends, in this order, before inside (their total): a desktop's display, the daemon's
 *  reads with the network gate, the outside addresses under open or a list, the mount read back. */
const INSIDE_PARTS = ["inside.display", "inside.reads", "inside.outside", "inside.mount"];
/** The reads of the request's name that converge on it, which run beside the start (#createBeside): each told once, when
 *  it ends, after the vendor's create. A dial host, a named host and an Archil computer read them before and after. */
const BESIDE = ["converge", "converge.last"];
const STEPS = [...SERIAL, ...BESIDE];

test("a hosted create tells its mark hook each awaited step, in order, each with a length", async () => {
  const fake = fakeHost();
  const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
  const marks = [];
  const made = await provider.create(SPEC, { requestId: "req-marks-1", mark: (step, ms) => marks.push([step, ms]) });
  assert.equal(made.ok, true, made.ok ? "" : made.error.message);
  const steps = marks.map(([step]) => step);
  assert.deepEqual(steps.filter((step) => !BESIDE.includes(step)), SERIAL, JSON.stringify(marks));
  for (const step of BESIDE) {
    assert.equal(steps.filter((one) => one === step).length, 1, `${step} once: ${JSON.stringify(marks)}`);
    assert.ok(steps.indexOf(step) > steps.indexOf("create"), `${step} after the vendor's create: ${JSON.stringify(marks)}`);
  }
  assert.equal(steps.length, STEPS.length, JSON.stringify(marks));
  assert.ok(marks.every(([, ms]) => Number.isFinite(ms) && ms >= 0), JSON.stringify(marks));
  await provider.release(made.value, "delete");
});

test("inside is split into its parts, each told once as it ends and before inside, together no longer than inside; inside is told as ever", async () => {
  const fake = fakeHost({ descriptor: NETWORK_DESCRIPTOR, box: { reached: [] } });
  const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, kind: "desktop" });
  const marks = [];
  const spec = { ...SPEC, network: "open", labels: { "agentrun.run": "r1", "agentrun.epoch": "3" }, mount: { kind: "sync" } };
  const made = await provider.create(spec, { requestId: "req-marks-parts", mark: (step, ms) => marks.push([step, ms]) });
  assert.equal(made.ok, true, made.ok ? "" : made.error.message);
  const steps = marks.map(([step]) => step);
  // inside: one mark, its name and place as ever (after hello), and a number of ms.
  assert.equal(steps.filter((step) => step === "inside").length, 1, JSON.stringify(steps));
  const inside = marks.find(([step]) => step === "inside")[1];
  assert.ok(Number.isFinite(inside) && inside >= 0, JSON.stringify(marks));
  assert.ok(steps.indexOf("hello") < steps.indexOf("inside"), JSON.stringify(steps));
  // Its parts: a desktop's, under open, with a synced folder, so each of them; once each, in order, between hello and inside.
  const parts = steps.filter((step) => step.startsWith("inside."));
  assert.deepEqual(parts, INSIDE_PARTS, JSON.stringify(steps));
  for (const part of INSIDE_PARTS) assert.ok(steps.indexOf("hello") < steps.indexOf(part) && steps.indexOf(part) < steps.indexOf("inside"), `${part}: ${JSON.stringify(steps)}`);
  const sum = marks.filter(([step]) => step.startsWith("inside.")).reduce((total, [, ms]) => total + ms, 0);
  assert.ok(sum <= inside, `the parts (${sum} ms) are inside (${inside} ms): ${JSON.stringify(marks)}`);
  await provider.release(made.value, "delete");
});

test("under none on a linux computer with no mount, inside has the daemon's reads alone for a part: no display, no outside, no mount", async () => {
  const fake = fakeHost();
  const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
  const marks = [];
  const made = await provider.create(SPEC, { requestId: "req-marks-none", mark: (step, ms) => marks.push([step, ms]) });
  assert.equal(made.ok, true, made.ok ? "" : made.error.message);
  const steps = marks.map(([step]) => step);
  assert.deepEqual(steps.filter((step) => step.startsWith("inside")), ["inside.reads", "inside"], JSON.stringify(steps));
  assert.ok(marks.find(([step]) => step === "inside.reads")[1] <= marks.find(([step]) => step === "inside")[1], JSON.stringify(marks));
  await provider.release(made.value, "delete");
});

test("an Orgo create tells its mark hook each awaited step, in order: the workspace, the vendor's create, the desktop made ready", async () => {
  const api = fakeOrgoApi();
  const provider = orgoProvider({ apiKey: KEY, workspaceId: WORKSPACE, apiUrl: API, fetch: api.fetch, channel: fakeOrgoChannel(), daemonPath: DAEMON_PATH, timeouts: ORGO_TIMEOUTS });
  const marks = [];
  const made = await provider.create({ ...SPEC, image: "linux" }, { requestId: "req-marks-orgo", mark: (step, ms) => marks.push([step, ms]) });
  assert.equal(made.ok, true, made.ok ? "" : made.error.message);
  const steps = marks.map(([step]) => step);
  for (const step of ["daemon_read", "workspace", "list", "create", "running", "upload", "install", "init", "hello", "inside"]) assert.equal(steps.filter((one) => one === step).length, 1, `${step} once: ${JSON.stringify(steps)}`);
  assert.ok(steps.indexOf("create") < steps.indexOf("running") && steps.indexOf("running") < steps.indexOf("hello"), JSON.stringify(steps));
  assert.ok(marks.every(([, ms]) => Number.isFinite(ms) && ms >= 0), JSON.stringify(marks));
});

test("a mark hook that throws is never the create's failure; a create with none makes the same computer", async () => {
  const fake = fakeHost();
  const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
  let told = 0;
  const thrown = await provider.create(SPEC, { requestId: "req-marks-2", mark: () => { told += 1; throw new Error("a log that failed"); } });
  assert.equal(thrown.ok, true, thrown.ok ? "" : thrown.error.message);
  assert.equal(told, STEPS.length, "every step still told");
  const none = await provider.create(SPEC, { requestId: "req-marks-3" });
  assert.equal(none.ok, true, none.ok ? "" : none.error.message);
  await provider.release(thrown.value, "delete");
  await provider.release(none.value, "delete");
});
