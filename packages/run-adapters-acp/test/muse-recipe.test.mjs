// Muse's recipe as the package ships it (recipes/muse.json), its settings, its facts, its pin and its adapter's checks:
// what was measured on Muse 1.5.1, and nothing the proxy sets. No binary is run.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MUSE_CONTEXT_LIMIT, MUSE_INSTALL, MUSE_MODELS, MUSE_PIN, museAdapter, museFacts, museRecipe, museSettings, pinnedRelease, recipeFile, recipeProblems } from '@parcha/agentrun-harness-acp';
import { openSession } from './helpers.mjs';

const BINARY = '/opt/agents/muse-1.5.1/muse';
const PROXY = 'http://127.0.0.1:9';

test("the recipe file runs `<binary> acp` with its shell and writes off and its workspace trusted, refuses Muse's own tools, starts it in a fresh folder with its own .git, and bills through the proxy", () => {
  const file = recipeFile('muse');
  assert.equal(file.id, 'muse');
  assert.equal(file.label, 'Muse Code');
  assert.equal('command' in file, false, "the binary is the install's, never the file's");
  assert.deepEqual(file.args, ['acp', '--disable-shell', '--disable-write', '--trust-workspace']);
  assert.equal(file.ownTools, 'refused');
  assert.equal(file.work, 'fresh');
  assert.equal(file.authMethod, undefined, 'its one method is its own sign-in: the proxy key is a bearer its settings name');
  assert.equal(file.model, undefined, 'its settings name the model, never session/set_model');
  assert.deepEqual(file.announces, { tool: 'name', prefix: 'mcp__agentrun__' });
  assert.deepEqual(file.declares, { load: true, mcp: 'http' });
  // The kinds with effects Muse 1.5.1 gives a tool of ours by its name alone, measured on the pinned binary: the other
  // names of ours tried there got read, search or other.
  assert.deepEqual(file.quirks, { permissionTie: 'toolCallId', tieKinds: { write: 'edit', edit: 'edit', bash: 'execute', web_fetch: 'fetch' }, workMarker: '.git' });
  assert.deepEqual(file.billing, { kind: 'proxy' });
  assert.deepEqual(file.state, ['.local/share/muse/sessions']);
  assert.deepEqual(file.mcpConfigs, ['~/.config/muse/settings.json', '.mcp.json'], 'one name for our server across starts, checked against these');
  assert.equal(file.files, undefined, 'its settings are written per start, once the proxy is up');
});

test('its variables: no update, no key for its shell, no approval judge, no sandbox helper, and the dead proxy with loopback exempt; never its key', () => {
  const env = recipeFile('muse').env;
  assert.deepEqual(env, {
    MUSE_NO_AUTO_UPDATE: '1',
    MUSE_SHELL_DROP_META_API_KEY: '1',
    MUSE_DISABLE_APPROVAL_JUDGE: '1',
    TBH_LINUX_SANDBOX_EXE: '/nonexistent/agentrun-no-sandbox',
    HTTPS_PROXY: PROXY, HTTP_PROXY: PROXY, https_proxy: PROXY, http_proxy: PROXY,
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  });
  assert.equal('META_API_KEY' in env, false);
});

test("a run's recipe: the binary and no problem; a model off the list is refused, a -contributor one among them", () => {
  assert.deepEqual(MUSE_MODELS, ['muse-spark-1.3', 'muse-ember-1.1', 'muse-ember-1.0']);
  for (const model of MUSE_MODELS) {
    const recipe = museRecipe({ command: BINARY, model });
    assert.equal(recipe.command, BINARY);
    assert.equal(recipe.model, undefined);
    assert.deepEqual(recipeProblems(recipe), []);
  }
  for (const model of ['muse-spark-1.3-contributor', 'muse-spark', 'gpt-5.4', '', '../x']) assert.throws(() => museRecipe({ command: BINARY, model }), /Muse runs muse-spark-1\.3/, model);
});

test("its settings: the proxy's URL with its key as the bearer, the run's model alone, our server's tools alone, and its own extras off; never the unrestricted profile", () => {
  const text = museSettings({ model: 'muse-ember-1.1', baseUrl: 'http://127.0.0.1:4100/v1', server: 'ar0a1b2c' });
  assert.ok(text.endsWith('\n'));
  const settings = JSON.parse(text);
  assert.deepEqual(settings.endpoint_transport, { base_url: 'http://127.0.0.1:4100/v1', auth: 'bearer' });
  assert.equal(settings.model, 'muse-ember-1.1');
  assert.deepEqual(settings.model_catalog, [{ provider_id: 'meta', profile_id: 'tbh', model_id: 'muse-ember-1.1', context_limit: MUSE_CONTEXT_LIMIT, is_default: true }]);
  assert.deepEqual(settings.run.toolset, ['mcp__ar0a1b2c__*']);
  assert.deepEqual(Object.values(settings.run.reminder_observers), Array(6).fill({ enabled: false }));
  assert.deepEqual([settings.telemetry, settings.tui, settings.tools, settings.contributor_mode_enabled], [{ enabled: false }, { feedback_enabled: false }, { web_search: { mode: 'off' }, web_fetch: { enabled: false } }, false]);
  assert.deepEqual(settings.skills, { activation: { default: 'off' } }, 'no tool of a run loads one of its bundled skills');
  assert.equal('plugins' in settings, false, "its built-in rules come with its plugins: they stay as Muse has them");
  assert.equal('permissions' in settings, false, 'its default mode: each call asks, and only ours is allowed');
  assert.equal(JSON.parse(museSettings({ model: 'muse-spark-1.3', baseUrl: 'x', server: 's', contextLimit: 2000 })).model_catalog[0].context_limit, 2000);
});

