import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import * as views from '../dist/index.js';

// The workspace build installs the editor integration suite's DOM.
const { JSDOM } = createRequire(new URL('../../../apps/console/package.json', import.meta.url))('jsdom');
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
