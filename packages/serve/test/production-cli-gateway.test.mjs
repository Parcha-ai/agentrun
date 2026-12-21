// The production-CLI subjects' gateway (production-cli-adapter.mjs gatewayFor) hands its scripted provider only the
// harness's requests. This box probes every new loopback listener with a bare `GET /` (fixtures/stranger.mjs); a script
// that counts each request as one model step (conformance-codex.mjs scriptedResponses, for a cut) would take the probe for
// a step, and the run's later answers would come one step early: under load, a cut answer's continuation got an
// uncut empty answer and the run failed "without an answer".
import assert from "node:assert/strict";
import { test } from "node:test";
import { gatewayFor } from "./production-cli-adapter.mjs";

test("a stranger's bare GET / to the gateway is answered 404 and never reaches the script; the harness's request does", async (t) => {
  const handed = [];
  const gateway = await gatewayFor(async (url, init) => (handed.push([init.method, new URL(url).pathname]), new Response("{}", { status: 200 })));
  t.after(() => gateway.close());
  const root = new URL(gateway.origin).origin;
  assert.equal((await fetch(`${root}/`)).status, 404);
  assert.equal((await fetch(`${root}/`, { method: "HEAD" })).status, 404);
  assert.equal((await fetch(`${gateway.origin}/responses`, { method: "POST", body: "{}" })).status, 200);
  assert.deepEqual(handed, [["POST", "/v1/responses"]]);
});
