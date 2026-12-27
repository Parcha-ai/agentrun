// A fixture's voice job speaks the text the run sent: a result's {"$spoken": "<request_id>"} is filled with character
// timestamps, in the shape fal-results.test.mjs shows of a voice, for the input.text an earlier call of the same run
// sent. The fakes are called over MCP, as a run calls them; the two-runs row runs a case through the eval runner.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { CaseError, evalTemplate, readCases, startFake } from "../dist/template-eval.js";
import { scratch } from "./support.mjs";

const PKG = new URL("./fixtures/templates-eval/evalpkg", import.meta.url).pathname;
const FAUX = new URL("./fixtures/faux-template-eval.mjs", import.meta.url).pathname;
const asText = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const input = { type: "object" };
const job = (request_id, timestamps) => ({ request_id, status: "completed", result: { audio: { url: "https://example.com/a.mp3" }, timestamps } });
const waited = (...ids) => asText({ all_terminal: true, jobs: ids.map((id) => job(id, { $spoken: id })) });
const FIXTURE = { server: "voice", description: "Voice jobs.", tools: {
  submit_job: { description: "Submits a job.", input, answers: ["a", "b"].map((id) => ({ when: { submission_key: id }, result: asText({ status: "IN_QUEUE", request_id: `job-${id}` }) })) },
  wait_for_jobs: { description: "Waits.", input, answers: [
    { when: { ids: ["job-a"] }, result: waited("job-a") },
    { when: { ids: ["job-a", "job-b"] }, result: waited("job-a", "job-b") },
    { when: { ids: ["record"] }, result: { structuredContent: job("job-a", { $spoken: "job-a" }) } },
  ] },
} };

/** The fake of `fixture` called over MCP, closed with the test. */
async function called(t, fixture) {
  const fake = await startFake("voice", fixture);
  t.after(() => fake.close());
  const client = new Client({ name: "eval-test", version: "1.0.0" }, { capabilities: {}, versionNegotiation: { mode: "auto" } });
  await client.connect(new StreamableHTTPClientTransport(new URL(fake.url)));
  t.after(() => client.close().catch(() => undefined));
  return (name, args) => client.callTool({ name, arguments: args });
}
const submit = (call, submission_key, text) => call("submit_job", { submission_key, input: { ...(text === undefined ? {} : { text }), voice: "x" } });
const timestampsOf = (result) => JSON.parse(result.content[0].text).jobs.map((one) => one.result.timestamps);
const spelled = (timestamps) => timestamps.flatMap((chunk) => chunk.characters).join("");

test("the marker spells the text an earlier call sent, in a JSON text and in structured content", async (t) => {
  const call = await called(t, FIXTURE);
  const text = "Scheduled exports,\n sent \u{1F600} daily.";
  await submit(call, "a", text);
  const [timestamps] = timestampsOf(await call("wait_for_jobs", { ids: ["job-a"] }));
  assert.ok(Array.isArray(timestamps), `the marker is filled, not ${JSON.stringify(timestamps)}`);
  assert.equal(spelled(timestamps), text);
  assert.deepEqual(timestamps[3].characters, ["\u{1F600}", " "], "a chunk is a word and the space after it, by whole characters");
  let end = 0;
  for (const chunk of timestamps) {
    assert.deepEqual(Object.keys(chunk), ["characters", "character_start_times_seconds", "character_end_times_seconds"]);
    chunk.characters.forEach((_, i) => {
      assert.equal(chunk.character_start_times_seconds[i], end, "each character starts where the last one ended");
      assert.ok((end = chunk.character_end_times_seconds[i]) > chunk.character_start_times_seconds[i]);
    });
  }
  const record = await call("wait_for_jobs", { ids: ["record"] });
  assert.deepEqual(record.structuredContent.result.timestamps, timestamps);
});

test("two jobs in one run keep their own texts", async (t) => {
  const call = await called(t, FIXTURE);
  await submit(call, "a", "First text.");
  await submit(call, "b", "Second one.");
  assert.deepEqual(timestampsOf(await call("wait_for_jobs", { ids: ["job-a", "job-b"] })).map(spelled), ["First text.", "Second one."]);
});

