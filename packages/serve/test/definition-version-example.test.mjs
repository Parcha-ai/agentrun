// A refused definition.version says the number this request takes, as its example and its fix: sending what the refusal
// gives clears it. The schema's own example for the field (1, its minimum) was the generic one before, so an edit of an
// agent at revision 1, sent with the version its GET read back, was told "definition.version is 2 here ..., e.g. 1".
import assert from "node:assert/strict";
import { test } from "node:test";
import { commitAgent, createAgent } from "../dist/agents-store.js";
import { checkDefinitionBody } from "../dist/validate.js";
import { storeOn } from "./store-helpers.mjs";
import { agent, serve } from "./support.mjs";

const versionIssue = (answer) => {
  assert.equal(answer.status, 422, JSON.stringify(answer.body));
  const issue = answer.body.error.fields.find((f) => f.field === "definition.version");
  assert.ok(issue, JSON.stringify(answer.body));
  return { issue, message: answer.body.error.message };
};

test("an edit in this server's form: the refusal gives the next revision's number, and that number (or none) saves", async (t) => {
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("versioned"))).status, 201);
  const read = (await api("GET", "/agents/versioned")).body.definition;
  assert.equal(read.version, 1);

  // The definition as GET read it, one field changed, its version kept: an edit makes revision 2.
  const sent = { definition: { ...read, instructions: "Answer briefly." } };
  const { issue, message } = versionIssue(await api("PUT", "/agents/versioned/definition", sent));
  assert.deepEqual(issue, { field: "definition.version", reason: "not_an_option", message: "definition.version is 2 here: the number of the revision this definition leaves current", fix: "Send 2, or leave definition.version out.", example: 2 });
  assert.doesNotMatch(message, /e\.g\. 1\b/, "the words never suggest the number refused");
  const fixed = await api("PUT", "/agents/versioned/definition", { definition: { ...sent.definition, version: issue.example } });
  assert.deepEqual([fixed.status, fixed.body.definition?.version, fixed.body.definition?.instructions], [200, 2, "Answer briefly."], JSON.stringify(fixed.body));

  // Left out, an edit saves at the next number.
  const { version, ...unversioned } = { ...fixed.body.definition, instructions: "Answer in one line." };
  const left = await api("PUT", "/agents/versioned/definition", { definition: unversioned });
  assert.deepEqual([left.status, left.body.definition?.version], [200, 3], JSON.stringify(left.body));

  // The same definition again changes nothing, so the version it takes is the current one.
  const same = { definition: { ...left.body.definition, version: 7 } };
  const unchanged = versionIssue(await api("PUT", "/agents/versioned/definition", same));
  assert.deepEqual(unchanged.issue, { field: "definition.version", reason: "not_an_option", message: "definition.version is 3 here: the number of the revision this definition leaves current", fix: "Send 3, or leave definition.version out.", example: 3 });
  const kept = await api("PUT", "/agents/versioned/definition", { definition: { ...same.definition, version: unchanged.issue.example } });
  assert.deepEqual([kept.status, kept.body.definition?.version], [200, 3], JSON.stringify(kept.body));
});

test("an edit in the contract's form: the refusal gives a version past the current one, and that version saves", async (t) => {
  const { api } = await serve(t);
  const created = (await api("POST", "/agents", agent("contracted"))).body;
  const body = { id: "contracted", version: 1, name: "contracted", instructions: "Answer briefly.", skills: [], tools: ["read"] };
  const ifMatch = { "if-match": created.home_etag };

  const notPast = versionIssue(await api("PUT", "/agents/contracted/definition", body, ifMatch));
  assert.deepEqual(notPast.issue, { field: "definition.version", reason: "not_an_option", message: "definition.version must be greater than the current one, 1", fix: "Send a version past 1, such as 2.", example: 2 });
  assert.doesNotMatch(notPast.message, /e\.g\. 1\b/);

  const { version, ...unversioned } = body;
  const missing = versionIssue(await api("PUT", "/agents/contracted/definition", unversioned, ifMatch));
  assert.deepEqual(missing.issue, { field: "definition.version", reason: "missing", message: "definition.version must be greater than the current one, 1", fix: "Send a version past 1, such as 2.", example: 2 });

  const fixed = await api("PUT", "/agents/contracted/definition", { ...body, version: notPast.issue.example }, ifMatch);
  assert.deepEqual([fixed.status, fixed.body.definition?.version], [200, 2], JSON.stringify(fixed.body));
});

test("a create names revision 1: a create sent with another version is told 1, which saves", async (t) => {
  const { api } = await serve(t);
  const sent = agent("fresh", { version: 2 });
  const { issue } = versionIssue(await api("POST", "/agents", sent));
  assert.deepEqual(issue, { field: "definition.version", reason: "not_an_option", message: "definition.version is 1 here: the number of the revision this definition leaves current", fix: "Send 1, or leave definition.version out.", example: 1 });
  const fixed = await api("POST", "/agents", { ...sent, definition: { ...sent.definition, version: issue.example } });
  assert.equal(fixed.status, 201, JSON.stringify(fixed.body));
});

// The commit checks the contract's version again on the agent it reads in its own turn (a request's fast check read it
// earlier, so another edit may have landed between): that refusal gives a version past the current one too.
test("the commit's own check of a contract version gives a version past the current one", async (t) => {
  const { store } = await storeOn(t);
  const read = await createAgent(store, checkDefinitionBody(agent("committed")));
  const edit = checkDefinitionBody({ definition: { id: "committed", version: 1, name: "committed", instructions: "Answer briefly.", skills: [], tools: [] } }, { creating: false });
  await assert.rejects(commitAgent(store, read, edit, { contract: true }), (error) => {
    assert.deepEqual(error.extra?.fields, [{ field: "definition.version", reason: "not_an_option", message: "definition.version is past 1 here: the current revision's number", fix: "Send a version past 1, such as 2.", example: 2 }]);
    return true;
  });
  const landed = await commitAgent(store, read, { ...edit, definition: { ...edit.definition, version: 2 } }, { contract: true });
  assert.equal(landed.version, 2);
});
