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
