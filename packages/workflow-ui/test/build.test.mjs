// The build as a consumer meets it: one bundled module that imports only the packages the manifest declares (the DSL
// by its published browser subpaths), and declarations whose every specifier resolves as Node resolves it (NodeNext).
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { DSL_SUBPATHS, dslSpecifier, ROOT_CLASS, rewriteDeclaration } from '../scripts/build.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const declared = [...Object.keys(manifest.dependencies), ...Object.keys(manifest.peerDependencies)];
const SPECIFIER = /(?:\bfrom|\bimport)\s*\(?\s*["']([^"']+)["']/g;
const specifiers = text => [...text.matchAll(SPECIFIER)].map(([, specifier]) => specifier);
const packageOf = specifier => specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
const declarations = dir => readdirSync(dir).flatMap(name => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? declarations(path) : path.endsWith('.d.ts') ? [path] : [];
});

test('the entry is one module that imports only declared packages, the DSL by a published browser subpath', () => {
  const imports = specifiers(readFileSync(join(root, 'dist/index.js'), 'utf8'));
  assert.ok(imports.length > 0);
  for (const specifier of imports) {
    assert.ok(!specifier.startsWith('.') && !specifier.startsWith('@dsl/'), `dist/index.js imports ${specifier}`);
    assert.ok(declared.includes(packageOf(specifier)), `dist/index.js imports ${specifier}, which the manifest does not declare`);
    if (packageOf(specifier) === '@parcha/agentrun-dsl') assert.ok(DSL_SUBPATHS.includes(specifier.slice('@parcha/agentrun-dsl/'.length)), specifier);
  }
  assert.doesNotMatch(readFileSync(join(root, 'dist/index.js'), 'utf8'), /\bprocess\.env\b|\brequire\(/, 'nothing of Node in a browser module');
});

test('every declaration names its files with .js and the DSL by its published name, so NodeNext resolves each', () => {
  const files = declarations(join(root, 'dist'));
  assert.ok(files.some(file => file.endsWith('/dist/index.d.ts')));
  for (const file of files) {
    for (const specifier of specifiers(readFileSync(file, 'utf8'))) {
      assert.ok(!specifier.startsWith('@dsl/'), `${file} names ${specifier}`);
      if (specifier.startsWith('.')) assert.ok(specifier.endsWith('.js') && existsSync(resolve(dirname(file), specifier.replace(/\.js$/, '.d.ts'))), `${file} names ${specifier}`);
      else assert.ok(declared.includes(packageOf(specifier)) || packageOf(specifier) === 'react', `${file} names ${specifier}`);
    }
  }
});

test('a DSL subpath that is not published for a browser fails the build, naming the file', () => {
  assert.equal(dslSpecifier('@dsl/edit', 'src/a.ts'), '@parcha/agentrun-dsl/edit');
  assert.throws(() => dslSpecifier('@dsl/workflow', 'src/a.ts'), /src\/a\.ts imports @dsl\/workflow: @parcha\/agentrun-dsl publishes/);
  assert.throws(() => rewriteDeclaration('import type { A } from "@dsl/author";\n', join(root, 'dist/x.d.ts')), /imports @dsl\/author/);
  assert.equal(rewriteDeclaration('export * from "./client";\nexport type G = import("./lib/wfGraph").GraphMarks;\n', join(root, 'dist/index.d.ts')), 'export * from "./client.js";\nexport type G = import("./lib/wfGraph.js").GraphMarks;\n');
  assert.throws(() => rewriteDeclaration('export { a } from "./nowhere";\n', join(root, 'dist/x.d.ts')), /dist\/x\.d\.ts imports \.\/nowhere, which names no declaration file/);
});

test('the stylesheet scopes every rule under the root class and resets nothing of the host', () => {
  const sheet = postcss.parse(readFileSync(join(root, 'dist/styles.css'), 'utf8'));
  const selectors = [];
  sheet.walkRules(rule => { if (!/keyframes$/i.test(rule.parent?.name ?? '')) selectors.push(...rule.selectors); });
  assert.ok(selectors.length > 100);
  const outside = selectors.filter(selector => !selector.startsWith(`.${ROOT_CLASS} `) && !selector.startsWith(':where('));
  assert.deepEqual(outside, [], 'a rule outside the root class');
  assert.deepEqual(selectors.filter(selector => selector.startsWith(':where(')), [':where(:root)', ':where(.dark)'], 'only the colour defaults are unscoped, and of no specificity');
  for (const selector of ['svg.wf', '.wf .box', '.caps', '.bg-card', '.text-muted-foreground', '.\\!rounded-action', '.h-control-md', '.text-micro', '.text-wf-tool']) {
    assert.ok(selectors.includes(`.${ROOT_CLASS} ${selector}`), `${selector}, which the views draw with`);
  }
  assert.ok(!selectors.some(selector => /^\.agentrun-wf (?:html|body)\b/.test(selector)), 'no preflight');
  // The views' floating parts (ui/scoped-portal.ts) carry the same class, and a field fits its panel with no host reset.
  assert.match(readFileSync(join(root, 'src/ui/scoped-portal.ts'), 'utf8'), new RegExp(`export const ROOT_CLASS = "${ROOT_CLASS}";`));
  let reset;
  sheet.walkRules(`.${ROOT_CLASS} *, .${ROOT_CLASS} ::before, .${ROOT_CLASS} ::after`, rule => { if (rule.parent.type === 'root') reset = rule; });
  assert.ok(reset?.nodes.some(node => node.prop === 'box-sizing' && node.value === 'border-box'), 'box-sizing: border-box under the root class');
  // A host with no reset: the views' buttons draw no browser background and take their text's colour, scoped.
  assert.ok(selectors.includes(`.${ROOT_CLASS} button`), 'button defaults under the root class');
  // And its lists and text blocks: no bullets, indent or margins of the browser's, scoped, and below a utility class.
  const declared = (selector, prop) => { let value; sheet.walkRules(rule => { if (rule.selectors.includes(selector)) rule.walkDecls(prop, decl => { value = decl.value; }); }); return value; };
  for (const list of ['ul', 'ol']) {
    assert.equal(declared(`.${ROOT_CLASS} ${list}`, 'list-style'), 'none', `${list}: no bullets`);
    assert.equal(declared(`.${ROOT_CLASS} ${list}`, 'padding'), '0', `${list}: no indent`);
  }
  for (const block of ['dd', 'dl', 'p', 'h3']) assert.equal(declared(`.${ROOT_CLASS} ${block}`, 'margin'), '0', `${block}: no margin`);
  // Less motion when the user asks for it, as the console has it.
  const reduced = [];
  sheet.walkAtRules('media', rule => { if (/prefers-reduced-motion:\s*reduce/.test(rule.params)) rule.walkRules(inner => reduced.push(...inner.selectors)); });
  assert.deepEqual(reduced, [`.${ROOT_CLASS} *`, `.${ROOT_CLASS} ::before`, `.${ROOT_CLASS} ::after`], 'reduced motion, scoped');
});

test("the colour defaults are the console's tokens, in the light theme and under .dark", () => {
  const tokens = readFileSync(join(root, '../../apps/console/src/tokens.css'), 'utf8');
  const sheet = readFileSync(join(root, 'dist/styles.css'), 'utf8');
  const values = (text, block) => Object.fromEntries([...text.slice(text.indexOf(block)).split('}')[0].matchAll(/--(wf-[a-z]+): ([^;]+);/g)].map(([, name, value]) => [name, value]));
  const light = values(tokens, ':root, .light {'), dark = values(tokens, '.dark {');
  assert.equal(Object.keys(light).length, 5);
  assert.deepEqual(values(sheet, ':where(:root) {'), light);
  assert.deepEqual(values(sheet, ':where(.dark) {'), dark);
});
