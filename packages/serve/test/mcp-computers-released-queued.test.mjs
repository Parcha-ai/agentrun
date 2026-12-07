import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxComputers } from "../dist/faux-computers.js";
import { computerTools } from "../dist/mcp-computers.js";

test("computers_start reports the named provider's capacity failure after its hold reads released", async () => {
  const provider = "faux-dial";
  const runId = "run-1";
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
  const start = computerTools({
    providers: async () => fauxComputers().kinds.PROVIDERS,
    table: [],
    now: () => new Date(),
    timing: { pollMs: 5 },
  }).find((tool) => tool.name === "computers_start");
  const call = async ({ method, path, body }) => {
    if (method === "POST" && path === "/runs") {
      assert.equal(body.definition.computer.provider, provider);
      return answer(202, { run_id: runId });
    }
    assert.equal(`${method} ${path}`, `GET /runs/${runId}`);
    const read = reads.length > 1 ? reads.shift() : reads[0];
    return answer(200, { run_id: runId, ...read });
  };

  const result = await start.run({ kind: "desktop", provider }, { call, origin: "http://serve.test", version: "0", requestId: "req_test" });
  assert.equal(result.isError, true);
  const { error } = result.structuredContent;
  assert.equal(error.code, "computer_unavailable");
  assert.deepEqual(error.details.tried, [{
    provider,
    run_id: runId,
    outcome: "computer_unavailable: Faux dial is at capacity",
    code: "computer_unavailable",
    reason: "capacity",
    left: "nothing",
  }]);
});
