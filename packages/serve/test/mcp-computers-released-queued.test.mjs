import assert from "node:assert/strict";
import { test } from "node:test";
import { heldComputersRoute } from "../dist/computers-held.js";
import { ApiError } from "../dist/errors.js";
import { fauxComputers } from "../dist/faux-computers.js";
import { computerTools } from "../dist/mcp-computers.js";

/** A walk's record as the store's settings keep it (deps.walks), over a Map. */
function memoryWalks() {
  const rows = new Map();
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  return {
    get: async (key) => rows.get(key),
    putIfAbsent: async (key, value) => (rows.has(key) || rows.set(key, value), rows.get(key)),
    replaceIf: async (key, was, value) => (rows.has(key) && same(rows.get(key), was) ? (rows.set(key, value), true) : false),
    removeIf: async (key, was) => (rows.has(key) && same(rows.get(key), was) ? (rows.delete(key), true) : false),
    all: async ({ prefix }) => [...rows].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value, updatedAt: Date.now() })),
  };
}

test("computers_start reports the named provider's capacity failure after its hold reads released", async () => {
  const provider = "faux-dial";
  const computer = { kind: "desktop", provider, held: { state: "released" } };
  const reads = [
    { status: "queued", computer },
    {
      status: "failed",
      computer,
      error: { code: "computer_unavailable", message: "Faux dial is at capacity", details: { reason: "capacity" } },
    },
  ];
  const answer = (status, body) => ({ status, headers: {}, bytes: Buffer.from(JSON.stringify(body)), tooBig: false });
  const deps = {
    providers: async () => fauxComputers().kinds.PROVIDERS,
    table: [],
    now: () => new Date(),
    timing: { pollMs: 5 },
    walks: memoryWalks(),
  };
  const start = computerTools().find((tool) => tool.name === "computers_start");
  // The routes POST /computers/held calls, scripted: Settings says the provider is ready, its run is made under the id
  // the walk names, and each read of it follows `reads` (the last repeated).
  let made;
  const runs = async ({ method, path, body }) => {
    if (method === "GET" && path === "/computers") return answer(200, { kinds: [{ kind: "desktop", providers: [{ id: provider, ready: true, runs_refused: null }] }] });
    if (method === "POST" && path === "/runs") {
      assert.equal(body.definition.computer.provider, provider);
      made = body;
      return answer(202, { run_id: body.run_id });
    }
    assert.equal(`${method} ${path}`, `GET /runs/${made?.run_id}`);
    const read = reads.length > 1 ? reads.shift() : reads[0];
    return answer(200, { run_id: made.run_id, created_at: new Date().toISOString(), labels: made.labels, ...read });
  };
  // computers_start's call: POST /computers/held, the held route in process; its refusal answered as the server does.
  const call = async ({ method, path, body }) => {
    assert.equal(`${method} ${path}`, "POST /computers/held");
    try {
      const got = await heldComputersRoute("startHeldComputer", runs, deps, { query: new URLSearchParams(), body });
      return answer(got.status, got.body);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      return answer(error.status, { error: { code: error.code, message: error.message, ...error.extra } });
    }
  };

  const result = await start.run({ kind: "desktop", provider }, { call, origin: "http://serve.test", version: "0", requestId: "req_test" });
  assert.equal(result.isError, true);
  const { error } = result.structuredContent;
  assert.equal(error.code, "computer_unavailable");
  assert.deepEqual(error.details.tried, [{
    provider,
    run_id: made.run_id,
    outcome: "computer_unavailable: Faux dial is at capacity",
    code: "computer_unavailable",
    reason: "capacity",
    left: "nothing",
  }]);
});
