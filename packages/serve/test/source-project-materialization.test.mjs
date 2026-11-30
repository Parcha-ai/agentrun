// Real private receipts, snapshot bytes, SQLite claim fencing, and an attached computer backed by a separate local
// filesystem. The computer protocol is the provider seam; its metadata commands run against that filesystem.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { duplexPair } from 'node:stream';
import { chmod, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { readBackOf } from '@parcha/agentrun-computer';
import { sourceSnapshotDigest } from '../dist/native/source-snapshot-types.js';
import { launchBody } from '../dist/run-launch.js';
import { saveArchilSettings, storeAgentDisk } from '../dist/archil-settings.js';
import { commitSourceSnapshot } from '../dist/source-sync/snapshots.js';
import { sourceWorkspace } from '../dist/source-sync/workspace.js';
import { sourceRunControlFolder, sourceRunControlKey, sourceSnapshotsKey, runKey } from '../dist/workspace/paths.js';
import { archilWorkspace } from '../dist/workspace/archil.js';
import { materializeSourceProject, sourceMaterializationKey, sourceMaterializationPending } from '../dist/runner/source-materialization.js';
import { heldFor, runChannel, settingReadable, storeCall } from '../dist/runner/run-child-host.js';
import { Channel } from '../dist/runner/run-channel.js';
import { setHeld } from '../dist/runner/held.js';
import { heldRedactor } from '../dist/runner/redact.js';
import { adapterRunSpecFromLaunch } from '../dist/runner/adapter-run-spec.js';
import { cliRunSpecFromLaunch } from '../dist/runner/cli-run-spec.js';
import { putSealedKey } from '../dist/server-keys.js';
import { ARCHIL_API_KEY_ROW } from '../dist/workspace/index.js';
import { saveSlots } from '../dist/web-save.js';
import { storeOn } from './store-helpers.mjs';
import { fakeComputer } from './workspace-fake-computer.mjs';
import { realProcesses } from './workspace-fake-processes.mjs';
import { archilControlFetch } from './archil-control-fake.mjs';
import { FakeArchilDisk } from './fixtures/archil-fake.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
async function fixture(t, { externalDisk = false } = {}) {
  const { store, dir: data, clock } = await storeOn(t);
  let options = { data, sealKey: undefined, env: {} };
  const cacheDiskId = 'dsk-1111111111111111', runDiskId = externalDisk ? 'dsk-2222222222222222' : cacheDiskId;
  const disks = new Map();
  {
    for (const id of [cacheDiskId, runDiskId]) disks.set(id, new FakeArchilDisk());
    await saveArchilSettings(store, { region: 'aws-us-east-1', s3Url: 'https://s3.us-east-1.aws.archil.com' });
    await storeAgentDisk(store, 'agent', { diskId: cacheDiskId });
    options = { ...options, env: { ARCHIL_API_KEY: 'fake-test-key' }, control: {
      ...archilControlFetch({ strict: true, disks: [{ id: cacheDiskId }, { id: runDiskId }] }), makeDisk: ({ disk }) => disks.get(disk),
    } };
  }
  const skill = Buffer.from('---\nname: proof\ndescription: Read the included reference.\n---\nRead reference.txt.\n');
  const reference = Buffer.from('exact authored reference\n'), script = Buffer.from('#!/bin/sh\nprintf proof\n');
  const files = [['SKILL.md', skill, 0o640], ['reference.txt', reference, 0o600], ['check.sh', script, 0o750]];
  const body = { version: 1, scope: 'setup', complete: true,
    source: { runtime: 'pi', machine_id: 'fixture', project: '/fixture/project', selector: { kind: 'project' } },
    entries: [{ path: 'skills/fixture/proof', role: 'skill', type: 'directory', mode: 0o750, bytes: 0 },
      ...files.map(([path, bytes, mode]) => ({ path: `skills/fixture/proof/${path}`, role: 'skill', type: 'file', mode, bytes: bytes.length, sha256: hash(bytes) }))],
    blobs: Object.fromEntries(files.map(([, bytes]) => [hash(bytes), bytes.toString('base64')])),
    instructions: { text: '', layers: [] }, skills: [{ name: 'proof', path: 'skills/fixture/proof', source: '/fixture/skills/proof' }],
    configuration: { model: null, tools: [], permissions: {}, credentials: [] }, project: { git: null }, blockers: [] };
  const snapshot = { ...body, digest: sourceSnapshotDigest(body) };
  await store.agents.create({ id: 'agent', name: 'Staged setup' }, { id: 'base', kind: 'agentic', body: {
    instructions: 'Use the authored skill.', sourceSync: { id: 'a'.repeat(64), snapshot: snapshot.digest, project: snapshot.digest, configuration: 'b'.repeat(64) },
  } });
  const cache = await sourceWorkspace(store, 'agent', options);
  try { await commitSourceSnapshot(cache.workspace, snapshot); } finally { await cache.end(); }
  const marker = JSON.stringify({ version: 1, digest: snapshot.digest, phase: 'staged', materialization: 'sync' });
  const control = sourceRunControlFolder(data, 'agent', 'run');
  await mkdir(control, { recursive: true }); await writeFile(join(control, 'source-seed.json'), marker);
  const writeMarker = value => disks.get(runDiskId).files.set(`${sourceRunControlKey('agent', 'run')}/source-seed.json`, Buffer.from(value));
  writeMarker(marker);
  const launch = { input: { content: 'Read the reference.' }, sourceProject: { version: 1, sourceId: 'a'.repeat(64),
    baselineRevision: 'base', digest: snapshot.digest, receipt: hash(marker), materialization: 'sync' },
    archilDisk: { diskId: runDiskId, kind: externalDisk ? 'launch' : 'agent' } };
  await store.runs.create({ id: 'run', agentId: 'agent', revisionId: 'base', expectedCurrent: 'base' }, { body: launchBody(launch) });
  const claim = await store.claim('run', 'first', { leaseMs: 1000 });
  const root = join(data, 'actual-computer'), authored = join(root, '.agents/skills/proof'), backing = join(data, 'backing');
  await mkdir(authored, { recursive: true }); await chmod(authored, 0o750); await mkdir(backing);
  for (const [path, bytes, mode] of files) { await writeFile(join(authored, path), bytes); await chmod(join(authored, path), mode); }
  const physical = realProcesses(fakeComputer(root, { readBack: readBackOf({ kind: 'sync' }, claim.epoch) }), root);
  const computer = { folder: 'sync', computer: { kind: 'sandbox', computer: physical, check: { readBackOf, sync: true, epoch: claim.epoch } }, release: async () => {} };
  const work = archilWorkspace(disks.get(runDiskId), runKey('agent', 'run')), key = sourceMaterializationKey('run');
  const verify = (held = claim, target = computer, captured = launch, selected = store) => materializeSourceProject(selected, held, captured, work, target, options);
  return { store, data, clock, options, snapshot, control, launch, claim, root, authored, physical, computer, work, key, verify, disks, cacheDiskId, runDiskId, writeMarker };
}

test('an explicit execution disk verifies against the authoritative agent snapshot cache on a different disk', async t => {
  const f = await fixture(t, { externalDisk: true });
  assert.ok([...f.disks.get(f.cacheDiskId).files.keys()].some(path => path.startsWith(sourceSnapshotsKey('agent'))));
  assert.equal([...f.disks.get(f.runDiskId).files.keys()].some(path => path.startsWith(sourceSnapshotsKey('agent'))), false);
  await f.verify();
  assert.equal((await f.store.settings.get(f.key)).digest, f.snapshot.digest);
  assert.equal([...f.disks.get(f.runDiskId).files.keys()].some(path => path.startsWith(sourceSnapshotsKey('agent'))), false, 'proof must not copy or recreate the cache on the run disk');
});

test('a verified staged setup resumes under a new claim without restoring edited or deleted skill assets', async t => {
  const f = await fixture(t);
  assert.equal(await sourceMaterializationPending(f.store, f.claim, f.launch), true);
  await f.verify();
  const saved = await f.store.settings.get(f.key);
  assert.equal(saved.receipt, f.launch.sourceProject.receipt);
  assert.equal(saved.runId, 'run'); assert.equal(saved.revisionId, 'base');
  const inspections = f.physical.calls.length;
  await writeFile(join(f.authored, 'reference.txt'), 'later task edit'); await rm(join(f.authored, 'check.sh'));
  await f.store.release(f.claim); const next = await f.store.claim('run', 'second', { leaseMs: 1000 });
  assert.equal(await sourceMaterializationPending(f.store, next, f.launch), false);
  await assert.rejects(f.verify(next, { ...f.computer, folder: 'archil' }), /synced computer/);
  await f.verify(next);
  assert.equal(f.physical.calls.length, inspections, 'completed proof must not reread the initial asset inventory');
  assert.equal(await readFile(join(f.authored, 'reference.txt'), 'utf8'), 'later task edit');
  await assert.rejects(readFile(join(f.authored, 'check.sh')), { code: 'ENOENT' });
  await assert.rejects(f.verify(f.claim), /claim/);
});

for (const [name, change] of [
  ['bytes', f => writeFile(join(f.authored, 'reference.txt'), 'different source bytes')],
  ['file mode', f => chmod(join(f.authored, 'check.sh'), 0o640)],
  ['directory mode', f => chmod(f.authored, 0o700)],
  ['symlink', async f => { await rm(join(f.authored, 'reference.txt')); await symlink('SKILL.md', join(f.authored, 'reference.txt')); }],
  ['extra asset', f => writeFile(join(f.authored, 'unexpected.txt'), 'not in the selected setup')],
]) test(`a staged setup with changed ${name} cannot record physical verification`, async t => {
  const f = await fixture(t); await change(f);
  await assert.rejects(f.verify());
  assert.equal(await f.store.settings.get(f.key), undefined);
});

test('a crash before proof commit requires physical verification again, and a stale claim cannot complete it', async t => {
  const f = await fixture(t), put = f.store.settings.putIfAbsent.bind(f.store.settings);
  f.store.settings.putIfAbsent = async () => { throw new Error('fixture interrupted before proof commit'); };
  await assert.rejects(f.verify(), /interrupted/);
  assert.equal(await f.store.settings.get(f.key), undefined);
  f.store.settings.putIfAbsent = put;
  await chmod(join(f.authored, 'check.sh'), 0o640);
  await assert.rejects(f.verify()); assert.equal(await f.store.settings.get(f.key), undefined);
  await chmod(join(f.authored, 'check.sh'), 0o750);
  let replacement;
  f.store.settings.putIfAbsent = async (...args) => {
    f.clock.now += 1001;
    replacement = await f.store.claim('run', 'replacement', { leaseMs: 1000 });
    return put(...args);
  };
  await assert.rejects(f.verify(), error => error.name === 'Fenced');
  assert.ok(replacement); assert.equal(await f.store.settings.get(f.key), undefined);
  f.store.settings.putIfAbsent = put;
});

test('physical verification refuses changed placement identity and its private proof is inaccessible to a run child', async t => {
  const f = await fixture(t);
  await f.verify();
  for (const field of ['receipt', 'digest', 'sourceId']) {
    const wrong = { ...f.launch, sourceProject: { ...f.launch.sourceProject, [field]: 'c'.repeat(64) } };
    await assert.rejects(f.verify(f.claim, f.computer, wrong));
  }
  f.writeMarker(JSON.stringify({ version: 1, digest: f.snapshot.digest, phase: 'complete' }));
  await assert.rejects(f.verify());
  const bound = { claim: f.claim, agentId: 'agent', revisionId: 'base' };
  assert.equal(settingReadable(f.key, bound), false);
  await assert.rejects(storeCall(f.store, 'settings.putIfAbsent', [f.key, await f.store.settings.get(f.key)], bound, () => {}));
});

for (const changed of [false, true]) test(`the isolated host ${changed ? 'withholds a changed' : 'verifies a'} staged computer before returning its tool capability`, async t => {
  const f = await fixture(t); let releases = 0;
  if (changed) await chmod(join(f.authored, 'check.sh'), 0o640);
  const side = heldFor({ ...f.options, store: f.store, mountControl: f.options.control, makeArchilDisk: f.options.control.makeDisk,
    computerForClaim: async (_launch, _store, options) => {
      assert.equal(options.requiredFolder, 'sync');
      return { ...f.computer, release: async () => { releases++; } };
    },
  }, { claim: f.claim, run: await f.store.runs.get('run'), revision: await f.store.agents.revision('base'),
    launch: f.launch, claimed: {}, signal: new AbortController().signal }, text => text, () => {});
  try {
    const pending = side.held.computer({ hadComputer: async () => false });
    if (changed) {
      await assert.rejects(pending);
      assert.equal(await f.store.settings.get(f.key), undefined);
    } else {
      const exposed = await pending;
      assert.equal(typeof exposed.computer.computer.client.call, 'function');
      assert.equal((await f.store.settings.get(f.key)).receipt, f.launch.sourceProject.receipt);
    }
  } finally { await side.release(); }
  assert.equal(releases, 1, 'failed verification still releases its actual computer');
});

for (const spec of ['adapter', 'cli']) test(`${spec} child preflight verifies the private placement through its claim-bound host without storage credentials`, async t => {
  for (const fault of ['none', 'missing', 'tampered', 'expired-claim', 'expired-during-read']) await t.test(fault, async t => {
    const f = await fixture(t), sealKey = randomBytes(32), saved = 'fixture-saved-storage-credential';
    await putSealedKey(f.store, sealKey, ARCHIL_API_KEY_ROW, saved);
    const markerKey = `${sourceRunControlKey('agent', 'run')}/source-seed.json`;
    if (fault === 'missing') f.disks.get(f.runDiskId).files.delete(markerKey);
    if (fault === 'tampered') f.writeMarker(JSON.stringify({ version: 1, digest: f.snapshot.digest, phase: 'complete' }));
    if (fault === 'expired-claim') f.clock.now += 2000;
    if (fault === 'expired-during-read') {
      const disk = f.disks.get(f.runDiskId), getRange = disk.getRange.bind(disk);
      disk.getRange = async (...args) => {
        const result = await getRange(...args);
        if (args[0] === markerKey) f.clock.now += 2000;
        return result;
      };
    }
    const launch = { ...f.launch, harness: 'codex' }, cut = heldRedactor(text => text);
    let providerCalls = 0, verifierCalls = 0, childKeyReads = 0;
    const side = heldFor({ ...f.options, sealKey, env: {}, store: f.store, mountControl: f.options.control,
      makeArchilDisk: options => { assert.equal(options.key(), saved); return f.options.control.makeDisk(options); },
    }, { claim: f.claim, run: await f.store.runs.get('run'), revision: await f.store.agents.revision('base'), launch, claimed: {} }, cut, () => {});
    const [hostEnd, childEnd] = duplexPair(), host = runChannel(hostEnd, () => {}, saveSlots(4));
    host.expose('held', async (method, args) => {
      if (method === 'archil') { providerCalls++; const error = new Error('fixture stops before provider allocation'); error.name = 'ProviderBoundary'; throw error; }
      if (method === 'verifyPlacedProject') { verifierCalls++; assert.deepEqual(args, [], 'the child selects no run, path or receipt'); }
      return side.held[method](...args);
    });
    const child = new Channel(childEnd); setHeld(child.remote('held'));
    try {
      const childStore = { ...f.store, sealedKeys: { ...f.store.sealedKeys, get: async (...args) => { childKeyReads++; return f.store.sealedKeys.get(...args); } } };
      const deps = { store: childStore, data: f.data, env: {}, sealKey: undefined, installSettled: async () => 'installed' };
      const run = { redact: cut, signal: new AbortController().signal };
      const build = spec === 'adapter' ? adapterRunSpecFromLaunch : cliRunSpecFromLaunch;
      await assert.rejects(build(launch, run, deps, f.claim), error => error.name === (fault === 'none' ? 'ProviderBoundary' : fault.startsWith('expired') ? 'ClaimRefused' : 'SnapshotError'));
      assert.equal(verifierCalls, 1); assert.equal(childKeyReads, 0, 'saved storage credentials are never opened by the child');
      assert.equal(providerCalls, fault === 'none' ? 1 : 0, 'a refused private receipt cannot reach computer or model setup');
      if (fault === 'none') {
        const calls = f.disks.get(f.runDiskId).calls.length;
        await assert.rejects(async () => side.held.verifyPlacedProject({ agentId: 'foreign', runId: 'foreign', receipt: 'f'.repeat(64) }), error => error.name === 'ClaimRefused');
        assert.equal(f.disks.get(f.runDiskId).calls.length, calls, 'child-selected authority is refused before any storage read');
        assert.equal(await side.held.verifyPlacedProject(), true, 'only a boolean result crosses the host boundary');
      }
    } finally { setHeld(undefined); child.close(); host.close(); await side.release(); }
  });
});

test('a refused auxiliary computer prerequisite releases its fixed placement receipt before storage dispatch', async t => {
  const f = await fixture(t);
  const { sourceAuxiliaryAdmitter } = await import('../dist/source-sync/auxiliary.js');
  const { sourceIOPrefix } = await import('../dist/source-sync/io.js');
  const { KINDS } = await import('./workspace-kinds-fixture.mjs');
  const prior = await f.store.agents.revision('base');
  await f.store.agents.addRevision({ agentId: 'agent', id: 'needs-key', kind: 'agentic', body: {
    ...prior.body, computer: { kind: 'sandbox', provider: 'e2b' },
  } });
  const admit = sourceAuxiliaryAdmitter(f.store, { ...f.options, kinds: KINDS });
  const request = { agentId: 'agent', runId: 'auxiliary', revisionId: 'needs-key', launch: {
    input: { content: 'Read the reference.' }, title: 'Replay', place: { mode: 'runner' },
    replay: { of: 'run', workflow: 'answer', digest: 'a'.repeat(64) },
  } };
  const disk = f.disks.get(f.runDiskId), before = disk.calls.length;
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(admit(request), error => error.code === 'agent_not_runnable' && /E2B_API_KEY/.test(error.message));
    assert.equal((await f.store.settings.all({ prefix: sourceIOPrefix('agent') })).length, 0, 'a definite key refusal leaves no unresolved writer');
    assert.equal(await f.store.runs.get('auxiliary'), undefined);
  }
  assert.deepEqual(disk.calls.slice(before).filter(call => ['putObject', 'createObject', 'appendObject', 'deleteObject', 'deleteObjects', 'exec'].includes(call.op)), [], 'read-only prerequisite refusal dispatches no storage mutation');
});

