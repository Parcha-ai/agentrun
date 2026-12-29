import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import * as views from '../dist/index.js';

const dom = new JSDOM('<main></main>');
const { window } = dom;
const globals = ['window', 'document', 'Element', 'HTMLElement', 'Node'];
for (const key of globals) globalThis[key] = window[key];
const host = document.querySelector('main');
function render(component, props) {
  const root = createRoot(host);
  try {
    flushSync(() => root.render(h(component, props)));
    return host.innerHTML;
  } finally {
    root.unmount();
  }
}
test.after(() => {
  window.close();
  for (const key of globals) delete globalThis[key];
});

const graph = { nodes: [
  { path: '/root', kind: 'chain' },
  { path: '/root/steps/0', kind: 'agent' },
  { path: '/root/steps/1', kind: 'extract' },
] };
const marks = { status: { '/root': 'working', '/root/steps/0': 'done', '/root/steps/1': 'done', '/removed': 'failed' } };
const legend = props => render(views.GraphLegend, props).replace(/<[^>]+>/g, '');

test('one colour hides the kind key, leaving only current statuses of visible cards', () => {
  assert.equal(legend({ graph }), '');
  assert.equal(legend({ graph, marks, run: true }), 'Done');
  assert.equal(legend({ graph: { nodes: [] }, marks, run: true }), '');
});

test('nested branches use the same provider and tool colours as the drawing, ignoring unreachable nodes', () => {
  const path = '/root/steps/1';
  const nested = { nodes: [...graph.nodes.slice(0, 2), { path, kind: 'route' },
    { path: path + '/branches/yes/body', kind: 'call' }, { path: '/unused', kind: 'code' }] };
  const meta = { [path]: { decision: true, provider: 'parallel' } };
  assert.equal(legend({ graph: nested, marks: { meta } }), 'ParallelToolAgent');
  assert.equal(legend({ graph: nested, marks: { meta }, labels: { parallel: 'P', tool: 'T', agent: 'A' } }), 'PTA');
});

const path = '/root/steps/1';
const doc = { v: 2, name: 'Draft', root: { node: 'chain', steps: [
  { node: 'agent', label: 'first', instructions: 'Read.', out: 'Result' },
  { node: 'agent', label: 'second', instructions: 'Write.', state: { text: '{first}' }, as: 'answer', out: 'Result',
    requires: ['first'], metadata: { keep: true }, thinking: 'high', tools: [] },
] }, schemas: { Result: { type: 'object' } }, output: { schemaId: 'Result' } };

test('the step form starts with plain labels, proportional instructions and a closed advanced section', () => {
  const html = render(views.NodeForm, { doc, path });
  const [basic, advanced] = html.split('<details>');
  assert.doesNotMatch(basic, /title="\/root|>\/root|SOP section|schemaId|Thinking|Metadata/);
  for (const word of ['Step name', 'Instructions', 'Reads from earlier steps', 'Saves its result as', 'Runs after']) assert.ok(basic.includes(word), word);
  assert.match(basic, /<textarea[^>]*font-sans[^>]*>Write\./);
  for (const word of ['Advanced', 'SOP section', 'Thinking', 'Metadata', 'schemaId']) assert.ok(advanced.includes(word), word);
});

test('Path is only offered for file artifacts, without dropping a saved prose path', () => {
  for (const type of ['markdown', 'report', 'pdf', '']) {
    const artifact = { node: 'artifact', type, label: 'deliver', path: 'result.md' };
    const html = render(views.NodeForm, { doc: { ...doc, root: artifact }, path: '/root' });
    assert.equal(html.includes('result.md'), type === 'pdf', type);
    assert.equal(artifact.path, 'result.md');
  }
});

test('host labels replace defaults in the badge, fields, help, actions, advanced controls and run key', () => {
  const labels = Object.fromEntries(Object.keys(views.workflowLabels).map(key => [key, '@' + key]));
  const html = render(views.NodeForm, { doc, path, labels });
  for (const key of ['agent', 'label', 'labelHelp', 'instructions', 'instructionsHelp', 'state', 'stateHelp', 'addInput', 'readAll',
    'as', 'asHelp', 'requires', 'requiresHelp', 'advanced', 'sopSection', 'thinking', 'metadata', 'sharedSchema']) assert.ok(html.includes('@' + key), key);
  assert.equal(legend({ graph, marks, run: true, labels }), '@done');
  assert.doesNotMatch(html, /Step name|Reads from|Read all|Add an input|SOP section|Also named by|Not set/);
});

test('opening advanced controls and leaving every field untouched writes nothing and preserves the original bytes', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(host);
  const original = JSON.stringify(doc);
  let saved = doc;
  let writes = 0;
  try {
    await act(() => root.render(h(views.NodeForm, { doc, path, onDoc: next => { writes++; saved = next; } })));
    await act(() => document.querySelector('summary').click());
    for (const control of document.querySelectorAll('input, textarea')) {
      await act(() => control.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true })));
    }
    assert.equal(writes, 0);
    assert.equal(JSON.stringify(saved), original);
  } finally {
    await act(() => root.unmount());
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
});

