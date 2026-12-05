// agy's recipe as the package ships it (recipes/agy.json), its facts, its pin and its adapter's checks: what was measured
// on agy 1.5.14, and nothing the proxy sets. No binary is run.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AGY_INSTALL, AGY_LEVEL, AGY_MODELS, AGY_PIN, agyAdapter, agyFacts, agyRecipe, pinnedRelease, recipeFile, recipeProblems } from '@parcha/agentrun-harness-acp';

const BINARY = '/opt/agents/agy-1.5.14/antigravity';
const PROXY = 'http://127.0.0.1:9';

test("the recipe file runs `<binary> acp --disable-telemetry`, refuses agy's own tools, starts it in a fresh folder, and bills through the proxy", () => {
  const file = recipeFile('agy');
  assert.equal(file.id, 'agy');
  assert.equal('command' in file, false, "the binary is the install's, never the file's");
  assert.deepEqual(file.args, ['acp', '--disable-telemetry']);
  assert.equal(file.ownTools, 'refused');
  assert.equal(file.work, 'fresh');
  assert.equal(file.authMethod, 'gemini-api-key');
  // Our tools over http (agy takes an http server unadvertised): it is given no bridge to start, so every process it starts is its own.
  assert.deepEqual(file.declares, { load: true, mcp: 'http' });
  assert.deepEqual(file.quirks, { permissionTie: 'title', mcpHttp: 'unadvertised' });
  assert.deepEqual(file.billing, { kind: 'proxy' });
  assert.deepEqual(file.state, ['.gemini/antigravity-cli/conversations']);
  assert.equal(file.files, undefined, 'no settings file: its allow list is the one path that runs a command unasked');
});

test('its variables: update check off (agy reads only "true"; "1" leaves it on), file storage, and the dead proxy with loopback exempt; never the Gemini origin or key', () => {
  const env = recipeFile('agy').env;
  assert.deepEqual(env, {
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    AGY_ACP_FORCE_FILE_STORAGE: '1',
    HTTPS_PROXY: PROXY, HTTP_PROXY: PROXY, https_proxy: PROXY, http_proxy: PROXY,
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  });
  for (const name of ['GOOGLE_GEMINI_BASE_URL', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']) assert.equal(name in env, false, name);
});

test("a run's recipe: the binary, the model at agy's level, and no problem; a model off the list is refused", () => {
  assert.equal(AGY_MODELS[0], 'gemini-4-neon', 'Neon is the default');
  assert.ok(AGY_MODELS.every((m) => m.startsWith('gemini-')));
  for (const model of AGY_MODELS) {
    const recipe = agyRecipe({ command: BINARY, model });
    assert.equal(recipe.command, BINARY);
    assert.equal(recipe.model, `${model}-${AGY_LEVEL}`);
    assert.deepEqual(recipeProblems(recipe), []);
  }
  for (const model of ['gemini-3.1-pro', 'gemini-4-neon-high', 'claude-sonnet-5-5', '', '../x']) assert.throws(() => agyRecipe({ command: BINARY, model }), /agy runs gemini-4-neon/, model);
});

test('its facts: the Gemini wire, one level, its own models, the owner install, and our tools named back from agy\'s names', () => {
  assert.equal(agyFacts.id, 'agy');
  assert.equal(agyFacts.wire, 'gemini-generate');
  assert.deepEqual([...agyFacts.thinking], ['high']);
  assert.equal(agyFacts.ownModel, true);
  assert.equal(agyFacts.steer, false);
  assert.equal(agyFacts.install.npmLine, AGY_INSTALL);
  assert.equal(agyFacts.install.spec, `agy@${AGY_PIN.version}`);
  assert.equal(agyFacts.hostName('mcp_agentrun_check_echo'), 'check_echo');
  assert.equal(agyFacts.hostName('mcp_ar1a2b3c_check_echo'), 'check_echo');
  for (const own of ['run_command', 'mcp_other_echo', 'mcp_arXYZ123_echo', 'mcp_ar1a2b3_echo']) assert.equal(agyFacts.hostName(own), own, own);
  const policy = agyFacts.policy({ model: 'gemini-4-neon', tools: ['echo'], auth: 'x-api-key' });
  assert.equal(policy.id, 'agy-gemini');
  assert.deepEqual(policy.authHeaders('c'), { 'x-goog-api-key': 'c' });
  assert.deepEqual(agyFacts.policy({ model: 'gemini-4-neon', tools: [] }).authHeaders('c'), { authorization: 'Bearer c' });
});

test('its pin: 1.5.14 from Google\'s release bucket, an archive and the binary\'s digest for each platform', () => {
  assert.equal(AGY_PIN.id, 'agy');
  assert.equal(AGY_PIN.version, '1.5.14');
  assert.match(AGY_PIN.source.url, /^https:\/\/storage\.googleapis\.com\//);
  assert.ok(!Number.isNaN(Date.parse(AGY_PIN.source.readAt)));
  assert.deepEqual(Object.keys(AGY_PIN.archives).sort(), ['darwin-aarch64', 'darwin-x86_64', 'linux-aarch64', 'linux-x86_64']);
  const linux = pinnedRelease(AGY_PIN, 'linux-x86_64');
  assert.equal(linux.sha256, 'd58386322d2073e96b33f7cc32b4e9ae2db6228f58440369725967b2de48c7b5');
  assert.equal(linux.binarySha256, '37873b8062391b6202a3d3199ec012abc9e53aab720d26cd65699441497d8c94');
  for (const release of Object.values(AGY_PIN.archives)) {
    assert.match(release.sha256, /^[0-9a-f]{64}$/);
    assert.match(release.binarySha256, /^[0-9a-f]{64}$/);
    assert.equal(release.cmd, './antigravity');
  }
  assert.ok(Object.isFrozen(AGY_PIN) && Object.isFrozen(AGY_PIN.archives));
});

test('the adapter refuses a binary whose digest is not the pin\'s, and is made for one that is', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pin-'));
  const binary = join(dir, 'antigravity');
  writeFileSync(binary, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const sha = createHash('sha256').update('#!/bin/sh\nexit 0\n').digest('hex');
  const options = { model: 'gemini-4-neon', provider: { origin: 'http://127.0.0.1:1', credential: () => 'fake-key' } };
  assert.throws(() => agyAdapter({ ...options, binary }), /ACP_BINARY_MISMATCH/, "the platform pin's digest is not this file's");
  assert.throws(() => agyAdapter({ ...options, binary, sha256: '0'.repeat(64) }), /ACP_BINARY_MISMATCH/);
  assert.throws(() => agyAdapter({ ...options, binary, sha256: sha, model: 'gemini-3.1-pro' }), /agy runs/);
  const adapter = agyAdapter({ ...options, binary, sha256: sha });
  assert.equal(adapter.id, 'agy');
  assert.equal(typeof adapter.open, 'function');
});
