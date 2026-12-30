// The host's notes beside a person's message, in what a client that joins later is shown of the transcript: the message
// as the person sent it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lineMessage } from '../dist/attach.js';
import { withoutHostNotes } from '@parcha/agentrun-kernel/process';

const NOTE = '<system-reminder>AgentRun server note: your computer was replaced.</system-reminder>';
const line = (content) => ({ type: 'user', uuid: '0190a000-0000-7000-8000-000000000001', sessionId: 's-1', message: { role: 'user', content } });
const shown = (content) => lineMessage(line(content), () => undefined).message.content;

test('a message sent with a note is shown as the person sent it, and one sent without is as it was', () => {
  assert.equal(shown([{ type: 'text', text: NOTE }, { type: 'text', text: 'Hello.' }]), 'Hello.');
  assert.equal(shown('Hello.'), 'Hello.');
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } };
  assert.deepEqual(shown([{ type: 'text', text: NOTE }, image, { type: 'text', text: 'What is it?' }]), [image, { type: 'text', text: 'What is it?' }], 'its image stays');
});

test("the harness's own account of an interruption, sent before a message, is not shown", () => {
  for (const about of ['the turn before this one:\n[Recovery] Your previous turn was interrupted.', 'the sub-agents you started earlier:\nThese were interrupted before they finished.']) {
    const own = { type: 'text', text: `<system-reminder>The harness, not the user, adds this about ${about}</system-reminder>` };
    assert.equal(shown([own, { type: 'text', text: 'Hello.' }]), 'Hello.');
    assert.equal(shown([own, { type: 'text', text: NOTE }, { type: 'text', text: 'Hello.' }]), 'Hello.', "with a host's note beside it");
  }
});

test("a person's own words are never taken for a note: only a whole block that begins as one is", () => {
  for (const said of [`About this: ${NOTE}`, '<system-reminder>mine</system-reminder>']) assert.deepEqual(withoutHostNotes([{ type: 'text', text: said }]), [{ type: 'text', text: said }]);
  assert.equal(withoutHostNotes(NOTE), NOTE, 'nor a message that is only text');
  assert.equal(shown([{ type: 'text', text: NOTE }, { type: 'text', text: `${NOTE} What does this mean?` }]), `${NOTE} What does this mean?`, 'nor one sent with a note that begins as a note does');
});
