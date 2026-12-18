// The node runner behind `runNode`, on the in-memory storage with a scripted model: one extension serves every node,
// and each node's conversation sees its own system text, task and `submit`. Each test counts the model's requests.
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, defineExtension, defineTool, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import { isItemFailure, runWorkflow } from '@parcha/agentrun-dsl';
import { memoryStore, openRecovery, runStoppedError, withRecovery } from '@parcha/agentrun-dsl/recovery';
import { hostScope, NodeIndex, taskScope } from '../dist/workflow/node.js';
import { NodeDoc, NodeFailure, nodeRunner } from '../dist/workflow/node-runner.js';
import { RecordDoc } from '../dist/workflow/record-tool.js';
import { atLeast, resultOf } from './fixtures/durable/pi-version.mjs';
import { defineTask } from '@earendil-works/pi-durable';

const MODEL = { provider: 'faux', modelId: 'faux-1' };
const VERDICT = { type: 'object', additionalProperties: false, required: ['verdict'], properties: { verdict: { type: 'string', description: 'buy or pass' } } };
const SCORE = { type: 'object', additionalProperties: false, required: ['score'], properties: { score: { type: 'integer' } } };
const submit = (args) => fauxAssistantMessage([fauxToolCall('submit', args)], { stopReason: 'toolUse' });
const say = (text) => fauxAssistantMessage(text);
const step = (attempt = 0, at = 0) => ({ sessionId: `run-1:step:/root/steps/${at}:a${attempt}`, attempt, earlierSessionIds: Array.from({ length: attempt }, (_, earlier) => `run-1:step:/root/steps/${at}:a${earlier}`) });
const verdict = (extra = {}) => ({ kind: 'decide', label: 'Verdict', executionPath: '/root/steps/0', system: ['The procedure, section 2.', 'Decide buy or pass.'], user: '{"claim":"x"}', schema: VERDICT, step: step(), ...extra });
const systemOf = (messages) => messages.find((message) => message.role === 'system');
const submitOf = (messages) => messages.flatMap((message) => message.toolsAdded ?? []).find((tool) => tool.name === 'submit');
const toolResults = (messages) => messages.filter((message) => message.role === 'toolResult').map((message) => message.content.map((block) => block.text ?? '').join(''));
const final = (pattern) => (error) => error instanceof NodeFailure && error.final === true && error.code === 'NODE_NOT_DELIVERED' && pattern.test(error.message);
/** A host's tool that ends the run it is called in, and the host's extension that carries it. */
const halt = defineTool({ name: 'halt', description: 'Stop.', parameters: { type: 'object', additionalProperties: true }, execute: async () => resultOf([{ type: 'text', text: 'stopped' }], { control: { terminate: true } }) });
const tools = defineExtension({ name: 'host-tools', tools: [halt] });

/** A Harness with the runner's extension, a host over a scripted model, and what the model was sent. */
async function rig(turns, host = {}, extensions = []) {
  const requests = [];
  const faux = fauxProvider();
  faux.setResponses(turns.map((turn) => async (context, options) => { requests.push(JSON.parse(JSON.stringify(context.messages))); return typeof turn === 'function' ? turn(context, options) : turn; }));
  const models = createModels();
  models.setProvider(faux.provider);
  const opened = [];
  const nodes = nodeRunner({ agent: () => ({ model: MODEL }), onNodeOpen: (node) => { opened.push({ conversation: Number(node.conversationId), attempt: node.attempt, resumed: node.resumed }); }, ...host });
  const registry = createRegistry();
  registry.install(nodes.extension);
  for (const extension of extensions) registry.install(extension);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
  return { harness, nodes, requests, opened, ...nodes.on(hostScope(harness), ctx) };
}

