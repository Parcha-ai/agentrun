// The release workflow's job graph (.github/workflows/release.yml): which job waits for which, which ones the npm-release
// approval holds, and how AgentRun Server's image is built and released. The publish step itself is run in
// release-publish-step.test.mjs; the pypi, box and browser-image jobs' own steps in python-release.test.mjs, box-recipe.test.mjs and listed-browser-image.test.mjs.
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { parse } from 'yaml';
import * as prebuilt from './release-prebuilt.mjs';

const { artifactName, CUTS, JOB, RECEIPT_FILES, receiptName, SIGN_JOB, SMOKE_JOB } = prebuilt;
const exec = promisify(execFile);

const workflow = parse(readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8'));
/** What every artifact of .release/ keeps: all of it but the source export's unpacked copy, which nothing reads after the export. */
const KEPT_RELEASE = '.release\n!.release/agentrun-dsl-source/**\n';
const { jobs } = workflow;
const needs = job => [jobs[job].needs ?? []].flat();
const pinned = steps => {
  for (const step of steps.filter(step => step.uses)) assert.match(step.uses, /@[0-9a-f]{40}$/, `${step.uses} is pinned by commit`);
};

test('a gate job checks the tag and its CI run before anything else starts', () => {
  const { gate, publish } = jobs;
  assert.equal(gate.needs, undefined, 'the first job');
  assert.equal(gate.environment, undefined, 'no approval: it publishes nothing and holds no secret');
  assert.equal(gate.if, publish.if, 'where the release runs, and nowhere else');
  assert.deepEqual(gate.permissions, { contents: 'read', actions: 'read', 'pull-requests': 'read' }, 'reads the CI run and the release pull request, writes nothing');
  pinned(gate.steps);
  const at = pattern => gate.steps.findIndex(step => pattern.test(step.run ?? step.uses ?? ''));
  assert.equal(at(/\[\[ "\$RELEASE_TAG" =~ \^v\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+-beta\\\.\[0-9\]\+\$ \]\]/), 0, 'first, the tag is a beta tag');
  assert.match(gate.steps[0].run, /test "\$GITHUB_REF" = "refs\/tags\/\$RELEASE_TAG"/, 'dispatched at the tag it names');
  const checkout = gate.steps.find(step => /^actions\/checkout@/.test(step.uses ?? ''));
  assert.equal(checkout.with.ref, '${{ inputs.tag }}');
  assert.ok(at(/^test "\$\(git rev-parse HEAD\)" = "\$GITHUB_SHA"$/) > at(/^actions\/checkout@/), 'the checkout is the provenance commit');
  const ci = gate.steps[at(/^node scripts\/release-ci-gate\.mjs$/)];
  assert.ok(ci, 'the tagged commit passed CI on main');
  assert.equal(ci.env.GH_TOKEN, '${{ github.token }}');
  const version = gate.steps[at(/^node scripts\/release-version\.mjs --tag "\$RELEASE_TAG"$/)];
  assert.ok(version, 'the tag is newer than what is out, and is the version its manifests say');
  assert.equal(version.env.GH_TOKEN, '${{ github.token }}', 'it reads the repository\'s releases');
  assert.ok(at(/^actions\/setup-node@/) < at(/^node scripts\/release-version\.mjs/), 'with the pinned Node');
  const gated = gate.steps[at(/^node scripts\/release-gated-cut\.mjs --tag "\$RELEASE_TAG"$/)];
  assert.ok(gated, 'the tag is the tree the release gate ran on');
  assert.equal(gated.env.GH_TOKEN, '${{ github.token }}', 'it reads the release pull request\'s "Gated cut:" line');
  assert.equal(checkout.with['fetch-depth'], 0, 'with the history under the tag, to name the commits the gate never saw');
  assert.equal(checkout.with['persist-credentials'], false);
});

// Git waits for a silent server without end. The two settings are git's own, and reach every git in every job of both workflows.
test('a fetch that brings nothing ends by itself, in the release and in the cut before it', async () => {
  const cut = parse(readFileSync(new URL('../.github/workflows/release-cut.yml', import.meta.url), 'utf8'));
  for (const [name, { env }] of Object.entries({ release: workflow, 'release-cut': cut })) {
    assert.deepEqual(env, { GIT_HTTP_LOW_SPEED_LIMIT: '1000', GIT_HTTP_LOW_SPEED_TIME: '60' }, name);
  }
  // Answers the request, promises a body and never sends it.
  const server = createServer((request, response) => { response.writeHead(200, { 'content-length': '5000' }); response.flushHeaders(); });
  await new Promise(listening => server.listen(0, 'localhost', listening));
  const directory = await mkdtemp(join(tmpdir(), 'stalled-fetch-'));
  try {
    await exec('git', ['init', '-q', directory]);
    await assert.rejects(
      exec('git', ['-C', directory, 'fetch', `http://localhost:${server.address().port}/repository`], {
        env: { ...process.env, ...workflow.env, GIT_HTTP_LOW_SPEED_TIME: '1', GIT_TERMINAL_PROMPT: '0' }, timeout: 30_000,
      }),
      /Operation too slow/,
    );
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

// Every job a job waits for, and every job those wait for.
const upstream = (name, seen = new Set()) => { for (const dep of needs(name)) if (!seen.has(dep)) { seen.add(dep); upstream(dep, seen); } return seen; };

test('every job but the verify job starts after the gate; publish and box wait for both at the same moment, so one approval covers them; pypi asks once its build and smoke pass', () => {
  for (const name of Object.keys(jobs).filter(name => !['gate', 'verify'].includes(name))) assert.ok(upstream(name).has('gate'), `${name} runs after the gate`);
  const held = Object.keys(jobs).filter(name => jobs[name].environment === 'npm-release').sort();
  assert.deepEqual(held, ['box', 'publish', 'pypi'], 'the jobs that publish or read the release environment\'s secret');
  // The verify job builds beside the gate: it publishes nothing and holds no secret, no OIDC token and no write permission.
  assert.deepEqual(needs('verify'), [], 'the verify job waits for nothing, and starts with the gate');
  assert.equal(jobs.verify.environment, undefined);
  assert.deepEqual(jobs.verify.permissions, { contents: 'read', actions: 'read', attestations: 'read', deployments: 'read' }, 'it reads; nothing it runs before the gate passes can write');
  assert.ok(!JSON.stringify(jobs.verify).includes('secrets.'), 'and it reads no secret');
  for (const name of ['box', 'publish']) assert.deepEqual(needs(name).sort(), ['gate', 'verify'], `${name} waits for the gate and the verify job, and nothing else, so it asks for approval with the other`);
  for (const name of Object.keys(jobs)) if (upstream(name).has('verify')) assert.ok(upstream(name).has('gate'), `${name}, after the verify job, is after the gate too`);
  assert.deepEqual(needs('pypi').sort(), ['pypi-build', 'pypi-smoke'], 'pypi asks once the archives are built, checked and smoked');
  assert.deepEqual(needs('pypi-build').sort(), ['gate', 'verify'], 'its probes come after the verify job\'s wait for every older release\'s pypi');
  assert.deepEqual(needs('pypi-smoke'), ['pypi-build']);
});

// The Python release in three jobs (python-release.test.mjs runs their steps): nothing from PyPI runs beside an OIDC token,
// which the npm trusted publishers would take as well as PyPI's (they name the same repository, workflow and environment).
test('only publish and pypi hold id-token; pypi runs no Python, no pip and no checkout; every pip install is hash-checked; pypi keeps the watchdog\'s name', () => {
  const minting = Object.keys(jobs).filter(name => jobs[name].permissions?.['id-token'] === 'write').sort();
  assert.deepEqual(minting, ['publish', 'pypi'], 'the two jobs that publish by trusted publishing, and no other');
  assert.equal(workflow.permissions?.['id-token'], undefined, 'not granted to every job from the top');
  const { pypi } = jobs;
  assert.deepEqual(pypi.permissions, { 'id-token': 'write' }, 'the token and nothing else, not even contents');
  for (const step of pypi.steps) {
    assert.doesNotMatch(step.uses ?? '', /^actions\/(checkout|setup-python|setup-node)@/, `${step.name ?? step.uses}: pypi checks nothing out and sets up no Python or Node`);
    assert.doesNotMatch(step.run ?? '', /(?<![\w-])(pip3?|python3?|node|npm|npx|pnpm|uv|uvx)(?![\w-])/, `${step.name ?? step.uses}: pypi runs no Python, pip or Node`);
  }
  assert.deepEqual(pypi.steps.filter(step => step.uses).map(step => step.uses.split('@')[0]), ['actions/download-artifact', 'pypa/gh-action-pypi-publish', 'pypa/gh-action-pypi-publish'], 'the build\'s archives, and the publish action alone beside the token');
  pinned(pypi.steps);
  const installs = Object.entries(jobs).flatMap(([name, job]) => (job.steps ?? []).flatMap(step => (step.run ?? '').split('\n').filter(line => /\bpip3? install\b/.test(line)).map(line => `${name}: ${line.trim()}`)));
  assert.ok(installs.length > 0, 'pypi-build installs its tools');
  assert.deepEqual(installs.filter(line => !/ --require-hashes\b/.test(line)), [], 'every pip install checks each file by its hash');
  assert.deepEqual(jobs['pypi-smoke'].permissions, {}, 'the smoke holds no permission');
  assert.ok(!jobs['pypi-smoke'].steps.some(step => /^actions\/checkout@/.test(step.uses ?? '')), 'and checks nothing out: it runs the script pypi-build kept');
  assert.deepEqual(jobs['pypi-build'].permissions, { contents: 'read' });
  const watch = jobs['pypi-watchdog'].steps.find(step => step.id === 'watch');
  assert.match(watch.run, /select\(\.name == "pypi"\)/, 'the watchdog watches the job named pypi');
  assert.equal(pypi.environment, 'npm-release', 'and that is the job the approval holds');
});

// The jobs a workflow's OIDC token is in: each can publish as the release (npm's and PyPI's trusted publishers).
const oidc = () => Object.keys(jobs).filter(name => jobs[name].permissions?.['id-token'] === 'write');

test('a job holding the OIDC token runs every action pinned by commit, and resolves nothing from a registry: the checks that install do so in the verify job and the fresh-install job, which hold no token', () => {
  assert.deepEqual(oidc().sort(), ['publish', 'pypi'], 'npm\'s trusted publisher and PyPI\'s');
  for (const name of oidc()) pinned(jobs[name].steps);
  const { publish, verify } = jobs;
  const fresh = jobs['fresh-install'];
  const runs = job => job.steps.map(step => step.run ?? '').join('\n');
  // npm at an exact version bundles its own dependencies; anything else npm or pnpm installs resolves a tree from the registry.
  const installs = runs(publish).split('\n').filter(line => !/^\s*#/.test(line)).filter(line => /\b(npm|pnpm)\s+(i|install|ci|add|exec|dlx)\b|\bnpx\b/.test(line));
  assert.deepEqual(installs, ['npm install --global npm@11.21.0 --ignore-scripts'], 'npm itself, at an exact version, and nothing else');
  assert.ok(!publish.steps.some(step => (step.uses ?? '').startsWith('./')), 'no local action: the archives\' build is the verify job\'s');
  assert.doesNotMatch(runs(publish), /verify:packages|verify-published\.mjs --package all|pnpm |check-typescript-floor|export:source|verify:source/, 'no check that installs or runs code from the registry');
  assert.ok(verify.steps.some(step => step.uses === './.github/actions/release-archives'), 'the archives are built and verified (verify:packages\' clean consumer) in the verify job');
  assert.match(runs(fresh), /^node scripts\/verify-published\.mjs --package all$/m, 'the fresh registry install runs after the publish');
  for (const job of [verify, fresh]) assert.equal(job.permissions['id-token'], undefined, 'neither holds the OIDC token');
  assert.equal(verify.environment, undefined, 'nor the release environment\'s secrets');
  assert.equal(fresh.environment, undefined);
  // The publish job publishes the very archives and plan the verify job checked.
  const kept = verify.steps.find(step => step.with?.name === 'release-verified');
  assert.match(kept.uses, /^actions\/upload-artifact@[0-9a-f]{40}$/);
  assert.equal(kept.with.path, KEPT_RELEASE, 'all of .release/ but the unpacked source export');
  assert.equal(kept.with['include-hidden-files'], true);
  assert.equal(kept.with['if-no-files-found'], 'error');
  assert.ok(verify.steps.indexOf(kept) > verify.steps.findIndex(step => /^node scripts\/release-preflight\.mjs /.test(step.run ?? '')), 'after the preflight passed');
  for (const job of [publish, fresh]) {
    const taken = job.steps.find(step => /^actions\/download-artifact@[0-9a-f]{40}$/.test(step.uses ?? '') && step.with?.name === 'release-verified');
    assert.ok(taken, 'the verified archives, by a pinned download');
    assert.equal(taken.with.path, '.release');
  }
  assert.deepEqual(needs('fresh-install'), ['publish']);
});

// A launcher held off `latest` for hosted is still published, by the publish job, at the `next` dist-tag
// (release-publish-step.test.mjs runs the steps). No later job publishes it and no second approval is asked. The launcher goes up
// beside the other packages under a holding tag nobody installs from, and the next step moves its own tag to it.
test('the publish job publishes everything, the launcher at next while hosted is below its floor: no job after it publishes to npm, and the fresh install covers every package', async () => {
  const { publish } = jobs;
  assert.deepEqual(Object.keys(jobs), ['gate', 'verify', 'publish', 'fresh-install', 'pypi-build', 'pypi-smoke', 'pypi', 'pypi-watchdog', 'image', 'image-index', 'image-release', 'box', 'browser-image', 'chart', 'chart-public', 'github-release', 'website'], 'the jobs of the release');
  const writesNpm = Object.keys(jobs).filter(name => (jobs[name].steps ?? []).some(step => /\bnpm (publish|dist-tag)\b/.test(step.run ?? '')));
  assert.deepEqual(writesNpm, ['publish'], 'publish alone writes to npm');
  assert.equal(publish.outputs, undefined, 'publish hands nothing on: nothing is left for a later job');
  const step = name => publish.steps.find(step => step.name === name);
  const fresh = jobs['fresh-install'].steps.find(step => step.name === 'Verify a fresh installation from the registry');
  assert.equal(fresh.run, 'node scripts/verify-published.mjs --package all', 'every package, the launcher at its exact version among them');
  assert.equal(fresh.env, undefined);
  const { run } = step('Publish the release packages');
  assert.match(run, /\n\s*tag=next\n/, 'a held launcher goes out at next');
  assert.match(run, /\n\s*tag=latest\n/, 'any other package as latest');
  const launcher = step('Publish the launcher once npm lists its pins').run;
  // One publish command in the release packages step, every package but the launcher under the tag its check picked; one in the
  // launcher step, the launcher under the holding tag: at once when npm accepted every other upload, so npm lists it while it lists
  // serve, and after a refused upload it pins only once npm serves what it pins, so a pin that never comes leaves no launcher naming it. The
  // launcher step alone moves tags: its own tag to the version uploaded once npm serves it and its pins, then the holding tag off it.
  assert.match(launcher, /if \[ -s \.release\/publish\/refused \]; then\n\s*pinned="\$\(node scripts\/release-pins\.mjs "\$1" \.release\/publish\/refused\)" \|\| pinned=unread\n\s*if \[ -n "\$pinned" \]; then\n\s*node scripts\/verify-published\.mjs --package "\$1" --pins \|\| return\n\s*fi\n\s*fi\n/, 'the wait for the pins before the upload is only after a refused upload it pins, or pins it can\'t read');
  // serve is held back only for a refused package it pins (beta.603 and beta.604 held it back for workflow-ui, which it does not).
  assert.match(run, /pinned="\$\(node scripts\/release-pins\.mjs "\$package" \.release\/publish\/refused\)" \|\| pinned="[^"\n]+"\n\s*if \[ -n "\$pinned" \]; then\n[^\n]*held back[^\n]*\n\s*echo "\$package" >> \.release\/publish\/refused\n\s*continue\n/, 'serve is held back only for a refused package it pins, or pins it can\'t read');
  assert.equal((run.match(/\bnpm publish\b|npm-publish-signed\.sh/g) ?? []).length, 1, 'one publish command');
  assert.match(run, /bash scripts\/npm-publish-signed\.sh "\.release\/packages\/\$archive" --ignore-scripts --access public --tag "\$tag" --provenance --registry=https:\/\/registry\.npmjs\.org\//);
  assert.match(run, /^ *tag="\$\(cat "\.release\/check\/\$1\/tag"\)"$/m, 'each under the tag its check picked');
  assert.match(run, /\[\[ "\$last" != \*" \$package "\* && "\$after_pins" != \*" \$package "\* \]\] \|\| continue\n\s*upload "\$package" &/, 'the launcher is not among the uploads at once');
  assert.doesNotMatch(run, /\$hold\b/, 'nothing goes up under the holding tag here');
  assert.doesNotMatch(run, /^\s*[^#\s].*\bnpm dist-tag\b/m, 'it runs no dist-tag command');
  assert.equal((launcher.match(/^\s*(npm publish|bash scripts\/npm-publish-signed\.sh)\b.*$/gm) ?? []).length, 1, 'the launcher step uploads the launcher, once');
  assert.match(launcher, /bash scripts\/npm-publish-signed\.sh "\.release\/packages\/\$archive" --ignore-scripts --access public --tag "\$hold" --provenance --registry=https:\/\/registry\.npmjs\.org\/ \|\| return/);
  const deps = launcher.indexOf('node scripts/verify-published.mjs --package "$1" --pins || return');
  const upload = launcher.indexOf('bash scripts/npm-publish-signed.sh ".release/packages/$archive"');
  const self = launcher.indexOf('node scripts/verify-published.mjs --package "$1" --pins --self || return');
  assert.ok(deps >= 0 && deps < upload && upload < self && self < launcher.indexOf('npm dist-tag add'), '(after a refused upload, npm serves the pins), then the launcher goes up, then npm serves it and its pins, then its tag moves');
  assert.deepEqual(launcher.match(/^\s*npm dist-tag .*$/gm)?.map(line => line.trim().split(' --registry')[0]), ['npm dist-tag add "$spec" "$tag"', 'npm dist-tag rm "${spec%@*}" "$hold"', 'npm dist-tag add "$move" latest'], 'the launcher\'s moves, then latest for packages npm left behind (release-latest-lag.mjs)');
  // The holding tag is the run's own, and never a version or a range, which npm would not take as a tag.
  assert.match(launcher, /^ *hold="release-\$\{GITHUB_RUN_ID:-local\}"$/m);
  for (const { name, run: each = '' } of publish.steps) if (name !== 'Publish the launcher once npm lists its pins') assert.doesNotMatch(each, /^\s*(if !\s*)?npm dist-tag\b/m, `no other step moves a tag: ${name}`);
  // serve goes up after the others, once npm accepted them all: it pins them exactly and goes out as latest.
  const { lastUploads, releasePackages, ownVersionPackages } = await import('./release-preflight.mjs');
  assert.deepEqual(lastUploads, ['serve']);
  assert.ok(lastUploads.every(each => releasePackages.includes(each) && !ownVersionPackages.includes(each)), 'a package the release packages step publishes');
  assert.match(run, /import \{ lastUploads \} from '\.\/scripts\/release-preflight\.mjs'/);
  // A re-run's verify step reads the tag each launcher went out under from the earlier attempts' publish logs: the step that
  // uploads it logs the record, and the verify step reads it with the job's token, which may read the run's jobs.
  const verify = publish.steps.find(step => step.name === 'Verify every package published against the registry');
  assert.equal(verify.env?.GH_TOKEN, '${{ github.token }}');
  assert.equal(publish.permissions.actions, 'read');
  assert.match(verify.run, /node scripts\/release-cut\.mjs --earlier-launcher-tag --package "\$package"/);
  assert.match(launcher, /^ *echo "The launcher \$1 went out under \$tag\."$/m);
  const { env } = jobs['pypi-watchdog'].steps.find(step => step.env?.NPM_JOBS);
  assert.equal(env.NPM_JOBS, 'publish');
  assert.equal(env.OTHER_JOBS, 'gate verify publish fresh-install pypi-build pypi-smoke image image-index image-release browser-image chart chart-public', 'box is watched, not waited for');
});

test('the server image is built natively per architecture from the start, pushed by digest alone, made one image of the commit at once, and tagged as the release once npm lists its serve', async () => {
  const { image, 'image-index': index, 'image-release': release, publish } = jobs;
  assert.deepEqual(needs('image').sort(), ['gate', 'verify'], 'it lays the archives verify checked, never reads npm, so it does not wait for publish');
  assert.equal(image.environment, undefined);
  assert.equal(image.if, publish.if);
  assert.deepEqual(image.permissions, { contents: 'read', packages: 'write' });
  assert.equal(image['runs-on'], '${{ matrix.runner }}');
  assert.deepEqual(image.strategy.matrix.include.map(({ platform, runner }) => [platform, runner]), [['linux/amd64', 'ubuntu-24.04'], ['linux/arm64', 'ubuntu-24.04-arm']], 'each architecture on its own native runner');
  pinned(image.steps);
  assert.ok(!image.steps.some(step => /setup-qemu-action/.test(step.uses ?? '')), 'no emulation');
  const checkout = image.steps.find(step => /^actions\/checkout@/.test(step.uses ?? ''));
  assert.equal(checkout.with.ref, '${{ inputs.tag }}');
  assert.ok(image.steps.some(step => step.run === 'test "$(git rev-parse HEAD)" = "$GITHUB_SHA"'), 'the checkout is the provenance commit');
  const build = image.steps.find(step => /^docker\/build-push-action@/.test(step.uses ?? ''));
  assert.equal(build.with.file, 'packages/serve/docker/Dockerfile');
  // The image runs the bytes npm serves: the Dockerfile's stage `packed` is replaced by the archives the verify job checked
  // and handed to publish, downloaded outside the checkout (the build's context).
  const verified = jobs.verify.steps.find(step => /^actions\/upload-artifact@/.test(step.uses ?? '') && step.with.name === 'release-verified');
  assert.equal(verified.with.path, KEPT_RELEASE, 'verify keeps .release/, its archives under packages/');
  const taken = image.steps.find(step => /^actions\/download-artifact@/.test(step.uses ?? ''));
  assert.deepEqual(taken.with, { name: 'release-verified', path: '${{ runner.temp }}/release-verified' }, 'the image job takes the verified archives');
  assert.ok(image.steps.indexOf(taken) < image.steps.indexOf(build), 'before it builds');
  assert.equal(build.with['build-contexts'], 'packed=${{ runner.temp }}/release-verified/packages', 'and the build lays its packages from them');
  assert.equal(build.with.context, '.');
  assert.equal(build.with.platforms, '${{ matrix.platform }}');
  assert.equal(build.with.provenance, 'mode=max');
  assert.equal(build.with.sbom, true);
  assert.equal(build.with.tags, undefined, 'no tag: a build is pushed by its digest alone');
  assert.equal(build.with.push, undefined);
  assert.equal(build.with.outputs, 'type=image,name=${{ env.IMAGE }},push-by-digest=true,name-canonical=true,push=true');
  const buildx = image.steps.find(step => /^docker\/setup-buildx-action@/.test(step.uses ?? ''));
  assert.match(buildx.with['driver-opts'], /@sha256:[0-9a-f]{64}$/, 'BuildKit by digest');
  // Docker Hub refused the runners' anonymous pulls (beta.956's image never reached ghcr): every builder's own image comes
  // from mirror.gcr.io, and each build reads Docker Hub images (its FROM lines) through it.
  for (const name of ['image', 'image-index', 'image-release', 'box', 'browser-image']) {
    const setup = jobs[name].steps.find(step => /^docker\/setup-buildx-action@/.test(step.uses ?? ''));
    assert.match(setup.with['driver-opts'], /^image=mirror\.gcr\.io\/moby\/buildkit:[^@]+@sha256:[0-9a-f]{64}$/, `${name}: BuildKit from the mirror`);
    if (name === 'image-index' || name === 'image-release') continue;
    assert.match(setup.with['buildkitd-config-inline'], /^\[registry\."docker\.io"\]\n\s+mirrors = \["mirror\.gcr\.io"\]\n$/, `${name}: FROM through the mirror`);
  }
  const kept = image.steps.find(step => /^actions\/upload-artifact@/.test(step.uses ?? ''));
  assert.equal(kept.with.name, 'image-digest-${{ matrix.arch }}');
  const evidence = publish.steps.find(step => /^actions\/upload-artifact@/.test(step.uses ?? '') && /^beta-release-/.test(step.with.name));
  assert.equal(kept.with['retention-days'], evidence.with['retention-days'], 'kept as long as the release evidence, so a re-run of image-index days later still finds the digests');

  // The commit's image waits for the builds alone: no approval, nothing on npm. A host that pins the image by digest starts there.
  assert.deepEqual(needs('image-index'), ['image']);
  assert.equal(index.if, publish.if);
  assert.equal(index.environment, undefined);
  assert.deepEqual(index.permissions, { packages: 'write' });
  assert.equal(index.env.IMAGE, image.env.IMAGE);
  pinned(index.steps);
  const fetched = index.steps.find(step => /^actions\/download-artifact@/.test(step.uses ?? ''));
  assert.equal(fetched.with.pattern, 'image-digest-*');
  assert.equal(fetched.with['merge-multiple'], true);
  const joined = index.steps.find(step => step.id === 'index');
  assert.match(joined.run, /\[ "\$#" -eq 2 \] \|\|/, 'exactly the two architectures');
  assert.deepEqual(joined.run.match(/^\s*docker buildx imagetools create .*$/gm).map(line => line.trim()), ['docker buildx imagetools create --tag "$IMAGE:commit-$GITHUB_SHA" "${refs[@]}"'], 'the commit\'s tag alone: an install reads the release\'s, which waits for npm');
  assert.equal(index.outputs.digest, '${{ steps.index.outputs.digest }}');

  assert.deepEqual(needs('image-release').sort(), ['fresh-install', 'image-index'], 'tagged once the approved packages are published and a fresh installation of them passed, and the commit\'s image is made');
  assert.equal(release.environment, undefined, 'it runs only after the approved publish job, with this run\'s GITHUB_TOKEN');
  // Once npm lists the release's serve: after a passed fresh installation, or after publish failed on another package (fresh-install
  // skipped) once image-serve.mjs finds serve on npm (beta.581 to beta.610 tagged nothing while npm's latest serve named 602).
  assert.equal(release.if, `${publish.if} && !cancelled() && needs.image-index.result == 'success' && (needs.fresh-install.result == 'success' || needs.fresh-install.result == 'skipped')`);
  assert.doesNotMatch(release.if, /always\(\)|failure/, 'a failed fresh installation, or a cancelled run, tags nothing');
  assert.deepEqual(release.permissions, { contents: 'read', packages: 'write' });
  assert.equal(release.env.IMAGE, image.env.IMAGE);
  assert.equal(image.env.IMAGE, 'ghcr.io/parcha-ai/agentrun-server');
  pinned(release.steps);
  const tag = release.steps.find(step => /imagetools create/.test(step.run ?? ''));
  assert.equal(tag.env.DIGEST, '${{ needs.image-index.outputs.digest }}');
  assert.deepEqual(tag.run.match(/^\s*docker buildx imagetools create .*$/gm).map(line => line.trim()), ['docker buildx imagetools create --tag "$IMAGE:$RELEASE_TAG" "$IMAGE@$DIGEST"'], 'the release tag, on the commit\'s image and no other');
  assert.doesNotMatch(tag.run, /:beta/);
  // :beta follows npm's latest serve, which only moves forward: an older release's run that ends late never takes it back. No group:
  // a newer job would cancel a pending one, and that release would lose its chart and GitHub release.
  assert.equal(release.concurrency, undefined, 'no group: every release\'s image-release runs');
  const steps = release.steps;
  const tagged = steps.findIndex(step => /^actions\/checkout@/.test(step.uses ?? ''));
  const moves = steps.findIndex(step => step.name === 'Move beta forward');
  const published = steps.findIndex(step => step.name === "Check that npm lists the release's serve");
  assert.equal(steps[published].run, 'node scripts/image-serve.mjs published --tag "$RELEASE_TAG"');
  assert.equal(steps[published].if, undefined, 'a serve npm does not list fails the job: nothing is tagged, and no chart goes out');
  assert.ok(tagged < published && published < steps.indexOf(tag), 'it runs from the checkout, before anything is tagged');
  // The image holds the verified archives: with fresh-install skipped, this alone compares npm's serve tarball with them.
  const archives = steps.findIndex(step => step.with?.name === 'release-verified');
  assert.equal(steps[archives].with.path, '.release');
  const bytes = steps.findIndex(step => step.name === 'Check that npm serves the verified serve');
  assert.equal(steps[bytes].run, 'node scripts/verify-published.mjs --package serve');
  assert.equal(steps[bytes].if, undefined, 'a serve npm serves with other bytes fails the job: nothing is tagged');
  assert.ok(tagged < archives && archives < bytes && bytes < steps.indexOf(tag), 'after the checkout (which would clean .release), before anything is tagged');
  const pullable = steps.at(-1);
  assert.equal(pullable.name, "Check that npm's latest serve has an image that pulls");
  assert.equal(pullable.if, 'always()', 'whatever happened before it in the job');
  assert.equal(pullable.run, 'node scripts/image-serve.mjs pullable --tag "$RELEASE_TAG"');
  assert.ok(tagged >= 0 && steps.indexOf(tag) < moves && moves === steps.length - 2, 'beta moves once the release tag exists, then the check that npm\'s latest serve pulls');
  const { IMAGE: checked } = await import('./image-serve.mjs');
  assert.equal(checked, release.env.IMAGE, 'the check reads the image the job tags');
  assert.equal(steps[tagged].with.ref, '${{ inputs.tag }}');
  assert.equal(steps[tagged].with['persist-credentials'], false);
  assert.ok(steps.some(step => step.run === 'test "$(git rev-parse HEAD)" = "$GITHUB_SHA"'), 'the checkout is the provenance commit');
  const move = steps[moves].run;
  assert.match(move, /for try in 1 2 3; do/);
  assert.match(move, /target="\$\(node scripts\/image-beta\.mjs --tag "\$RELEASE_TAG"\)"/);
  assert.match(move, /\[ "\$target" = "\$moved" \] && exit 0/, 'done once a read after a move gives the same answer');
  assert.match(move, /docker buildx imagetools create --tag "\$IMAGE:beta" "\$IMAGE:\$target"\n\s*moved="\$target"/);
  assert.equal(move.match(/--tag "\$IMAGE:beta"/g).length, 1);
});

// The step itself, run by bash as the runner does, with node, docker and sleep faked: `targets` is what image-beta.mjs prints on
// each read; `inspect` is what docker answers for each inspect: 'ok', 'missing' (the registry's not found) or 'down' (any other error).
const moveBeta = async ({ targets, inspect = [] }) => {
  const dir = await mkdtemp(join(tmpdir(), 'move-beta-'));
  try {
    const step = jobs['image-release'].steps.find(step => step.name === 'Move beta forward');
    await writeFile(join(dir, 'targets'), targets.join('\n') + '\n');
    await writeFile(join(dir, 'inspect'), inspect.join('\n') + '\n');
    const fake = body => `#!/usr/bin/env bash\nd=${JSON.stringify(dir)}\n${body}\n`;
    await writeFile(join(dir, 'node'), fake('n=$(($(cat "$d/node.n" 2>/dev/null || echo 0)+1)); echo $n > "$d/node.n"; echo "node $*" >> "$d/log"; t=$(sed -n "${n}p" "$d/targets"); [ -n "$t" ] || exit 1; echo "$t"'), { mode: 0o755 });
    await writeFile(join(dir, 'docker'), fake([
      'echo "docker $*" >> "$d/log"',
      'if [ "$3" = inspect ]; then n=$(($(cat "$d/inspect.n" 2>/dev/null || echo 0)+1)); echo $n > "$d/inspect.n"',
      '  case "$(sed -n "${n}p" "$d/inspect")" in ok) exit 0;; missing) echo "ERROR: $4: not found" >&2; exit 1;; *) echo "ERROR: failed to do request: 502 Bad Gateway" >&2; exit 1;; esac',
      'fi',
    ].join('\n')), { mode: 0o755 });
    await writeFile(join(dir, 'sleep'), fake('echo "sleep $*" >> "$d/log"'), { mode: 0o755 });
    const env = { PATH: `${dir}:${process.env.PATH}`, IMAGE: 'ghcr.io/parcha-ai/agentrun-server', RELEASE_TAG: 'v0.1.0-beta.96' };
    const ran = await promisify(execFile)('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], { env }).then(
      ({ stdout }) => ({ code: 0, stdout }), error => ({ code: error.code, stdout: error.stdout }));
    const log = (await readFile(join(dir, 'log'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean);
    return { ...ran, log, moves: log.filter(line => / create /.test(line)).map(line => line.split(' ').at(-1)) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

test('Move beta forward: its own release moves beta without a read of its image, and a second read that agrees ends it', async () => {
  const ran = await moveBeta({ targets: ['v0.1.0-beta.96', 'v0.1.0-beta.96'] });
  assert.equal(ran.code, 0);
  assert.deepEqual(ran.moves, ['ghcr.io/parcha-ai/agentrun-server:v0.1.0-beta.96']);
  assert.ok(!ran.log.some(line => / inspect /.test(line)), 'no read of the image this run tagged');
  assert.equal(ran.log.filter(line => line.startsWith('node ')).length, 2);
});

test('Move beta forward: a newer release on npm moves beta there once its image reads, and again when npm moves on', async () => {
  const ran = await moveBeta({ targets: ['v0.1.0-beta.96', 'v0.1.0-beta.97', 'v0.1.0-beta.97'], inspect: ['ok'] });
  assert.equal(ran.code, 0);
  assert.deepEqual(ran.moves, ['ghcr.io/parcha-ai/agentrun-server:v0.1.0-beta.96', 'ghcr.io/parcha-ai/agentrun-server:v0.1.0-beta.97']);
  const three = await moveBeta({ targets: ['v0.1.0-beta.97', 'v0.1.0-beta.98', 'v0.1.0-beta.99'], inspect: ['ok', 'ok', 'ok'] });
  assert.equal(three.code, 0);
  assert.equal(three.moves.length, 3);
  assert.match(three.stdout, /::warning::npm's latest serve changed on each of 3 reads/);
});

test('Move beta forward: only the registry\'s not found leaves beta to the newer release; other failed reads retry, then fail the job', async () => {
  const missing = await moveBeta({ targets: ['v0.1.0-beta.97'], inspect: ['missing'] });
  assert.deepEqual([missing.code, missing.moves], [0, []]);
  assert.match(missing.stdout, /::notice::.*:beta stays: npm's latest serve is 0\.1\.0-beta\.97, whose image is not tagged yet/);

  const blip = await moveBeta({ targets: ['v0.1.0-beta.97', 'v0.1.0-beta.97'], inspect: ['down', 'ok'] });
  assert.equal(blip.code, 0);
  assert.deepEqual(blip.moves, ['ghcr.io/parcha-ai/agentrun-server:v0.1.0-beta.97']);
  assert.match(blip.stdout, /::warning::.*could not be read \(try 1 of 3\): .*502/);
  assert.equal(blip.log.filter(line => line.startsWith('sleep ')).length, 1);

  const down = await moveBeta({ targets: ['v0.1.0-beta.97'], inspect: ['down', 'down', 'down'] });
  assert.equal(down.code, 1);
  assert.deepEqual(down.moves, []);
  assert.equal(down.log.filter(line => / inspect /.test(line)).length, 3);
  assert.match(down.stdout, /::error::.*:v0\.1\.0-beta\.97 could not be read after 3 tries; .*:beta was not moved/);

  const unread = await moveBeta({ targets: [] });
  assert.notEqual(unread.code, 0, 'npm unreadable: image-beta.mjs exits 1 and the step fails');
  assert.deepEqual(unread.moves, []);
});

test('the listed browser\'s image is published only for a release whose computer package npm serves as verified, with this run\'s token alone, and nothing waits for it', () => {
  const job = jobs['browser-image'];
  assert.deepEqual(needs('browser-image'), ['publish'], 'after the job the approval holds');
  assert.equal(job.if, `${jobs.publish.if} && !cancelled() && (needs.publish.result == 'success' || needs.publish.result == 'failure')`, 'one refused package keeps no image back, as in image-release');
  assert.equal(job.environment, undefined, 'it asks for no approval of its own, and can read none of the environment\'s secrets');
  assert.deepEqual(job.permissions, { contents: 'read', packages: 'write' });
  assert.deepEqual([...new Set(JSON.stringify(job).match(/secrets\.\w+/g))], ['secrets.GITHUB_TOKEN']);
  assert.equal(job.concurrency, undefined, 'no group: two releases that build one new recipe at once push the same files under its hash');
  for (const name of Object.keys(jobs)) assert.ok(!upstream(name).has('browser-image'), `${name} never waits for it`);
  pinned(job.steps.filter(step => !step.uses?.startsWith('./')));
  const checkout = job.steps.find(step => /^actions\/checkout@/.test(step.uses ?? ''));
  assert.deepEqual(checkout.with, { ref: '${{ inputs.tag }}', 'persist-credentials': false });
  // Only an approved publish job makes npm serve these bytes, so nothing is logged in, built or pushed before that is read.
  const at = pattern => stepAt('browser-image', pattern);
  const served = at(/^node scripts\/verify-published\.mjs --package computer --allow-absent$/);
  assert.ok(served > at(/^test "\$\(git rev-parse HEAD\)" = "\$GITHUB_SHA"$/));
  assert.ok(served > job.steps.findIndex(step => step.with?.name === 'release-verified' && step.with.path === '.release'), 'against the archives the verify job checked');
  assert.ok(job.steps.slice(0, served + 1).every(step => step.if === undefined && step['continue-on-error'] === undefined), 'and its refusal ends the job');
  assert.ok(served < at(/^docker\/login-action@/) && served < at(/^docker\/build-push-action@/) && served < at(/imagetools create/));
  // The provenance names the repository and the commit only for a context inside the checkout.
  assert.match(job.steps.find(step => step.id === 'recipe').run, /^package="\$GITHUB_WORKSPACE\/\.release\/listed-browser"$/m);
  assert.equal(job.steps[at(/^docker\/build-push-action@/)].with.context, '${{ steps.recipe.outputs.package }}');
});

test('the Helm chart is packaged from Chart.yaml as it stands and pushed once its image is tagged, with this run\'s token; its logged-out read holds nothing', () => {
  const { chart } = jobs;
  const read = jobs['chart-public'];
  assert.deepEqual(needs('chart'), ['image-release'], 'the image the chart installs is tagged first');
  assert.equal(chart.if, jobs.publish.if);
  assert.equal(chart.environment, undefined, 'no secret: this run\'s GITHUB_TOKEN, as image-release');
  assert.deepEqual(chart.permissions, { contents: 'read', packages: 'write' });
  assert.equal(chart.env.CHART, 'oci://ghcr.io/parcha-ai/charts');
  pinned(chart.steps);
  const checkout = chart.steps.find(step => /^actions\/checkout@/.test(step.uses ?? ''));
  assert.equal(checkout.with.ref, '${{ inputs.tag }}');
  assert.equal(checkout.with['persist-credentials'], false);
  assert.ok(chart.steps.some(step => step.run === 'test "$(git rev-parse HEAD)" = "$GITHUB_SHA"'), 'the checkout is the provenance commit');
  const packaged = stepAt('chart', /^helm lint deploy\/helm\/agentrun\nhelm package deploy\/helm\/agentrun --destination "\$RUNNER_TEMP\/chart"\n$/);
  const pushed = stepAt('chart', /helm push "\$RUNNER_TEMP\/chart\/agentrun-\$\{RELEASE_TAG#v\}\.tgz" "\$CHART"[^]*\n\s*helm registry logout ghcr\.io/);
  assert.ok(packaged >= 0 && pushed > packaged, 'packaged at Chart.yaml\'s version (no --version or --app-version: the release pull request\'s CI holds it to the tag), then pushed and logged out');
  const push = chart.steps[pushed];
  assert.equal(push.env.GH_TOKEN, '${{ secrets.GITHUB_TOKEN }}', 'only the push step holds the token');
  assert.match(push.run, /--password-stdin/, 'never on a command line');
  assert.equal(chart.steps.filter(step => JSON.stringify(step).includes('secrets.')).length, 1);

  assert.deepEqual(needs('chart-public'), ['chart']);
  assert.equal(read.if, jobs.publish.if);
  assert.deepEqual(read.permissions, {}, 'no token at all: the read is anyone\'s');
  assert.doesNotMatch(JSON.stringify(read), /secrets\.|github\.token|registry login/);
  pinned(read.steps);
  assert.ok(stepAt('chart-public', /^helm show chart "\$CHART\/agentrun" --version "\$\{RELEASE_TAG#v\}"/) >= 0);
  assert.equal(read.env.CHART, chart.env.CHART);
  for (const name of Object.keys(jobs)) assert.ok(!upstream(name).has('chart-public'), `${name} never waits for the package's visibility`);
});

test('the chart push is tried again while the registry does not find what it took, and fails after five', () => {
  const { run } = jobs.chart.steps[stepAt('chart', /helm push /)];
  const dir = mkdtempSync(join(tmpdir(), 'chart-push-'));
  try {
    const fake = (name, body) => writeFileSync(join(dir, name), `#!/bin/sh\n${body}`, { mode: 0o755 });
    fake('sleep', 'exit 0\n');
    fake('helm', 'echo "$1 $2" >> "$CALLS"\n[ "$2" != login ] || cat > /dev/null\n[ "$1" = push ] || exit 0\n[ "$(grep -c ^push "$CALLS")" -gt "$FAILS" ]\n');
    const push = fails => {
      const calls = join(dir, `calls-${fails}`);
      const done = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', run], {
        encoding: 'utf8',
        env: { PATH: `${dir}:${process.env.PATH}`, CALLS: calls, FAILS: String(fails), RUNNER_TEMP: dir, RELEASE_TAG: 'v0.1.0-beta.1', CHART: 'oci://registry.example/charts', GH_TOKEN: 'none', GITHUB_ACTOR: 'none' },
      });
      const lines = readFileSync(calls, 'utf8').trim().split('\n');
      return { status: done.status, pushes: lines.filter(line => line.startsWith('push ')).length, last: lines.at(-1) };
    };
    assert.deepEqual(push(0), { status: 0, pushes: 1, last: 'registry logout' });
    assert.deepEqual(push(4), { status: 0, pushes: 5, last: 'registry logout' });
    assert.deepEqual(push(5), { status: 1, pushes: 5, last: 'registry logout' }, 'logged out, and the job still fails');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const raw = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
const stepAt = (job, pattern) => jobs[job].steps.findIndex(step => pattern.test(step.run ?? step.uses ?? ''));

// The archives' steps, shared by the publish job and the merge queue's jobs (.github/actions/release-archives).
const archives = parse(readFileSync(new URL('../.github/actions/release-archives/action.yml', import.meta.url), 'utf8'));
const archiveStep = pattern => archives.runs.steps.findIndex(step => pattern.test(step.run ?? step.uses ?? ''));
const ci = parse(readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
const queue = parse(readFileSync(new URL('../.github/workflows/release-archives.yml', import.meta.url), 'utf8'));

test('the archives are built, checked and verified by one composite action, its fold first, the changelogs kept with them', () => {
  assert.equal(archives.runs.using, 'composite');
  pinned(archives.runs.steps.filter(step => !step.uses?.startsWith('./')));
  for (const step of archives.runs.steps.filter(step => step.run)) assert.equal(step.shell, 'bash', 'a composite step names its shell');
  const order = [
    /^node scripts\/changes\.mjs --fold "\$\{RELEASE_VERSION#v\}"$/,
    /^node scripts\/release-prebuilt\.mjs --wait-minutes 6$/,
    /^actions\/download-artifact@[0-9a-f]{40}$/,
    /^node scripts\/release-prebuilt\.mjs --trust "\$RUNNER_TEMP\/queue-receipts"$/,
    /^rm -rf \.release$/,
    /^pnpm install --frozen-lockfile --ignore-scripts$/,
    /^pnpm run build$/,
    /^actions\/setup-go@/,
    /^pnpm --filter @parcha\/agentrun-computer run build:daemon$/,
    /^node scripts\/generate-author-contract\.mjs --check$/,
    /^pnpm run export:source$/,
    /^pnpm run verify:packages --console \$STAGE_FLAG$/,
    /^pnpm run verify:source$/,
    /git rev-parse 'HEAD\^\{tree\}' > \.release\/tree/,
  ].map(archiveStep);
  assert.ok(order.every(at => at >= 0), 'every step is there');
  assert.deepEqual([...order].sort((x, y) => x - y), order, 'in this order: the fold first, so the queue\'s archives are taken only when they pack its changelogs, and the queue\'s archives looked for before anything is built');
  assert.equal(archives.runs.steps[archiveStep(/--fold/)].env.RELEASE_VERSION, '${{ inputs.version }}');
  assert.equal(archives.runs.steps[archiveStep(/^pnpm run verify:packages /)].env.AGENTRUN_AUDIT, 'report', 'the audit is report only in a release');
  assert.match(archives.runs.steps.at(-1).run, /cp "\$file" "\.release\/changelog\/\$file"/, 'the folded changelogs go with the archives');
  assert.equal(archives.runs.steps[archiveStep(/build:daemon$/)].env.GOFLAGS, '-buildvcs=false', 'the daemon\'s bytes do not depend on the commit holding the tree');
});

// Which of the action's steps run, with archives that are not the queue's (or none looked for), in `stage`: a step's `if` here is
// one of the few shapes the test below pins, so this reads them as written.
const runsIn = stage => archives.runs.steps.filter(step => {
  if (step.if === undefined) return true;
  if (/^(?:inputs\.find-prebuilt|steps\.(?:find|download|download-receipts)\.outcome|steps\.find\.outputs)/.test(step.if)) return false;
  const [trusted, ...rest] = step.if.split(' && ');
  assert.equal(trusted, "steps.trust.outputs.trusted != 'true'", step.if);
  return rest.every(term => { const [, not] = term.match(/^inputs\.stage != '(\w+)'$/) ?? assert.fail(term); return not !== stage; });
});
const said = step => step.run ?? step.uses;

test('before anything is built, the action looks for the queue\'s archives and receipts, and builds, checks and verifies nothing only when each archive is the one the queue packed and smoked', () => {
  assert.deepEqual(archives.inputs['find-prebuilt'], { description: archives.inputs['find-prebuilt'].description, required: false, default: 'false' });
  assert.deepEqual(archives.inputs['github-token'], { description: archives.inputs['github-token'].description, required: false, default: '' });
  assert.equal(archives.outputs['queue-verified'].value, "${{ steps.trust.outputs.trusted == 'true' }}", 'the caller\'s preflight knows there is no build to repack');
  const find = archives.runs.steps[archiveStep(/--wait-minutes 6$/)];
  assert.equal(find.id, 'find');
  assert.equal(find.if, "inputs.find-prebuilt == 'true'", 'only where the caller asks: the merge queue\'s own jobs never look');
  assert.equal(find.env.GH_TOKEN, '${{ inputs.github-token }}');
  assert.equal(find['continue-on-error'], undefined, 'it never fails: a lookup that fails is prebuilt=false');
  const [download, receipts] = archives.runs.steps.filter(step => /^actions\/download-artifact@/.test(step.uses ?? ''));
  assert.equal(download.id, 'download');
  assert.equal(download.if, "steps.find.outputs.prebuilt == 'true'");
  assert.equal(download['continue-on-error'], true, 'an artifact that is gone, on a re-run after its retention, leaves the job to build and verify the tag');
  // By id, the artifact release-prebuilt.mjs checked: a download by name takes the newest of that name, which may be a later upload.
  assert.deepEqual(download.with, { 'artifact-ids': '${{ steps.find.outputs.prebuilt-artifact-id }}', 'merge-multiple': true, 'run-id': '${{ steps.find.outputs.prebuilt-run }}', 'github-token': '${{ inputs.github-token }}', path: '.release' }, 'into .release/ itself, not a directory named for the artifact');
  assert.equal(receipts.id, 'download-receipts');
  assert.equal(receipts.if, "steps.download.outcome == 'success'");
  assert.equal(receipts['continue-on-error'], true);
  assert.deepEqual(receipts.with, { 'artifact-ids': '${{ steps.find.outputs.prebuilt-receipt-id }}', 'merge-multiple': true, 'run-id': '${{ steps.find.outputs.prebuilt-run }}', 'github-token': '${{ inputs.github-token }}', path: '${{ runner.temp }}/queue-receipts' }, 'the smoke\'s artifact, by id, goes beside .release/, never over the archives: --trust takes only its receipts');
  const trust = archives.runs.steps[archiveStep(/--trust /)];
  assert.equal(trust.id, 'trust');
  assert.equal(trust.if, "steps.download-receipts.outcome == 'success'", 'only archives and receipts that downloaded whole');
  assert.equal(trust['continue-on-error'], undefined, 'it never fails: archives it can\'t check are trusted=false');
  assert.deepEqual(trust.env, { GH_TOKEN: '${{ inputs.github-token }}', PREBUILT_RUN: '${{ steps.find.outputs.prebuilt-run }}', PREBUILT_REF: '${{ steps.find.outputs.prebuilt-ref }}' }, 'the queue run\'s attestation, read once by its run id, and verified at the queue run\'s ref');
  const untrusted = "steps.trust.outputs.trusted != 'true'";
  const notSmoke = `${untrusted} && inputs.stage != 'smoke'`;
  assert.equal(archives.runs.steps[archiveStep(/^rm -rf \.release$/)].if, notSmoke, 'whatever is not trusted goes, a partial download too; the smoke stage\'s .release/ is the archives it smokes');
  const building = [/^pnpm run build$/, /^actions\/setup-go@/, /build:daemon$/];
  const checking = [
    /^node scripts\/generate-author-contract\.mjs --check$/,
    /^node scripts\/check-typescript-floor\.mjs$/,
    /^node scripts\/check-codex-pins\.mjs$/,
    /^node scripts\/generate-schema\.mjs --check$/,
    /^pnpm run export:source$/,
    /^node scripts\/check-generated\.mjs$/,
  ];
  for (const pattern of [...building, ...checking]) assert.equal(archives.runs.steps[archiveStep(pattern)].if, notSmoke, `${pattern} runs unless the queue's archives are trusted, and not in the smoke stage`);
  assert.equal(archives.runs.steps[archiveStep(/^pnpm run verify:packages /)].if, untrusted);
  assert.equal(archives.runs.steps[archiveStep(/^pnpm run verify:source$/)].if, `${untrusted} && inputs.stage != 'pack'`, 'it installs the exported source from the registry: never in the pack stage');
  // The preflight reads pnpm-lock.yaml with yaml, a root devDependency (scripts/pnpm-lock.mjs), whichever archives the release has.
  assert.equal(archives.runs.steps[archiveStep(/^pnpm install /)].if, undefined, 'the install always runs: the preflight needs it with the queue\'s archives too');
  assert.equal(archives.runs.steps[archiveStep(/--fold/)].if, undefined, 'the fold always runs');
  assert.equal(archives.runs.steps.filter(step => step.if !== undefined).length, building.length + checking.length + 8, 'nothing else is conditional');
});

test('the tree the merge queue cut stays in .release/tree with its archives: only a build here writes it', () => {
  const kept = archives.runs.steps[archiveStep(/\.release\/tree/)];
  assert.match(kept.run, /^\s*git rev-parse 'HEAD\^\{tree\}' > \.release\/tree$/m);
  // With the queue's archives this would put this checkout's tree over the one the queue cut, which --trust and the preflight's
  // --queue-verified compare with this tree: neither could then fail, and release-verified would name a tree nothing packed.
  assert.equal(kept.if, "steps.trust.outputs.trusted != 'true' && inputs.stage != 'smoke'", 'not over the queue\'s tree, and not in the smoke stage, whose .release/ the pack stage wrote');
  assert.equal(archives.runs.steps.filter(step => /\.release\/tree/.test(step.run ?? '')).length, 1, 'and no other step writes it');
});

test('the action\'s stages split the verification where the registry comes in: pack installs only the lockfile\'s packages, smoke builds nothing', () => {
  assert.deepEqual(archives.inputs.stage, { description: archives.inputs.stage.description, required: false, default: 'all' });
  const flag = archives.runs.steps[archiveStep(/^pnpm run verify:packages /)].env.STAGE_FLAG;
  assert.equal(flag, "${{ inputs.stage == 'pack' && '--pack-only' || inputs.stage == 'smoke' && '--packed' || '' }}");
  const [pack, smoke, all] = ['pack', 'smoke', 'all'].map(stage => runsIn(stage).map(said));
  assert.ok(!pack.includes('pnpm run verify:source'), 'pack: no verify:source, which installs from the registry');
  assert.deepEqual(pack.filter(line => /\b(?:npm|pnpm)\s+(?:i|install|ci|add|exec|dlx)\b|\bnpx\b|verify:/.test(line ?? '')), ['pnpm install --frozen-lockfile --ignore-scripts', 'pnpm run verify:packages --console $STAGE_FLAG'], 'pack: the lockfile\'s install, and verify:packages, which with --pack-only packs and installs nothing');
  assert.deepEqual(smoke, ['node scripts/changes.mjs --fold "${RELEASE_VERSION#v}"', 'pnpm install --frozen-lockfile --ignore-scripts', 'pnpm run verify:packages --console $STAGE_FLAG', 'pnpm run verify:source'], 'smoke: the install, then the smokes; nothing built, packed or written over the pack\'s .release/');
  assert.deepEqual(all, archives.runs.steps.filter(step => step.if === undefined || step.if.startsWith("steps.trust.outputs.trusted != 'true'")).map(said), 'all: every step a build runs, as before the stages');
});

test('the verify job takes the queue\'s verified archives with the same action, or builds the tag, and its preflight knows which', () => {
  const steps = jobs.verify.steps;
  const at = pattern => steps.findIndex(step => pattern.test(step.run ?? step.uses ?? ''));
  assert.equal(at(/^actions\/download-artifact@/), -1, 'nothing is downloaded outside the action');
  const built = at(/^\.\/\.github\/actions\/release-archives$/);
  assert.equal(steps[built].if, undefined, 'the action runs every time; it decides what to build');
  assert.equal(steps[built].id, 'archives');
  assert.deepEqual(steps[built].with, { version: '${{ inputs.tag }}', 'find-prebuilt': 'true', 'github-token': '${{ github.token }}' });
  const kept = steps[built + 1];
  assert.match(kept.uses, /^actions\/upload-artifact@[0-9a-f]{40}$/, 'the next step; pinned by commit');
  assert.equal(kept.with.name, 'release-changelog');
  assert.equal(kept.with.path, 'CHANGELOG.md\npackages/*/CHANGELOG.md\n', 'the root changelog and each package\'s, under their paths from the workspace root (the least common ancestor)');
  assert.equal(kept.with['if-no-files-found'], 'error');
  assert.equal(kept.with.overwrite, true, 'a re-run of verify keeps its own fold');
  const preflight = steps[at(/^node scripts\/release-preflight\.mjs /)];
  assert.ok(at(/^node scripts\/release-preflight\.mjs /) > built, 'the preflight checks the archives the action left');
  assert.equal(preflight.run, 'node scripts/release-preflight.mjs --tag "$RELEASE_TAG" ${QUEUE_VERIFIED:+--queue-verified}');
  assert.equal(preflight.env.QUEUE_VERIFIED, "${{ steps.archives.outputs.queue-verified == 'true' && 'true' || '' }}", 'it repacks a build, and checks the queue\'s tree instead when nothing was built');
  assert.equal(steps.filter(step => /^pnpm run (?:build|verify:packages)/.test(step.run ?? '')).length, 0, 'the job builds nothing outside the action');
  assert.deepEqual(jobs.verify.permissions, { contents: 'read', actions: 'read', attestations: 'read', deployments: 'read' }, 'actions: read, to read the queue\'s run and download its artifact; attestations: read, to check its pack job signed them; no OIDC token');
});

test('the gate waits for nothing of the queue\'s: its checks only, in 10 minutes', () => {
  const { gate } = jobs;
  assert.equal(gate.outputs, undefined, 'the verify job needs nothing of the queue\'s from it');
  assert.ok(!gate.steps.some(step => /release-prebuilt/.test(step.run ?? '')), 'the lookup is the verify job\'s, after its build');
  assert.equal(gate['timeout-minutes'], 10);
  assert.ok(!JSON.stringify(jobs).includes('needs.gate.outputs'), 'no job reads an output the gate no longer has');
});

// The merge queue's jobs (release-archives.yml), three for each of its cuts (CUTS), each cut's side by side with the others':
// its pack job makes the bytes npm gets, on a GitHub-hosted runner, from the lockfile with no install script and nothing resolved
// fresh from the registry, and keeps them; its sign job signs what that job kept, by artifact id, and runs nothing else; its smoke
// job installs and smokes them in a job of its own, and keeps its receipts alone. A workflow of their own: no job of ci.yml's run
// (whose tests run code from the registry) holds a token for their artifacts, and an attestation of this file is a sign job's alone.
test('the merge queue\'s archives are made in a workflow of their own, where only the sign jobs may sign, and every action is pinned', () => {
  assert.deepEqual(Object.keys(queue.on), ['merge_group']);
  assert.deepEqual(CUTS.map(cut => cut.cut), ['cut', 'alone', 'after']);
  assert.deepEqual(CUTS[0], { cut: 'cut', pack: JOB, sign: SIGN_JOB, smoke: SMOKE_JOB, prefix: '' }, 'the first cut keeps the names it had');
  assert.deepEqual(Object.keys(queue.jobs), [...CUTS.map(cut => cut.pack), ...CUTS.map(cut => cut.sign), ...CUTS.map(cut => cut.smoke)]);
  for (const name of Object.keys(queue.jobs)) assert.equal(ci.jobs[name], undefined, `ci.yml has no ${name}`);
  assert.deepEqual(queue.permissions, { contents: 'read' });
  for (const { pack, sign, smoke } of CUTS) {
    assert.deepEqual(queue.jobs[pack].permissions, { contents: 'read', actions: 'read' }, 'the build tools run here: no OIDC token beside them, and a token that reads runs only');
    assert.deepEqual(queue.jobs[pack].steps.filter(step => JSON.stringify(step).includes('token')).map(step => step.id), ['running'], 'the token goes to the one step that reads release-cut.yml\'s runs');
    assert.deepEqual(queue.jobs[sign].permissions, { contents: 'read', 'id-token': 'write', attestations: 'write' }, 'a job that signs');
    assert.deepEqual(queue.jobs[smoke].permissions, { contents: 'read' }, 'the smoke runs code from the registry: it signs nothing');
    assert.equal(queue.jobs[smoke]['runs-on'], queue.jobs[SMOKE_JOB]['runs-on'], 'every cut is smoked on the runner release-smoke uses');
  }
  for (const [name, job] of Object.entries(queue.jobs)) if (!CUTS.some(cut => cut.sign === name)) for (const scope of ['id-token', 'attestations']) assert.equal(job.permissions?.[scope], undefined, `${name} holds no ${scope}`);
  for (const [name, job] of Object.entries(ci.jobs)) for (const scope of ['id-token', 'attestations']) assert.equal(job.permissions?.[scope], undefined, `${name} holds no ${scope}`);
  for (const job of Object.values(queue.jobs)) pinned(job.steps.filter(step => !step.uses?.startsWith('./')));
  assert.deepEqual([...new Set(Object.values(queue.jobs).flatMap(job => job.steps.filter(step => step.uses?.startsWith('./')).map(step => step.uses)))], ['./.github/actions/release-archives'], 'the one local action, whose own actions are pinned (above)');
  assert.equal(queue.env.npm_config_fetch_retries, ci.env.npm_config_fetch_retries, 'its installs retry as ci.yml\'s do');
  assert.deepEqual(queue.env, ci.env);
  // The workflow's env: reaches every job, the sign jobs' actions too (node, beside the OIDC token): registry retry settings only,
  // so a NODE_OPTIONS or the like added to ci.yml's (which this one copies) can't load code there.
  for (const key of Object.keys(queue.env)) assert.match(key, /^(npm|pnpm)_config_fetch_/, `${key} would reach a sign job`);
});

test('each sign job signs every archive, packed.json and the tree of its cut, as its pack job kept them, and runs nothing else', () => {
  const job = queue.jobs[SIGN_JOB];
  assert.equal(job['runs-on'], 'ubuntu-latest', '--deny-self-hosted-runners: a GitHub-hosted runner');
  for (const { cut, pack, sign } of CUTS) {
    const job = queue.jobs[sign];
    // Exactly these keys: a container: or services: image would run beside the OIDC token, an env: or defaults: of its own would
    // reach the signing steps (the workflow's env: reaches them too, and holds registry retry settings only: above), and strategy:
    // would sign more than once.
    assert.deepEqual(Object.keys(job).sort(), ['if', 'needs', 'permissions', 'runs-on', 'steps', 'timeout-minutes']);
    for (const step of job.steps) assert.deepEqual(Object.keys(step).filter(key => !['uses', 'with'].includes(key)), [], 'a step is an action and its inputs: no env:, run:, shell: or if:');
    assert.equal(job.needs, pack, 'it starts once its own cut is kept, whatever the other cuts\' jobs do');
    assert.equal(job.if, `needs.${pack}.outputs.tree != ''`, 'no cut, nothing to sign');
    assert.equal(job['runs-on'], queue.jobs[SIGN_JOB]['runs-on'], 'a GitHub-hosted runner, as release-sign\'s');
    // No checkout, no setup, no run step: nothing of the repository's or the registry's runs beside the OIDC token.
    assert.deepEqual(job.steps.map(step => step.uses?.replace(/@.*$/, '') ?? `run ${step.run}`), ['actions/download-artifact', 'actions/attest-build-provenance']);
    pinned(job.steps);
    assert.equal(job.steps[1].uses, 'actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8', 'v4.2.2');
    assert.deepEqual(job.steps[0].with, { 'artifact-ids': `\${{ needs.${pack}.outputs.archives-id }}`, 'merge-multiple': true, path: 'archives' }, 'by id: an upload over it after its pack job ended is another artifact, and the download fails');
    assert.deepEqual(job.steps[1].with, { 'subject-path': 'archives/packages/*.tgz\narchives/packed.json\narchives/tree\n' }, 'what release-prebuilt.mjs checks the signature of');
    const keeps = queue.jobs[pack].steps.filter(step => /^actions\/upload-artifact@/.test(step.uses ?? ''));
    assert.deepEqual(keeps.map(step => step.id), ['keep'], 'one cut a job');
    assert.deepEqual(queue.jobs[pack].outputs, { date: '${{ steps.date.outputs.date }}', previous: '${{ steps.cut.outputs.previous }}', running: '${{ steps.running.outputs.running }}', 'running-date': '${{ steps.running.outputs.running-date }}', tree: `\${{ steps.${cut}.outputs.tree }}`, 'archives-id': '${{ steps.keep.outputs.artifact-id }}' });
  }
});
const what = step => step.uses ? `uses ${step.uses.replace(/@.*$/, '')}${step.with?.stage ? ` ${step.with.stage}` : ''}` : `run ${step.run.trim().split('\n').at(-1)}`;

test('the merge queue cuts its own commit and keeps that cut\'s archives, named for its tree, on a GitHub-hosted runner, from the lockfile alone, without holding any merge', () => {
  const job = queue.jobs['release-archives'];
  assert.equal(job['runs-on'], 'ubuntu-latest', 'the bytes npm gets are made on a GitHub-hosted runner, as the release\'s own build');
  for (const { pack } of CUTS) {
    assert.equal(queue.jobs[pack].if, undefined, 'its workflow runs in the merge queue only');
    assert.equal(queue.jobs[pack].needs, undefined, 'each cut is packed from the run\'s start, beside the others');
    assert.equal(queue.jobs[pack]['runs-on'], job['runs-on'], 'each cut\'s bytes on the runner release-archives\' are made on');
    for (const [name, other] of Object.entries(ci.jobs)) assert.ok(![other.needs ?? []].flat().includes(pack), `${name} does not wait for it`);
    // The first cut, as release-cut.yml makes it, is where the other two start: the same steps to it, the same day and the same reads.
    assert.deepEqual(queue.jobs[pack].steps.slice(0, 6), job.steps.slice(0, 6), `${pack} cuts the commit first as release-archives does`);
  }
  // Every step, in order. A step that installs anything fresh from the registry (verify:packages without --pack-only, verify:source,
  // a smoke) is not among them: it would run on the runner that makes the archives. What runs is the lockfile's (the build tools,
  // installed with --ignore-scripts), and none of it holds an OIDC token: the sign jobs sign.
  assert.deepEqual(job.steps.map(what), [
    'uses actions/checkout',
    'uses actions/setup-node',
    `run npm install --global npm@11.21.0 "pnpm@$(node -p "require('./package.json').packageManager.replace(/^pnpm@/, '')")" --ignore-scripts`,
    'run echo "date=$(date -u +%F)" >> "$GITHUB_OUTPUT"',
    'run node scripts/release-cut.mjs --running-cut >> "$GITHUB_OUTPUT"',
    'run node scripts/release-cut.mjs --local --sha "$GITHUB_SHA" --date "$CUT_DATE" --running "$RUNNING" --running-date "$RUNNING_DATE" >> "$GITHUB_OUTPUT"',
    'run git checkout -q --detach "$RELEASE_TAG"',
    'uses ./.github/actions/release-archives pack',
    'uses actions/upload-artifact',
  ]);
  const at = pattern => job.steps.findIndex(step => pattern.test(step.run ?? step.uses ?? ''));
  assert.equal(job.steps[at(/^actions\/checkout@/)].with['fetch-depth'], 0, 'the tags and main, as release-cut.yml has them');
  assert.equal(job.steps.filter(step => /^actions\/setup-node@/.test(step.uses ?? '')).every(step => step.with.cache === undefined), true, 'no dependency cache, as the publish job');
  const cut = job.steps[at(/release-cut\.mjs --local --sha/)];
  assert.equal(cut.id, 'cut');
  assert.equal(cut.env.CUT_DATE, '${{ steps.date.outputs.date }}', 'dated as release-smoke cuts it again');
  // release-cut.yml's run in progress: its commit's release is tagged here first (cutRunning), so the cuts are on it as on GitHub.
  const running = job.steps[at(/release-cut\.mjs --running-cut/)];
  assert.equal(running.id, 'running');
  assert.deepEqual(running.env, { GH_TOKEN: '${{ github.token }}' });
  assert.equal(running.if, undefined);
  assert.equal(cut.env.RUNNING, '${{ steps.running.outputs.running }}');
  assert.equal(cut.env.RUNNING_DATE, '${{ steps.running.outputs.running-date }}', 'that release dated as that run cut it, though it tags after midnight');
  assert.ok(at(/release-cut\.mjs --running-cut/) < at(/release-cut\.mjs --local --sha/), 'read before the first cut');
  const checkout = at(/^git checkout -q --detach "\$RELEASE_TAG"$/);
  const build = at(/^\.\/\.github\/actions\/release-archives$/);
  const upload = at(/^actions\/upload-artifact@[0-9a-f]{40}$/);
  for (const step of [checkout, build, upload]) assert.equal(job.steps[step].if, "steps.cut.outputs.skip != 'true'");
  assert.deepEqual(job.steps[build].with, { version: '${{ steps.cut.outputs.tag }}', stage: 'pack' });
  const kept = job.steps[upload].with;
  assert.equal(kept.name, `${artifactName('${{ steps.cut.outputs.tree }}')}`, 'release-prebuilt.mjs\'s artifactName');
  assert.equal(kept.path, KEPT_RELEASE, 'all of .release/ but the unpacked source export');
  assert.equal(kept['include-hidden-files'], true, 'upload-artifact skips a path that starts with a dot otherwise');
  assert.equal(kept['if-no-files-found'], 'error');
  assert.equal(JOB, 'release-archives', 'the job release-prebuilt.mjs waits for, and takes the archives of only as it kept them');
});

// The pack job of a later cut: the first cut's steps (above), its own cut, then a clean checkout of it, its build and its upload under
// its own prefix, each only when that cut cut something.
const laterCut = (cut, id) => {
  const { steps } = queue.jobs[cut.pack];
  assert.deepEqual(steps.slice(6).map(what), [`run ${steps[6].run.trim().split('\n').at(-1)}`, 'run git clean -ffdxq', 'uses ./.github/actions/release-archives pack', 'uses actions/upload-artifact']);
  assert.equal(steps[6].id, id);
  assert.equal(steps[6].if, "steps.cut.outputs.skip != 'true'", 'nothing to release, nothing to cut again');
  assert.equal(steps[7].run, 'git checkout -q --force --detach "$RELEASE_TAG"\ngit clean -ffdxq\n');
  assert.equal(steps[7].env.RELEASE_TAG, `\${{ steps.${id}.outputs.tag }}`);
  for (const step of steps.slice(7)) assert.equal(step.if, `steps.${id}.outputs.tag != ''`, 'only when the cut cut something');
  assert.deepEqual(steps[8].with, { version: `\${{ steps.${id}.outputs.tag }}`, stage: 'pack' });
  assert.equal(steps[9].id, 'keep');
  const first = queue.jobs[JOB].steps.find(step => step.id === 'keep').with;
  assert.deepEqual(steps[9].with, { ...first, name: artifactName(`\${{ steps.${id}.outputs.tree }}`, cut) }, 'under its own prefix: the artifact names the jobs that made it');
  return steps[6];
};

// release-cut.yml folds the commits before a push into its release, or has released them alone, depending on when they were pushed.
test('the merge queue also packs the cut that releases each commit before its own alone first, beside the first, from a clean tree, under that tree\'s name', () => {
  const cut = CUTS.find(each => each.cut === 'alone');
  assert.deepEqual(cut, { cut: 'alone', pack: 'release-archives-alone', sign: 'release-sign-alone', smoke: 'release-smoke-alone', prefix: 'alone-' });
  const alone = laterCut(cut, 'alone');
  assert.equal(alone.run, 'git tag -d "$RELEASE_TAG" > /dev/null\nnode scripts/release-cut.mjs --local --alone --sha "$GITHUB_SHA" --date "$CUT_DATE" >> "$GITHUB_OUTPUT"\n', 'the first cut\'s tag goes first: the second cut may make the same version');
  assert.deepEqual(alone.env, { RELEASE_TAG: '${{ steps.cut.outputs.tag }}', CUT_DATE: '${{ steps.date.outputs.date }}' });
});

// beta.177: the commits before it were on main, unreleased, when the queue cut it, and release-cut.yml released them together first.
test('the merge queue also packs the cut that releases the commits before it together first, on the first cut\'s release, beside the first, from a clean tree', () => {
  const cut = CUTS.find(each => each.cut === 'after');
  assert.deepEqual(cut, { cut: 'after', pack: 'release-archives-after', sign: 'release-sign-after', smoke: 'release-smoke-after', prefix: 'after-' });
  const after = laterCut(cut, 'after');
  assert.equal(after.run, 'node scripts/release-cut.mjs --local --after --sha "$GITHUB_SHA" --date "$CUT_DATE" --previous "$PREVIOUS" >> "$GITHUB_OUTPUT"');
  assert.deepEqual(after.env, { CUT_DATE: '${{ steps.date.outputs.date }}', PREVIOUS: '${{ steps.cut.outputs.previous }}' }, 'the first cut\'s tag goes first (--previous): on the first cut\'s release');
});

test('the merge queue smokes each cut\'s archives in a job of its own, once that cut is kept, and keeps its receipts alone', () => {
  assert.equal(SMOKE_JOB, 'release-smoke');
  const receiptPaths = `${RECEIPT_FILES.map(file => `.release/${file}`).join('\n')}\n`;
  const install = queue.jobs[SMOKE_JOB].steps.slice(0, 3);
  for (const cut of CUTS) {
    const { pack, smoke } = cut;
    const job = queue.jobs[smoke];
    const out = name => `\${{ needs.${pack}.outputs.${name} }}`;
    assert.equal(job.needs, pack, 'it starts once its cut is kept, and runs nothing on that runner');
    assert.equal(job.if, `needs.${pack}.outputs.tree != ''`, 'no cut, nothing to smoke');
    const steps = job.steps;
    assert.deepEqual(steps.slice(0, 3), install);
    const later = cut.cut === 'cut' ? [] : [steps[4].run.trim().split('\n').at(-1)];
    assert.deepEqual(steps.slice(3).map(what), [
      'run node scripts/release-cut.mjs --local --sha "$GITHUB_SHA" --date "$CUT_DATE" --running "$RUNNING" --running-date "$RUNNING_DATE" --previous "$PREVIOUS" >> "$GITHUB_OUTPUT"',
      ...later.map(run => `run ${run}`),
      'run test "$(git rev-parse \'HEAD^{tree}\')" = "$PACKED_TREE"',
      'uses actions/download-artifact',
      'uses ./.github/actions/release-archives smoke',
      'uses actions/upload-artifact',
    ]);
    pinned(steps.filter(step => /^actions\/(?:download|upload)-artifact@/.test(step.uses ?? '')));
    // The first cut again on the day and the release its pack job cut it on, though one was tagged since; the release that job tagged
    // first, tagged here first again unless GitHub has it by now.
    assert.deepEqual(steps[3].env, { CUT_DATE: out('date'), PREVIOUS: out('previous'), RUNNING: out('running'), RUNNING_DATE: out('running-date') });
    const tag = `steps.${cut.cut}.outputs.tag`;
    const [check, download, smoked, receipts] = steps.slice(-4);
    assert.equal(check.env.PACKED_TREE, out('tree'), 'the tree its pack job packed, or the job stops');
    assert.equal(check.env.RELEASE_TAG, `\${{ ${tag} }}`);
    assert.deepEqual(download.with, { 'artifact-ids': out('archives-id'), 'merge-multiple': true, path: '.release' }, 'the archives as its pack job kept them: by id');
    assert.deepEqual(smoked.with, { version: `\${{ ${tag} }}`, stage: 'smoke' });
    assert.deepEqual(receipts.with, { name: receiptName(out('tree'), cut), path: receiptPaths, 'include-hidden-files': true, 'if-no-files-found': 'error', 'retention-days': 3, overwrite: true }, 'its receipts, and none of the archives: release.yml takes the bytes from the pack job only');
    for (const step of steps) assert.equal(step.if, undefined, 'the job runs only for a cut');
    if (cut.cut === 'cut') assert.match(check.run, /^git checkout -q --detach "\$RELEASE_TAG"\n/);
    else {
      assert.match(check.run, /^git checkout -q --force --detach "\$RELEASE_TAG"\ngit clean -ffdxq\n/, 'a clean tree for a later cut');
      assert.equal(steps[4].id, cut.cut);
      for (const key of ['RUNNING', 'RUNNING_DATE']) assert.equal(steps[4].env[key], undefined, 'the first cut tagged it: the later cut is on it');
      assert.equal(steps[4].env.PREVIOUS, out('previous'));
      assert.equal(steps[4].env.CUT_DATE, out('date'));
    }
  }
  assert.equal(queue.jobs['release-smoke-alone'].steps[4].run, 'git tag -d "$RELEASE_TAG" > /dev/null\nnode scripts/release-cut.mjs --local --alone --sha "$GITHUB_SHA" --date "$CUT_DATE" --previous "$PREVIOUS" >> "$GITHUB_OUTPUT"\n');
  assert.equal(queue.jobs['release-smoke-after'].steps[4].run, 'node scripts/release-cut.mjs --local --after --sha "$GITHUB_SHA" --date "$CUT_DATE" --previous "$PREVIOUS" >> "$GITHUB_OUTPUT"');
});

test('the GitHub release is published once every publish job passed, from the folded changelog, by the only job that may write the repository', () => {
  const release = jobs['github-release'];
  assert.deepEqual(needs('github-release').sort(), ['box', 'chart', 'fresh-install', 'image-release', 'pypi'], 'after npm (published, then installed fresh), PyPI, the server image, the Helm chart and the box image');
  assert.equal(release.if, jobs.publish.if);
  assert.equal(release.environment, undefined, 'no secret: the approval was given to the jobs it waits for');
  assert.deepEqual(release.permissions, { contents: 'write' });
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  for (const [name, job] of Object.entries(jobs)) if (name !== 'github-release') assert.notEqual(job.permissions?.contents, 'write', `${name} does not write the repository`);
  pinned(release.steps);
  const checkout = release.steps.find(step => /^actions\/checkout@/.test(step.uses ?? ''));
  assert.equal(checkout.with.ref, '${{ inputs.tag }}');
  assert.equal(checkout.with['persist-credentials'], false);
  assert.ok(release.steps.some(step => step.run === 'test "$(git rev-parse HEAD)" = "$GITHUB_SHA"'), 'the checkout is the provenance commit');
  const fetched = release.steps[stepAt('github-release', /^actions\/download-artifact@/)];
  assert.equal(fetched.with.name, 'release-changelog', 'the fold\'s own output, not a second fold');
  const notes = release.steps[stepAt('github-release', /^node scripts\/release-notes\.mjs /)];
  assert.match(notes.run, /--tag "\$RELEASE_TAG" --changelog "\$\{\{ runner\.temp \}\}\/changelog\/CHANGELOG\.md" --changelog-root "\$\{\{ runner\.temp \}\}\/changelog" --image "\$IMAGE:\$RELEASE_TAG" --platforms "\$PLATFORMS" --chart oci:\/\/ghcr\.io\/parcha-ai\/charts\/agentrun --advisories "\$\{\{ runner\.temp \}\}\/release-audit\/audit-advisories\.md" --advisories-url "\$\{\{ github\.server_url \}\}\/\$\{\{ github\.repository \}\}\/actions\/runs\/\$\{\{ github\.run_id \}\}" --out "\$\{\{ runner\.temp \}\}\/notes\.md"/);
  // The advisories are the verify job's audit report (report only there: the release does not stop on them).
  assert.ok(release.steps.some(step => /^actions\/download-artifact@/.test(step.uses ?? '') && step.with?.name === 'release-audit' && step.with.path === '${{ runner.temp }}/release-audit'));
  const gate = jobs.verify.steps;
  assert.equal(gate.find(step => /^node scripts\/release-preflight\.mjs /.test(step.run ?? '')).env.AGENTRUN_AUDIT, 'report');
  assert.ok(gate.some(step => step.with?.name === 'release-audit' && step.with.path === '.release/audit-advisories.md' && step.with['if-no-files-found'] === 'error'));
  assert.match(notes.run, new RegExp(`--chart ${jobs.chart.env.CHART.replace(/[./]/g, '\\$&')}/agentrun `), 'the chart the chart job pushed');
  assert.equal(fetched.with.path, '${{ runner.temp }}/changelog');
  assert.equal(release.env.IMAGE, jobs.image.env.IMAGE, 'the image the image job built');
  assert.equal(release.env.PLATFORMS, jobs.image.strategy.matrix.include.map(entry => entry.platform).join(','), 'its platforms, as the image job builds them');
  const publish = release.steps[stepAt('github-release', /^node scripts\/release-github\.mjs /)];
  assert.ok(stepAt('github-release', /^node scripts\/release-notes\.mjs /) < stepAt('github-release', /^node scripts\/release-github\.mjs /));
  assert.equal(publish.run, 'node scripts/release-github.mjs --tag "$RELEASE_TAG" --notes "${{ runner.temp }}/notes.md"');
  assert.equal(publish.env.GH_TOKEN, '${{ github.token }}');
  assert.doesNotMatch(raw, /gh release create|git tag|git push/, 'nothing creates or moves a tag');
});

test('the release reads no Slack secrets or variables', () => {
  assert.equal(jobs.slack, undefined);
  assert.doesNotMatch(raw, /SLACK_|slack\.com|release-slack/, 'the person who cut the release posts its summary (docs/releasing.md)');
});

test('Discord reads the published URL and can fail without failing the release', () => {
  const { steps } = jobs['github-release'];
  const published = stepAt('github-release', /^node scripts\/release-github\.mjs /);
  const announced = stepAt('github-release', /^node scripts\/discord-community\.mjs release /);
  assert.ok(announced > published);
  assert.equal(steps[announced].env.RELEASE_URL, `\${{ steps.${steps[published].id}.outputs.url }}`);
  assert.equal(steps[announced].env.DISCORD_WEBHOOK_URL, '${{ secrets.DISCORD_RELEASES_WEBHOOK_URL }}');
  assert.equal(steps[announced].env.DISCORD_RELEASE_EDITOR_API_KEY, '${{ secrets.DISCORD_RELEASE_EDITOR_API_KEY }}');
  assert.equal(steps[announced].env.DISCORD_RELEASE_EDITOR_AGENT_ID, '${{ vars.DISCORD_RELEASE_EDITOR_AGENT_ID }}');
  assert.match(steps[announced].run, /\$RUNNER_TEMP\/changelog/);
  assert.equal(steps[announced]['continue-on-error'], true);
});

test('the website import pull request is opened after the GitHub release with the website App\'s token, and never fails or blocks the release', async () => {
  const site = jobs.website;
  assert.deepEqual(needs('website').sort(), ['fresh-install', 'github-release'], 'after the packages are published and installed fresh, and the GitHub prerelease is out');
  assert.equal(site.if, jobs.publish.if);
  assert.equal(site['continue-on-error'], true, 'its failure leaves the run green');
  assert.equal(site.environment, undefined);
  assert.deepEqual(site.permissions, { contents: 'read' }, 'the App token writes the website; this run\'s token only reads');
  pinned(site.steps);
  // The App is configured: both, or the job says so and stops, green.
  const check = site.steps[0];
  assert.equal(check.id, 'app');
  assert.equal(check.env.APP_ID, '${{ vars.WEBSITE_APP_ID }}');
  assert.equal(check.env.APP_KEY, '${{ secrets.WEBSITE_APP_PRIVATE_KEY }}');
  for (const [env, ready, notice] of [[{}, 'false', true], [{ APP_ID: '1' }, 'false', true], [{ APP_KEY: 'k' }, 'false', true], [{ APP_ID: '1', APP_KEY: 'k' }, 'true', false]]) {
    const dir = await mkdtemp(join(tmpdir(), 'agentrun-website-check-'));
    try {
      const out = join(dir, 'output');
      await writeFile(out, '');
      const { stdout } = await exec('bash', ['-e', '-c', check.run], { env: { PATH: process.env.PATH, GITHUB_OUTPUT: out, ...env } });
      assert.equal((await readFile(out, 'utf8')).trim(), `ready=${ready}`, JSON.stringify(env));
      if (notice) assert.equal(stdout.trim(), '::notice::website import skipped: WEBSITE_APP_ID / WEBSITE_APP_PRIVATE_KEY unset');
      else assert.equal(stdout.trim(), '');
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  for (const step of site.steps.slice(1)) assert.equal(step.if, "steps.app.outputs.ready == 'true'", `${step.name ?? step.uses} runs only with the App configured`);
  const token = site.steps.find(step => /^actions\/create-github-app-token@[0-9a-f]{40}$/.test(step.uses ?? ''));
  assert.ok(token, 'the App token, pinned by commit');
  // The App is installed on more repositories than the website: the token names the website alone, and only the two writes it makes.
  assert.equal(token.with.owner, 'Parcha-ai');
  assert.equal(token.with.repositories, 'agentrun-website', 'the token is scoped to the website repository alone');
  const permissions = Object.fromEntries(Object.entries(token.with).filter(([key]) => key.startsWith('permission-')));
  assert.deepEqual(permissions, { 'permission-contents': 'write', 'permission-pull-requests': 'write' }, 'push the branch, open the pull request, nothing else');
  assert.deepEqual(token.with, { 'app-id': '${{ vars.WEBSITE_APP_ID }}', 'private-key': '${{ secrets.WEBSITE_APP_PRIVATE_KEY }}', owner: 'Parcha-ai', repositories: 'agentrun-website', ...permissions });
  const checkouts = site.steps.filter(step => /^actions\/checkout@/.test(step.uses ?? ''));
  const agentrun = checkouts.find(step => step.with.path === 'agentrun');
  assert.equal(agentrun.with.ref, '${{ inputs.tag }}');
  assert.equal(agentrun.with['fetch-depth'], 0, 'every tag and commit, which the import reads');
  assert.equal(agentrun.with['persist-credentials'], false);
  assert.ok(site.steps.some(step => step['working-directory'] === 'agentrun' && step.run === 'test "$(git rev-parse HEAD)" = "$GITHUB_SHA"'), 'the checkout is the provenance commit');
  const web = checkouts.find(step => step.with.path === 'website');
  assert.deepEqual(web.with, { repository: 'Parcha-ai/agentrun-website', ref: 'main', path: 'website', token: `\${{ steps.${token.id}.outputs.token }}` });
  const imported = site.steps.find(step => /import-content\.py/.test(step.run ?? ''));
  assert.equal(imported['working-directory'], 'website');
  assert.equal(imported.run, 'python3 scripts/import-content.py "$RELEASE_TAG" --release-tag "$RELEASE_TAG" --repo "$GITHUB_WORKSPACE/agentrun"');
  const opened = site.steps.find(step => /release-website\.mjs/.test(step.run ?? ''));
  assert.equal(opened.run, 'node agentrun/scripts/release-website.mjs --tag "$RELEASE_TAG" --website website');
  assert.equal(opened.env.GH_TOKEN, `\${{ steps.${token.id}.outputs.token }}`);
  assert.equal(opened.env.APP_SLUG, `\${{ steps.${token.id}.outputs.app-slug }}`);
  const at = pattern => site.steps.findIndex(step => pattern.test(step.run ?? step.uses ?? ''));
  assert.ok(at(/^actions\/create-github-app-token@/) < at(/import-content\.py/) && at(/import-content\.py/) < at(/release-website\.mjs/));
});

test('anyone who can dispatch the workflow can release: no actor check; the npm-release environment\'s reviewers approve', () => {
  assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
  assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs), ['tag']);
  const actors = raw.split('\n').filter(line => /github\.(actor|triggering_actor)|github\.event\.sender/.test(line));
  assert.ok(actors.length > 0);
  for (const line of actors) assert.match(line.trim(), /^username: \$\{\{ github\.actor \}\}$/, 'the actor only logs in to the registry');
  for (const [name, job] of Object.entries(jobs)) {
    assert.doesNotMatch(String(job.if ?? ''), /actor|sender/, `${name} runs for anyone`);
    for (const step of job.steps ?? []) assert.doesNotMatch(String(step.if ?? ''), /actor|sender/, `a step of ${name} runs for anyone`);
  }
  const held = Object.keys(jobs).filter(name => jobs[name].environment !== undefined);
  for (const name of held) assert.equal(jobs[name].environment, 'npm-release', `${name}'s approval is the environment's`);
});

// export-source.mjs writes the reviewed source twice: unpacked under .release/agentrun-dsl-source/ (about 7,000 files) and as the
// tarball beside it. Nothing reads the unpacked copy after the export: verify-source.mjs checks the tarball against the export
// receipt and extracts it into a directory of its own. Every artifact that carries .release/ leaves the copy out, so each upload
// and download of the archives moves a few dozen files, not thousands; the tarball stays in.
test('the release artifacts leave out the unpacked source export: after the export only its tarball is read', () => {
  const uploads = [
    workflow.jobs.verify.steps.find(step => step.with?.name === 'release-verified'),
    ...CUTS.flatMap(cut => queue.jobs[cut.pack].steps.filter(step => /^actions\/upload-artifact@[0-9a-f]{40}$/.test(step.uses ?? ''))),
  ];
  assert.equal(uploads.length, 4, 'the verified archives, and the queue\'s archives of each cut');
  for (const step of uploads) assert.equal(step.with.path, KEPT_RELEASE, step.name);
  const source = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const verifySource = source('scripts/verify-source.mjs');
  assert.match(verifySource, /assert\.equal\(sourceReceipt\.archive\.path, '\.release\/agentrun-dsl-source\.tar\.gz'\);/, 'verify-source reads the tarball');
  assert.match(verifySource, /\['-xzf', archive, '--no-same-owner', '--no-same-permissions', '-C', temporary\]/, 'and extracts it into its own directory');
  assert.doesNotMatch(verifySource, /join\((?:root|release), 'agentrun-dsl-source'\)/, 'never the unpacked copy under .release/');
  // Nothing else names the unpacked copy: the workflows, the actions and the scripts, but the one that writes it and the one that
  // checks the tarball (whose entries sit under that name), and the uploads' exclusion line.
  const files = [
    ...readdirSync(new URL('../.github/workflows/', import.meta.url)).filter(name => name.endsWith('.yml')).map(name => `.github/workflows/${name}`),
    ...readdirSync(new URL('../.github/actions/', import.meta.url)).map(name => `.github/actions/${name}/action.yml`),
    ...readdirSync(new URL('./', import.meta.url)).filter(name => name.endsWith('.mjs') && !name.endsWith('.test.mjs') && !['export-source.mjs', 'verify-source.mjs'].includes(name)).map(name => `scripts/${name}`),
  ];
  for (const file of files) {
    const text = source(file).split('\n').filter(line => line.trim() !== '!.release/agentrun-dsl-source/**').join('\n');
    assert.doesNotMatch(text, /agentrun-dsl-source(?!\.tar\.gz)/, `${file} reads no unpacked source export`);
  }
});
