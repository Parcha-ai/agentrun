// An apply's plan lists each MCP tool the package names, granted or not, and warns when the apply leaves a tool of a
// required need ungranted, or grants none of the package's MCP tools at all: an agent made that way can't call the tools
// its package was written around. The apply itself answers the same warning. No socket leaves this machine.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";
import { schemaProblems } from "./schema-support.mjs";
import { scratch, serve, whenFree } from "./support.mjs";

/** A package that uses two tools of the MCP server `fake`, its need required or not. */
function packageOf(dir, name, required) {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "agent.md"), `---\nname: ${name}\nversion: 1.0.0\ndescription: Uses two tools of the fake MCP server.\ntools: []\nmcp:\n  - source: url\n    toolkit: fake\n    tools: [add, delete_thing]\n    required: ${required}\napprovals: never\n---\nCall the tool you are asked to call.\n`);
}

/** A package of the same need whose apply takes a parameter (its value may be a secret: never echoed in a fix). */
function packageWithParameter(dir, name) {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "agent.md"), `---\nname: ${name}\nversion: 1.0.0\ndescription: Uses a tool of the fake MCP server with a token.\ntools: []\nmcp:\n  - source: url\n    toolkit: fake\n    tools: [add]\n    required: true\nparameters:\n  api_token: { type: string, required: false, description: "the service's token" }\napprovals: never\n---\nCall the tool you are asked to call.\n`);
}

const tools = (granted) => ["add", "delete_thing"].map((tool) => ({ tool: `mcp:fake/${tool}`, toolkit: "fake", granted: granted.includes(tool) }));
const grantWarnings = (warnings) => (warnings ?? []).filter((one) => one.field === "grants");

