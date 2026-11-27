// HTTP placement and the real Codex runner: imported skill assets stay in the moved workspace, including duplicate names.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { findCodex } from '../../run-adapters-codex/dist/binary.js';
import { verifyCodexBinary } from '../../run-adapters-codex/dist/verify.js';
import { exec } from '../../run-adapters-codex/test/offer.mjs';
import { agent, follow, serve, scratch, withEnv } from './support.mjs';
import { STATE } from './fixtures/source-codex-table.mjs';
import { readLaunchBody } from '../dist/run-launch.js';
import { sourceSnapshotDigest } from '../dist/native/source-snapshot-types.js';
import { sourceWorkspace } from '../dist/source-sync/workspace.js';
import { commitSourceSnapshot } from '../dist/source-sync/snapshots.js';
const pinned = verifyCodexBinary(findCodex());
const skip = pinned instanceof Error && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== '1' ? pinned.message : false;
const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
const sse = (n, item) => [
  { type: 'response.created', response: { id: `resp_${n}` } },
  { type: 'response.output_item.done', item },
  { type: 'response.completed', response: { id: `resp_${n}`, output: [item], usage } },
].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');

test('a moved Codex run lists both same-name skills and reads both asset folders with the source offline', { skip, timeout: 120_000 }, async t => {
  withEnv(t, { OPENAI_API_KEY: 'not-a-secret-test-model' }, ['AGENT_MODEL_BASE_URL', 'AGENT_MODEL_API_KEY', 'AGENT_MODEL_GATEWAY_IDS', 'AGENT_MODEL', 'OPENAI_BASE_URL']);
  const seen = [], state = { sessionsDir: join(await scratch(t), 'codex-sessions'), fetch: async (_url, init) => {
    const body = JSON.parse(init.body); seen.push(body);
    const item = seen.length === 1
      ? exec('read-assets', 'text(await tools.read({path:".agents/skills/review/assets/reference.txt"})); text(await tools.read({path:".agents/skills/review-shared/assets/reference.txt"}));')
      : { type: 'message', role: 'assistant', id: 'answer', content: [{ type: 'output_text', text: 'Both source skills were read.' }] };
    return new Response(sse(seen.length, item), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  } };
  globalThis[STATE] = state; t.after(() => delete globalThis[STATE]);
  const s = await serve(t, { faux: undefined, harnessTable: new URL('./fixtures/source-codex-table.mjs', import.meta.url).pathname });
  const definition = agent('moved-codex-skills', { harness: 'codex', model: 'openai/gpt-6-luna', tools: ['read'] });
  const created = await s.api('POST', '/agents', definition); assert.equal(created.status, 201, JSON.stringify(created.body));
  const blobs = {}, entries = [], skills = [], authored = {};
  for (const [key, asset] of [['review', 'PROJECT-ASSET'], ['review-shared', 'SHARED-ASSET']]) {
    const root = `skills/${key}/review`, md = '---\nname: review\ndescription: Review this project.\n---\nRead assets/reference.txt.\n';
    skills.push({ name: 'review', key, path: root, source: `/offline/${key}` }); authored[`${key}/SKILL.md`] = md;
    for (const [path, text] of [['SKILL.md', md], ['assets/reference.txt', asset]]) {
      const bytes = Buffer.from(text), sha256 = createHash('sha256').update(bytes).digest('hex'); blobs[sha256] = bytes.toString('base64');
      entries.push({ path: `${root}/${path}`, role: 'skill', type: 'file', mode: 0o644, bytes: bytes.length, sha256 });
    }
  }
  const snapshot = { version: 1, complete: true, source: { runtime: 'codex', machine_id: 'fixture', project: '/offline/project', selector: { kind: 'project' } },
    entries, blobs, skills, instructions: { text: '', layers: [] }, configuration: { model: 'gpt-6-luna', tools: [], permissions: {}, credentials: [] }, project: { git: null }, blockers: [] };
  snapshot.digest = sourceSnapshotDigest(snapshot);
  const row = await s.store.agents.get('moved-codex-skills'), revision = await s.store.agents.revision(row.currentRevision);
  const hashes = Object.fromEntries(Object.entries(authored).map(([path, text]) => [path, createHash('sha256').update(text).digest('hex')]));
  await s.store.agents.addRevision({ agentId: row.id, id: 'source-baseline', kind: 'agentic', ifCurrent: row.currentRevision, skills: authored,
    body: { ...revision.body, skills: hashes, sourceSync: { id: 'a'.repeat(64), snapshot: snapshot.digest, project: snapshot.digest, configuration: 'b'.repeat(64) } } });
  const cache = await sourceWorkspace(s.store, row.id, { data: s.data, env: {} });
  try { await commitSourceSnapshot(cache.workspace, snapshot); } finally { await cache.end(); }
  const started = await s.api('POST', `/agents/${row.id}/runs`, { input: { content: 'Read both imported skill assets.' } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(s.api, started.body.run_id, ['completed'], { deadlineMs: 90_000 });
  assert.equal(state.opened, true); assert.deepEqual(state.skills, [], 'the Codex adapter uses the moved workspace index without copying or renaming native skill text');
  const prompt = JSON.stringify(seen[0]?.input);
  assert.ok(prompt.includes('.agents/skills/review/SKILL.md')); assert.ok(prompt.includes('.agents/skills/review-shared/SKILL.md'));
  const response = JSON.stringify(seen.at(-1)?.input);
  assert.ok(response.includes('PROJECT-ASSET'), response); assert.ok(response.includes('SHARED-ASSET'), response);
  assert.equal(readLaunchBody((await s.store.runs.launch(started.body.run_id)).body).harness, 'codex');
});