test('live view updates the single status key when working steps pause or finish, even without a kind key', () => {
  const root = createRoot(host);
  const run = { status: 'working', paused: false, endedAt: null };
  const data = { graph, workflow: doc, run, effects: [], decisions: [], totals: { decisions: 0, effects: 0, elapsed_ms: 0, cost_usd: 0 } };
  const update = (paused, status) => {
    const nodes = { [path]: { status }, '/root': { status: 'failed' } };
    flushSync(() => root.render(h(views.RunGraphView, {
      data: { ...data, nodes, run: { ...run, paused } }, labels: { working: 'Busy', held: 'Waiting', done: 'Finished' },
    })));
    return host.firstElementChild.lastElementChild.textContent;
  };
  try {
    assert.equal(update(false, 'working'), 'Busy');
    assert.equal(update(true, 'working'), 'Waiting');
    assert.equal(update(false, 'done'), 'Finished');
  } finally {
    root.unmount();
  }
});

test('only drawn map cells contribute states, with the same pending fallback as the grid', () => {
  const map = { path: '/root', kind: 'map' };
  const body = { path: '/root/body', kind: 'agent' };
  const items = { '/root': [{ index: 0, status: 'failed' }, { index: 1, status: 'unknown' }], '/root/body': [{ index: 0, status: 'done' }] };
  const key = nodes => legend({ graph: { nodes }, run: true, marks: { items, status: { '/root': 'working' } } });
  assert.equal(key([map]), 'Working');
  assert.match(key([map, body]), /WorkingFailedPending$/);
  assert.doesNotMatch(key([map, body]), /Done/);
});

test('translated item totals include failures and reviews', () => {
  const data = {
    graph: { nodes: [{ path: '/root', kind: 'map' }, { path: '/root/body', kind: 'agent' }] },
    run: { status: 'working' }, effects: [], decisions: [], workflow: { root: { node: 'map', body: { node: 'agent' } } },
    nodes: { '/root': { status: 'working', items: [{ index: 0, status: 'failed' }, { index: 1, status: 'needs_review' }] } },
    totals: { decisions: 0, effects: 0, elapsed_ms: 0, cost_usd: 0 },
  };
  const html = render(views.RunGraphView, { data, labels: { failed: 'Fallo', reviewTitle: 'Revisión' } });
  assert.match(html, />1 Fallo</);
  assert.match(html, />1 Revisión</);
});

test('decision details localize the state caption, image receipt and probability hints', () => {
  const path = '/root';
  const d = {
    node: path, status: 'answered', cost_usd: null, state: { text: 'Original' }, state_truncated: true,
    images: [{ token: 'pic', ref: 'input.png' }], rule: { kind: 'pick', options: ['a','b','c','d','e','f'] },
    answers: { choice: { type: 'choice', choice: 'a', probabilities: { a: 0.5, b: 0.1, c: 0.1, d: 0.1, e: 0.1, f: 0.1 } } },
  };
  const data = {
    graph: { nodes: [{ path, kind: 'pick', label: 'choose' }] }, workflow: { root: { node: 'pick' } },
    run: { status: 'done' }, nodes: { [path]: { status: 'done' } }, effects: [], decisions: [d],
  };
  const labels = { modelSaw: 'Seen', stateCut: 'Shortened', tokenLabel: 'Key', extraOptions: 'Others {count}', unknownCost: 'No price' };
  const html = render(views.NodeDrawer, { data, selected: { path }, shared: true, labels });
  for (const text of ['Seen Shortened', 'Original', 'Key', 'Others 1', 'No price']) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /What the model saw|cut at 64 KB|more options/);
});

