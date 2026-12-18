// The fal models an API-only server (AGENTRUN_API_ONLY=1) can price (GET /settings/fal/models, listFalModels): served to
// the backend's own token, as the price of a job is (quoteFalJob), so the backend's catalog offers only the models a job
// of can be priced. Read-only and stores nothing; never in a workspace, as the quote is not.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { serve } from "./support.mjs";

const { API_ONLY_ROUTES, WORKSPACE_ROUTES } = await import("../dist/api-only.js");

const OPERATOR = randomBytes(24).toString("hex");

test("the fal model listing is an API-only route for the server's own token, never a workspace's, as the quote is", () => {
  for (const name of ["listFalModels", "quoteFalJob"]) {
    assert.ok(API_ONLY_ROUTES.has(name), `${name} is served API-only`);
    assert.ok(!WORKSPACE_ROUTES.has(name), `${name} is the server's own token's alone`);
  }
});

test("on an API-only server the token reads the fal listing (200), where it was refused as not found", async (t) => {
  const server = await serve(t, { apiOnly: true, tokens: [{ id: "ops", token: OPERATOR }] });
  const res = await fetch(`${server.url}/v2/settings/fal/models`, { headers: { authorization: `Bearer ${OPERATOR}` } });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  // This server reaches fal neither through a gateway nor on its own key: the listing says so and offers none.
  assert.equal(body.route, "none");
  assert.deepEqual(body.models, []);
});