test('a node\'s first request carries its system text, its task with the delivery contract, and submit as its own record\'s tool', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-16T03:00:00Z') });
  const { harness, runNode, requests, opened } = await rig([submit({ verdict: 'buy' }), say('never asked')],
    { zone: 'UTC', stance: (node, offered) => `Stance for ${node.kind} with ${offered.tools.length} tools.` });
  assert.deepEqual(await runNode(verdict()), { verdict: 'buy' });
  assert.equal(requests.length, 1, 'the record ends the node\'s run');
  const [first] = requests;
  assert.deepEqual(systemOf(first).sections, { task: 'Today is Monday 16 November 2026 (UTC).\n\nThe procedure, section 2.\n\nDecide buy or pass.\n\nStance for decide with 0 tools.' });
  assert.equal(first.find((message) => message.role === 'user').content, ['{"claim":"x"}',
    'When you are done, call the `submit` tool ONCE with the Verdict record as its arguments. The arguments are validated against the required schema; if validation fails you get the problems back and may fix and resubmit.',
    `Required JSON Schema (authoritative): ${JSON.stringify(VERDICT)}`,
    'Only a successful `submit` call counts as delivering. Do not answer in plain text.'].join('\n'));
  assert.deepEqual(submitOf(first), { name: 'submit', description: 'Deliver the Verdict record. Submit it inline as the tool arguments. It ends the run. These parameters are the output schema: submit validates the record against it and returns the violations to fix, up to 8 per call.',
    parameters: { type: 'object', additionalProperties: true, properties: { verdict: { type: 'string', description: 'buy or pass' } } } });
  assert.deepEqual(opened, [{ conversation: opened[0].conversation, attempt: 0, resumed: false }]);
  await harness.close(ctx);
});

test('two nodes with different records run at once on the one extension, and each sees and is held to its own', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-16T03:00:00Z') });
  const answer = (context) => submitOf(context.messages).description.includes('Score') ? submit({ score: '7' }) : submit({ verdict: 'pass' });
  const { harness, nodes, runNode, requests } = await rig([answer, answer], { zone: 'UTC' });
  const [a, b] = await Promise.all([
    runNode(verdict()),
    runNode({ kind: 'extract', label: 'Score', executionPath: '/root/steps/1', system: ['Score it.'], user: '{}', schema: SCORE, step: step(0, 1) }),
  ]);
  assert.deepEqual([a, b], [{ verdict: 'pass' }, { score: 7 }], 'each record repaired and held against its own schema');
  assert.deepEqual(requests.map((messages) => Object.keys(submitOf(messages).parameters.properties)).sort(), [['score'], ['verdict']]);
  assert.deepEqual(requests.map((messages) => systemOf(messages).sections.task).sort(), ['Score it.', 'The procedure, section 2.\n\nDecide buy or pass.'].map(text => 'Today is Monday 16 November 2026 (UTC).\n\n' + text));
  assert.deepEqual(nodes.extension.tools.map((tool) => tool.name), ['submit']);
  await harness.close(ctx);
});

test('the host\'s reading and the node\'s verify clause are one round: the first record goes back with both, the next is delivered', async () => {
  const read = [];
  const { harness, runNode, requests } = await rig([submit({ verdict: 'hold' }), submit({ verdict: 'hold' }), say('never asked')], {
    verify: (record, node, at) => { read.push([node.label, at.round]); return [{ id: 'policy', kind: 'host', verdict: 'fails', reasons: ['names no decision'] }]; },
  });
  const record = await runNode(verdict({ review: async (candidate) => candidate.verdict === 'buy' ? { accepted: true } : { accepted: false, message: 'say buy or pass' } }));
  assert.deepEqual(record, { verdict: 'hold' }, 'the second structurally valid record is the record');
  assert.deepEqual(toolResults(requests[1]), ['policy (host): fails - names no decision\nverify (verify): fails - /: violates "the verify clause of Verdict" - say buy or pass']);
  assert.deepEqual(read, [['Verdict', true], ['Verdict', false]]);
  assert.match(requests[0].find((message) => message.role === 'user').content, /\nA schema-valid record is then reviewed against the procedure that governs this run before it is accepted; /);
  assert.equal(requests.length, 2);
  await harness.close(ctx);
});

test('a step asked again answers from its record with no request; a call outside a journal is a conversation of its own', async () => {
  const { harness, runNode, requests, opened } = await rig([submit({ verdict: 'buy' }), submit({ verdict: 'pass' }), submit({ verdict: 'hold' })]);
  assert.deepEqual(await runNode(verdict()), { verdict: 'buy' });
  assert.deepEqual(await runNode(verdict()), { verdict: 'buy' }, 'the attempt\'s own record');
  assert.equal(requests.length, 1);
  assert.deepEqual(opened.map((at) => at.resumed), [false, true]);
  assert.equal(opened[1].conversation, opened[0].conversation);
  const { step: _none, ...unjournaled } = verdict();
  assert.deepEqual([await runNode(unjournaled), await runNode(unjournaled)], [{ verdict: 'pass' }, { verdict: 'hold' }]);
  assert.equal(new Set(opened.map((at) => at.conversation)).size, 3);
  await harness.close(ctx);
});

