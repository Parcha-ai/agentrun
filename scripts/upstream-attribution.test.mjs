// The attribution and boundary rules for packages that carry vercel-labs/durable-harness code: the real package passes,
// and each planted break goes red.
import assert from 'node:assert/strict';
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readdir } from 'node:fs/promises';
import { ALLOWED_IMAGES, ALLOWED_MARKS, attributionProblems, boundaryProblems, carriesUpstream, NOTICE_LINE, shippedBy, specifiersOf, svgHasMark, UPSTREAM, UPSTREAM_FILE } from './upstream-attribution.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const packageDir = join(root, 'packages', 'run-adapters');
const scratch = await mkdtemp(join(tmpdir(), 'agentrun-attribution-'));
after(() => rm(scratch, { recursive: true, force: true }));

/** A packed-shape copy of the real package's attribution files, with a dist file, to plant breaks in. */
let made = 0;
async function packed(plant = async () => {}) {
  const dir = join(scratch, `p${made += 1}`);
  await mkdir(join(dir, 'dist'), { recursive: true });
  for (const name of ['NOTICE', 'LICENSE', 'package.json', UPSTREAM_FILE]) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await cp(join(packageDir, name), join(dir, name));
  }
  await writeFile(join(dir, 'dist', 'index.js'), "import { submitParameters } from '@parcha/agentrun-dsl';\nexport const x = 1;\n");
  await writeFile(join(dir, 'README.md'), '# @parcha/agentrun-kernel\n');
  await plant(dir);
  return dir;
}
const edit = async (file, change) => writeFile(file, change(await readFile(file, 'utf8')));
const editUpstream = (dir, change) => edit(join(dir, UPSTREAM_FILE), (text) => JSON.stringify(change(JSON.parse(text)), null, 2));

test('the package as it ships passes, and it is the one package that carries upstream code', async () => {
  const manifest = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'));
  assert.deepEqual(await attributionProblems(packageDir, { shipped: shippedBy(manifest) }), []);
  assert.deepEqual(await attributionProblems(await packed()), []);
  assert.equal(await carriesUpstream(packageDir), true);
  assert.equal(await carriesUpstream(join(root, 'packages', 'dsl')), false);
});

test("NOTICE says upstream's copyright line verbatim, the one at the pinned commit", async () => {
  assert.match(NOTICE_LINE, /, Copyright 2026 Vercel Inc\., licensed under the Apache License 2\.0\.$/);
  assert.equal(UPSTREAM.commit, 'ea8aa4060cf4fb8cd39737ce8ab21c4e0f40c741');
  const upstream = JSON.parse(await readFile(join(packageDir, UPSTREAM_FILE), 'utf8'));
  assert.deepEqual([upstream.repo, upstream.commit, upstream.copyright, upstream.license, upstream.notice], [UPSTREAM.repo, UPSTREAM.commit, UPSTREAM.copyright, 'Apache-2.0', null]);
});

test('each planted break goes red', async () => {
  const cases = {
    'a missing NOTICE': async (dir) => rm(join(dir, 'NOTICE')),
    'a missing LICENSE': async (dir) => rm(join(dir, 'LICENSE')),
    'a missing UPSTREAM.json': async (dir) => rm(join(dir, UPSTREAM_FILE)),
    'a NOTICE with another year': async (dir) => edit(join(dir, 'NOTICE'), (text) => text.replace('Copyright 2026 Vercel Inc.', 'Copyright 2025 Vercel Inc.')),
    'an UPSTREAM.json that claims a NOTICE': async (dir) => edit(join(dir, UPSTREAM_FILE), (text) => text.replace('"notice": null', '"notice": "NOTICE"')),
    'an UPSTREAM.json at another commit': async (dir) => edit(join(dir, UPSTREAM_FILE), (text) => text.replace(UPSTREAM.commit, '0'.repeat(40))),
    'a copied file recorded without its blob': async (dir) => editUpstream(dir, (u) => ({ ...u, files: { ...u.files, 'src/a.ts': { upstream: 'packages/x/src/a.ts' } } })),
    'a pristine upstream copy shipped': async (dir) => { await mkdir(join(dir, 'vendor/durable-harness/upstream/packages'), { recursive: true }); await writeFile(join(dir, 'vendor/durable-harness/upstream/packages/a.ts'), 'x'); },
    'a dependency on @workflow/world': async (dir) => edit(join(dir, 'package.json'), (text) => JSON.stringify({ ...JSON.parse(text), dependencies: { '@workflow/world': '5.0.5' } })),
    'a peer on @vercel/sandbox': async (dir) => edit(join(dir, 'package.json'), (text) => JSON.stringify({ ...JSON.parse(text), peerDependencies: { '@vercel/sandbox': '*' } })),
    'an import of @vercel/agent-runs': async (dir) => writeFile(join(dir, 'dist', 'runs.js'), "const r = await import('@vercel/agent-runs');\n"),
    'a require of @workflow/world-local': async (dir) => writeFile(join(dir, 'dist', 'w.cjs'), "const w = require('@workflow/world-local');\n"),
    'a Vercel mark in the README': async (dir) => writeFile(join(dir, 'README.md'), 'Runs in a Vercel Sandbox.\n'),
    'a mark in a compiled comment': async (dir) => writeFile(join(dir, 'dist', 'c.js'), '// through the AI Gateway\nexport {};\n'),
    'a logo image': async (dir) => writeFile(join(dir, 'dist', 'logo.png'), 'x'),
    'an SVG file': async (dir) => writeFile(join(dir, 'dist', 'mark.svg'), '<svg/>'),
    'SVG markup in a page': async (dir) => writeFile(join(dir, 'dist', 'page.html'), '<html><svg viewBox="0 0 1 1"></svg></html>'),
    'a Vercel header in a file that was not copied': async (dir) => writeFile(join(dir, 'dist', 'own.js'), '// Copyright 2026 Vercel Inc. Licensed under the Apache License, Version 2.0.\nexport {};\n'),
  };
  for (const [name, plant] of Object.entries(cases)) {
    const problems = await attributionProblems(await packed(plant));
    assert.ok(problems.length > 0, `${name} was not caught`);
  }
});