test("an apply's plan lists each MCP tool granted or not, and warns of a required one left ungranted; the apply warns the same", { timeout: 120_000 }, async (t) => {
  const dir = join(await scratch(t), "templates");
  packageOf(dir, "needs-fake", true);
  packageOf(dir, "may-use-fake", false);
  const { api } = await serve(t, { templates: dir, runner: false });
  const doc = (await api("GET", "/openapi.json")).body;
  const documented = (value) => assert.deepEqual(schemaProblems(doc, doc.paths["/templates/{template}/apply"].post.responses["200"].content["application/json"].schema, value), [], JSON.stringify(value));
  const plan = async (name, body) => {
    const answer = await api("POST", `/templates/${name}/apply`, { dry_run: true, ...body });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    documented(answer.body);
    return answer.body.plan;
  };

  // No server of the need saved here: its tools are listed, none granted (a grant of a need with no server grants
  // nothing), and the missing server is unmatched_mcp's to say, not a grant warning's.
  const unsaved = await plan("needs-fake", { grants: ["mcp:fake/add"] });
  assert.deepEqual(unsaved.mcp_tools, tools([]).map((one) => ({ ...one, required: true })));
  assert.deepEqual(unsaved.unmatched_mcp, [{ source: "url", toolkit: "fake", required: true }]);
  assert.deepEqual(grantWarnings(unsaved.warnings), []);

  const fake = await startFakeMcp();
  t.after(() => fake.close());
  assert.equal((await api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "none" }, toolkit: "fake" })).status, 200);

  // None granted: each listed NOT granted, one warning naming them and how to grant them.
  const none = await plan("needs-fake", {});
  assert.deepEqual(none.mcp_tools, tools([]).map((one) => ({ ...one, required: true })));
  const [warned, ...more] = grantWarnings(none.warnings);
  assert.deepEqual(more, [], JSON.stringify(none.warnings));
  assert.equal(warned?.reason, "not_granted", JSON.stringify(none.warnings));
  assert.match(warned.message, /mcp:fake\/add/);
  assert.match(warned.message, /mcp:fake\/delete_thing/);
  assert.match(warned.fix ?? "", /grants/);
  // The plan's fix is the same apply with every tool granted, as a line to run: no agent is made yet, so no --agent-id.
  assert.ok(warned.fix.includes("agentrun template apply needs-fake --grant-all"), warned.fix);
  assert.ok(warned.fix.includes("--grant mcp:fake/add --grant mcp:fake/delete_thing"), warned.fix);
  assert.doesNotMatch(warned.fix, /--agent-id/);

  // One of the required need's two granted: still warned, of the one left.
  const one = await plan("needs-fake", { grants: ["mcp:fake/add"] });
  assert.deepEqual(one.mcp_tools, tools(["add"]).map((tool) => ({ ...tool, required: true })));
  const [left] = grantWarnings(one.warnings);
  assert.equal(left?.reason, "not_granted", JSON.stringify(one.warnings));
  assert.match(left.message, /mcp:fake\/delete_thing/);
  assert.doesNotMatch(left.message, /mcp:fake\/add\b/);

  // Both granted: nothing to warn of.
  const both = await plan("needs-fake", { grants: ["mcp:fake/add", "mcp:fake/delete_thing"] });
  assert.deepEqual(both.mcp_tools, tools(["add", "delete_thing"]).map((tool) => ({ ...tool, required: true })));
  assert.deepEqual(grantWarnings(both.warnings), []);

  // An optional need: one of its tools granted is the owner's choice, unwarned; none granted at all is warned.
  const some = await plan("may-use-fake", { grants: ["mcp:fake/delete_thing"] });
  assert.deepEqual(some.mcp_tools, tools(["delete_thing"]).map((tool) => ({ ...tool, required: false })));
  assert.deepEqual(grantWarnings(some.warnings), []);
  const nothing = await plan("may-use-fake", {});
  assert.equal(grantWarnings(nothing.warnings).length, 1, JSON.stringify(nothing.warnings));

  // The apply answers the plan's warning in the same words, and its fix names the agent it made: an apply again without
  // --agent-id makes a second agent, so the line it gives updates this one. Granted in full, none.
  const applied = await whenFree(() => api("POST", "/templates/needs-fake/apply", {}));
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  const [made, ...also] = grantWarnings(applied.body.warnings);
  assert.deepEqual(also, [], JSON.stringify(applied.body.warnings));
  assert.deepEqual({ ...made, fix: undefined }, { ...warned, fix: undefined });
  const id = applied.body.agent_id;
  assert.ok(made.fix.includes(`agentrun template apply needs-fake --agent-id ${id} --grant-all`), made.fix);
  assert.ok(made.fix.includes(`agentrun template apply needs-fake --agent-id ${id} --grant mcp:fake/add --grant mcp:fake/delete_thing`), made.fix);
  assert.doesNotMatch(made.fix, /Apply again with grants/);

  // An apply onto that agent that still grants none: the same line, its agent's id. Its plan says the same.
  const again = await whenFree(() => api("POST", "/templates/needs-fake/apply", { agent_id: id }));
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(grantWarnings(again.body.warnings)[0]?.fix, made.fix);
  assert.equal(grantWarnings((await plan("needs-fake", { agent_id: id })).warnings)[0]?.fix, made.fix);
  const full = await whenFree(() => api("POST", "/templates/needs-fake/apply", { grants: ["mcp:fake/add", "mcp:fake/delete_thing"] }));
  assert.equal(full.status, 201, JSON.stringify(full.body));
  assert.deepEqual(grantWarnings(full.body.warnings), []);
});

test("a grant warning's line, for an apply given parameters or a server pick, says to send them again by name and never echoes a value", { timeout: 120_000 }, async (t) => {
  const dir = join(await scratch(t), "templates");
  packageWithParameter(dir, "fake-with-token");
  const { api } = await serve(t, { templates: dir, runner: false });
  const fake = await startFakeMcp();
  t.after(() => fake.close());
  assert.equal((await api("PUT", "/settings/mcp-servers/fake", { url: fake.url, auth: { type: "none" }, toolkit: "fake" })).status, 200);

  const applied = await whenFree(() => api("POST", "/templates/fake-with-token/apply", { parameters: { api_token: "tok-not-shown-123" }, servers: { fake: "fake" } }));
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  const [warned] = grantWarnings(applied.body.warnings);
  assert.ok(warned?.fix.includes(`agentrun template apply fake-with-token --agent-id ${applied.body.agent_id} --grant-all`), JSON.stringify(applied.body.warnings));
  assert.match(warned.fix, /parameters \(api_token\)/);
  // The server it picked is the apply's choice too: an update sent without it does not keep it.
  assert.match(warned.fix, /\bservers\b/);
  assert.doesNotMatch(JSON.stringify(applied.body.warnings), /tok-not-shown-123/);

  // Given none, nothing is said of parameters.
  const bare = await whenFree(() => api("POST", "/templates/fake-with-token/apply", {}));
  assert.doesNotMatch(grantWarnings(bare.body.warnings)[0]?.fix ?? "", /parameters|api_token|servers/);
});
