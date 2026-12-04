// EXPERIMENTAL (runner/pane-drivers.ts, attach-clis.ts): what differs by a pane's CLI is its
// driver, one for each CLI a pane runs, and the words its refusals say.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ATTACH_CLIS, PANE_CLI_WORDS, paneCliRefusal, paneMessageRefusal } from "../dist/attach-clis.js";
import { PANE_DRIVERS, paneDriverOf } from "../dist/runner/pane-drivers.js";

test("each CLI a pane runs has a driver, and words for its refusals; a CLI no driver runs is refused in words", () => {
  for (const cli of ATTACH_CLIS) {
    const driver = paneDriverOf(cli);
    assert.equal(driver.cli, cli);
    assert.equal(PANE_DRIVERS[cli], driver);
    assert.ok(driver.home && !driver.home.includes("/"));
    // What it keeps across claims: files it only appends to (its threads), or files it rewrites, snapshotted (agy's).
    assert.ok(Boolean(driver.sessions) !== Boolean(driver.state), `${cli} keeps its conversations one way`);
    assert.equal(typeof driver.model, "function");
    assert.equal(typeof driver.start, "function");
    assert.ok(PANE_CLI_WORDS[cli].command.startsWith("agentrun "));
  }
  assert.equal(new Set(ATTACH_CLIS.map((cli) => paneDriverOf(cli).home)).size, ATTACH_CLIS.length, "each CLI's home is its own");
  assert.throws(() => paneDriverOf("nope"), /runs no pane of nope/);
  assert.equal(paneMessageRefusal("pi"), "A pane takes its messages in its pi session: attach with `agentrun pi --run <run id>`.");
  assert.equal(paneMessageRefusal("codex"), "A pane takes its messages in Codex: attach with `agentrun codex --run <run id>`.");
  assert.equal(paneCliRefusal("codex", "r1", "pi"), "This agent's live pane is a Codex session (run r1): `agentrun codex` joins it. To start a pi pane instead, stop it first: `agentrun runs stop r1`.");
});