test('a copied file may keep its header, which names Vercel, and only in its first lines', async () => {
  const header = '// Copyright 2026 Vercel Inc. Licensed under the Apache License, Version 2.0; see LICENSE in this package.\n// From github.com/vercel-labs/durable-harness, packages/harness-process/src/tail.ts at ea8aa4060c (UPSTREAM.json records its blob and sha256).\n// Changed by Parcha, 2026-10-27: imports.\n';
  const recorded = async (dir) => {
    await editUpstream(dir, (u) => ({ ...u, files: { 'src/tail.ts': { upstream: 'packages/harness-process/src/tail.ts', blob: 'a'.repeat(40), sha256: 'b'.repeat(64) } } }));
    await writeFile(join(dir, 'dist', 'tail.js'), `${header}export const tail = 1;\n`);
  };
  assert.deepEqual(await attributionProblems(await packed(recorded)), []);
  const late = await packed(async (dir) => { await recorded(dir); await writeFile(join(dir, 'dist', 'tail.js'), `${header}export const tail = 1;\n// a later line naming Vercel\n`); });
  assert.deepEqual(await attributionProblems(late), ['dist/tail.js:5 names Vercel or one of its marks']);
});

test('the specifier scan reads static, dynamic, re-exported and required modules', () => {
  assert.deepEqual(specifiersOf("import a from 'x';\nexport { b } from \"y/z\";\nconst c = await import('w');\nconst d = require('v');\nimport 'side';\n").sort(), ['side', 'v', 'w', 'x', 'y/z']);
});

