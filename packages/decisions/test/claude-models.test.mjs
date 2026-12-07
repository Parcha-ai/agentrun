// The one table of which Claude models take a temperature and an effort, shared by llm-control and the bench (D5): pi-ai's
// catalog for the models it lists, the families for every id, a refusal or an effort from either one standing.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ANTHROPIC_MODELS } from '@earendil-works/pi-ai/providers/anthropic.models';
import { claudeFacts, takesEffort, temperatureFor, temperatureRecord } from '../dist/index.js';

const REFUSE = ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-sonnet-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-fable-5-2', 'claude-fable-5', 'claude-mythos-5-2', 'us.anthropic.claude-haiku-5-5-v1:0', 'anthropic/claude-sonnet-5-5'];
const TAKE = ['claude-haiku-4-5', 'claude-haiku-4-5-20251001', 'claude-sonnet-4-5', 'claude-sonnet-4-6', 'claude-opus-4-6', 'claude-opus-4-5', 'claude-opus-4-1', 'claude-3-5-haiku-20241022', 'claude-3-7-sonnet-latest'];

test('temperature 0 goes to a model that takes one; none to Opus 4.7 and later, the Claude 5 family, Fable or Mythos, which refuse it', () => {
  for (const model of REFUSE) assert.equal(temperatureFor(model), undefined, model);
  for (const model of TAKE) assert.equal(temperatureFor(model), 0, model);
});

test('effort goes only to a model that takes it: Opus 4.5 and later, Sonnet 4.6 and later, the Claude 5 family, Fable and Mythos', () => {
  for (const model of [...REFUSE, 'claude-opus-4-5', 'claude-opus-4-6', 'claude-sonnet-4-6']) assert.equal(takesEffort(model), true, model);
  for (const model of ['claude-haiku-4-5', 'claude-sonnet-4-5', 'claude-opus-4-1', 'claude-3-5-haiku-20241022']) assert.equal(takesEffort(model), false, model);
});

test('the record: a temperature not sent is not applied; one sent to Anthropic itself is; one sent through anything else may have been dropped', () => {
  assert.deepEqual(temperatureRecord(undefined, true), { temperature_sent: null, temperature_applied: false });
  assert.deepEqual(temperatureRecord(0, true), { temperature_sent: 0, temperature_applied: true });
  assert.deepEqual(temperatureRecord(0, false), { temperature_sent: 0, temperature_applied: 'unknown' });
});

test("pi-ai's catalog says what a model it lists takes, under any name that ends in its id", async () => {
  assert.deepEqual(await claudeFacts('claude-opus-4-7'), { refusesTemperature: true, takesEffort: true });
  assert.deepEqual(await claudeFacts('claude-opus-4-6'), { refusesTemperature: false, takesEffort: true });
  assert.deepEqual(await claudeFacts('claude-haiku-4-5'), { refusesTemperature: false, takesEffort: false });
  for (const model of ['us.anthropic.claude-haiku-5-5-v1:0', 'anthropic/claude-haiku-5-5', 'agent-model/anthropic/claude-haiku-5-5']) assert.deepEqual(await claudeFacts(model), { refusesTemperature: true, takesEffort: true }, model);
  for (const model of ['claude-opus-5-9', 'claude-opus-4-55', 'not-claude-opus-4-7', 'gpt-6.1-terra']) assert.equal(await claudeFacts(model), undefined, `${model}: not listed, so the families answer`);
});

test("a refusal or an effort from the catalog stands for a family the regexes do not know", () => {
  const facts = { refusesTemperature: true, takesEffort: true };
  assert.equal(temperatureFor('claude-sonata-1', facts), undefined);
  assert.equal(takesEffort('claude-sonata-1', facts), true);
  assert.equal(temperatureFor('claude-sonata-1'), 0, 'with no facts, the families answer');
  assert.equal(temperatureFor('claude-fable-5-2', { refusesTemperature: false, takesEffort: true }), undefined, "the catalog's silence keeps a family's refusal");
});

// Where pi-ai's catalog and the families disagree. When a pi-ai release closes a gap, this fails: drop that family from the
// regex, so the catalog decides, and the id from this list.
const GAPS = {
  'claude-fable-5': 'temperature', 'claude-fable-5-1': 'temperature', 'claude-fable-5-2': 'temperature',
  'claude-opus-4-5': 'effort', 'claude-opus-4-5-20251101': 'effort',
};

test("the families say no more than pi-ai's catalog, but for the gaps it has", async () => {
  const found = {};
  for (const { id } of Object.values(ANTHROPIC_MODELS)) {
    const facts = await claudeFacts(id);
    assert.ok(facts, `${id} is listed`);
    const differ = [facts.refusesTemperature !== (temperatureFor(id) === undefined) && 'temperature', facts.takesEffort !== takesEffort(id) && 'effort'].filter(Boolean);
    if (differ.length) found[id] = differ.join(' and ');
  }
  assert.deepEqual(found, GAPS);
});
