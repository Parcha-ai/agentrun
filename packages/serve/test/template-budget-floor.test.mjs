// A template's budget becomes the agent's per-run cap at apply, and a hosted console refuses a cap under its $0.50
// floor: a bundled template below it is one no hosted run can start, and the template page has no field to raise it.
// Every bundled template's budget is either absent or at the floor or above; gambling-jury's and certificate-check's
// are set above it, at $1.00.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { manifestOf } from "../dist/manifest.js";

const TEMPLATES = fileURLToPath(new URL("../templates/", import.meta.url));
const HOSTED_FLOOR_USD = 0.5;
const budgetOf = (name) => manifestOf(readFileSync(join(TEMPLATES, name, "agent.md"), "utf8"))?.budget?.per_run_usd;

test("no bundled template declares a per-run budget under the hosted floor", () => {
  const all = readdirSync(TEMPLATES, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(TEMPLATES, entry.name, "agent.md")))
    .map((entry) => ({ name: entry.name, manifest: manifestOf(readFileSync(join(TEMPLATES, entry.name, "agent.md"), "utf8")) }));
  assert.ok(all.length > 10, "the templates were read");
  const budgets = all.filter(({ manifest }) => manifest?.budget !== undefined);
  assert.ok(budgets.length > 5, "the budgets were read");
  const under = budgets
    .map(({ name, manifest }) => ({ name, usd: manifest.budget?.per_run_usd }))
    .filter(({ usd }) => typeof usd !== "number" || usd < HOSTED_FLOOR_USD);
  assert.deepEqual(under, []);
});

test("gambling-jury and certificate-check declare a $1.00 per-run budget", () => {
  assert.deepEqual(["gambling-jury", "certificate-check"].map((name) => [name, budgetOf(name)]), [["gambling-jury", 1], ["certificate-check", 1]]);
});