test('the boundary rules hold on every package: English is not a mark, a listed allowance must still be there, and a copied header needs UPSTREAM.json', async () => {
  const bare = async (plant) => {
    const dir = join(scratch, `b${made += 1}`);
    await mkdir(join(dir, 'dist'), { recursive: true });
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: '@parcha/x', files: ['dist'] }));
    await writeFile(join(dir, 'dist', 'index.js'), '// the agent runs the trial itself\nexport {};\n');
    await plant(dir);
    return dir;
  };
  assert.deepEqual(await boundaryProblems(await bare(async () => {})), []);
  const header = '// Copyright 2026 Vercel Inc. Licensed under the Apache License, Version 2.0; see LICENSE in this package.\n// From github.com/vercel-labs/durable-harness, packages/harness-process/src/tail.ts at ea8aa4060c (UPSTREAM.json records its blob and sha256).\n';
  const forgot = await bare((dir) => writeFile(join(dir, 'dist', 'tail.js'), `${header}export const tail = 1;\n`));
  assert.ok((await boundaryProblems(forgot)).some((p) => /copied-file header, and no UPSTREAM.json/.test(p)), 'copied code without its provenance fails closed');
  const mention = (dir) => writeFile(join(dir, 'dist', 'c.js'), '// MCP clients (Eve, Vercel AI SDK) reject such schemas\n');
  assert.deepEqual(await boundaryProblems(await bare(mention), { allow: [['dist/c.js', 'Vercel AI SDK', 1, 'why']] }), []);
  assert.equal((await boundaryProblems(await bare(mention))).length, 1, 'unlisted, it is a mark');
  assert.deepEqual(await boundaryProblems(await bare(async () => {}), { allow: [['dist/c.js', 'Vercel AI SDK', 1, 'why']] }), ['allowed mark dist/c.js "Vercel AI SDK": 0 found, 1 allowed'], 'a stale allowance fails');
  const third = (dir) => writeFile(join(dir, 'dist', 'c.js'), '// Vercel AI SDK\n// Vercel AI SDK, again\n');
  assert.deepEqual(await boundaryProblems(await bare(third), { allow: [['dist/c.js', 'Vercel AI SDK', 1, 'why']] }), ['allowed mark dist/c.js "Vercel AI SDK": 2 found, 1 allowed'], 'one mention more than allowed fails');
  const more = (dir) => writeFile(join(dir, 'dist', 'c.js'), '// Vercel AI SDK, and the AI Gateway\n');
  assert.equal((await boundaryProblems(await bare(more), { allow: [['dist/c.js', 'Vercel AI SDK', 1, 'why']] })).length, 2, 'an allowance covers its literal only');
  assert.ok((await boundaryProblems(await bare((dir) => writeFile(join(dir, 'dist', 'logo.png'), 'x')))).length > 0, 'an image ships on no package');
  const image = (dir) => writeFile(join(dir, 'dist', 'logo.svg'), '<svg><rect width="10" height="10"/></svg>');
  assert.deepEqual(await boundaryProblems(await bare(image), { allowImages: [['dist/logo.svg', 'why']] }), [], 'a reviewed image at its exact path ships');
  assert.deepEqual(await boundaryProblems(await bare(async () => {}), { allowImages: [['dist/logo.svg', 'why']] }), ['allowed image dist/logo.svg: 0 found, 1 allowed'], 'a stale image allowance fails');
  const markedImage = (dir) => writeFile(join(dir, 'dist', 'logo.svg'), '<svg><text>Vercel</text></svg>');
  assert.deepEqual(await boundaryProblems(await bare(markedImage), { allowImages: [['dist/logo.svg', 'why']] }), ['dist/logo.svg: an SVG with a Vercel mark'], 'an allowed SVG still cannot carry a Vercel mark');
  assert.ok(Object.values(ALLOWED_MARKS).flat().every(([, , count, why]) => Number.isInteger(count) && count > 0 && typeof why === 'string' && why.length > 0), 'each allowance has a count and says why');
  assert.ok(Object.values(ALLOWED_IMAGES).flat().every(([, why]) => typeof why === 'string' && why.length > 0), 'each image allowance says why');
  // Any package may draw an SVG; none may draw Vercel's mark in one.
  const svgIn = (svg) => async (dir) => writeFile(join(dir, 'dist', 'images.js'), `export const image = \`${svg}\`;\n`);
  for (const [name, svg] of Object.entries({
    'the name': '<svg xmlns="http://www.w3.org/2000/svg"><text>Vercel</text></svg>',
    'the logo as a polygon': '<svg viewBox="0 0 76 65"><polygon points="37.59,0 75.18,65 0,65"/></svg>',
    'the logo as a path': '<svg viewBox="0 0 24 24"><path d="M12 1L24 22H0L12 1Z"/></svg>',
  })) assert.ok((await boundaryProblems(await bare(svgIn(svg)))).includes('dist/images.js: an SVG with a Vercel mark'), `an SVG with ${name} goes red`);
  for (const svg of [
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="#f6f4ee"/><text x="1" y="5">hello</text></svg>',
    '<svg viewBox="0 0 24 24"><path d="M0 2L24 2L12 22Z"/></svg>',
    '<svg viewBox="0 0 24 24"><path d="M12 1L24 4H0L12 1Z"/></svg>',
  ]) assert.equal(svgHasMark(svg), false, `${svg.slice(0, 60)} is no mark`);
});

