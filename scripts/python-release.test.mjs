// The Python projects' release checks (scripts/python-release.mjs): parcha-agentrun is on a version line of its own, a plain x.y.z
// above the 0.2.1 PyPI already holds (the old hosted SDK), with no Do-Not-Upload classifier and the root's LICENSE and NOTICE; and
// the sdist and wheel the release uploads are this tree's python/, file for file. parcha-agentrun-connector (connector/) is held
// to the same rules on its own plain line, with its package under src/, the root's LICENSE and a NOTICE of its own; at a
// development or pre-release version (0.1.11.dev0) it is not released, and the release publishes the client alone.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkPythonDist, checkPythonProject, checkPythonVersion, PROJECTS, publishedState, PYPI_FLOOR, unreleased } from './python-release.mjs';

const python = spawnSync('python3', ['--version']).status === 0;
const LICENSE = 'Apache License\nVersion 2.0, January 2004\n';
const NOTICE = 'AgentRun\nCopyright Parcha Labs, Inc.\n';
const pyproject = ({ version = '0.3.0', classifiers = ['Typing :: Typed'] } = {}) => `[project]
name = "parcha-agentrun"
version = "${version}"
license = "Apache-2.0"
classifiers = [
${classifiers.map((classifier) => `    "${classifier}",`).join('\n')}
]
`;