test('a schema no submit call can satisfy fails the node before any conversation exists: its root admits no object', async () => {
  const { harness, runNode, requests, opened } = await rig([say('never asked')]);
  for (const [schema, said] of [[{ type: 'array', items: { type: 'string' } }, '"array"'], [{ type: 'string' }, '"string"'], [{ type: ['string', 'null'] }, '["string","null"]']]) {
    await assert.rejects(runNode(verdict({ schema })), (error) => final(/^decide node "Verdict" cannot deliver a record of its schema: /)(error)
      && error.message.endsWith(`the record schema's root type must be "object", not ${said}`));
  }
  assert.deepEqual([requests.length, opened.length], [0, 0]);
  await harness.close(ctx);
});

test('a schema that requires a field its properties do not declare is delivered on: the node\'s task carries the schema', async () => {
  const schema = { type: 'object', properties: { a: { type: 'string' } }, required: ['a', 'b'] };
  const { harness, runNode, requests } = await rig([submit({ a: 'x' }), submit({ a: 'x', b: 'y' }), say('never asked')]);
  assert.deepEqual(await runNode(verdict({ schema })), { a: 'x', b: 'y' });
  assert.equal(requests.length, 2, 'the record without the undeclared field is rejected by the schema, and the next is delivered');
  assert.deepEqual(Object.keys(submitOf(requests[0]).parameters.properties), ['a'], 'the tool shows the declared field');
  assert.ok(requests[0].find((message) => message.role === 'user').content.includes(`Required JSON Schema (authoritative): ${JSON.stringify(schema)}`), 'the task shows the whole schema');
  const open = await rig([submit({ verdict: 'buy' }), say('never asked')]);
  assert.deepEqual(await open.runNode(verdict({ schema: { type: ['object', 'null'], required: ['verdict'], properties: { verdict: { type: 'string' } } } })), { verdict: 'buy' }, 'a root that admits an object among others');
  await harness.close(ctx);
  await open.harness.close(ctx);
});

test('a node that spends its delivery attempts fails for good, by rejections or by yields without a record', async () => {
  const rejected = await rig([submit({ nope: 1 }), submit({ nope: 2 }), say('never asked')], { maxAttempts: 2 });
  // The failure says what refused the last submission: the reason and its first problem, a field the schema requires.
  await assert.rejects(rejected.runNode(verdict()), (error) => final(/^Verdict did not submit \(its delivery attempts are spent; the last was refused: submission does not satisfy the schema: \/: must have required properties verdict\)$/)(error) && error.itemFailure === true && isItemFailure(error));
  assert.equal(rejected.requests.length, 2);
  await rejected.harness.close(ctx);
  const silent = await rig([say('thinking'), say('still thinking'), say('I am done.'), say('never asked')], { maxAttempts: 2 });
  await assert.rejects(silent.runNode(verdict()), final(/its delivery attempts are spent\)$/), 'no submission was refused: the failure names none');
  assert.equal(silent.requests.length, 3, 'two nudges are the two attempts');
  assert.equal(silent.requests[1].filter((message) => message.role === 'user').at(-1).content, 'You stopped without submitting. Call submit with the Verdict record, complete.');
  await silent.harness.close(ctx);
});

test('a node whose last submission the second reading sent back fails in the reading\'s words, not an earlier refusal\'s', async () => {
  // The first submission misses the schema; the second meets it and is sent back, the last attempt.
  const sent = await rig([submit({ nope: 1 }), submit({ verdict: 'buy' }), say('never asked')], { maxAttempts: 2 });
  const review = async () => ({ accepted: false, message: 'the claim is not supported' });
  await assert.rejects(sent.runNode(verdict({ review })), final(/^Verdict did not submit \(its delivery attempts are spent; the last was refused: the second reading disagrees: .*the claim is not supported\)$/));
  await sent.harness.close(ctx);
});

