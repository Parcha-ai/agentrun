#!/usr/bin/env node
// fake-agy.mjs whose every start adds 45% of a pane's state budget to its conversation's store (FAKE_AGY_GROW), set
// here since the pane starts agy on an environment of its own: two claims' records together pass the budget, one
// claim's alone does not (pane-loop.test.mjs).
import { PANE_STATE_BUDGET } from "../../dist/runner/pane-drivers.js";

process.env.FAKE_AGY_GROW = String(Math.floor(PANE_STATE_BUDGET * 0.45));
await import("./fake-agy.mjs");
