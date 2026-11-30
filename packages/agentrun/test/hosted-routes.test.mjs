// The hosted routes this CLI's own commands call, kept beside its hosted serve floor in package.json (agentrun.hostedRoutes,
// agentrun.hostedServeFloor). The release holds the CLI until hosted runs that serve or newer (scripts/hosted-serve-floor.mjs),
// so a command that starts calling another route must name it here, and whoever adds it checks which serve first served it.
// A route is a path of the server's OpenAPI document, as the generated command table holds it (lib/commands.generated.mjs);
// a source calls it when the path stands alone as a string, a template whose `{param}`s are `${...}`, or the tail of
// `${base}/...`, up to a closing quote, a query or another `${...}`. A route built on a variable that holds part of its path
// (race's `${agentPath}/runs`, POST /agents/{agent_id}/runs) is not seen, so the list may name such a route by hand.
// The deployment boundary test checks its observed requests too, including variable-built import and sync paths.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { COMMANDS } from "../lib/commands.generated.mjs";

const pkg = new URL("../", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("package.json", pkg), "utf8"));
const listed = manifest.agentrun?.hostedRoutes;
const paths = [...new Set(COMMANDS.map(command => command.path))];
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const matchers = paths.map(path => [path, new RegExp(`(?<=["'\`}])${path.split("/").map(segment => /^\{[^}]+\}$/.test(segment) ? "\\$\\{[^}\\n]*\\}" : escape(segment)).join("/")}(?=["'\`?$])`)]);

/** The routes of the server's document that `source` calls. */
const routesIn = source => matchers.filter(([, pattern]) => pattern.test(source)).map(([path]) => path);

const sources = ["lib", "bin"].flatMap(dir => readdirSync(new URL(`${dir}/`, pkg)).filter(file => file.endsWith(".mjs") && file !== "commands.generated.mjs").map(file => `${dir}/${file}`));
const called = new Map();
for (const file of sources) for (const route of routesIn(readFileSync(new URL(file, pkg), "utf8"))) called.set(route, [...(called.get(route) ?? []), file]);

test("every route the commands call is listed beside the hosted serve floor", () => {
  assert.ok(Array.isArray(listed), "package.json names agentrun.hostedRoutes");
  assert.ok(called.size >= 10, `the commands call ${called.size} routes: the matcher reads the sources`);
  const unlisted = [...called.keys()].filter(route => !listed.includes(route));
  assert.deepEqual(unlisted.map(route => `${route} (${called.get(route).join(", ")})`), [],
    `a command calls a hosted route agentrun.hostedRoutes does not list: find the serve version that first served it, raise agentrun.hostedServeFloor (${manifest.agentrun?.hostedServeFloor}) to it if it is newer, then add the route`);
  assert.deepEqual(listed, [...new Set(listed)].sort(), "agentrun.hostedRoutes is sorted, each route once");
});

test("every listed route is a path of the server's document", () => {
  assert.deepEqual(listed.filter(route => !paths.includes(route)), []);
});

test("a call is found in each form the commands write it, and a route named in prose is not", () => {
  assert.deepEqual(routesIn('await to.call("GET", "/triggers");'), ["/triggers"]);
  assert.deepEqual(routesIn("getJson(client, `/runs/${id}/timeline?after=${after}`)"), ["/runs/{run_id}/timeline"]);
  assert.deepEqual(routesIn("`/agents/${enc(lock.agent_id)}/revisions${cursor ? `?cursor=${enc(cursor)}` : \"\"}`"), ["/agents/{agent_id}/revisions"]);
  assert.deepEqual(routesIn("ask(`${base}/capabilities`)"), ["/capabilities"]);
  assert.deepEqual(routesIn('for (const path of ["/capabilities", "/computers"])').sort(), ["/capabilities", "/computers"]);
  assert.deepEqual(routesIn("// GET /v2/computers lists them; route: \"GET /capabilities, then its device sign-in\""), []);
  assert.deepEqual(routesIn("readFile(`/proc/${pid}/stat`)"), []);
});