test('a model that will not answer (a provider\'s content filter) fails the node for good, as an item failure a collecting map ends the item on', async () => {
  const filtered = await rig([fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'The response was blocked by the provider\'s content filter' }), say('never asked')]);
  await assert.rejects(filtered.runNode(verdict()), (error) => final(/^Verdict: the model did not answer \(model_error\)$/)(error)
    && error.unanswered?.reason === 'model_error' && error.itemFailure === true && isItemFailure(error));
  assert.equal(filtered.requests.length, 1, 'a refusal is not asked again');
  await filtered.harness.close(ctx);
  // A schema no submit call can satisfy is the node's contract, not the item's: it fails every item the same way.
  const unsatisfiable = await rig([say('never asked')]);
  await assert.rejects(unsatisfiable.runNode(verdict({ schema: { type: 'string' } })), (error) => error instanceof NodeFailure && error.final === true && error.itemFailure === false && !isItemFailure(error));
  await unsatisfiable.harness.close(ctx);
});

test('a run a host tool ended without a record is a failure a second attempt may follow', async () => {
  const seen = [];
  const { harness, nodes, runNode, requests, opened } = await rig([fauxAssistantMessage([fauxToolCall('halt', {})], { stopReason: 'toolUse' }), say('never asked')],
    { agent: () => ({ model: MODEL, extensions: [tools], tools: [halt] }), stance: (_node, offered) => { seen.push(offered.tools); return undefined; } }, [tools]);
  await assert.rejects(runNode(verdict()), (error) => error instanceof NodeFailure && error.final === false && error.itemFailure === false && !isItemFailure(error) && /^Verdict did not submit \(it ended its run without a record\)$/.test(error.message));
  assert.deepEqual(seen, [['halt']], 'the stance is told the tools the host\'s agent lists');
  assert.equal(requests.length, 1, 'the tool ended the run: nothing more was asked');
  // What the tool answered stays in the node's conversation: it is what a next request of it would carry.
  const left = (await (await harness.conversation(opened[0].conversation, ctx)).context(ctx)).messages;
  assert.deepEqual(toolResults(left), ['stopped']);
  assert.equal(left.find((message) => message.role === 'toolResult').isError, false);
  assert.deepEqual(requests[0].flatMap((message) => message.toolsAdded ?? []).map((tool) => tool.name), ['halt', 'submit'], 'submit follows the host\'s tools');
  assert.equal(nodes.extension.name, 'agentrun-nodes');
  await harness.close(ctx);
});

test('a pause leaves the node\'s work for the attempt\'s next entry; any other stop ends it', async () => {
  for (const [reason, kept] of [[runStoppedError('pause'), true], [runStoppedError('cancel'), false], [new Error('a sibling failed'), false]]) {
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    let asked;
    const reachedModel = new Promise((resolve) => { asked = resolve; });
    // The scripted request ends when it is released, or when its own abort signal fires, as a provider's does.
    const { harness, runNode, requests } = await rig([async (_context, options) => {
      asked();
      await Promise.race([held, new Promise((resolve) => options?.signal?.addEventListener('abort', resolve, { once: true }))]);
      return submit({ verdict: 'buy' });
    }, say('never asked')]);
    const stop = new AbortController();
    const running = runNode(verdict({ signal: stop.signal }));
    await reachedModel;
    stop.abort(reason);
    await assert.rejects(running, (error) => error === reason);
    release();
    if (kept) assert.deepEqual(await runNode(verdict()), { verdict: 'buy' }, 'the request in flight at the pause delivers to the attempt\'s next entry');
    else await assert.rejects(runNode(verdict()), (error) => final(/^Verdict: the model did not answer \(aborted\)$/)(error) && error.unanswered?.reason === 'aborted' && error.itemFailure === false && !isItemFailure(error));
    assert.equal(requests.length, 1);
    await harness.close(ctx);
  }
});

