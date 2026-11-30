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

  // The apply answers the plan's warning, word for word; granted in full, none.
  const applied = await whenFree(() => api("POST", "/templates/needs-fake/apply", {}));
  assert.equal(applied.status, 201, JSON.stringify(applied.body));
  assert.deepEqual(grantWarnings(applied.body.warnings), grantWarnings(none.warnings));
  const full = await whenFree(() => api("POST", "/templates/needs-fake/apply", { grants: ["mcp:fake/add", "mcp:fake/delete_thing"] }));
  assert.equal(full.status, 201, JSON.stringify(full.body));
  assert.deepEqual(grantWarnings(full.body.warnings), []);
});
