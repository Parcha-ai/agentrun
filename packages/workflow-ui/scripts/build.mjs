// The package's build: one ES module bundled by esbuild (dist/index.js) and tsc's declarations (dist/**/*.d.ts), each
// made importable by a consumer that resolves as Node does (moduleResolution NodeNext), a bundler or a browser.
//
// The views' sources import each other without an extension and the DSL through the console's alias, `@dsl/<subpath>`,
// because the console compiles them from source. The build maps both. In the JS, esbuild bundles the views into one file,
// so no relative import is left, and turns each `@dsl/<subpath>` into the published `@parcha/agentrun-dsl/<subpath>`,
// left external (the workflow JSON Schema, `@dsl/../schema/workflow.schema.json`, is bundled: it is data). In the
// declarations, which tsc writes with each specifier as the source has it, each relative specifier gets the `.js` of the
// file it names (or `/index.js`) and each `@dsl/<subpath>` the published name. A subpath the DSL does not publish for a
// browser fails the build, so the package never names an entry its consumers cannot import.
//
// And dist/styles.css: Tailwind (the console's theme, src/styles/tailwind-preset.mjs) over the views' class names with no
// preflight, the graph's rules (src/styles/graph.css), and src/styles/index.css, every rule then scoped under ROOT_CLASS
// so the sheet styles the views and nothing of the host's around them.
//   node scripts/build.mjs
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
/** The DSL's entries a browser takes: each imports nothing of Node (packages/dsl/test/browser-subpaths.test.mjs). */
export const DSL_SUBPATHS = ['graph', 'edit', 'vocabulary', 'pointer-warning', 'system-one'];
const DSL = '@parcha/agentrun-dsl';
const SCHEMA = '@dsl/../schema/workflow.schema.json';

/** The published name of `@dsl/<subpath>`, or a throw naming the file for any subpath the DSL does not publish for a browser. */
export function dslSpecifier(specifier, from) {
  const subpath = specifier.slice('@dsl/'.length);
  if (!DSL_SUBPATHS.includes(subpath)) throw new Error(`${from} imports ${specifier}: ${DSL} publishes ${DSL_SUBPATHS.map(name => `./${name}`).join(', ')} for a browser, and no other subpath`);
  return `${DSL}/${subpath}`;
}

/** `text`, a declaration file at `file`, with each relative specifier naming its .js file and each `@dsl/` one the DSL's published name. */
export function rewriteDeclaration(text, file) {
  return text.replace(/((?:\bfrom|\bimport)\s*\(?\s*)(["'])([^"']+)\2/g, (whole, lead, quote, specifier) => {
    if (specifier.startsWith('@dsl/')) return `${lead}${quote}${dslSpecifier(specifier, file)}${quote}`;
    if (!specifier.startsWith('.') || /\.(?:js|json)$/.test(specifier)) return whole;
    const target = resolve(dirname(file), specifier);
    const named = existsSync(`${target}.d.ts`) ? `${specifier}.js` : existsSync(join(target, 'index.d.ts')) ? `${specifier}/index.js` : null;
    if (!named) throw new Error(`${relative(root, file)} imports ${specifier}, which names no declaration file`);
    return `${lead}${quote}${named}${quote}`;
  });
}

/** The class a host puts on an element around the views: every rule of dist/styles.css applies under it alone. */
export const ROOT_CLASS = 'agentrun-wf';
/** A PostCSS plugin that scopes every rule under `.${root}`: a rule already under it, a keyframe and a `:where(...)` rule
 *  of no specificity (the colour defaults, which a host's own values win over) stay as they are. */
export const scopeUnder = root => ({
  postcssPlugin: 'scope-under-root',
  Rule(rule) {
    if (rule.parent?.type === 'atrule' && /keyframes$/i.test(rule.parent.name)) return;
    rule.selectors = rule.selectors.map(selector => selector.startsWith(`.${root}`) || selector.startsWith(':where(') ? selector : `.${root} ${selector}`);
  },
});

/** dist/styles.css's text. */
export async function buildStyles() {
  const [{ default: postcss }, { default: tailwindcss }, { default: preset }] = await Promise.all([import('postcss'), import('tailwindcss'), import('../src/styles/tailwind-preset.mjs')]);
  const source = ['index.css', 'graph.css'].map(name => readFileSync(join(root, 'src/styles', name), 'utf8')).join('\n');
  const config = { ...preset, content: [join(root, 'src/**/*.{ts,tsx}')], corePlugins: { preflight: false, container: false } };
  return (await postcss([tailwindcss(config), scopeUnder(ROOT_CLASS)]).process(source, { from: join(root, 'src/styles/index.css') })).css;
}

const declarations = dir => readdirSync(dir).flatMap(name => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? declarations(path) : path.endsWith('.d.ts') ? [path] : [];
});

// The command builds; its tests import the helpers above. The workspace's Node (>=24.22.3) sets import.meta.main.
if (import.meta.main) {
  rmSync(dist, { recursive: true, force: true });
  const external = [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.peerDependencies ?? {})].filter(name => name !== DSL);
  await build({
    entryPoints: [join(root, 'src/index.ts')], outfile: join(dist, 'index.js'), bundle: true, format: 'esm', platform: 'neutral',
    target: 'es2022', jsx: 'automatic', external: [...external, ...external.map(name => `${name}/*`)], legalComments: 'none', logLevel: 'warning',
    plugins: [{
      name: 'published-dsl',
      setup(esbuild) {
        esbuild.onResolve({ filter: /^@dsl\// }, ({ path, importer }) => path === SCHEMA
          ? { path: createRequire(import.meta.url).resolve(`${DSL}/schema`) }
          : { path: dslSpecifier(path, relative(root, importer)), external: true });
      },
    }],
  });
  execFileSync(process.execPath, [createRequire(import.meta.url).resolve('typescript/bin/tsc'), '-p', join(root, 'tsconfig.json')], { stdio: 'inherit' });
  for (const file of declarations(dist)) writeFileSync(file, rewriteDeclaration(readFileSync(file, 'utf8'), file));
  writeFileSync(join(dist, 'styles.css'), await buildStyles());
}