test("its facts: the Responses wire, one level, its own models, the owner install, its memory, and our tools named back from its model's names", () => {
  assert.equal(museFacts.id, 'muse');
  assert.equal(museFacts.label, 'Muse Code');
  assert.equal(museFacts.wire, 'openai-responses');
  assert.deepEqual([...museFacts.thinking], ['high']);
  assert.equal(museFacts.ownModel, true);
  assert.equal(museFacts.steer, false);
  assert.equal(museFacts.runMib, 128);
  assert.equal(museFacts.install.npmLine, MUSE_INSTALL);
  assert.equal(museFacts.install.spec, `muse@${MUSE_PIN.version}`);
  assert.equal(museFacts.hostName('mcp__agentrun.check_echo'), 'check_echo');
  assert.equal(museFacts.hostName('mcp__ar1a2b3c.check_echo'), 'check_echo');
  for (const own of ['muse.read_file', 'mcp__agentrun__echo', 'mcp__other.echo', 'mcp__ar1a2b3.echo', 'mcp__arXYZ123.echo']) assert.equal(museFacts.hostName(own), own, own);
  const policy = museFacts.policy({ model: 'muse-spark-1.3', tools: ['echo'] });
  assert.equal(policy.id, 'muse-responses');
  assert.deepEqual(policy.authHeaders('c'), { authorization: 'Bearer c' });
});

test("its pin: 1.5.1-R11278.1 from Meta's release manifest, one bare binary for each Linux platform, its sha256 the download's", () => {
  assert.equal(MUSE_PIN.id, 'muse');
  assert.equal(MUSE_PIN.version, '1.5.1-R11278.1');
  assert.match(MUSE_PIN.source.url, /^https:\/\/lookaside\.facebook\.com\/lookaside\/muse\/download\/\?channel=muse&version=1\.5\.1-R11278\.1&file=manifest\.json$/);
  assert.ok(!Number.isNaN(Date.parse(MUSE_PIN.source.readAt)));
  assert.deepEqual(Object.keys(MUSE_PIN.archives).sort(), ['linux-aarch64', 'linux-x86_64']);
  const linux = pinnedRelease(MUSE_PIN, 'linux-x86_64');
  assert.equal(linux.binarySha256, '2b1058e2aff3ed9e5d80c07a9e293ba90f27409efae0b1d9dff728c32197fbec');
  assert.equal(pinnedRelease(MUSE_PIN, 'linux-aarch64').binarySha256, '132420aa4fc4fc53adfea24443274bc62fe5648a44987854096803fc47e9f0de');
  for (const [platform, release] of Object.entries(MUSE_PIN.archives)) {
    assert.equal(release.format, 'binary');
    assert.equal(release.sha256, release.binarySha256, 'not packed: the download is the binary');
    assert.equal(release.cmd, './muse');
    assert.ok(release.url.endsWith(`&file=muse-${platform === 'linux-x86_64' ? 'x86' : 'aarch64'}-linux`), release.url);
  }
  assert.equal(pinnedRelease(MUSE_PIN, 'darwin-aarch64'), undefined);
  assert.ok(Object.isFrozen(MUSE_PIN) && Object.isFrozen(MUSE_PIN.archives));
});

test("the adapter refuses a binary whose digest is not the pin's, and is made for one that is", () => {
  const dir = mkdtempSync(join(tmpdir(), 'muse-pin-'));
  const binary = join(dir, 'muse');
  writeFileSync(binary, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const sha = createHash('sha256').update('#!/bin/sh\nexit 0\n').digest('hex');
  const options = { model: 'muse-spark-1.3', provider: { origin: 'http://127.0.0.1:1', credential: () => 'fake-key' } };
  assert.throws(() => museAdapter({ ...options, binary }), /ACP_BINARY_(MISMATCH|UNPINNED)/, "the platform pin's digest is not this file's");
  assert.throws(() => museAdapter({ ...options, binary, sha256: '0'.repeat(64) }), /ACP_BINARY_MISMATCH/);
  assert.throws(() => museAdapter({ ...options, binary, sha256: sha, model: 'muse-spark-1.3-contributor' }), /Muse runs/);
  const adapter = museAdapter({ ...options, binary, sha256: sha });
  assert.equal(adapter.id, 'muse');
  assert.equal(typeof adapter.open, 'function');
});

test("a binary changed after the adapter was made is checked again as the agent starts: the turn fails, and it never runs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'muse-pin-'));
  const binary = join(dir, 'muse');
  const ran = join(dir, 'ran');
  const body = `#!/bin/sh\ntouch '${ran}'\nexit 0\n`;
  writeFileSync(binary, body, { mode: 0o700 });
  const sha = createHash('sha256').update(body).digest('hex');
  const adapter = museAdapter({ model: 'muse-spark-1.3', provider: { origin: 'http://127.0.0.1:1', credential: () => 'fake-key' }, binary, sha256: sha, sessionsDir: join(dir, 'sessions') });
  writeFileSync(binary, `${body}# changed\n`);
  const { session } = await openSession(t, undefined, { adapter });
  await session.send('go');
  const end = await session.turnEnd();
  assert.equal(end.status, 'failed');
  assert.match(end.error, /^ACP_BINARY_MISMATCH/);
  assert.equal(existsSync(ran), false, 'the changed binary never ran');
});