test('a stop that lands while the host is still answering for the node ends the call at once: no conversation, no request', async () => {
  for (const asked of ['agent', 'record']) {
    const unanswered = new Promise(() => {});
    const { harness, runNode, requests, opened } = await rig([say('never asked')], asked === 'agent' ? { agent: () => unanswered } : { record: () => unanswered });
    const stop = new AbortController();
    const reason = runStoppedError('cancel');
    const running = runNode(verdict({ signal: stop.signal })).then(() => 'returned', (error) => error);
    stop.abort(reason);
    let timer;
    const ended = await Promise.race([running, new Promise((resolve) => { timer = setTimeout(() => resolve('still waiting'), 500); })]);
    clearTimeout(timer);
    assert.equal(ended, reason, `the stop ends a call whose host has not answered ${asked}()`);
    assert.deepEqual([requests.length, opened.length], [0, 0]);
    await harness.close(ctx);
  }
  const landed = await rig([say('never asked')]);
  const stop = new AbortController();
  stop.abort(runStoppedError('pause'));
  await assert.rejects(landed.runNode(verdict({ signal: stop.signal })), (error) => error === stop.signal.reason);
  // Nothing was left running behind the rejected call: no conversation appears a moment later.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual([landed.requests.length, landed.opened.length], [0, 0], 'a stop that had already landed opens nothing either');
  await landed.harness.close(ctx);
});

test('a stopped node whose owner invocation ended keeps its stop reason and handles late cleanup', async (t) => {
  const reached = Promise.withResolvers();
  const released = Promise.withResolvers();
  const { harness, nodes, requests } = await rig([say('never asked')], { onNodeOpen: async () => { reached.resolve(); await released.promise; } });
  t.after(async () => { released.resolve(); await harness.close(ctx); });
  const scope = hostScope(harness);
  let ended = false, closedReads = 0;
  const owner = { ...scope, conversation: async (...args) => {
    if (ended) { closedReads++; throw new Error('The owner invocation has ended'); }
    return scope.conversation(...args);
  } };
  const stop = new AbortController();
  const reason = runStoppedError('cancel');
  const pending = nodes.on(owner, ctx).runNode(verdict({ signal: stop.signal }));
  pending.catch(() => undefined);
  await reached.promise;
  // The task is gone before its node gets the stop: its runtime no longer permits reads.
  ended = true;
  stop.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
  released.resolve();
  // The still-opening attempt now settles and makes the same best-effort cleanup lookup.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closedReads, 2, 'both immediate and late cleanup handle an already-ended owner');
  assert.equal(requests.length, 0, 'the stopped attempt never asks a model');
});

test('no listener is left on the run\'s stop when a call ends, however it ends: a host that throws while the node is set up, or a delivery', async () => {
  const stop = new AbortController();
  for (const asked of ['agent', 'record', 'stance', 'digest']) {
    const { harness, runNode, requests } = await rig([say('never asked')], { [asked]: () => { throw new Error(`the host has no ${asked}`); } });
    await assert.rejects(runNode(verdict({ signal: stop.signal })), new RegExp(`^Error: the host has no ${asked}$`));
    assert.equal(getEventListeners(stop.signal, 'abort').length, 0, `after ${asked}() threw`);
    assert.equal(requests.length, 0);
    await harness.close(ctx);
  }
  const { harness, runNode } = await rig([submit({ verdict: 'buy' }), say('never asked')]);
  assert.deepEqual(await runNode(verdict({ signal: stop.signal })), { verdict: 'buy' });
  assert.equal(getEventListeners(stop.signal, 'abort').length, 0, 'after a delivery');
  await harness.close(ctx);
});

test('a map that collects its items\' failures ends an item whose model the provider\'s content filter blocked, and the others finish; the next process asks nothing again', async () => {
  // The model answers each item by its own id (the prompt holds the whole list too), and blocks item c: an error
  // response with nothing delivered.
  const answer = (context) => (context.messages.find((message) => message.role === 'user').content.includes('"item":{"id":"c"}')
    ? fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'The response was blocked by the provider\'s content filter' })
    : submit({ verdict: 'buy' }));
  const { harness, runNode, requests } = await rig(Array.from({ length: 6 }, () => answer));
  const workflow = { v: 2, name: 'collect-filtered', input: { schemaId: 'In' }, output: { schemaId: 'Out' },
    schemas: { Verdict: VERDICT, In: { type: 'object', required: ['items'], properties: { items: { type: 'array' } } }, Out: { type: 'object' } },
    root: { node: 'map', label: 'each', itemsPath: 'items', as: 'verdicts', resultPath: 'decision', maxConcurrency: 2, onItemFailure: 'collect', failedAs: 'failed',
      body: { node: 'decide', label: 'Verdict', instructions: 'Decide buy or pass.', out: 'Verdict', as: 'decision' } } };
  const input = { items: ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id })) };
  const store = memoryStore();
  const process = async () => {
    const driver = await openRecovery(store, workflow, { key: 'run-1' });
    try { return await runWorkflow(workflow, input, withRecovery(driver, { runNode }, { durableNodes: true })); } finally { await driver.close(); }
  };
  const first = await process();
  assert.equal(first.status, 'complete');
  assert.deepEqual(first.state.verdicts, [{ verdict: 'buy' }, { verdict: 'buy' }, null, { verdict: 'buy' }, { verdict: 'buy' }]);
  assert.deepEqual(first.state.failed, [{ item_index: 2, label: 'Verdict', code: 'NODE_NOT_DELIVERED', message: 'Verdict: the model did not answer (model_error)' }]);
  assert.equal(requests.length, 5, 'one request per item: the blocked one is not asked again');
  const again = await process();
  assert.deepEqual([again.state.verdicts, again.state.failed], [first.state.verdicts, first.state.failed]);
  assert.equal(requests.length, 5, 'a later process answers every item from the store, the blocked one from its row');
  await harness.close(ctx);
});

