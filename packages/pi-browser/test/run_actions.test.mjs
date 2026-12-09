import assert from "node:assert/strict";
import { test } from "node:test";
import { BROWSER_TOOLS, browserSection, browserToolsFor } from "@parcha/pi-browser";
import { cdpDriver } from "../dist/driver/cdp.js";
import { stagehandDriver } from "../dist/driver/stagehand.js";
import { MOVE_ACTION_OPS, RUN_ACTION_OPS } from "./types/run-action-ops.mjs";

const runOf = (tools) => tools.find((tool) => tool.name === "run");
const opsOf = (run) => run.parameters.properties.actions.items.oneOf.map((schema) => schema.properties.op.const).sort();

test("the run actions the types name are exactly the ones each contract's schema admits: scroll, wait and back for an actions-only driver alone", () => {
  assert.deepEqual(opsOf(runOf(BROWSER_TOOLS)), [...RUN_ACTION_OPS].sort());
  assert.deepEqual(opsOf(runOf(browserToolsFor(false, cdpDriver()))), [...RUN_ACTION_OPS, ...MOVE_ACTION_OPS].sort());
});

test("the raw-CDP factory marks itself actions-only: its run takes actions alone, its text names no code and opens with a goto action", () => {
  for (const signIns of [false, true]) {
    const run = runOf(browserToolsFor(signIns, cdpDriver()));
    assert.deepEqual([Object.keys(run.parameters.properties), run.parameters.required], [["actions"], ["actions"]]);
    const section = browserSection({ idleReleaseS: 180 }, { signedIn: signIns, driver: cdpDriver() });
    for (const text of [JSON.stringify(run), section]) assert.doesNotMatch(text, /\bcode\b|JavaScript|Playwright|Stagehand|\b(page|context)\.\w/i);
    assert.ok(run.description.indexOf('{"actions":[{"op":"goto"') < run.description.indexOf("click"), "the first example is a goto action");
    for (const text of [run.description, section]) {
      assert.match(text, /browser_read already reads the whole loaded page, so scroll only for content that loads late or for a screenshot/);
      assert.match(text, /at most 30 (seconds )?in all in one call/);
    }
  }
});

test("a driver with no mark keeps the contract and the section it had", () => {
  assert.equal(browserToolsFor(false, stagehandDriver()), BROWSER_TOOLS);
  assert.deepEqual(browserToolsFor(true, stagehandDriver()), browserToolsFor(true));
  assert.equal(browserSection({ idleReleaseS: 180 }, { driver: stagehandDriver() }), browserSection({ idleReleaseS: 180 }));
  assert.match(browserSection({ idleReleaseS: 180 }), /JavaScript against the Playwright-shaped page API/);
});
