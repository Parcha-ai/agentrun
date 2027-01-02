// A provider's error answer refuses the request's model (modelRefusalOf) when its JSON says so by its fields (the
// parameter it refuses is `model`, or the code is model_not_found), or its message names an id the request itself carried
// (OpenRouter's "<id> is not a valid model ID"). The proxy then answers in its own words (modelRefusedWords), which name
// the model and the status and never the provider's body. No network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as host from '@parcha/agentrun-kernel/host';

const { MODEL_REFUSED, modelRefusalOf, modelRefusedWords } = host;
const json = (value) => JSON.stringify(value);

test("a 400 or 404 refusing the model by its fields, or naming the request's own id, is a model refusal", () => {
  assert.equal(modelRefusalOf(400, json({ error: { message: 'Invalid model name passed', type: 'invalid_request_error', param: 'model', code: '400' } }), ['gpt-x']), true, 'param model (LiteLLM)');
  assert.equal(modelRefusalOf(404, json({ error: { message: 'The model does not exist', code: 'model_not_found' } }), ['gpt-x']), true, 'code model_not_found (OpenAI)');
  assert.equal(modelRefusalOf(400, json({ error: { message: 'team/gpt-x is not a valid model ID', code: 400 }, user_id: 'user_1' }), ['agent-model/team/gpt-x', 'team/gpt-x']), true, "OpenRouter's words naming the id sent");
  assert.equal(modelRefusalOf(400, json({ message: 'no such model: gpt-x', param: 'model' }), ['gpt-x']), true, 'fields at the top');
  assert.equal(modelRefusalOf(400, json({ error: { message: 'team/gpt-x is not a valid model ID', code: '400' } }), ['team/gpt-x']), true, 'a status code given as text (LiteLLM) is no other problem');
});

test("any other answer is not: another parameter, another model's id, another status, a body that is no JSON", () => {
  assert.equal(modelRefusalOf(400, json({ error: { message: 'longer than the context window', code: 'context_length_exceeded', param: 'input' } }), ['gpt-x']), false);
  assert.equal(modelRefusalOf(400, json({ error: { message: 'other-model is not a valid model ID' } }), ['gpt-x']), false, "an id this request did not carry");
  assert.equal(modelRefusalOf(400, json({ error: { message: 'gpt-x is not a valid model ID' } }), ['']), false, 'an empty id names nothing');
  assert.equal(modelRefusalOf(400, json({ error: { message: 'unknown tag dummy-tag' } }), ['m']), false, "an id inside a longer word is not named");
  assert.equal(modelRefusalOf(400, json({ error: { message: 'gpt-x-2 is not a valid model ID' } }), ['gpt-x']), false, 'nor one inside a longer id');
  assert.equal(modelRefusalOf(400, json({ error: { message: 'The model `gpt-x` does not exist' } }), ['gpt-x']), true, 'an id between quotes is named');
  const effort = "Unsupported value: 'none' is not supported with the 'gpt-x' model. Supported values are: 'low', 'medium', 'high'.";
  assert.equal(modelRefusalOf(400, json({ error: { message: effort, type: 'invalid_request_error', param: 'reasoning.effort', code: 'unsupported_value' } }), ['gpt-x']), false, "OpenAI's refusal of another parameter that names the model");
  assert.equal(modelRefusalOf(400, json({ error: { message: effort, code: 'unsupported_value' } }), ['gpt-x']), false, 'a code naming another problem');
  assert.equal(modelRefusalOf(400, json({ error: { message: effort } }), ['gpt-x']), false, 'words naming the model without refusing it');
  assert.equal(modelRefusalOf(400, json({ error: { message: 'gpt-x is not a valid model ID', param: 'input' } }), ['gpt-x']), false, 'a parameter other than model, whatever the words');
  assert.equal(modelRefusalOf(400, json({ error: { message: "tool 'lookup' not found for gpt-x", code: 'tool_not_found' } }), ['gpt-x']), false, 'a word code naming another problem, whatever the words');
  for (const status of [401, 403, 429, 500]) assert.equal(modelRefusalOf(status, json({ error: { param: 'model', code: 'model_not_found' } }), ['gpt-x']), false, String(status));
  assert.equal(modelRefusalOf(400, 'gpt-x is not a valid model ID', ['gpt-x']), false, 'not JSON');
  assert.equal(modelRefusalOf(400, 'null', ['gpt-x']), false);
});

test("the proxy's words name the model and the status, and its code is model_refused", () => {
  assert.equal(MODEL_REFUSED, 'model_refused');
  assert.equal(modelRefusedWords('team/gpt-x', 400), 'the model provider does not serve team/gpt-x (HTTP 400): name a model it serves');
});