test('a conversation that is no node is left as it is: no task section, no nudge, and submit refuses it', async () => {
  const { harness, requests } = await rig([say('hello'), submit({ verdict: 'buy' }), say('done')]);
  const plain = await harness.root(ctx, { agent: { model: MODEL } });
  assert.equal((await (await plain.submit({ type: 'input', content: 'Chat.', requestId: 'chat-1' }, ctx)).wait(ctx)).status, 'done');
  assert.equal(requests.length, 1, 'a yield of a conversation that owes no record is not nudged');
  assert.equal(systemOf(requests[0])?.sections?.task, undefined);
  await (await plain.submit({ type: 'input', content: 'Submit anyway.', requestId: 'chat-2' }, ctx)).wait(ctx);
  assert.match(toolResults(requests.at(-1)).at(-1), /submit was called in a conversation that is no workflow node/);
  assert.equal(await harness.snapshot(RecordDoc, plain.id, ctx), undefined);
  await harness.close(ctx);
});

test('a fork of a node\'s conversation is no node: it answers on its own, its submit is refused, and the node goes on to deliver', async () => {
  // A host tool the node calls: it forks the node's conversation where its task was given, owned by the call, asks the fork
  // one thing, and answers with what the fork said. The runner never reaches the fork, so nothing of the fork may wait for it.
  let child;
  const fork = defineTool({
    name: 'fork', description: 'Fork this conversation and ask the fork.', parameters: { type: 'object', additionalProperties: true },
    async execute(_args, api, context) {
      child = await api.commit(async (tx) => {
        const at = (await tx.scanEntries({ conversationId: api.conversationId }, 50)).items.find((entry) => entry.kind === 'pi.user')?.id;
        return (await tx.forkConversation(api.conversationId, at, { ownership: { kind: 'task', taskId: api.taskId } })).id;
      }, context);
      const handle = await api.conversation(child, context);
      const settled = await (await handle.submit({ type: 'input', content: 'Say hello.', requestId: 'fork-1' }, context)).wait(context);
      return resultOf([{ type: 'text', text: `the fork's input ended ${settled?.status}` }]);
    },
  });
  const forking = defineExtension({ name: 'host-fork', tools: [fork] });
  const { harness, runNode, requests } = await rig(
    [fauxAssistantMessage([fauxToolCall('fork', {})], { stopReason: 'toolUse' }), submit({ verdict: 'buy' }), say('hello'), submit({ verdict: 'pass' }), say('never asked')],
    { agent: () => ({ model: MODEL, extensions: [forking], tools: [fork] }) }, [forking]);
  let timer;
  const hung = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('the node did not deliver in 10 s: a request of the fork waits for the runner')), 10_000); });
  try {
    assert.deepEqual(await Promise.race([runNode(verdict()), hung]), { verdict: 'pass' });
  } finally { clearTimeout(timer); }
  assert.equal(requests.length, 4, 'the node asks twice and the fork twice');
  const [, forkFirst, forkSecond, nodeSecond] = requests;
  assert.equal(systemOf(forkFirst)?.sections?.task, undefined, 'the fork has no task section');
  assert.match(toolResults(forkSecond).at(-1), /submit was called in a conversation that is no workflow node/);
  assert.equal(toolResults(nodeSecond).at(-1), 'the fork\'s input ended done', 'the fork answered once, and was not nudged');
  assert.equal((await harness.snapshot(NodeDoc, child, ctx))?.schema ?? null, null, 'the fork starts with no node configuration');
  assert.equal((await harness.snapshot(RecordDoc, child, ctx))?.record ?? null, null);
  await harness.close(ctx);
});

