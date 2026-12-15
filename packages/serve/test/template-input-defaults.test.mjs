// An input's default may be one parameter's placeholder alone, so a template's first run starts at what its setup
// answered: apply fills it as it fills a trigger's input, keeping the parameter's type. A parameter given no value
// leaves the input no default at all, never the placeholder. An input's default only starts a form at it: a run still
// gives every required input, so a required input may have one.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { compiled, PackageError, readPackage } from "../dist/templates.js";
import { scratch, serve } from "./support.mjs";

const MENTIONS = `---
name: mentions
version: 0.1.0
description: Lists new mentions of a company.
tools: []
parameters:
  company: { type: string, description: The company to watch. }
  website: { type: string, format: uri, description: Its main site. }
  channels: { type: array, required: false, items: { type: string }, description: The channels to check. }
  focus: { type: string, required: false, description: What to keep. }
  lookback_days: { type: integer, default: 1, required: false, description: How many days back. }
inputs:
  company: { type: string, minLength: 1, maxLength: 120, default: "\${parameters.company}" }
  website: { type: string, format: uri, maxLength: 40, default: "\${parameters.website}" }
  channels: { type: array, required: false, items: { type: string }, default: "\${parameters.channels}" }
  focus: { type: string, required: false, default: "\${parameters.focus}" }
  lookback_days: { type: integer, required: false, minimum: 1, maximum: 30, default: "\${parameters.lookback_days}" }
  region: { type: string, default: EU }
budget: { per_run_usd: 1 }
---
List the new mentions of the company in the Input block.
`;

async function packageDir(t, text = MENTIONS) {
  const root = join(await scratch(t), "templates");
  mkdirSync(join(root, "mentions"), { recursive: true });
  writeFileSync(join(root, "mentions", "agent.md"), text);
  return root;
}
const OPTIONS = { mcp: [], defaultTools: [], grants: [] };
const defaults = (schema) => Object.fromEntries(Object.entries(schema.properties).map(([name, field]) => [name, field.default]));

test("apply fills an input's placeholder default with its parameter's value, typed, and leaves no default for one given none", async (t) => {
  const p = readPackage(join(await packageDir(t), "mentions"));
  // Unfilled in the package: the template's view shows its placeholders, as a trigger's input does.
  assert.equal(p.inputSchema.properties.company.default, "${parameters.company}");
  assert.deepEqual(p.inputSchema.required, ["company", "website", "region"], "a default does not make an input optional");

  const made = compiled(p, { company: "Acme", website: "https://acme.example", channels: ["Hacker News", "Reddit"], lookback_days: 3 }, OPTIONS);
  assert.deepEqual(defaults(made.agent.definition.input_schema), {
    company: "Acme", website: "https://acme.example", channels: ["Hacker News", "Reddit"], focus: undefined, lookback_days: 3, region: "EU",
  });
  assert.ok(!Object.hasOwn(made.agent.definition.input_schema.properties.focus, "default"), "focus was given no value: no default, never the placeholder");
  assert.deepEqual(made.agent.definition.input_schema.required, ["company", "website", "region"]);

  // Given empty, or as a value the input does not take (longer than its maxLength): no default either.
  const empty = compiled(p, { company: "Acme", website: "https://acme.example/a/much/longer/path/than/forty", channels: [], focus: "" }, OPTIONS);
  for (const name of ["website", "channels", "focus", "lookback_days"]) {
    assert.ok(!Object.hasOwn(empty.agent.definition.input_schema.properties[name], "default"), `${name}: no default`);
  }
  assert.ok(!JSON.stringify(empty.agent.definition.input_schema).includes("${parameters."), "no placeholder is left");
});

test("an applied template's agent starts its run form at the setup's answers, the parameter's own default for one left out", { timeout: 60_000 }, async (t) => {
  const { api } = await serve(t, { templates: await packageDir(t) });
  const applied = await api("POST", "/templates/mentions/apply", { parameters: { company: "Acme", website: "https://acme.example", channels: ["Reddit"] } }, { "idempotency-key": "mentions-defaults" });
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  const agent = (await api("GET", `/agents/${applied.body.agent_id}`)).body;
  assert.deepEqual(defaults(agent.definition.input_schema), { company: "Acme", website: "https://acme.example", channels: ["Reddit"], focus: undefined, lookback_days: 1, region: "EU" });
});

test("an input's placeholder default names a parameter of the input's own type, and is that placeholder alone", async (t) => {
  for (const [from, to, problem] of [
    ['default: "${parameters.company}" }', 'default: "${parameters.brand}" }', /inputs\.company\.default: \$\{parameters\.brand\} names no parameter/],
    ['minLength: 1, maxLength: 120, default: "${parameters.company}"', 'minLength: 1, maxLength: 120, default: "${parameters.lookback_days}"', /inputs\.company\.default: \$\{parameters\.lookback_days\} is an integer parameter, and the input a string/],
    ['items: { type: string }, default: "${parameters.channels}"', 'items: { type: string }, default: "${parameters.company}"', /inputs\.channels\.default: \$\{parameters\.company\} is a string parameter, and the input an array of string/],
    ['default: "${parameters.focus}"', 'default: "Focus on ${parameters.focus}"', /inputs\.focus\.default holds a placeholder: a default from setup is one placeholder alone/],
  ]) {
    const root = await packageDir(t, MENTIONS.replace(from, to));
    assert.throws(() => readPackage(join(root, "mentions")), (error) => error instanceof PackageError && error.problems.some((one) => problem.test(one)), String(problem));
  }
});