test('every package in this tree keeps the boundary rules as it ships, and only the carrier holds copied code', async () => {
  const carriers = [];
  for (const entry of await readdir(join(root, 'packages'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, 'packages', entry.name);
    const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
    const shipped = shippedBy(manifest);
    if (await carriesUpstream(dir)) { carriers.push(entry.name); assert.deepEqual(await attributionProblems(dir, { shipped }), [], entry.name); }
    else assert.deepEqual(await boundaryProblems(dir, { shipped, allow: ALLOWED_MARKS[entry.name], allowImages: ALLOWED_IMAGES[entry.name] }), [], entry.name);
  }
  assert.deepEqual(carriers, ['run-adapters', 'run-adapters-claude-agent', 'run-adapters-codex']);
});

test("a path the manifest's files leave out with `!` does not ship, as npm leaves it out: serve's runner bundle", async () => {
  const shipped = shippedBy({ files: ['dist', '!dist/runner-bundle', 'README.md'] });
  assert.equal(shipped('dist/cli.js'), true);
  assert.equal(shipped('dist/runner-bundle/bin.js'), false);
  assert.equal(shipped('dist/runner-bundle'), false);
  assert.equal(shipped('dist/runner-bundle-other.js'), true, 'a path beside it is not under it');
  assert.equal(shipped('README.md'), true);
  // The runner's bundle holds its dependencies' code and is never packed (packages/serve/scripts/pack-stage.mjs); it holds
  // no carrier's code either (bundle-runner.mjs keeps each carrier external, and runner-bin.test.mjs checks it).
  const serve = shippedBy(JSON.parse(await readFile(join(root, 'packages', 'serve', 'package.json'), 'utf8')));
  assert.equal(serve('dist/runner-bundle/run-child.js'), false);
  assert.equal(serve('dist/runner/run-child.js'), true);
});

test("the run-end diagnostic cannot name the Vercel Sandbox provider", async () => {
  const file = 'dist/workspace/run-end-computers.js';
  const allow = ALLOWED_MARKS.serve.filter(([path]) => path === file || (path instanceof RegExp && path.test(file)));
  const dir = join(scratch, `end${made += 1}`);
  await mkdir(dirname(join(dir, file)), { recursive: true });
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: '@parcha/agentrun-serve' }));
  await writeFile(join(dir, file), 'export const diagnostic = "Vercel Sandbox";\n');
  assert.deepEqual(await boundaryProblems(dir, { allow }), [`${file}:1 names Vercel or one of its marks`]);
});

test('the eve integration allowance admits only the exact console label and two handoffs, never fork branding', async () => {
  const allow = ALLOWED_MARKS.serve.filter(([file]) => file instanceof RegExp);
  const bundle = 'const labels={eve:"Vercel eve"};\nconst edit="using Vercel eve. Read the current agent";\nconst run="using Vercel eve. Read the current agent";\n';
  const fixture = async (text = bundle, file = 'dist/console/assets/index-hash_123.js', name = '@parcha/agentrun-serve') => {
    const dir = join(scratch, `eve${made += 1}`);
    await mkdir(dirname(join(dir, file)), { recursive: true });
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name }));
    await writeFile(join(dir, file), text);
    return dir;
  };
  const problems = async (text, file) => boundaryProblems(await fixture(text, file), { allow });
  assert.deepEqual(await problems(), []);
  assert.deepEqual(await problems(bundle, 'dist/console/assets/index-another-HASH.js'), [], 'a content hash is not an attribution rule');
  assert.deepEqual(await problems(bundle.replaceAll('\n', '')), [], 'every character outside the approved literals is still scanned on minified lines');
  assert.ok((await problems(bundle + 'const extra="Vercel eve";\n')).some(p => /2 found, 1 allowed/.test(p)), 'extra uses need review');
  assert.ok((await problems(bundle.replace('const run="using Vercel eve. Read the current agent";\n', ''))).some(p => /1 found, 2 allowed/.test(p)), 'stale allowances fail');
  for (const text of [
    bundle.replace('eve:"Vercel eve"', 'eve:"Vercel eve Cloud"'),
    bundle.replace('eve:"Vercel eve"', 'eve:"Vercel eve",brand:"Vercel"'),
    bundle + 'const brand="Workflow SDK";\n',
    bundle + 'const brand="AI Gateway";\n',
    bundle + '// From github.com/vercel-labs/durable-harness\n',
    bundle + 'import "@workflow/world";\n',
    bundle + 'const logo=`<svg><polygon points="37.59,0 75.18,65 0,65"/></svg>`;\n',
  ]) assert.ok((await problems(text)).length > 0, 'unlisted branding, imports and logos remain prohibited');
  for (const file of ['README.md', 'dist/index.js', 'dist/console/other.js', 'dist/console/assets/other-hash.js']) {
    assert.ok((await problems(bundle, file)).some(p => /names Vercel/.test(p)), `no allowance for ${file}`);
  }
  const other = await fixture(bundle, undefined, '@parcha/agentrun-dsl');
  assert.ok((await boundaryProblems(other, { allow: ALLOWED_MARKS.dsl })).some(p => /names Vercel/.test(p)), 'other packages do not receive the console allowance');
});