test('under the recovery driver a failed attempt is closed and the second is a new conversation that delivers', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-16T23:59:00Z') });
  const asked = [];
  const written = [];
  const { harness, runNode, closeStepSession, requests, opened } = await rig(
    [fauxAssistantMessage([fauxToolCall('halt', {})], { stopReason: 'toolUse' }), submit({ verdict: 'buy' }), say('never asked')],
    { zone: 'UTC', agent: (node) => { asked.push({ sessionId: node.sessionId, attempt: node.attempt, earlierSessionIds: node.earlierSessionIds }); return { model: MODEL, extensions: [tools] }; },
      init: async (node, tx, id) => { written.push([node.attempt, Number(id), (await tx.doc(NodeDoc, id)).label]); } }, [tools]);
  const workflow = { v: 2, name: 'one-node', schemas: { Verdict: VERDICT, Out: { type: 'object', required: ['verdict'], properties: { verdict: { type: 'string' } } } },
    output: { schemaId: 'Out', path: 'decision' }, root: { node: 'chain', steps: [{ node: 'decide', label: 'Verdict', instructions: 'Decide buy or pass.', out: 'Verdict', as: 'decision' }] } };
  const store = memoryStore();
  const closed = [];
  const driver = await openRecovery(store, workflow, { key: 'run-1', closeStepSession: async (sessionId) => { closed.push(sessionId); await closeStepSession(sessionId); t.mock.timers.tick(60_000); } });
  let result;
  try { result = await runWorkflow(workflow, { claim: 'x' }, withRecovery(driver, { runNode }, { durableNodes: true })); } finally { await driver.close(); }
  assert.deepEqual(result.output, { verdict: 'buy' });
  assert.deepEqual(opened.map((at) => [at.attempt, at.resumed]), [[0, false], [1, false]]);
  assert.notEqual(opened[0].conversation, opened[1].conversation);
  assert.deepEqual(requests.map(messages => systemOf(messages).sections.task.split('\n')[0]),
    ['Today is Monday 16 November 2026 (UTC).', 'Today is Tuesday 17 November 2026 (UTC).']);
  assert.equal(requests.length, 2);
  assert.equal(closed.length, 1);
  assert.deepEqual(asked.map((node) => [node.attempt, node.earlierSessionIds]), [[0, []], [1, [asked[0].sessionId]]], 'the host is told each attempt and the sessions before it');
  assert.equal(closed[0], asked[0].sessionId);
  assert.deepEqual(written, [[0, opened[0].conversation, 'the Verdict record'], [1, opened[1].conversation, 'the Verdict record']], 'the host writes in each creating commit, after the runner\'s document');
  assert.deepEqual({ ...(await harness.snapshot(NodeIndex, closed[0], ctx)), startedMs: 0, digest: '' }, { conversation: opened[0].conversation, digest: '', startedMs: 0, closed: true });
  await harness.close(ctx);
});

/** A scripted turn that notes the thinking level its request was sent at (none when the conversation's level is off). */
const heard = (levels, turn) => (_context, options) => { levels.push(options?.reasoning ?? 'off'); return turn; };

test('a node owned by no task thinks at its own level, else the host\'s, else medium: never off', async () => {
  const levels = [];
  const { harness, runNode } = await rig([1, 2, 3, 4, 5].map(() => heard(levels, submit({ verdict: 'buy' }))), {
    agent: (node) => ({ model: MODEL, ...(node.label === 'High' ? { thinkingLevel: 'high' } : node.label === 'Off' ? { thinkingLevel: 'off' } : {}) }),
  });
  const at = (n, extra) => verdict({ executionPath: `/root/steps/${n}`, step: step(0, n), ...extra });
  await runNode(at(0));
  await runNode(at(1, { thinking: 'low' }));
  await runNode(at(2, { label: 'High' }));
  await runNode(at(3, { label: 'High', thinking: 'low' }));
  await runNode(at(4, { label: 'Off' }));
  assert.deepEqual(levels, ['medium', 'low', 'high', 'low', 'medium'], 'none named; the node\'s low; the host\'s high; the node\'s low over the host\'s high; the host\'s off');
  await harness.close(ctx);
});