for (const [name, harness, build] of [['adapter', undefined, adapterRunSpecFromLaunch], ['cli', 'opencode', cliRunSpecFromLaunch]]) {
  test(`${name} verifies staged setup before creating its repository checkout on the fresh synced computer`, async t => {
    const { mode2Run, KEY, AGENT, RUN } = await import('./fixtures/mode2-mounted-run.mjs');
    const { git, pullRepo } = await import('./fixtures/git-http.mjs');
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { dirname } = await import('node:path');
    const root = await mkdtemp(join(tmpdir(), 'source-checkout-')); t.after(() => rm(root, { recursive: true, force: true }));
    const gh = join(root, 'gh'), named = pullRepo(gh, 'acme/widgets');
    const body = { version: 1, scope: 'setup', complete: true,
      source: { runtime: 'pi', machine_id: 'fixture', project: '/fixture/project', selector: { kind: 'project' } },
      entries: [], blobs: {}, instructions: { text: '', layers: [] }, skills: [],
      configuration: { model: null, tools: [], permissions: {}, credentials: [] }, project: { git: null }, blockers: [] };
    const snapshot = { ...body, digest: sourceSnapshotDigest(body) };
    const marker = JSON.stringify({ version: 1, digest: snapshot.digest, phase: 'staged', materialization: 'sync' });
    const sourceSync = { id: 'a'.repeat(64), snapshot: snapshot.digest, project: snapshot.digest, configuration: 'b'.repeat(64) };
    const disk = new FakeArchilDisk();
    const run = await mode2Run(t, { harness, disk, body: { checkout: 'repository', sourceSync, skills: {} },
      launch: { repo: 'acme/widgets', archilDisk: { diskId: 'dsk-0000000000000001', kind: 'agent' }, sourceProject: { version: 1, sourceId: sourceSync.id, baselineRevision: 'rev-1', digest: snapshot.digest, receipt: hash(marker), materialization: 'sync' } },
      deps: { githubWeb: `file://${gh}` } });
    await commitSourceSnapshot(archilWorkspace(disk, sourceSnapshotsKey(AGENT)), snapshot);
    disk.files.set(`${sourceRunControlKey(AGENT, RUN)}/source-seed.json`, Buffer.from(marker));
    run.deps.computerForClaim = async held => {
      // The provider's sync copies the complete staged folder, including any host checkout already written.
      for (const [key, bytes] of disk.files) if (key.startsWith(`${KEY}/`)) {
        const target = join(run.scratch, key.slice(KEY.length + 1));
        await mkdir(dirname(target), { recursive: true }); await writeFile(target, bytes);
      }
      const physical = realProcesses(fakeComputer(run.scratch, { readBack: readBackOf({ kind: 'sync' }, held.epoch) }), run.scratch);
      return { folder: 'sync', fresh: true, computer: { kind: 'sandbox', computer: physical, check: { readBackOf, sync: true, epoch: held.epoch } }, release: async () => {} };
    };
    const { spec } = await run.claimNext(build);
    assert.ok(await run.deps.store.settings.get(sourceMaterializationKey(RUN)), 'physical source verification is durably recorded');
    assert.equal(git(join(run.scratch, 'repo'), 'rev-parse', 'HEAD'), named.base);
    assert.ok(spec.session.system.some(line => /repository acme\/widgets is checked out in repo\//.test(line)));
    assert.equal(disk.calls.filter(call => call.op === 'exec').length, 0, 'staged setup checkout never runs on the backing disk before verification');
    await spec.release();
    await assert.rejects(readFile(join(run.scratch, 'repo', '.git', 'HEAD')), { code: 'ENOENT' });
  });
}
