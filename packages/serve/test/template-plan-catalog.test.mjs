// An apply's plan (POST /templates/{id}/apply {dry_run: true}) makes the checks the apply's save makes (server.ts
// saveRefusals): a package granting a Monid endpoint whose input its harness refuses is refused by the plan with the
// apply's 422, word for word, never planned as a clean create. A package whose grants its harness takes plans and applies
// clean. With no Monid key here the plan still lists the key, as the apply refuses for want of it first. Faux Monid's
// listing (fixtures/faux-monid.mjs), no network.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { KEY } from "./fixtures/faux-monid.mjs";
import { scratch, serve, whenFree, withEnv } from "./support.mjs";

const FAUX_MONID = new URL("./fixtures/faux-monid.mjs", import.meta.url).pathname;

/** A templates folder of two packages on codex: `pairs` grants tupler /pair, whose input holds a tuple (an array `items`) no harness's check takes;
 *  `enriches` grants faux /person/enrich, whose input Codex takes. */
async function packages(t) {
  const dir = join(await scratch(t), "templates");
  for (const [name, tool] of [["pairs", "monid:tupler/pair"], ["enriches", "monid:faux/person/enrich"]]) {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, "agent.md"), `---\nname: ${name}\nversion: 1.0.0\ndescription: Grants one Monid endpoint.\nharness: [codex]\ntools: ["${tool}"]\n---\nCall the tool you are asked to call.\n`);
  }
  return dir;
}

/** What a refusal says, without the request it answered. */
const refusal = ({ error }) => ({ code: error.code, message: error.message, fields: error.fields });

test("a plan refuses a Monid grant the package's harness can't offer with the apply's own 422; a grant it takes plans and applies clean", { timeout: 120_000 }, async (t) => {
  withEnv(t, { MONID_API_KEY: KEY });
  const { api } = await serve(t, { templates: await packages(t), fauxMonid: FAUX_MONID, runner: false });

  const planned = await api("POST", "/templates/pairs/apply", { dry_run: true });
  assert.equal(planned.status, 422, JSON.stringify(planned.body));
  const [issue, ...more] = planned.body.error.fields;
  assert.deepEqual(more, [], JSON.stringify(planned.body.error.fields));
  assert.equal(issue.field, "definition.tools[0]", JSON.stringify(issue));
  // The tuple's array `items` is no 2020-12 schema, which no harness's check takes: the save says so, in the words Codex's
  // session check says it, before Codex's own words for the same place (items as an array).
  assert.equal(issue.message, "The tool monid:tupler/pair cannot be offered on codex: /properties/body/properties/a/items: must be object,boolean (not valid JSON Schema 2020-12).", issue.message);
  const applied = await whenFree(() => api("POST", "/templates/pairs/apply", {}));
  assert.equal(applied.status, 422, JSON.stringify(applied.body));
  assert.deepEqual(refusal(planned.body), refusal(applied.body), "the plan's refusal is the apply's, word for word");
  assert.equal((await api("GET", "/agents")).body.agents.length, 0, "nothing made");

  const clean = await api("POST", "/templates/enriches/apply", { dry_run: true });
  assert.equal(clean.status, 200, JSON.stringify(clean.body));
  assert.equal(clean.body.plan.action, "create");
  assert.deepEqual(clean.body.plan.missing_secrets, []);
  const made = await whenFree(() => api("POST", "/templates/enriches/apply", {}));
  assert.equal(made.status, 201, JSON.stringify(made.body));
});

test("with no Monid key here the plan lists the key as missing, the refused grant's package as well, and refuses nothing", { timeout: 120_000 }, async (t) => {
  withEnv(t, {}, ["MONID_API_KEY"]);
  const { api } = await serve(t, { templates: await packages(t), fauxMonid: FAUX_MONID, runner: false });
  for (const name of ["pairs", "enriches"]) {
    const planned = await api("POST", `/templates/${name}/apply`, { dry_run: true });
    assert.equal(planned.status, 200, `${name}: ${JSON.stringify(planned.body)}`);
    assert.deepEqual(planned.body.plan.missing_secrets, ["MONID_API_KEY"], name);
  }
});
