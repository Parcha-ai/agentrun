// Who an SDK run's compile ask is charged by (runner/sdk-ask.ts askChargedBy, the run's budgets' chargedBy for it): the
// provider whose key the ask is sent on, as its route names it, never the run's own model's provider nor the model's
// maker. A Claude model sent through a router is charged by the router, with the maker's key set or not, so it draws on
// the router's allowance. The route is the runner's own (model-route.ts routeOf, through askRouteOf). Provider names are
// read from the server's model keys, never written out.
import assert from "node:assert/strict";
import { test } from "node:test";

const { askRouteOf, askChargedBy } = await import("../dist/runner/sdk-ask.js");
const { routeOf } = await import("../dist/runner/model-route.js");
const { PI_WIRES } = await import("../dist/runner/adapter-run-spec.js");
const { MODEL_KEYS } = await import("../dist/model.js");

const router = MODEL_KEYS.find((key) => key.byVendor);
const maker = MODEL_KEYS.find((key) => key.id !== router.id && router.byVendor[key.id] && key.harnesses.includes("claude-agent"));
const askOf = (model, env) => askRouteOf(model, env, (one) => routeOf(one, env, "default", PI_WIRES));

test("an SDK run's ask on a Claude model through the router, with both keys set, is charged by the router", async () => {
  const route = await askOf(`${router.id}/${router.byVendor[maker.id]}`, { [router.field]: "sk-test", [maker.field]: "sk-test" });
  assert.equal(askChargedBy(route), router.id, JSON.stringify(route.named));
});

test("an SDK run's ask on the maker's own Claude model, with the router's key alone, is charged by the router it goes through", async () => {
  const route = await askOf(maker.model, { [router.field]: "sk-test" });
  assert.equal(askChargedBy(route), router.id, JSON.stringify(route.named));
});

test("an SDK run's ask on the maker's own key is charged by the maker", async () => {
  const route = await askOf(maker.model, { [maker.field]: "sk-test" });
  assert.equal(askChargedBy(route), maker.id, JSON.stringify(route.named));
});