// A provider's 404 for a model it does not serve, as each one answers it, and as LiteLLM passes a provider's on (its
// NotFoundError, a status code as text). Each one the proxy reads as anything else reaches its client as it came, and
// the Claude CLI words that as "There's an issue with the selected model", with neither the status nor the provider.
const NOT_SERVED = [
  ["Anthropic: not_found_error on the model", 404, { type: 'error', error: { type: 'not_found_error', message: 'model: claude-x-1' }, request_id: 'req_1' }, ['claude-x-1']],
  ["LiteLLM around Fireworks: the model not found, its id unnamed", 404, { error: { message: 'litellm.NotFoundError: NotFoundError: Fireworks_aiException - Model not found, inaccessible, and/or not deployed', type: null, param: null, code: '404' } }, ['fireworks/glm-x']],
  ["Fireworks itself: the model not found, its code NOT_FOUND", 404, { error: { object: 'error', type: 'invalid_request_error', code: 'NOT_FOUND', message: 'Model not found, inaccessible, and/or not deployed' } }, ['accounts/fireworks/models/glm-x']],
  ["LiteLLM around OpenAI: the model deprecated", 404, { error: { message: 'litellm.NotFoundError: NotFoundError: OpenAIException - The model `gpt-x-mini` has been deprecated, learn more here: https://provider.example/deprecations', type: null, param: null, code: '404' } }, ['gpt-x-mini']],
  ["OpenAI itself: the model deprecated, code model_not_found", 404, { error: { message: 'The model `gpt-x-mini` has been deprecated, learn more here: https://provider.example/deprecations', type: 'invalid_request_error', param: null, code: 'model_not_found' } }, ['gpt-x-mini']],
];

test("a provider's 404 for a model it does not serve is a model refusal, as each provider and LiteLLM answer it", () => {
  for (const [what, status, body, models] of NOT_SERVED) assert.equal(modelRefusalOf(status, json(body), models), true, what);
});

// A 404 for anything else is its client's to answer: a route the gateway or the provider has not (a path, a page), an
// agent or another object, and Anthropic's own not_found_error for a path. None refuses the model.
test("a 404 for a route, a page, an agent or any object but the model is not a model refusal", () => {
  const route = [
    ["FastAPI's (LiteLLM's) unknown route", { detail: 'Not Found' }],
    ["OpenAI's unknown route", { error: { message: 'Invalid URL (POST /v1/messagez)', type: 'invalid_request_error', param: null, code: null } }],
    ["Anthropic's unknown route", { type: 'error', error: { type: 'not_found_error', message: 'Not Found' } }],
    ["a route of serve's own model route", { type: 'error', error: { type: 'not_found_error', message: "POST /v1/x is not on this model's route: POST /v1/messages and /v1/messages/count_tokens only" } }],
    ["a provider's page not found, through LiteLLM", { error: { message: 'litellm.NotFoundError: NotFoundError: OpenAIException - 404 page not found', type: null, param: null, code: '404' } }],
    ["an agent not found", { error: { code: 'not_found', message: 'No agent named support-bot' } }],
    ["a file not found, through LiteLLM", { error: { message: 'litellm.NotFoundError: NotFoundError: OpenAIException - No such File object: file-abc', type: null, param: null, code: '404' } }],
    ["Anthropic's not_found_error on another object", { type: 'error', error: { type: 'not_found_error', message: 'file: file_011' } }],
  ];
  for (const [what, body] of route) assert.equal(modelRefusalOf(404, json(body), ['gpt-x', 'claude-x-1']), false, what);
  // The words alone, at another status: a 400 must still name the request's own id (as before).
  assert.equal(modelRefusalOf(400, json({ error: { message: 'Model not found, inaccessible, and/or not deployed' } }), ['gpt-x']), false, 'a 400 naming no id');
  assert.equal(modelRefusalOf(400, json({ type: 'error', error: { type: 'not_found_error', message: 'model: claude-x-1' } }), ['claude-x-1']), false, "Anthropic's not_found_error is a 404's");
});

test('a model refusal with account fields is distinct from a spent key or a plan limit', () => {
  for (const [code, refused] of [['model_not_found', true], ['budget_exceeded', false], ['plan_limit', false]]) {
    const body = { user_id: 'sample', error: { code, account_id: 42, metadata: { project_id: 'demo' } } };
    assert.equal(modelRefusalOf(400, json(body), ['gpt-x']), refused);
  }
});