test("two runs of one case do not see each other's texts", { timeout: 300_000 }, async (t) => {
  const dir = join(await scratch(t), "evalpkg");
  cpSync(PKG, dir, { recursive: true });
  const at = join(dir, "evals", "spoken");
  for (const folder of ["graders", "fixtures"]) mkdirSync(join(at, folder), { recursive: true });
  const { submit_job, wait_for_jobs } = FIXTURE.tools;
  writeFileSync(join(at, "fixtures", "crm.json"), JSON.stringify({ ...FIXTURE, server: "crm", tools: { update_contact: submit_job, get_contact: wait_for_jobs } }));
  writeFileSync(join(at, "case.yaml"), "parameters:\n  team: blue\nmcp:\n  crm: fixtures/crm.json\ngrants: [mcp:crm/get_contact, mcp:crm/update_contact]\n");
  const wait = 'Call mcp__crm__get_contact with {"ids": ["job-a"]}';
  writeFileSync(join(at, "prompt.md"), `---\ndescription: Waits for a voice job before and after it submits it.\nruns: 2\n---\n${wait}\nCall mcp__crm__update_contact with {"id": "7", "submission_key": "a", "input": {"text": "Hi"}}\n${wait}\nAnswer:\n\`\`\`json\n{"verdict": "good", "score": 50, "summary": "spoken"}\n\`\`\`\n`);
  writeFileSync(join(at, "graders", "submitted.md"), "---\ntype: tool_used\ntool: mcp:crm/update_contact\ncount: 1\n---\n");
  const report = await evalTemplate({ dir, cases: ["spoken"], serve: { faux: FAUX } });
  const { runs } = report.cases[0];
  assert.equal(runs.length, 2, JSON.stringify(report.cases[0]));
  for (const run of runs) {
    const [before, , after] = run.mcp_calls ?? [];
    assert.match(String(before?.result), /request id "job-a"/, `run ${run.run}: nothing sent yet, whatever an earlier run sent`);
    assert.match(String(after?.result), /"characters":\["H","i"\]/);
  }
});

test("a request id no call submitted, or one submitted with no text, is a tool error naming the id", async (t) => {
  const call = await called(t, FIXTURE);
  await submit(call, "a", "Sent.");
  for (const send of [() => undefined, () => submit(call, "b"), () => submit(call, "b", "")]) {
    await send();
    const answer = await call("wait_for_jobs", { ids: ["job-a", "job-b"] });
    assert.equal(answer.isError, true);
    assert.equal(answer.content[0].text, 'The fake voice\'s wait_for_jobs: its answer speaks the text of request id "job-b", and no earlier call of this run sent an input.text under that id.');
  }
});

test("readCases refuses a marker of a wrong form, naming its place", async (t) => {
  const dir = join(await scratch(t), "evalpkg");
  cpSync(PKG, dir, { recursive: true });
  const at = "evals/mcp-match/fixtures/crm.json";
  const answers = [{ $spoken: 7 }, { $spoken: "" }, { $spoken: "job-a", speed: 2 }, { $spoken: "job-a" }].map((marker, i) => ({ when: { id: String(i) }, result: asText({ jobs: [job("job-a", marker)] }) }));
  writeFileSync(join(dir, at), JSON.stringify({ server: "crm", description: "x", tools: { get_contact: { description: "x", input, answers, default: { structuredContent: { timestamps: { $spoken: null } } } }, update_contact: { description: "x", input, answers: [] } } }));
  assert.throws(() => readCases(dir, ["mcp-match"]), (error) => {
    assert.ok(error instanceof CaseError, String(error));
    const id = "$spoken is the request id of a job the run submits, a string that is not empty";
    const place = (i) => `${at}: tools.get_contact.answers[${i}].result.content[0].text.jobs[0].result.timestamps`;
    assert.deepEqual(error.problems, [`${place(0)}: ${id}`, `${place(1)}: ${id}`, `${place(2)}: a {"$spoken": ...} value holds no other key, and this one holds speed`, `${at}: tools.get_contact.default.structuredContent.timestamps: ${id}`]);
    return true;
  });
});

test("a fixture without the marker is answered as it is written, byte for byte", async (t) => {
  const texts = ['{ "request_id": "job-a",  "n": 1.0 }', 'A note on {"$spoken": "job-a"}, not JSON.', '{ "note": "$spoken" }'];
  const call = await called(t, { server: "voice", description: "x", tools: { submit_job: { description: "x", input, answers: texts.map((text, n) => ({ when: { n }, result: { content: [{ type: "text", text }] } })) } } });
  for (const [n, text] of texts.entries()) assert.deepEqual((await call("submit_job", { n, input: { text: "Sent." } })).content, [{ type: "text", text }]);
});