test('a node under a task whose root thinks at low thinks at medium when neither it nor the host names a level', async () => {
  const levels = [];
  let nodes;
  const Owner = defineTask({
    name: 'node-runner-test.owner', version: 1, initial: () => ({ phase: 'run' }),
    phases: { run: async (_task, runtime, context) => {
      const record = await nodes.on(taskScope(runtime), context).runNode(verdict());
      await runtime.commit(async () => ({ status: 'terminal', outcome: { status: 'completed', result: { record } } }), context);
    } },
    abort: async (_task, runtime, context) => { await runtime.commit(async () => ({ status: 'terminal', outcome: { status: 'aborted' } }), context); },
  });
  const rigged = await rig([heard(levels, submit({ verdict: 'buy' })), heard(levels, say('hello'))], {}, [defineExtension({ name: 'owner-task', tasks: [Owner] })]);
  ({ nodes } = rigged);
  const { harness, opened } = rigged;
  const root = await harness.root(ctx, { agent: { model: MODEL, thinkingLevel: 'low' } });
  const task = await root.commit((tx) => tx.createTask(Owner, {}, { ownership: { kind: 'conversation' } }), ctx);
  const settled = await harness.waitForTask(task, ctx);
  assert.deepEqual(settled.state.outcome, { status: 'completed', result: { record: { verdict: 'buy' } } });
  assert.equal((await harness.commit((tx) => tx.conversation(opened[0].conversation), ctx)).owner.taskId, task, 'the task owns the node\'s conversation');
  await (await root.submit({ type: 'input', content: 'Chat.', requestId: 'chat-1' }, ctx)).wait(ctx);
  assert.deepEqual(levels, ['medium', 'low'], 'the node at medium; the root it would have copied at low');
  await harness.close(ctx);
});

// pi-ai 1.3 parses a finished tool call's arguments whole: text that is not a JSON object arrives as `arguments: {}` with
// an `argumentsError` holding the parse error and the text, and pi-durable's validation refuses the call before the tool
// runs. Before 1.3 the field is not read, the tool runs with `{}`, and submit's own schema check refuses it.
const malformedSubmit = (raw) => fauxAssistantMessage([{ ...fauxToolCall('submit', {}), argumentsError: `Unexpected end of JSON input\n\nReceived arguments:\n${raw}` }], { stopReason: 'toolUse' });

for (const kind of ['decide', 'agent']) {
  test(`${kind === 'agent' ? 'an' : 'a'} ${kind} node's submit with malformed arguments is refused with a tool error, never delivered, and the next valid submit delivers`, async () => {
    const { harness, runNode, requests, opened } = await rig([malformedSubmit('{"verdict": "buy"'), submit({ verdict: 'buy' }), say('never asked')]);
    assert.deepEqual(await runNode(verdict({ kind })), { verdict: 'buy' });
    assert.equal(requests.length, 2, 'one request more, for the refusal');
    const refusal = requests[1].filter((message) => message.role === 'toolResult');
    assert.equal(refusal.length, 1);
    assert.equal(refusal[0].isError, true);
    const [text] = toolResults(requests[1]);
    if (atLeast('@earendil-works/pi-ai', 3)) {
      assert.match(text, /Invalid arguments for tool "submit": Unexpected end of JSON input[\s\S]*Received arguments:\n\{"verdict": "buy"/, 'the model sees the text it sent');
      assert.doesNotMatch(text, /REJECTED/, 'submit never ran');
    } else {
      assert.match(text, /^REJECTED \(1\/\d+\) .* must have required properties verdict/, 'submit ran with {} and its schema check answered');
    }
    const { record, attempts } = await harness.snapshot(RecordDoc, opened[0].conversation, ctx);
    assert.deepEqual(record, { verdict: 'buy' });
    assert.equal(attempts, atLeast('@earendil-works/pi-ai', 3) ? 1 : 2, 'from 1.3 the malformed call spends none of the node\'s submissions');
    await harness.close(ctx);
  });
}
