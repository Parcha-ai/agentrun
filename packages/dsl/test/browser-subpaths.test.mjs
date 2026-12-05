// The subpaths a browser editor reads beside `./graph` and `./edit`: the node vocabulary, the pointer-warning format and
// the System One question and answer types. Each resolves by the package's name from its build and reaches no other
// package and none of Node's builtins, so a bundler takes it into a page as it is.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { reachableImports } from '../../../scripts/reachable-imports.mjs';

const packageRoot = fileURLToPath(new URL('..', import.meta.url));

test('./vocabulary names the node kinds the validator admits', async () => {
  const { WORKFLOW_NODE_KINDS, NODE_FIELDS } = await import('@parcha/agentrun-dsl/vocabulary');
  assert.ok(WORKFLOW_NODE_KINDS.includes('judge'));
  assert.ok(NODE_FIELDS.judge.includes('out'));
});

test('./pointer-warning reads back the text it writes', async () => {
  const { formatPointerWarning, parsePointerWarning } = await import('@parcha/agentrun-dsl/pointer-warning');
  const text = formatPointerWarning('STATE_PATH_UNKNOWN', '/root/steps/1', 'reads a key nothing writes');
  assert.deepEqual(parsePointerWarning(text), { code: 'STATE_PATH_UNKNOWN', pointer: '/root/steps/1', message: 'reads a key nothing writes' });
});

test('./system-one compiles a schema into questions and reads their answers back', async () => {
  const { compileQuestions, answersToValue } = await import('@parcha/agentrun-dsl/system-one');
  const compiled = compileQuestions({ type: 'object', properties: { ok: { type: 'boolean', description: 'Is it okay?' } }, required: ['ok'] });
  assert.equal(compiled.ok, true);
  assert.deepEqual(answersToValue({ ok: { type: 'noul', noul: 0.9 } }, compiled.questions), { ok: true });
});

for (const entry of ['vocabulary', 'pointer-warning', 'system-one']) {
  test(`./${entry} reaches no package and no Node builtin, in its build and its declarations`, () => {
    assert.deepEqual(reachableImports(packageRoot, `dist/${entry}.js`), []);
    assert.deepEqual(reachableImports(packageRoot, `dist/${entry}.d.ts`), []);
  });
}