test('the editor translates its syntax errors without replacing the source text', () => {
  const text = '{"name": "first",}';
  const labels = { objectComma: 'Extra separator', jsonIssue: 'Syntax: {message}' };
  const html = render(views.WorkflowEditor, { text, labels, onText() {} });
  assert.match(html, /Syntax: Extra separator/);
  assert.doesNotMatch(html, /a trailing comma/);
});

test('wrapping a step in a chain, map and route keeps the inner and outer inserts separate', async () => {
  const { wrap } = await import('@parcha/agentrun-dsl/edit');
  const first = '/root/steps/0';
  const chain = wrap(doc, [first], 'chain').doc;
  const map = wrap(chain, [first + '/steps/0'], 'map').doc;
  const nested = wrap(map, [first + '/steps/0/body'], 'route').doc;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.getComputedStyle = window.getComputedStyle;
  // Force the minimum editor scale. The SVG shrinks while the buttons stay 20px wide.
  globalThis.ResizeObserver = class {
    constructor(resize) { this.resize = resize; }
    observe() { this.resize([{ contentRect: { width: 300 } }]); }
    disconnect() {}
  };
  const root = createRoot(host);
  let edited;
  try {
    await act(() => root.render(h(views.WorkflowEditor, {
      text: JSON.stringify(nested), kinds: ['code'], onText: text => { edited = JSON.parse(text).root.steps; },
    })));
    // jsdom has no layout engine. The overlay positions each 20px button by its top left corner.
    const points = [...host.querySelectorAll('[data-point]')];
    const overlaps = (a, b) => ['left', 'top'].every(axis => Math.abs(parseFloat(a.style[axis]) - parseFloat(b.style[axis])) < 20);
    for (const [i, a] of points.entries()) for (const b of points.slice(i + 1)) {
      assert.ok(!overlaps(a, b), a.title + ' overlaps ' + b.title);
    }
    for (const [title, outer, inner] of [
      ['Insert before chain', ['code', 'chain', 'agent'], ['map']],
      ['Insert before map', ['chain', 'agent'], ['code', 'map']],
      ['Insert after map', ['chain', 'agent'], ['map', 'code']],
      ['Insert before second', ['chain', 'code', 'agent'], ['map']],
    ]) {
      await act(() => points.find(p => p.title === title).click());
      await act(() => host.querySelector('[role=dialog] button').click());
      assert.deepEqual(edited.map(s => s.node), outer, title);
      assert.deepEqual(edited.find(s => s.node === 'chain').steps.map(s => s.node), inner, title);
    }
  } finally {
    await act(() => root.unmount());
    delete globalThis.ResizeObserver;
    delete globalThis.getComputedStyle;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
});

test('a named escalation owns a full card, branch, badge, condition and run status', async () => {
  const gate = { node: 'escalate', label: 'Check item', when: { predicate: 'field_true', path: 'judge.question' } };
  const graph = { nodes: [{ kind: 'chain', path: '/root' }, { kind: 'judge', label: 'judge', path: '/root/steps/0' },
    { kind: 'escalate', label: gate.label, path }] };
  const meta = views.metaOf({ root: { steps: [{ node: 'judge' }, gate] } }, graph);
  const root = createRoot(host);
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    for (const [status, word] of [['not-run', 'Not run'], ['done', 'passed'], ['escalated', 'escalated']]) {
      const marks = { meta, status: { [path]: status }, diff: { added: [path] } };
      await act(() => root.render(h(views.WorkflowGraph, { graph, marks })));
      const card = host.querySelector(`g.card[data-path="${path}"]`);
      assert.ok(card.querySelector('.box'));
      assert.ok(card.querySelector('.exit-wire'));
      assert.ok(card.matches('.who-exit'));
      assert.equal(card.querySelector('.label').textContent, gate.label);
      assert.equal(card.querySelector('.state').textContent, word);
      assert.match(card.textContent, /Stops when judge.question is true/);
      assert.ok(card.querySelector('.tag'));
    }
  } finally {
    await act(() => root.unmount());
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  }
  assert.match(legend({ graph, marks: { meta }, labels: { escalate: 'Escalar' } }), /Escalar/);
  assert.match(render(views.GraphLegend, { graph, run: true, marks: { meta, status: { [path]: 'escalated' } } }), /border-wf-exit"><\/span>Escalated/, 'the key has the colour of the card');
});
