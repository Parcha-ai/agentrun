// A policy's gateway fields (ProviderPolicy.gatewayFields): what a gateway reads off a request and drops, added to the body
// only as it leaves, after its bound, hold and limit were fixed. They never replace the body's own keys, and a policy that
// cannot give them never stops the request. No network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withGatewayFields } from '@parcha/agentrun-kernel/testing';

const sent = JSON.stringify({ contents: [{ parts: [{ text: 'hi' }] }], input: 'the body\'s own' });

test("a policy's gateway fields go beside the body's own keys, and never replace one", () => {
  const policy = { id: 'p', gatewayFields: () => ({ input: 'replaced?', hint: 'h' }) };
  assert.deepEqual(JSON.parse(withGatewayFields(policy, sent)), { contents: [{ parts: [{ text: 'hi' }] }], input: "the body's own", hint: 'h' });
});

test('no gateway fields, or none for this body: the body leaves byte for byte as it was', () => {
  assert.equal(withGatewayFields({ id: 'p' }, sent), sent);
  assert.equal(withGatewayFields({ id: 'p', gatewayFields: () => undefined }, sent), sent);
  assert.equal(withGatewayFields({ id: 'p', gatewayFields: () => ({ input: 'x' }) }, sent), sent, 'every field it gives the body has');
});

test("a policy whose gateway fields throw, or a body that is not an object, never stops the request: it leaves as it was, and that is said", () => {
  const said = [];
  assert.equal(withGatewayFields({ id: 'p', gatewayFields: () => { throw new Error('boom'); } }, sent, (m) => said.push(m)), sent);
  assert.equal(said.length, 1);
  assert.equal(withGatewayFields({ id: 'p', gatewayFields: () => ({ a: 1 }) }, '[1]'), '[1]');
});
