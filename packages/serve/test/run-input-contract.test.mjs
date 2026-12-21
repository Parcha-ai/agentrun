// Compare the complete refusal, including field order and the suggested repair.
// The store that writes is the server's. The fixture's separate handle reads back
// the selected revision after the same input, corrected, starts a run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { openStore } from "../dist/store/index.js";
import { agent, answerFlow, call, flowAgent, serve } from "./support.mjs";

async function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 6, 1) });
  let create, createInline;
  const server = await serve(t, {
    runner: false,
    openStore: async (options) => {
      const store = await openStore(options);
      create = t.mock.method(store.runs, "create");
      createInline = t.mock.method(store.runs, "createInline");
      return store;
    },
  });

  async function save(method, path, body) {
    const result = await server.api(method, path, body);
    assert.equal(result.status, method === "POST" ? 201 : 200, JSON.stringify(result.body));
    return result.body.revision;
  }

  const inserts = () => [create.mock.callCount(), createInline.mock.callCount()];
  async function refuse(path, body, fields) {
    const result = await call(new URL(server.baseUrl).port, {
      method: "POST",
      path: "/v2" + path,
      headers: {
        host: "127.0.0.1:7340",
        authorization: "Bearer " + server.token,
        "content-type": "application/json",
        "x-request-id": "input-1",
      },
      body,
    });
    assert.equal(result.status, 422, result.text);
    const error = {
      code: "input_invalid",
      message: fields[0].message,
      retryable: false,
      request_id: "input-1",
      fields,
    };
    assert.equal(result.text, JSON.stringify({ error }));
    assert.deepEqual(inserts(), [0, 0], "neither write path ran");
    assert.deepEqual(await server.store.runs.list({ purged: true }), []);
    return result.json.error.fields;
  }

  async function accept(path, body, revision) {
    const result = await server.api("POST", path, body);
    assert.equal(result.status, 202, JSON.stringify(result.body));
    const row = await server.store.runs.get(result.body.run_id);
    assert.equal(row.revisionId, result.body.revision);
    if (revision !== undefined) assert.equal(row.revisionId, revision);
    return row.revisionId;
  }

  return { save, refuse, accept, inserts };
}

const content = "Research https://stripe.com and write the brief.";
const missingContent = {
  field: "input.content", reason: "missing",
  message: `input.content is required, e.g. "${content}"`, example: content,
};

test("a named run puts misplaced content under input and offers the documented example", async (t) => {
  const { save, refuse, accept, inserts } = await fixture(t);
  const revision = await save("POST", "/agents", agent("plain"));
  const path = "/agents/plain/runs";
  await refuse(path, { input: {} }, [missingContent]);
  const [repair] = await refuse(path, { content: "Hello" }, [
    {
      field: "content", reason: "not_allowed",
      message: "The body keeps no field content: content belongs under input.",
      fix: `content belongs under input: {"input":{"content":"${content}"}}`,
      example: { input: { content } },
    },
    { field: "input", reason: "missing", message: `input is an object, e.g. {"content":"${content}"}`, example: { content } },
  ]);

  await accept(path, repair.example, revision);
  assert.deepEqual(inserts(), [1, 0]);
});

test("a typed input reports missing, extra and invalid fields in order and accepts the repairs", async (t) => {
  const { save, refuse, accept, inserts } = await fixture(t);
  const schema = {
    type: "object", additionalProperties: false, required: ["company"],
    properties: {
      company: { type: "string", minLength: 1, examples: ["Acme"] },
      count: { type: "integer", minimum: 1 },
    },
  };
  const revision = await save("POST", "/agents", agent("typed", { input_schema: schema }));
  const path = "/agents/typed/runs";
  const [company, , count] = await refuse(path, { input: { extra: true, count: 0 } }, [
    { field: "input.company", reason: "missing", message: 'input.company is required, e.g. "Acme"', example: "Acme" },
    { field: "input.extra", reason: "not_allowed", message: "input keeps no field extra", fix: "Remove input.extra." },
    { field: "input.count", reason: "invalid", message: "input.count must be >= 1, e.g. 1", example: 1 },
  ]);

  await accept(path, { input: { company: company.example, count: count.example } }, revision);
  assert.deepEqual(inserts(), [1, 0]);
});

const questionIssue = {
  field: "input at #/properties/question", reason: "invalid",
  message: 'the workflow does not take this input: #/properties/question: must be string, e.g. {"question":"…"}',
  example: { question: "…" },
};

