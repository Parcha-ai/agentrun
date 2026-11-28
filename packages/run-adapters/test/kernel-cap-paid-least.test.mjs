// A paid call with a `least` (the least it can be sent at: a scrape whose pages its caller caps to fit) is held at its
// whole price when the cap holds that; else at what the cap has left when that holds the least, the admission's fitUsd
// saying so; refused, in the cap's words for the least, only when what is left holds not even that. A call with no
// least, or a least not under its price, is held whole or refused as before.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import * as cap from "../dist/kernel/cap/index.js";

const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
const SCRAPE = { name: "Firecrawl's scrape", holdUsd: 9.9, basis: "Firecrawl's most for a scrape: 10000 credits", chargedBy: "firecrawl", least: { usd: 0.00099, basis: "Firecrawl's most for a scrape of one page: 1 credit" } };
async function toolsAt(capUsd) {
  const store = memorySessionStore();
  return { store, tools: await cap.runCap({ sessions: store, capUsd: () => capUsd, modelOf: () => undefined }).tools(await store.open(cap.TOOL_SESSION)) };
}

test("a cap that holds the whole price holds it whole, least or not", async () => {
  const { tools } = await toolsAt(20);
  const admitted = await tools.admit({ ...SCRAPE, id: "c1#1" });
  near(admitted.heldUsd, 9.9, "held whole");
  assert.equal(admitted.fitUsd, undefined, "held at its price: no fit");
  near(tools.heldUsd(), 9.9, "the run holds it");
});

test("a run with no cap holds nothing and says no fit: its call is sent whole", async () => {
  const { tools } = await toolsAt(undefined);
  const admitted = await tools.admit({ ...SCRAPE, id: "c1#1" });
  assert.equal(admitted.fitUsd, undefined, `no fit on an uncapped run: ${JSON.stringify(admitted)}`);
  const { least: _least, ...plain } = SCRAPE;
  assert.equal((await tools.admit({ ...plain, id: "c2#2" })).fitUsd, undefined, "nor for a call with no least");
});

test("a cap with less than the price but at least the least left holds what is left, and settles within it", async () => {
  const { store, tools } = await toolsAt(5);
  const admitted = await tools.admit({ ...SCRAPE, id: "c1#1" });
  near(admitted.heldUsd, 5, "held at the $5 left");
  near(admitted.fitUsd, 5, "the fit says it: $5, below the $9.90 price");
  near(tools.heldUsd(), 5, "the run holds $5, not $9.90");
  const [record] = (await store.read(cap.TOOL_SESSION)).filter((r) => r.kind === RUNNER_RECORDS.request).map((r) => r.data);
  near(record.heldUsd, 5, "its record's hold is the $5 held");
  assert.equal(JSON.stringify(record).includes("least"), false, `no least on its record: ${JSON.stringify(record)}`);
  await tools.settle("c1#1", 0.00099);
  near(tools.spentUsd(), 0.00099, "settled at its charge");
  // A second, with $4.99901 left: held at that.
  near((await tools.admit({ ...SCRAPE, id: "c2#2" })).heldUsd, 5 - 0.00099, "the next is held at what is left now");
});

test("what is left holds not the least: refused in the cap's words, naming the least", async () => {
  const { tools } = await toolsAt(0.0005);
  const refused = await tools.admit({ ...SCRAPE, id: "c1#1" }).then(() => undefined, (error) => error);
  assert.ok(refused instanceof cap.CapRefused, `refused: ${refused ?? "admitted"}`);
  assert.equal(refused.forGood, false, "for room: a raise would send it");
  assert.match(refused.message, /^spend_cap_reached: /);
  assert.match(refused.message, /one page/, `the least's basis: ${refused.message}`);
  near(tools.heldUsd(), 0, "nothing held");
});

test("no least, or a least not under the price: held whole or refused as before", async () => {
  const { tools } = await toolsAt(5);
  const { least: _least, ...whole } = SCRAPE;
  const plain = await tools.admit({ ...whole, id: "c1#1" }).then(() => undefined, (error) => error);
  assert.ok(plain instanceof cap.CapRefused, "no least: refused");
  assert.match(plain.message, /10000 credits/, `the price's basis: ${plain.message}`);
  const high = await tools.admit({ ...SCRAPE, id: "c2#2", least: { usd: 9.9, basis: "the same" } }).then(() => undefined, (error) => error);
  assert.ok(high instanceof cap.CapRefused, "a least equal to the price is no least: refused");
  near(tools.heldUsd(), 0, "nothing held");
});