async function tree(t, options) {
  const root = await mkdtemp(join(tmpdir(), 'python-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (path, text) => {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  };
  await write('LICENSE', LICENSE);
  await write('NOTICE', NOTICE);
  await write('python/LICENSE', LICENSE);
  await write('python/NOTICE', NOTICE);
  await write('python/README.md', '# parcha-agentrun\n');
  await write('python/pyproject.toml', pyproject(options));
  await write('python/agentrun/__init__.py', 'from ._client import AgentRun\n');
  await write('python/agentrun/_client.py', 'class AgentRun: ...\n');
  await write('python/agentrun/py.typed', '');
  await write('python/tests/test_rules.py', 'import unittest\n');
  return { root, write };
}

/** An sdist and a wheel of `root`'s python/ as setuptools lays them out, written with python3's own tarfile and zipfile;
 *  `edit` changes a member's text on its way into both. */
function distOf(root, version, dist, edit = {}) {
  const script = `
import io, json, os, sys, tarfile, zipfile
root, version, dist, edit = sys.argv[1], sys.argv[2], sys.argv[3], json.loads(sys.argv[4])
src = os.path.join(root, "python")
files = ["pyproject.toml", "README.md", "LICENSE", "NOTICE"] + ["agentrun/" + name for name in sorted(os.listdir(os.path.join(src, "agentrun")))]
def data(name):
    if name in edit: return edit[name].encode()
    with open(os.path.join(src, name), "rb") as handle: return handle.read()
os.makedirs(dist, exist_ok=True)
base = f"parcha_agentrun-{version}"
with tarfile.open(os.path.join(dist, base + ".tar.gz"), "w:gz") as tar:
    for name in files + ["PKG-INFO"]:
        body = b"Metadata-Version: 2.4\\n" if name == "PKG-INFO" else data(name)
        info = tarfile.TarInfo(f"{base}/{name}"); info.size = len(body); tar.addfile(info, io.BytesIO(body))
with zipfile.ZipFile(os.path.join(dist, base + "-py3-none-any.whl"), "w") as wheel:
    for name in files:
        if name.startswith("agentrun/"): wheel.writestr(name, data(name))
    wheel.writestr(f"{base}.dist-info/METADATA", "Metadata-Version: 2.4\\n")
    for name in ("LICENSE", "NOTICE"):
        key = "licenses/" + name
        if key in edit and edit[key] is None: continue
        wheel.writestr(f"{base}.dist-info/licenses/{name}", edit[key].encode() if key in edit else data(name))
`;
  const made = spawnSync('python3', ['-I', '-c', script, root, version, dist, JSON.stringify(edit)], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
}

test(`the version is parcha-agentrun's own line: a canonical PEP 440 x.y.z above ${PYPI_FLOOR}, never a pre-release pip would pass over`, () => {
  for (const version of ['0.3.0', '0.2.2', '1.0.0', '0.10.0']) assert.doesNotThrow(() => checkPythonVersion(version), version);
  for (const version of ['0.3', 'v0.3.0', '0.3.0-beta.1', '0.3.00', 'banana', '']) assert.throws(() => checkPythonVersion(version), /not a PEP 440 x\.y\.z/, version);
  // pip installs the highest final release unless asked for --pre: a pre-release would leave `pip install parcha-agentrun` on 0.2.1.
  for (const version of ['0.3.0b1', '0.3.0rc1', '0.3.0.dev1', '0.3.0a0']) assert.throws(() => checkPythonVersion(version), /not a PEP 440 x\.y\.z/, version);
  for (const version of ['0.2.1', '0.2.0', '0.1.9', '0.0.1']) assert.throws(() => checkPythonVersion(version), /must be above 0\.2\.1/, version);
});

test('the project is the one to publish: its name, its own version line, no Do-Not-Upload classifier, and the root LICENSE and NOTICE', async (t) => {
  const ok = await tree(t);
  assert.deepEqual(await checkPythonProject(ok.root), { name: 'parcha-agentrun', version: '0.3.0', released: true });
  const held = await tree(t, { classifiers: ['Typing :: Typed', 'Private :: Do Not Upload'] });
  await assert.rejects(checkPythonProject(held.root), /Private :: Do Not Upload/);
  const old = await tree(t, { version: '0.2.1' });
  await assert.rejects(checkPythonProject(old.root), /must be above 0\.2\.1/);
  const beta = await tree(t, { version: '0.3.0b1' });
  await assert.rejects(checkPythonProject(beta.root), /not a PEP 440 x\.y\.z/);
  await ok.write('python/agentrun/__init__.py', '__version__ = "0.2.9"\n');
  await assert.rejects(checkPythonProject(ok.root), /__init__\.py says __version__ 0\.2\.9; python\/pyproject\.toml says 0\.3\.0/);
  await ok.write('python/agentrun/__init__.py', '__version__ = "0.3.0"\n');
  assert.deepEqual(await checkPythonProject(ok.root), { name: 'parcha-agentrun', version: '0.3.0', released: true });
  await ok.write('python/LICENSE', 'MIT\n');
  await assert.rejects(checkPythonProject(ok.root), /python\/LICENSE is not the root LICENSE/);
});

test('the sdist and wheel are this tree\'s python/, file for file and by their version; their hashes are the plan', { skip: !python && 'no python3 to write the archives with' }, async (t) => {
  const { root } = await tree(t);
  const dist = join(root, 'dist');
  distOf(root, '0.3.0', dist);
  const plan = await checkPythonDist(root, dist);
  assert.deepEqual(plan.files.map((file) => file.filename), ['parcha_agentrun-0.3.0-py3-none-any.whl', 'parcha_agentrun-0.3.0.tar.gz']);
  assert.ok(plan.files.every((file) => /^[0-9a-f]{64}$/.test(file.sha256)));
  assert.equal(plan.version, '0.3.0');

  const edited = join(root, 'edited');
  distOf(root, '0.3.0', edited, { 'agentrun/_client.py': 'class AgentRun: pass  # edited\n' });
  await assert.rejects(checkPythonDist(root, edited), /parcha_agentrun-0\.3\.0-py3-none-any\.whl: agentrun\/_client\.py is not this tree's python\/agentrun\/_client\.py/);

  const stale = join(root, 'stale');
  distOf(root, '0.2.9', stale);
  await assert.rejects(checkPythonDist(root, stale), /expected exactly parcha_agentrun-0\.3\.0\.tar\.gz and parcha_agentrun-0\.3\.0-py3-none-any\.whl/);

  const extra = join(root, 'extra');
  distOf(root, '0.3.0', extra);
  await writeFile(join(extra, 'parcha_agentrun-0.2.9.tar.gz'), 'old');
  await assert.rejects(checkPythonDist(root, extra), /expected exactly/);

  // A file the tree's package has that the wheel lost is a mismatch too.
  await writeFile(join(root, 'python/agentrun/_live.py'), 'LIVE = 1\n');
  await assert.rejects(checkPythonDist(root, dist), /is missing agentrun\/_live\.py/);
  assert.equal(await readFile(join(root, 'python/agentrun/_live.py'), 'utf8'), 'LIVE = 1\n');
});

test('release.yml builds and checks the Python archives with hash-pinned tools and no token, smokes them with no permission, and uploads them by trusted publishing, never twice', async () => {
  const { parse } = await import('yaml');
  const workflow = parse(await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'));
  const { 'pypi-build': build, 'pypi-smoke': smoke, pypi: job } = workflow.jobs;
  assert.deepEqual([build.needs].flat().sort(), ['gate', 'verify'], 'after the verify job, whose last step waits until every older release has finished pypi: the probes ask PyPI after any older upload');
  assert.deepEqual([job.needs].flat().sort(), ['pypi-build', 'pypi-smoke'], 'the approval is asked for only once the build and the smoke have passed');
  assert.equal(job.concurrency?.group, 'pypi-beta-release', 'one run uploads to PyPI at a time');
  assert.equal(job.concurrency?.queue, 'max', 'every pending upload waits its turn');
  assert.equal(build.concurrency, undefined, 'the group holds the upload alone');
  for (const each of [build, smoke, job]) {
    assert.equal(each.if, workflow.jobs.publish.if, 'where npm publishing runs, and nowhere else');
    for (const step of each.steps.filter((step) => step.uses)) assert.match(step.uses, /@[0-9a-f]{40}$/, `${step.uses} is pinned by commit`);
  }
  // pypi-build: the hash-pinned tools, the builds with no isolation, the manifest kept before anything reads the archives,
  // then the checks and the probes.
  const at = (steps, pattern) => steps.findIndex((step) => pattern.test(step.run ?? step.uses ?? ''));
  const tools = at(build.steps, /pip install/);
  assert.equal(build.steps[tools].run, 'python -m pip install --disable-pip-version-check --require-hashes -r scripts/python-release/build-requirements.txt');
  const made = build.steps[at(build.steps, /python -m build /)].run;
  assert.match(made, /^python -m build --no-isolation --sdist --wheel --outdir "\$RUNNER_TEMP\/pypi-dist\/python-dist" python$/m, 'the client, with setuptools from the pinned set');
  assert.match(made, /^python -m build --no-isolation --sdist --wheel --outdir "\$RUNNER_TEMP\/pypi-dist\/connector-dist" connector$/m);
  const sums = at(build.steps, /sha256sum -- python-dist\/\* connector-dist\/\* > SHA256SUMS/);
  const kept = build.steps.findIndex((step) => /^actions\/upload-artifact@/.test(step.uses ?? '') && step.with.name === 'pypi-dist-${{ github.run_id }}-${{ github.run_attempt }}');
  assert.equal(build.outputs.dist, build.steps[kept]?.with.name, 'the jobs after it are told the name of this attempt\'s artifact, so a re-run of this job never uploads over the first\'s');
  assert.equal(build.steps[kept].with.path, '${{ runner.temp }}/pypi-dist');
  assert.match(build.steps[sums].run, /cp -- "\$GITHUB_WORKSPACE\/scripts\/python-release-smoke\.mjs" "\$GITHUB_WORKSPACE\/scripts\/is-main\.mjs" "\$GITHUB_WORKSPACE\/scripts\/python-release\/connector-smoke-requirements\.txt" smoke\//, 'the smoke\'s script and dependency set travel with the archives');
  const [check, checkConnector] = [at(build.steps, /python-release\.mjs --check "\$RUNNER_TEMP\/pypi-dist\/python-dist" --python python/), at(build.steps, /python-release\.mjs --project connector --check "\$RUNNER_TEMP\/pypi-dist\/connector-dist" --python python/)];
  const [probe, probeConnector] = [at(build.steps, /python-release\.mjs --on-pypi "\$RUNNER_TEMP\/pypi-dist\/python-dist" --python python/), at(build.steps, /python-release\.mjs --project connector --on-pypi "\$RUNNER_TEMP\/pypi-dist\/connector-dist" --python python/)];
  assert.ok(tools < at(build.steps, /python -m build /) && at(build.steps, /python -m build /) < sums && sums < kept && kept < check && kept < checkConnector && check < probe && checkConnector < probeConnector, 'tools, builds, manifest, kept, then twine and the checks, then the probes');
  assert.deepEqual(build.outputs, { client: '${{ steps.pypi.outputs.publish }}', connector: '${{ steps.connector.outputs.publish }}', 'connector-released': "${{ steps.connector-check.outputs.publish != 'false' }}", dist: build.steps[kept].with.name }, 'each probe decides for its own project');
  assert.equal(build.steps[checkConnector].id, 'connector-check', 'the connector\'s check says when it is not released this run (publish=false)');
  assert.equal(build.steps[probe].id, 'pypi');
  assert.equal(build.steps[probeConnector].id, 'connector');
  const plans = build.steps.find((step) => /^actions\/upload-artifact@/.test(step.uses ?? '') && /plan/.test(step.with.name));
  assert.equal(plans.if, 'always()', 'the plans are kept whether the job passed or not');
  assert.equal(plans.with.name, 'pypi-plan-${{ github.run_id }}-${{ github.run_attempt }}', 'each attempt\'s own');
  assert.match(plans.with.path, /\.release\/python-plan\.json/);
  assert.match(plans.with.path, /\.release\/connector-plan\.json/);
  assert.equal(plans.with['include-hidden-files'], true, 'the plans sit under the hidden .release/, which upload-artifact leaves out unless told');
  // pypi-smoke: the kept artifact, and the kept script, with no checkout.
  assert.deepEqual(smoke.needs, 'pypi-build');
  assert.equal(smoke.steps[0].with.name, '${{ needs.pypi-build.outputs.dist }}');
  assert.equal(job.steps.find((step) => /^actions\/download-artifact@/.test(step.uses ?? '')).with.name, '${{ needs.pypi-build.outputs.dist }}', 'pypi checks and uploads the archives pypi-build kept and smoked');
  const runs = smoke.steps.filter((step) => step.run).map((step) => [step.run, step.if]);
  assert.deepEqual(runs, [
    ['node smoke/python-release-smoke.mjs --dist python-dist --sums SHA256SUMS --python python', undefined],
    ['node smoke/python-release-smoke.mjs --project connector --dist connector-dist --sums SHA256SUMS --requirements smoke/connector-smoke-requirements.txt --python python', "needs.pypi-build.outputs.connector-released == 'true'"],
  ], 'the client always; the connector unless it sits at a development or pre-release version');
  // pypi: the approval, the token, the manifest checked, then the upload of what the probes found absent.
  assert.equal(job.environment, 'npm-release', 'the approved release environment, the one the PyPI trusted publisher names');
  const text = JSON.stringify(job);
  assert.ok(!/secrets\.|password|token:/i.test(text.replace(/"id-token":"write"/, '')), 'no token or secret: trusted publishing only');
  const stage = job.steps.findIndex((step) => step.id === 'stage');
  const upload = at(job.steps, /^pypa\/gh-action-pypi-publish@/);
  assert.ok(at(job.steps, /^actions\/download-artifact@/) < stage && stage < upload, 'the archives, checked against the manifest, then uploaded');
  assert.match(job.steps[stage].run, /sha256sum --check --strict SHA256SUMS/);
  assert.deepEqual(job.steps[stage].env, { CLIENT: '${{ needs.pypi-build.outputs.client }}', CONNECTOR: '${{ needs.pypi-build.outputs.connector }}' });
  assert.equal(job.steps[upload].if, "steps.stage.outputs.publish == 'true'", 'a version on PyPI already is not published again');
  assert.equal(job.steps[upload].with['packages-dir'], '${{ runner.temp }}/pypi-upload', 'only what the probes found absent is uploaded');
});

test('the wheel carries the root LICENSE and NOTICE as its packaged licence files, byte for byte', { skip: !python && 'no python3 to write the archives with' }, async (t) => {
  const { root } = await tree(t);
  for (const [name, edit, pattern] of [
    ['no LICENSE', { 'licenses/LICENSE': null }, /parcha_agentrun-0\.3\.0-py3-none-any\.whl is missing parcha_agentrun-0\.3\.0\.dist-info\/licenses\/LICENSE/],
    ['no NOTICE', { 'licenses/NOTICE': null }, /is missing parcha_agentrun-0\.3\.0\.dist-info\/licenses\/NOTICE/],
    ['another LICENSE', { 'licenses/LICENSE': 'MIT\n' }, /dist-info\/licenses\/LICENSE is not the root LICENSE/],
    ['another NOTICE', { 'licenses/NOTICE': 'Someone else\n' }, /dist-info\/licenses\/NOTICE is not the root NOTICE/],
  ]) {
    const dist = join(root, name.replace(/ /g, '-'));
    distOf(root, '0.3.0', dist, edit);
    await assert.rejects(checkPythonDist(root, dist), pattern, name);
  }
});

test('a version on PyPI already is skipped only when its wheel is this build\'s agentrun/, fetched over https and checked by its digest; anything else stops the release', { skip: !python && 'no python3 to write the archives with' }, async (t) => {
  const { root } = await tree(t);
  const built = join(root, 'built');
  const other = join(root, 'other');
  distOf(root, '0.3.0', built);
  distOf(root, '0.3.0', other, { 'agentrun/_client.py': 'class AgentRun: pass  # changed\n' });
  const wheel = 'parcha_agentrun-0.3.0-py3-none-any.whl';
  const builtWheel = join(built, wheel);
  const bytesOf = (dist) => readFile(join(dist, wheel));
  const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const pypi = ({ status = 200, published, url = `https://files.pythonhosted.org/packages/x/${wheel}`, sha = published && digest(published), files } = {}) => async (address) => {
    if (address.startsWith('https://pypi.org/pypi/parcha-agentrun/0.3.0/json')) {
      return new Response(JSON.stringify({ urls: files ?? [{ packagetype: 'sdist', filename: 'parcha_agentrun-0.3.0.tar.gz', url: 'https://x/sdist', digests: { sha256: 'a'.repeat(64) } }, { packagetype: 'bdist_wheel', filename: wheel, url, digests: { sha256: sha } }] }), { status });
    }
    assert.equal(address, url, 'only the wheel PyPI names is fetched');
    return new Response(published, { status: 200 });
  };
  assert.equal(await publishedState('0.3.0', builtWheel, 'python3', pypi({ status: 404 })), 'absent', 'not there: published');
  assert.equal(await publishedState('0.3.0', builtWheel, 'python3', pypi({ published: await bytesOf(built) })), 'same', 'there with this build: skipped');
  // A wheel built again has other bytes but the same agentrun/: still the same.
  const again = join(root, 'again');
  distOf(root, '0.3.0', again);
  assert.equal(await publishedState('0.3.0', join(again, wheel), 'python3', pypi({ published: await bytesOf(built) })), 'same');
  await assert.rejects(publishedState('0.3.0', builtWheel, 'python3', pypi({ published: await bytesOf(other) })), /parcha-agentrun 0\.3\.0 is on PyPI with different contents: bump python\/pyproject\.toml's version/);
  await assert.rejects(publishedState('0.3.0', builtWheel, 'python3', pypi({ published: await bytesOf(built), sha: 'b'.repeat(64) })), /is not the file its digest names: not compared, not skipped/);
  await assert.rejects(publishedState('0.3.0', builtWheel, 'python3', pypi({ published: await bytesOf(built), url: `http://files.pythonhosted.org/${wheel}` })), /a URL that is not https/);
  await assert.rejects(publishedState('0.3.0', builtWheel, 'python3', pypi({ files: [] })), /on PyPI with no parcha_agentrun-0\.3\.0-py3-none-any\.whl to compare/);
  await assert.rejects(publishedState('0.3.0', builtWheel, 'python3', pypi({ status: 503 })), /PyPI answered 503 for parcha-agentrun 0\.3\.0: not published, not skipped/);
  await assert.rejects(publishedState('0.3.0', builtWheel, 'python3', async () => { throw new TypeError('fetch failed'); }), /fetch failed/, 'a network failure is never read as a skip');
});

test('pypi uploads each project whose version PyPI does not hold, every archive at the SHA-256 the build kept, and nothing when PyPI holds both', async (t) => {
  const { parse } = await import('yaml');
  const workflow = parse(await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'));
  const step = workflow.jobs.pypi.steps.find((candidate) => candidate.id === 'stage');
  const client = ['parcha_agentrun-0.4.0-py3-none-any.whl', 'parcha_agentrun-0.4.0.tar.gz'];
  const connector = ['parcha_agentrun_connector-0.1.11-py3-none-any.whl', 'parcha_agentrun_connector-0.1.11.tar.gz'];
  /** A downloaded pypi-dist as pypi-build kept it, `edit` changing it after its manifest was written. */
  const downloaded = async (edit = async () => {}) => {
    const temp = await mkdtemp(join(tmpdir(), 'pypi-stage-'));
    t.after(() => rm(temp, { recursive: true, force: true }));
    const dist = join(temp, 'pypi-dist');
    const lines = [];
    for (const [dir, names] of [['python-dist', client], ['connector-dist', connector]]) {
      await mkdir(join(dist, dir), { recursive: true });
      for (const name of names) {
        await writeFile(join(dist, dir, name), name);
        lines.push(`${createHash('sha256').update(name).digest('hex')}  ${dir}/${name}`);
      }
    }
    await writeFile(join(dist, 'SHA256SUMS'), `${lines.join('\n')}\n`);
    await mkdir(join(dist, 'smoke'));
    await writeFile(join(dist, 'smoke', 'python-release-smoke.mjs'), '');
    await edit(dist);
    return temp;
  };
  const stage = (temp, CLIENT, CONNECTOR) => spawnSync('bash', ['-e', '-c', step.run], { env: { PATH: process.env.PATH, RUNNER_TEMP: temp, GITHUB_OUTPUT: join(temp, 'output'), CLIENT, CONNECTOR }, encoding: 'utf8' });
  for (const [CLIENT, CONNECTOR, expected, publish] of [
    ['true', 'true', [...client, ...connector], 'true'],
    ['true', 'false', client, 'true'],
    ['false', 'true', connector, 'true'],
    ['false', 'false', [], 'false'],
  ]) {
    const temp = await downloaded();
    const run = stage(temp, CLIENT, CONNECTOR);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual((await readdir(join(temp, 'pypi-upload'))).sort(), expected.sort(), `client ${CLIENT}, connector ${CONNECTOR}`);
    assert.equal(await readFile(join(temp, 'output'), 'utf8'), `publish=${publish}\n`);
  }
  for (const [name, edit] of [
    ['an archive changed after its manifest', (dist) => writeFile(join(dist, 'python-dist', client[0]), 'other bytes')],
    ['an archive the manifest does not name', (dist) => writeFile(join(dist, 'connector-dist', 'parcha_agentrun_connector-0.1.12.tar.gz'), 'x')],
    ['an archive the manifest names gone', (dist) => rm(join(dist, 'python-dist', client[1]))],
  ]) {
    const temp = await downloaded(edit);
    const run = stage(temp, 'true', 'true');
    assert.notEqual(run.status, 0, `${name}: nothing is gathered`);
    await assert.rejects(readdir(join(temp, 'pypi-upload')), { code: 'ENOENT' }, `${name}: stopped before the upload directory`);
  }
});

test('the release\'s Python requirements are this tree\'s: resolved from its inputs, every package pinned with == and a hash', async () => {
  const { lockInputs, lockProblems, satisfies, tomlStrings } = await import('./python-release-lock.mjs');
  const files = await lockInputs();
  assert.deepEqual(Object.keys(files), ['build-requirements.txt', 'connector-smoke-requirements.txt']);
  assert.ok(files['build-requirements.txt'].inputs.includes('setuptools>=77'), 'the client\'s build backend, as python/pyproject.toml asks for it');
  for (const [name, { inputs }] of Object.entries(files)) {
    assert.deepEqual(lockProblems(name, await readFile(new URL(`./python-release/${name}`, import.meta.url), 'utf8'), inputs), [], name);
  }
  const good = '# input: pydantic>=2.12,<3\n# exclude-newer: 2026-12-01T00:00:00Z\npydantic==2.14.4 \\\n    --hash=sha256:' + 'a'.repeat(64) + '\n';
  assert.deepEqual(lockProblems('x', good, ['pydantic>=2.12,<3']), []);
  assert.match(lockProblems('x', good, ['pydantic>=2.12,<3', 'websockets>=15'])[0], /was resolved from .* this tree asks for/, 'a new input is a new resolution');
  assert.match(lockProblems('x', good.replace(/ \\\n.*\n/, '\n'), ['pydantic>=2.12,<3']).join(), /pydantic has no sha256 hash/);
  assert.match(lockProblems('x', good.replace('pydantic==2.14.4', 'pydantic>=2.14'), ['pydantic>=2.12,<3']).join(), /is not pinned with ==/);
  assert.match(lockProblems('x', good.replace('2.14.4', '3.0.0'), ['pydantic>=2.12,<3']).join(), /pins pydantic==3\.0\.0, which pydantic>=2\.12,<3 does not allow/);
  assert.ok(satisfies('3.0.53', '>=3.0.52,<4') && !satisfies('3.0.51', '>=3.0.52,<4') && satisfies('1.6.1', '==1.6.1') && !satisfies('1.6.10', '==1.6.1'));
  assert.deepEqual(tomlStrings('[project]\nname = "x"\ndependencies = [\n  "a>=1",\n  "b<2",\n]\n[build-system]\nrequires = []\n', 'project', 'dependencies'), ['a>=1', 'b<2']);
  assert.deepEqual(tomlStrings('[project]\ndependencies = ["a"]\n[build-system]\nrequires = []\n', 'build-system', 'requires'), []);
});

test('the smoke installs every file by its hash, and finds the one wheel the manifest names', async (t) => {
  const { installArgs, SMOKES, wheelOf } = await import('./python-release-smoke.mjs');
  assert.deepEqual(installArgs('r.txt', SMOKES.python), ['-m', 'pip', 'install', '--require-hashes', '--no-index', '--disable-pip-version-check', '--quiet', '-r', 'r.txt'], 'the client: its wheel alone, no index');
  assert.deepEqual(installArgs('r.txt', SMOKES.connector), ['-m', 'pip', 'install', '--require-hashes', '--only-binary', ':all:', '--disable-pip-version-check', '--quiet', '-r', 'r.txt'], 'the connector: its dependencies as wheels, each by its hash');
  const dist = await mkdtemp(join(tmpdir(), 'pypi-smoke-'));
  t.after(() => rm(dist, { recursive: true, force: true }));
  const wheel = 'parcha_agentrun_connector-0.1.11-py3-none-any.whl';
  await writeFile(join(dist, wheel), 'w');
  await writeFile(join(dist, 'parcha_agentrun_connector-0.1.11.tar.gz'), 's');
  const sums = join(dist, 'SHA256SUMS');
  await writeFile(sums, `${'a'.repeat(64)}  python-dist/parcha_agentrun-0.4.0-py3-none-any.whl\n${'b'.repeat(64)}  connector-dist/${wheel}\n`);
  assert.deepEqual(await wheelOf('connector', dist, sums), { wheel: join(dist, wheel), version: '0.1.11', sha256: 'b'.repeat(64) });
  await assert.rejects(wheelOf('python', dist, sums), /is not a parcha-agentrun wheel/);
  await writeFile(sums, `${'a'.repeat(64)}  other.whl\n`);
  await assert.rejects(wheelOf('connector', dist, sums), /names parcha_agentrun_connector-0\.1\.11-py3-none-any\.whl once, not 0 times/);
});

// The connector: its package under src/, the root's LICENSE and a NOTICE of its own, its PROVENANCE.md in the sdist.
const CONNECTOR_NOTICE = 'AgentRun source connector\nCopyright Parcha Labs, Inc.\n';
const connectorProject = ({ name = 'parcha-agentrun-connector', version = '0.1.11' } = {}) => `[project]\nname = "${name}"\nversion = "${version}"\n`;

async function connectorTree(t, options) {
  const root = await mkdtemp(join(tmpdir(), 'connector-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = async (path, text) => {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  };
  await write('LICENSE', LICENSE);
  await write('NOTICE', NOTICE);
  await write('connector/LICENSE', LICENSE);
  await write('connector/NOTICE', CONNECTOR_NOTICE);
  await write('connector/README.md', '# AgentRun source connector\n');
  await write('connector/PROVENANCE.md', '# Provenance\n');
  await write('connector/pyproject.toml', connectorProject(options));
  await write('connector/src/agentrun_connector/__init__.py', `__version__ = "${options?.version ?? '0.1.11'}"\n`);
  await write('connector/src/agentrun_connector/cli.py', 'def main(argv=None): return 0\n');
  await write('connector/build_support/backend.py', 'def build_wheel(*args): return ""\n');
  await write('connector/tests/test_cli.py', 'import unittest\n');
  return { root, write };
}

/** An sdist and a wheel of `root`'s connector/ as its in-tree backend lays them out; `edit` changes a member on its way in. */
function connectorDistOf(root, version, dist, edit = {}) {
  const script = `
import io, json, os, sys, tarfile, zipfile
root, version, dist, edit = sys.argv[1], sys.argv[2], sys.argv[3], json.loads(sys.argv[4])
src = os.path.join(root, "connector")
package = ["src/agentrun_connector/" + name for name in sorted(os.listdir(os.path.join(src, "src/agentrun_connector")))]
carried = [tree + "/" + name for tree in ("build_support", "tests") for name in sorted(os.listdir(os.path.join(src, tree))) if name.endswith(".py")]
def data(name):
    if name in edit: return edit[name].encode()
    with open(os.path.join(src, name), "rb") as handle: return handle.read()
os.makedirs(dist, exist_ok=True)
base = f"parcha_agentrun_connector-{version}"
with tarfile.open(os.path.join(dist, base + ".tar.gz"), "w:gz") as tar:
    for name in ["pyproject.toml", "README.md", "LICENSE", "NOTICE", "PROVENANCE.md"] + package + carried + ["PKG-INFO"] + list(edit.get("extra", {})):
        if name in edit and edit[name] is None: continue
        body = b"Metadata-Version: 2.4\\n" if name == "PKG-INFO" else edit["extra"][name].encode() if name in edit.get("extra", {}) else data(name)
        info = tarfile.TarInfo(f"{base}/{name}"); info.size = len(body); tar.addfile(info, io.BytesIO(body))
with zipfile.ZipFile(os.path.join(dist, base + "-py3-none-any.whl"), "w") as wheel:
    for name in package: wheel.writestr(name[len("src/"):], data(name))
    wheel.writestr(f"{base}.dist-info/METADATA", "Metadata-Version: 2.4\\n")
    for name in ("LICENSE", "NOTICE"):
        key = "licenses/" + name
        if key in edit and edit[key] is None: continue
        wheel.writestr(f"{base}.dist-info/licenses/{name}", edit[key].encode() if key in edit else data(name))
`;
  const made = spawnSync('python3', ['-I', '-c', script, root, version, dist, JSON.stringify(edit)], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
}

test('the connector is on its own plain line, with no floor: a canonical x.y.z, never its .dev development version', () => {
  const { connector } = PROJECTS;
  for (const version of ['0.1.11', '0.0.1', '1.0.0']) assert.doesNotThrow(() => checkPythonVersion(version, connector), version);
  for (const version of ['0.1.11.dev0', '0.1.11rc1', '0.1', 'v0.1.11']) assert.throws(() => checkPythonVersion(version, connector), /parcha-agentrun-connector's version .* is not a PEP 440 x\.y\.z/, version);
});

test('the connector project is the one to publish: its name, its line, its package\'s __version__, the root LICENSE and its own NOTICE', async (t) => {
  const { connector } = PROJECTS;
  const ok = await connectorTree(t);
  assert.deepEqual(await checkPythonProject(ok.root, connector), { name: 'parcha-agentrun-connector', version: '0.1.11', released: true });
  const dev = await connectorTree(t, { version: '0.1.11.dev0' });
  assert.deepEqual(await checkPythonProject(dev.root, connector), { name: 'parcha-agentrun-connector', version: '0.1.11.dev0', released: false }, 'a development version is not released');
  await assert.rejects(checkPythonDist(dev.root, join(dev.root, 'dist'), 'python3', connector), /parcha-agentrun-connector 0\.1\.11\.dev0 is not released this run/);
  const garbage = await connectorTree(t, { version: '0.1.11-dev0' });
  await assert.rejects(checkPythonProject(garbage.root, connector), /not a PEP 440 x\.y\.z/, 'a malformed version still fails');
  const renamed = await connectorTree(t, { name: 'agentrun-cli' });
  await assert.rejects(checkPythonProject(renamed.root, connector), /connector\/pyproject\.toml names agentrun-cli, not parcha-agentrun-connector/);
  await ok.write('connector/src/agentrun_connector/__init__.py', '__version__ = "0.1.10"\n');
  await assert.rejects(checkPythonProject(ok.root, connector), /connector\/src\/agentrun_connector\/__init__\.py says __version__ 0\.1\.10; connector\/pyproject\.toml says 0\.1\.11/);
  await ok.write('connector/src/agentrun_connector/__init__.py', '__version__ = "0.1.11"\n');
  await ok.write('connector/LICENSE', 'MIT\n');
  await assert.rejects(checkPythonProject(ok.root, connector), /connector\/LICENSE is not the root LICENSE/);
  await ok.write('connector/LICENSE', LICENSE);
  await rm(join(ok.root, 'connector/NOTICE'));
  await assert.rejects(checkPythonProject(ok.root, connector), /connector\/NOTICE is missing/);
});

test('the connector\'s sdist and wheel are this tree\'s connector/, its package from src/, its build backend and tests in the sdist, its NOTICE its own', { skip: !python && 'no python3 to write the archives with' }, async (t) => {
  const { connector } = PROJECTS;
  const { root } = await connectorTree(t);
  const dist = join(root, 'dist');
  connectorDistOf(root, '0.1.11', dist);
  const plan = await checkPythonDist(root, dist, 'python3', connector);
  assert.deepEqual(plan.files.map((file) => file.filename), ['parcha_agentrun_connector-0.1.11-py3-none-any.whl', 'parcha_agentrun_connector-0.1.11.tar.gz']);
  for (const [name, edit, pattern] of [
    ['an edited module', { 'src/agentrun_connector/cli.py': 'def main(argv=None): return 1\n' }, /parcha_agentrun_connector-0\.1\.11-py3-none-any\.whl: agentrun_connector\/cli\.py is not this tree's connector\/agentrun_connector\/cli\.py/],
    ['the root NOTICE', { 'licenses/NOTICE': NOTICE }, /dist-info\/licenses\/NOTICE is not connector\/NOTICE/],
    ['another LICENSE', { 'licenses/LICENSE': 'MIT\n' }, /dist-info\/licenses\/LICENSE is not the root LICENSE/],
    ['no PROVENANCE', { 'PROVENANCE.md': 'elsewhere\n' }, /parcha_agentrun_connector-0\.1\.11\.tar\.gz: PROVENANCE\.md is not this tree's connector\/PROVENANCE\.md/],
    ['an edited build backend', { 'build_support/backend.py': 'def build_wheel(*args): return "other"\n' }, /tar\.gz: build_support\/backend\.py is not this tree's connector\/build_support\/backend\.py/],
    ['no build backend', { 'build_support/backend.py': null }, /tar\.gz is missing build_support\/backend\.py/],
    ['an edited test', { 'tests/test_cli.py': 'import sys\n' }, /tar\.gz: tests\/test_cli\.py is not this tree's connector\/tests\/test_cli\.py/],
    ['a test the tree does not have', { extra: { 'tests/test_gone.py': 'import os\n' } }, /tar\.gz holds tests\/test_gone\.py, which this tree's connector\/tests does not/],
  ]) {
    const edited = join(root, name.replace(/ /g, '-'));
    connectorDistOf(root, '0.1.11', edited, edit);
    await assert.rejects(checkPythonDist(root, edited, 'python3', connector), pattern, name);
  }
  await writeFile(join(root, 'connector/src/agentrun_connector/live.py'), 'LIVE = 1\n');
  await assert.rejects(checkPythonDist(root, dist, 'python3', connector), /is missing agentrun_connector\/live\.py/);
});

test('the connector\'s version on PyPI is read from its own project and compared by its own package', { skip: !python && 'no python3 to write the archives with' }, async (t) => {
  const { connector } = PROJECTS;
  const { root } = await connectorTree(t);
  const [built, other] = [join(root, 'built'), join(root, 'other')];
  connectorDistOf(root, '0.1.11', built);
  connectorDistOf(root, '0.1.11', other, { 'src/agentrun_connector/cli.py': 'def main(argv=None): return 2\n' });
  const wheel = 'parcha_agentrun_connector-0.1.11-py3-none-any.whl';
  const pypi = ({ status = 200, published } = {}) => async (address) => {
    if (address.startsWith('https://pypi.org/pypi/')) {
      assert.equal(address, 'https://pypi.org/pypi/parcha-agentrun-connector/0.1.11/json', 'the connector\'s own project');
      if (status === 404) return new Response('{}', { status });
      return new Response(JSON.stringify({ urls: [{ packagetype: 'bdist_wheel', filename: wheel, url: `https://files.pythonhosted.org/${wheel}`, digests: { sha256: createHash('sha256').update(published).digest('hex') } }] }), { status });
    }
    return new Response(published, { status: 200 });
  };
  const builtWheel = join(built, wheel);
  assert.equal(await publishedState('0.1.11', builtWheel, 'python3', pypi({ status: 404 }), connector), 'absent');
  assert.equal(await publishedState('0.1.11', builtWheel, 'python3', pypi({ published: await readFile(builtWheel) }), connector), 'same');
  await assert.rejects(publishedState('0.1.11', builtWheel, 'python3', pypi({ published: await readFile(join(other, wheel)) }), connector), /parcha-agentrun-connector 0\.1\.11 is on PyPI with different contents: bump connector\/pyproject\.toml's version/);
});

test('a connector at a development or pre-release version is not released; a malformed version, or the client at one, still fails', () => {
  const { connector, python: client } = PROJECTS;
  for (const version of ['0.1.11.dev0', '0.1.11.dev3', '0.2.0a0', '0.2.0b1', '0.2.0rc1', '0.2.0rc1.dev0']) assert.equal(unreleased(version, connector), true, version);
  for (const version of ['0.1.11', '0.1.11-dev0', '0.1.11dev0', '0.1.11.dev', '0.1.11.dev00', '0.1.11.post1', '0.1.11.dev0+local', '0.1.11c1', 'banana', '', undefined]) {
    assert.equal(unreleased(version, connector), false, String(version));
  }
  for (const version of ['0.1.11-dev0', '0.1.11.post1', 'banana']) assert.throws(() => checkPythonVersion(version, connector), /not a PEP 440 x\.y\.z/, version);
  assert.equal(unreleased('0.3.0.dev0', client), false, 'the client is always released: its version is checked as before');
});

/** The script run as the release runs it, against `root`: a copy of it and the modules it imports under root/scripts/. */
async function cli(root, args) {
  const here = dirname(fileURLToPath(import.meta.url));
  await mkdir(join(root, 'scripts'), { recursive: true });
  for (const file of ['python-release.mjs', 'python-release-smoke.mjs', 'changes.mjs', 'is-main.mjs']) await copyFile(join(here, file), join(root, 'scripts', file));
  const output = join(root, 'github-output');
  await writeFile(output, '');
  const run = spawnSync(process.execPath, [join(root, 'scripts/python-release.mjs'), ...args], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, GITHUB_ACTIONS: 'true' } });
  return { ...run, output: await readFile(output, 'utf8') };
}

test('--check, --verify and --on-pypi leave a connector at 0.1.11.dev0 out with a notice and publish=false; 0.1.11 is checked; a malformed version and a development client fail', async (t) => {
  const dev = await connectorTree(t, { version: '0.1.11.dev0' });
  for (const step of ['--check', '--verify', '--on-pypi']) {
    const run = await cli(dev.root, ['--project', 'connector', step, join(dev.root, 'no-dist'), '--python', 'python3']);
    assert.equal(run.status, 0, `${step}: ${run.stderr}`);
    assert.match(run.stdout, /^::notice title=parcha-agentrun-connector not released::parcha-agentrun-connector 0\.1\.11\.dev0 is a development or pre-release version: it is not released this run/m, step);
    assert.equal(run.output, 'publish=false\n', `${step} writes publish=false`);
    assert.deepEqual(await readdir(dev.root).then(names => names.filter(name => name === '.release')), [], `${step} writes no plan`);
  }
  // A plain version goes on to its archives: none here, so --verify stops on them, and writes no output.
  const plain = await connectorTree(t);
  const checked = await cli(plain.root, ['--project', 'connector', '--verify', join(plain.root, 'no-dist'), '--python', 'python3']);
  assert.notEqual(checked.status, 0);
  assert.doesNotMatch(checked.stdout, /not released/);
  assert.equal(checked.output, '');
  const garbage = await connectorTree(t, { version: '0.1.11-dev0' });
  const refused = await cli(garbage.root, ['--project', 'connector', '--on-pypi', join(garbage.root, 'no-dist')]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /not a PEP 440 x\.y\.z/);
  assert.equal(refused.output, '');
  const client = await tree(t, { version: '0.3.0.dev0' });
  const held = await cli(client.root, ['--on-pypi', join(client.root, 'no-dist')]);
  assert.notEqual(held.status, 0, 'the client keeps its plain-version check');
  assert.match(held.stderr, /parcha-agentrun's version "0\.3\.0\.dev0" is not a PEP 440 x\.y\.z/);
});