test("a workflow checks and then starts the pinned revision or the current one", async (t) => {
  const { save, refuse, accept, inserts } = await fixture(t);
  const first = await save("POST", "/agents", flowAgent("quiz"));
  const workflow = answerFlow();
  workflow.schemas.In = { type: "object", required: ["topic"], properties: { topic: { type: "string" } } };
  const current = await save("PUT", "/agents/quiz/definition", { definition: { name: "quiz", workflow } });
  assert.notEqual(first, current);
  const path = "/agents/quiz/runs";

  const [pinned] = await refuse(path, { revision: first, input: { question: 3 } }, [questionIssue]);
  const [latest] = await refuse(path, { input: { topic: 3 } }, [{
    field: "input at #/properties/topic", reason: "invalid",
    message: 'the workflow does not take this input: #/properties/topic: must be string, e.g. {"topic":"…"}',
    example: { topic: "…" },
  }]);
  await refuse(path, { revision: first }, [
    { field: "input", reason: "missing", message: 'input is an object, e.g. {"question":"…"}', example: { question: "…" } },
  ]);

  await accept(path, { revision: first, input: pinned.example }, first);
  await accept(path, { input: latest.example }, current);
  assert.deepEqual(inserts(), [2, 0]);
});

test("an unknown or malformed pin never borrows the current revision's example", async (t) => {
  const { save, refuse } = await fixture(t);
  await save("POST", "/agents", flowAgent("quiz"));
  const path = "/agents/quiz/runs";
  const badInput = { field: "input", reason: "wrong_type", message: "input is an object" };
  await refuse(path, { revision: "unknown", input: 4 }, [badInput]);
  await refuse(path, { revision: 9, input: "text" }, [
    badInput,
    { field: "revision", reason: "wrong_type", message: "revision is a revision id of this agent" },
  ]);
  await refuse(path, { revision: "unknown", input: {} }, [
    { field: "revision", reason: "not_an_option", message: "unknown is not a revision of the agent quiz" },
  ]);
});

const definition = { name: "Inline", instructions: "Answer." };
const external = { source: "acme", kind: "agent", id: "due-diligence", version: 3 };

test("inline reference errors precede the pin refusal and keep unknown fields in request order", async (t) => {
  const { refuse, accept, inserts } = await fixture(t);
  const body = { definition, input: { content: "Hello" } };
  const [reference] = await refuse("/runs", body, [{
    field: "external", reason: "missing",
    message: `external is the agent's reference in the system that owns it: {source, kind, id, version}, e.g. ${JSON.stringify(external)}`,
    example: external,
  }]);
  const bad = { zz: "x", aa: 1, source: "bad:", kind: 1, id: "", version: -1 };
  await refuse("/runs", { ...body, external: bad, revision: "x" }, [
    { field: "external.zz", reason: "not_allowed", message: "external keeps no field zz." },
    { field: "external.aa", reason: "not_allowed", message: "external keeps no field aa." },
    {
      field: "external.source", reason: "bad_format",
      message: 'external.source does not match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$, e.g. "acme"', example: "acme",
    },
    { field: "external.kind", reason: "wrong_type", message: 'external.kind is text, e.g. "agent"', example: "agent" },
    {
      field: "external.id", reason: "wrong_type",
      message: 'external.id is the agent\'s id in its source: text of 1 to 255 characters, e.g. "due-diligence"', example: "due-diligence",
    },
    {
      field: "external.version", reason: "wrong_type",
      message: "external.version is the agent's version in its source: text of 1 to 128 characters, or a whole number, e.g. 3", example: 3,
    },
    { field: "revision", reason: "not_allowed", message: "An inline run pins no revision: it runs the revision of its external version.", fix: "Remove revision." },
  ]);

  const valid = { ...body, external: reference.example };
  const revision = await accept("/runs", valid);
  await accept("/runs", valid, revision);
  assert.deepEqual(inserts(), [0, 2]);
});

test("inline definitions check the agentic or workflow input before creating the run", async (t) => {
  const { refuse, accept, inserts } = await fixture(t);
  await refuse("/runs", { definition, external, input: {} }, [missingContent]);
  const flow = { name: "Flow", workflow: answerFlow() };
  const [repair] = await refuse("/runs", { definition: flow, external, input: { question: 7 } }, [questionIssue]);
  await accept("/runs", { definition: flow, external, input: repair.example });
  assert.deepEqual(inserts(), [0, 1]);
});
