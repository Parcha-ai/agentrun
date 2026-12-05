#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MACHINE_PATH } from './machine-path.mjs';
import { npmExecFile } from './npm-command.mjs';
import { npmTree } from './pnpm-lock.mjs';
import { publishedTextChecker } from './published-text.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const arguments_ = process.argv.slice(2);
assert.ok(arguments_.length <= 1 && arguments_.every(argument => ['--inventory-only', '--licenses'].includes(argument)), 'Usage: node scripts/export-source.mjs [--inventory-only | --licenses]');
const release = join(root, '.release');
const destination = join(release, 'agentrun-dsl-source');
const staging = join(release, `.source-staging-${process.pid}`);
const archive = join(release, 'agentrun-dsl-source.tar.gz');
const exec = promisify(execFile);
const sha256 = value => createHash('sha256').update(value).digest('hex');
const lockBytes = await readFile(join(root, 'pnpm-lock.yaml'));

// Resolve the lockfile graph using package-local dependencies before hoisted dependencies.
// Include optional packages and peers even when the current OS does not install their binaries. A third-party package's
// optional peer is not followed: the lock records one when the repository installs it for itself (a test runner a library
// names), and it ships only where a runtime dependency requires it, which that dependency's own edge reaches. A workspace
// package's optional peers (the host it runs in, an adapter's SDK) are followed.
// The tree is pnpm-lock.yaml laid out as npm's node_modules (scripts/pnpm-lock.mjs).
const entries = npmTree(root);
// pnpm's lockfile keeps no license, so each runtime package's declared license is kept beside it: the `license` its
// published manifest declares, by name@version, null where it declares none. `--licenses` reads the ones missing from the
// registry and drops the ones the graph no longer reaches; without it a missing one stops the inventory.
const licensesFile = join(root, 'scripts/dependency-licenses.json');
const declared = JSON.parse(await readFile(licensesFile, 'utf8').catch(error => { if (error.code === 'ENOENT') return '{}'; throw error; }));
// Licenses a package's manifest does not declare, read from its own published source, by name AND pinned version: a
// bumped version is read as its manifest says again (UNKNOWN, flagged) until someone checks it and pins it here.
// OpenCode's per-platform binaries (optional dependencies of `opencode-ai`, which declares MIT) publish no `license`;
// they are built from anomalyco/opencode, MIT, at the release they are pinned to:
// https://github.com/anomalyco/opencode/blob/810c0eba1a7348036f8bdf61e6632d0c36c6876c/LICENSE (v1.19.5).
const OPENCODE_LICENSE = 'https://github.com/anomalyco/opencode/blob/810c0eba1a7348036f8bdf61e6632d0c36c6876c/LICENSE';
// ssh2 (the computer package's optional dependency, for Agent37 and Morph) and its optional cpu-features and buildcheck
// declare MIT only in the legacy `licenses` array, which the lockfile does not record; each ships the MIT text as LICENSE.
const SSH2_LICENSE ='the MIT LICENSE file each package publishes, and its manifest\'s legacy `licenses: [{ "type": "MIT" }]`';
const LICENSE_FROM_SOURCE = new Map([
  ...['darwin-arm64', 'darwin-x64', 'darwin-x64-baseline', 'linux-arm64', 'linux-arm64-musl', 'linux-x64', 'linux-x64-baseline', 'linux-x64-baseline-musl', 'linux-x64-musl', 'windows-arm64', 'windows-x64', 'windows-x64-baseline']
    .map(platform => [`opencode-${platform}@1.19.5`, { license: 'MIT', source: OPENCODE_LICENSE }]),
  ...['ssh2@1.17.0', 'cpu-features@0.0.10', 'buildcheck@0.0.7'].map(key => [key, { license: 'MIT', source: SSH2_LICENSE }]),
]);
const roots = ['dsl', 'jev', 'pi-browser', 'import', 'web', 'serve', 'decisions', 'computer', 'client', 'run-adapters', 'run-adapters-claude-agent', 'run-adapters-codex', 'run-adapters-acp', 'agentrun'];
if (entries['packages/eve']) roots.push('eve');
if (entries['packages/slack']) roots.push('slack');
if (entries['packages/workflow-ui']) roots.push('workflow-ui');
const inventory = new Map();
const unresolved = [];
function resolveDependency(from, name) {
  for (let directory = from; ; directory = posix.dirname(directory)) {
    const candidate = posix.join(directory === '.' ? '' : directory, 'node_modules', name);
    if (entries[candidate]) return entries[candidate].link ? entries[candidate].resolved : candidate;
    if (!directory || directory === '.') return null;
  }
}
for (const consumer of roots) {
  const seen = new Set();
  const visit = location => {
    if (seen.has(location)) return;
    seen.add(location);
    const pkg = entries[location];
    assert.ok(pkg, `Missing lockfile package ${location}`);
    if (location.includes('node_modules/')) {
      const name = pkg.name ?? location.slice(location.lastIndexOf('node_modules/') + 'node_modules/'.length);
      const key = `${name}@${pkg.version}`;
      const row = inventory.get(key) ?? { name, version: pkg.version, consumers: new Set(), locations: new Set(), optional: true };
      row.consumers.add(consumer); row.locations.add(location); row.optional &&= pkg.optional === true;
      inventory.set(key, row);
    }
    const dependencies = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.optionalDependencies ?? {}), ...Object.keys(pkg.peerDependencies ?? {})]);
    for (const dependency of dependencies) {
      const target = resolveDependency(location, dependency);
      if (!target) {
        const optional = Object.hasOwn(pkg.optionalDependencies ?? {}, dependency) || pkg.peerDependenciesMeta?.[dependency]?.optional === true;
        unresolved.push({ from: location, dependency, optional, consumer });
        assert.ok(optional, `Required runtime dependency absent from lockfile: ${location} -> ${dependency}`);
        continue;
      }
      const thirdPartyOptionalPeer = location.includes('node_modules/') && pkg.peerDependenciesMeta?.[dependency]?.optional === true && !Object.hasOwn(pkg.dependencies ?? {}, dependency) && !Object.hasOwn(pkg.optionalDependencies ?? {}, dependency);
      if (!thirdPartyOptionalPeer) visit(target);
    }
  };
  visit(`packages/${consumer}`);
}
if (arguments_.includes('--licenses')) {
  const reached = {};
  for (const key of [...inventory.keys()].sort()) {
    if (Object.hasOwn(declared, key)) { reached[key] = declared[key]; continue; }
    const { stdout } = await npmExecFile(['view', key, 'license', '--json'], { cwd: root });
    reached[key] = stdout.trim() ? JSON.parse(stdout) : null;
    console.log(`${key}: ${reached[key] ?? 'no license declared'}`);
  }
  await writeFile(licensesFile, `${JSON.stringify(reached, null, 2)}\n`);
  console.log(`${Object.keys(reached).length} runtime package licenses in scripts/dependency-licenses.json.`);
  process.exit(0);
}
const unlisted = [...inventory.keys()].filter(key => !Object.hasOwn(declared, key));
assert.ok(!unlisted.length, `No declared license recorded for ${unlisted.join(', ')}: run node scripts/export-source.mjs --licenses`);
for (const [key, row] of inventory) row.license = declared[key] ?? LICENSE_FROM_SOURCE.get(key)?.license ?? 'UNKNOWN';
const rows = [...inventory.values()].sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`)).map(row => ({ ...row, consumers: [...row.consumers].sort(), locations: [...row.locations].sort() }));
const permissive = new Set(['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', '0BSD', 'BlueOak-1.0.0', 'CC0-1.0', 'Unlicense']);
// Release files an app keeps in the repository rather than installing (`apps/<app>/vendor/<name>/vendored.json` lists
// them): not in the lockfile, so listed apart, each with where it came from, its licenses and its size.
const vendored = [];
for (const app of (await readdir(join(root, 'apps'), { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()) {
  for (const name of (await readdir(join(root, 'apps', app, 'vendor'), { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory()).map(entry => entry.name).sort()) {
    let manifest;
    try { manifest = JSON.parse(await readFile(join(root, 'apps', app, 'vendor', name, 'vendored.json'), 'utf8')); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    const licenses = [...new Set(manifest.files.flatMap(file => String(file.license ?? 'UNKNOWN').split(' AND ')))].sort();
    vendored.push({ name: manifest.name, version: manifest.version, source: manifest.source, where: `apps/${app}/vendor/${name}`, licenses, bytes: manifest.files.reduce((sum, file) => sum + file.bytes, 0) });
  }
}
const flagged = [...rows, ...vendored.flatMap(row => row.licenses.map(license => ({ ...row, license })))].filter(row => !permissive.has(row.license)).map(row => ({ name: row.name, version: row.version, license: row.license, reason: row.license === 'UNKNOWN' ? 'Missing license metadata' : /GPL|AGPL|LGPL|SSPL|BUSL|BSL|UNLICENSED/i.test(row.license) ? 'Restrictive or reciprocal metadata needs release-owner review' : 'License expression needs release-owner review' }));
const fromSource = rows.filter(row => declared[`${row.name}@${row.version}`] == null && LICENSE_FROM_SOURCE.has(`${row.name}@${row.version}`)).map(row => ({ ...row, source: LICENSE_FROM_SOURCE.get(`${row.name}@${row.version}`).source }));
const missingOptional = [...new Map(unresolved.map(item => [`${item.from}:${item.dependency}`, item])).values()];
const licenses = [...new Set(rows.map(row => row.license))].sort();
const cell = value => String(value).replace(/\|/g, '\\|').replace(/\n/g, ' ');
const dependencyDoc = `# Runtime dependency inventory

Generated by \`node scripts/export-source.mjs\` from \`pnpm-lock.yaml\`, licenses as each package's manifest declares them (\`scripts/dependency-licenses.json\`). Regenerate after dependency changes.

The graph starts from the runtime dependencies of \`@parcha/agentrun-dsl\`, \`@parcha/agentrun-jev\`, \`@parcha/pi-browser\`, \`@parcha/agentrun-import\`, \`@parcha/agentrun-web\`, \`@parcha/agentrun-serve\`, \`@parcha/agentrun-decisions\`, \`@parcha/agentrun-computer\`, \`@parcha/agentrun-client\`, \`@parcha/agentrun-kernel\`, \`@parcha/agentrun-harness-claude\`, \`@parcha/agentrun-harness-codex\`, and \`@parcha/agentrun-harness-acp\`, follows their dependencies and peers, and includes optional platform packages recorded in the lockfile. Development-only tooling is excluded. Versions are the exact locked versions, not the ranges in package manifests. “Optional” identifies entries marked optional at every recorded installation location; package use still depends on platform and adapter configuration.

${rows.length} distinct third-party package/version pairs across ${rows.reduce((sum, row) => sum + row.locations.length, 0)} lockfile locations. Declared licenses: ${licenses.map(value => `\`${value}\``).join(', ')}.

## Release review

${flagged.length ? flagged.map(row => `- **${cell(row.name)}@${cell(row.version)}:** ${cell(row.license)} — ${row.reason}.`).join('\n') : 'No missing, restrictive, reciprocal, or unrecognized license identifiers were found in this runtime lockfile graph.'}
${fromSource.length ? `\n${[...Map.groupBy(fromSource, row => `${row.license} ${row.source}`).values()].map(group => `Read from the packages' own source, their manifests declaring no license: ${group.map(row => `\`${cell(row.name)}@${cell(row.version)}\``).join(', ')}: ${cell(group[0].license)}, ${group[0].source}.`).join('\n')}\n` : ''}

AgentRun's own license is declared in its package manifests, separately from this third-party inventory. This table records package metadata, not an approval to redistribute. The release owner must confirm source rights, inspect applicable license texts, and preserve required notices.

${missingOptional.length ? `Optional peer/dependency names absent from this lockfile: ${missingOptional.map(row => `\`${row.dependency}\``).join(', ')}. These are not counted as inventoried packages; adding them requires regenerating this inventory.\n` : 'All runtime dependency and peer names resolve within the lockfile, including optional entries.\n'}
## Locked packages

| Package | Version | Declared license | Used by | Optional | Lock locations |
| --- | --- | --- | --- | --- | --- |
${rows.map(row => `| ${cell(row.name)} | ${cell(row.version)} | ${cell(row.license)} | ${row.consumers.join(', ')} | ${row.optional ? 'yes' : 'no'} | ${row.locations.length} |`).join('\n')}
${vendored.length ? `
## Vendored code

Release files kept in the repository rather than installed, so not in \`pnpm-lock.yaml\`. Each folder's \`vendored.json\` lists every file with the path it has in its package, its license, its size and its SHA-256.

| Package | Version | Licenses | Where | Source | Bytes |
| --- | --- | --- | --- | --- | --- |
${vendored.map(row => `| ${cell(row.name)} | ${cell(row.version)} | ${row.licenses.map(cell).join(', ')} | ${cell(row.where)} | ${cell(row.source)} | ${row.bytes} |`).join('\n')}
` : ''}`;
await writeFile(join(root, 'docs/dependencies.md'), dependencyDoc);
if (arguments_.includes('--inventory-only')) {
  console.log(`Dependency inventory updated: ${rows.length} locked runtime package/version pairs.`);
  process.exit(0);
}

const allowedRootFiles = new Set(['README.md', 'AGENTS.md', 'CLAUDE.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md', 'ASSETS.md', 'HARNESS.md', 'LICENSE', 'LICENSE.md', 'LICENSE.txt', 'NOTICE', 'NOTICE.md', 'NOTICE.txt', '.gitignore', '.nvmrc', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.base.json']);
const allowedDirectories = new Set(['apps', 'changes', 'connector', 'docs', 'examples', 'packages', 'python', 'scripts', 'spec', '.github']);
const excludedComponents = new Set(['.pi', 'site', 'dist', 'node_modules', '.git', '.release', '.openai', '.sites-runtime', '.cascade', '.desloppify', '.impeccable', '.review', '.reviews', '.codex', '.agents', '.cache', '.venv', '.agentrun', 'coverage', 'candidates', 'scorecard.png', '.lake', '__pycache__', '.parcha']);
const textExtensions = new Set(['.md', '.json', '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.tsx', '.html', '.jsonl', '.css', '.svg', '.txt', '.yml', '.yaml', '.toml', '.sh', '.lean', '.tla', '.cfg', '.sse', '.go', '.rs', '.c', '.h', '.swift', '.plist', '.entitlements', '.java', '.xml', '.py', '.sql', '.applescript']);
const binaryExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.woff', '.woff2', '.webm', '.pdf']);
/** A PDF is exported only when one line of ASSETS.md names it with its SHA-256: each one is a document someone reviewed, not a type. */
const assetsLines = (await readFile(join(root, 'ASSETS.md'), 'utf8').catch(() => '')).split('\n');
function extension(path) { const leaf = path.split('/').at(-1); return leaf.includes('.') ? leaf.slice(leaf.lastIndexOf('.')).toLowerCase() : ''; }
function excluded(path, file) {
  const parts = path.split('/');
  // A review file is a file named `<name>.review.<ext>` (the author's `<n>.review.json`). Only files match: a module or
  // directory named review, and a directory named like a review file, are source.
  // What `pip install ./python` leaves beside the Python client's source (its build tree, its metadata) is not source.
  if (/^(?:python|connector)\/build(?:\/|$)/.test(path) || /(?:^|\/)[^/]+\.egg-info(?:\/|$)/.test(path)) return true;
  // The eve cookbook's local session store and compiled deployment may contain customer context or credentials.
  // Its generated mount is runtime configuration; the reviewed source template lives under connection/.
  if (/^examples\/eve-learning\/(?:\.eve|\.output|\.vercel)(?:\/|$)/.test(path) || path === 'examples/eve-learning/agent/extensions/agentrun.ts') return true;
  return parts.some(part => part === 'pi.config.mjs' || excludedComponents.has(part) || /^\.env(?:\.|$)/.test(part) || /\.local(?:\.|$)/.test(part)) ||
    (file && /^.+\.review\.[^/]+$/.test(parts.at(-1))) ||
    /\.(?:tgz|tar|gz|pem|key|p12|pfx|map|log)$/.test(path);
}
const forbidden = [
  // The one machine-path rule, shared with verify-packages.mjs (machine-path.mjs says what it takes and what it leaves).
  ['machine_path', MACHINE_PATH],
  // No leading host group: it made the scan quadratic on a long run of host characters, and only the match's presence is used.
  ['internal_domain', /(?:code\.run|northflank\.com|ts\.net)\b/i],
  ['private_key', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ['github_token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/],
  ['provider_secret', /\bsk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{30,}\b/],
  ['aws_access_key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['credential_url', /https?:\/\/[^\s/:]+:[^\s/@]+@/],
  ['bearer_secret', /\bBearer\s+[A-Za-z0-9._-]{24,}/],
  ['literal_credential', /(?:api[_-]?key|password|access[_-]?token|auth[_-]?token|client[_-]?secret)['"]?\s*[=:]\s*['"][^'"\n]{8,}['"]/i],
];
// Northflank's domain counts as an internal domain: an address under it names a hosted deployment. Northflank is also a
// computer vendor, so each {path, url} pair below is reviewed in its file alone: the provider scorecard cites
// Northflank's public docs, and the Northflank provider's own files name its public API host (https and wss), docs and
// pricing page. Any other mention of the domain on the same line (a console URL under app., a host under the domain's own
// name), a host under the other internal domains, or the domain in any other file, still blocks.
const northflankPublic = /(?:https|wss):\/\/api\.northflank\.com(?![\w-]|\.[\w-])|https:\/\/northflank\.com\/(?:docs\/|pricing(?![\w-]|\.[\w-]))/g;
const vendorCitations = [
  { path: 'packages/computer/SCORECARD.md', url: /https:\/\/northflank\.com\/docs\//g },
  ...['src/northflank.ts', 'src/conformance/northflank.ts', 'test/northflank-provider.test.mjs', 'test/fake-northflank.mjs', 'README.md', 'SCORECARD.md', 'PROVIDERS.md']
    .map(file => ({ path: `packages/computer/${file}`, url: northflankPublic })),
];
const findings = [], reviewed = [], files = [];
// What published text never says (published-text.denylist), every exported file checked, its reviewed exceptions
// (published-text.allowlist) recorded with their reasons.
const publishedText = publishedTextChecker();
function scan(path, content) {
  const { blocked, allowed } = publishedText.check(path, content);
  for (const finding of blocked) findings.push({ path, line: finding.line, rule: `published_text:${finding.rule}`, lineSha256: sha256(finding.text) });
  for (const finding of allowed) reviewed.push({ path, line: finding.line, rule: `published_text:${finding.rule}`, lineSha256: sha256(finding.text), reason: finding.reason });
  const lines = content.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const decoded = line.replace(/(?:%[0-9a-f]{2})+/gi, value => { try { return decodeURIComponent(value); } catch { return value; } });
    for (const [rule, pattern] of forbidden) {
      const expression = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g');
      const matches = new Set([...line.matchAll(expression), ...(decoded === line ? [] : decoded.matchAll(expression))].map(match => match[0]));
      for (const matched of matches) {
        const proof = { path, line: index + 1, rule, lineSha256: sha256(line) };
        // Public examples/tests may use explicit fake credentials, never plausible secrets.
        const fakeCredential = rule === 'literal_credential' && /^(?:api[_-]?key|password|access[_-]?token|auth[_-]?token|client[_-]?secret)['"]?\s*[=:]\s*['"](?:fake-test-key|fake|test-key|example|your-key|YOUR_[A-Z_]+|not-a-secret)['"]$/i.test(matched);
        const citations = vendorCitations.filter(pair => pair.path === path);
        const docsCitation = rule === 'internal_domain' && citations.length > 0 &&
          ![line, decoded].some(text => citations.reduce((rest, pair) => rest.replaceAll(pair.url, ''), text).toLowerCase().includes(matched.toLowerCase()));
        if (fakeCredential) reviewed.push({ ...proof, reason: 'Explicit fake/example credential literal.' });
        else if (docsCitation) reviewed.push({ ...proof, reason: 'public vendor documentation citation' });
        else findings.push(proof);
      }
    }
  }
}
async function collect(relative = '') {
  for (const entry of (await readdir(join(root, relative), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = relative ? `${relative}/${entry.name}` : entry.name;
    if (excluded(path, entry.isFile())) continue;
    if (!relative && !(entry.isDirectory() ? allowedDirectories.has(entry.name) : allowedRootFiles.has(entry.name))) continue;
    if (entry.isSymbolicLink()) throw new Error(`Source export refuses symlink: ${path}`);
    if (entry.isDirectory()) { await collect(path); continue; }
    if (!entry.isFile()) throw new Error(`Source export refuses special file: ${path}`);
    const ext = extension(path);
    const isText = entry.name === '.gitignore' || textExtensions.has(ext) || allowedRootFiles.has(path) || /^packages\/(?:dsl|jev|pi-browser|import|web|serve|decisions|computer|client|run-adapters|run-adapters-claude-agent|run-adapters-codex|run-adapters-acp|agentrun|eve|slack|workflow-ui)\/(?:LICENSE|NOTICE)$/.test(path) || /^packages\/run-adapters\/vendor\/o200k\/(?:LICENSE|o200k_base\.tiktoken)$/.test(path) || path === 'packages/computer/daemon/go.mod' || path === 'packages/serve/runas/go.mod' || path === 'packages/computer/daemon-macos/NOTICE' || path === 'packages/serve/launcher/agentrun-serve' || path === 'packages/serve/docker/Dockerfile' || path === 'packages/computer/relays/cloudflare/Dockerfile' || /^packages\/computer\/test\/fixtures\/desktop(?:-xfwm4)?\/Dockerfile$/.test(path) || /^packages\/computer\/box\/(?:agentrun-archil|Dockerfile|build-daytona\.py|build-modal\.py)$/.test(path) || path === 'packages/computer/media/Dockerfile' || path === 'packages/computer/documents/Dockerfile' || path === '.dockerignore' || path === 'spec/lean/lean-toolchain' || path === '.github/CODEOWNERS' || path === 'python/agentrun/py.typed' || /^(?:python|connector)\/(?:LICENSE|NOTICE)$/.test(path) || /^scripts\/published-text\.(?:deny|allow)list$/.test(path);
    if (!isText && !binaryExtensions.has(ext)) throw new Error(`Unreviewed source-export file type: ${path}`);
    const bytes = await readFile(join(root, path));
    if (ext === '.pdf' && !assetsLines.some(line => line.includes(`\`${path.split('/').at(-1)}\``) && line.includes(sha256(bytes)))) throw new Error(`Unreviewed PDF: ${path} is not in ASSETS.md with its SHA-256 ${sha256(bytes)} on its line`);
    if (isText) {
      const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      assert.ok(!content.includes('\0'), `NUL byte in expected text file: ${path}`);
      scan(path, content);
    }
    files.push({ path, bytes, sha256: sha256(bytes), size: bytes.length, kind: isText ? 'text' : 'binary' });
  }
}
const receipt = {
  status: 'running', publicationReady: false, generatedAt: new Date().toISOString(), node: process.version,
  lockfileSha256: sha256(lockBytes), exclusions: [...excludedComponents, '*.review.*', '.env*', '*.local.*', 'archives', 'source maps', 'logs', 'key files'],
  limitations: ['Heuristic scanning cannot prove the absence of every secret or private fact.', 'Binary assets are hashed and allowlisted by extension, not semantically inspected.', 'Export success does not authorize publication; source provenance, license and owner approval remain required.'],
  runtimeDependencies: { count: rows.length, packages: rows, flags: flagged, unresolvedOptional: missingOptional },
};
await mkdir(release, { recursive: true });
try {
  await collect();
  assert.ok(files.some(file => file.path === 'packages/dsl/schema/workflow.schema.json'), 'Generate the workflow schema before exporting source');
  receipt.findings = findings; receipt.reviewedFindings = reviewed;
  if (findings.length) throw new Error(`Source export blocked by ${findings.length} unreviewed finding(s); see .release/source-export-receipt.json (content omitted)`);
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging);
  for (const file of files) {
    const target = join(staging, file.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, file.bytes, { mode: 0o644 });
    await chmod(target, 0o644);
    assert.equal(sha256(await readFile(target)), file.sha256, `Export byte mismatch: ${file.path}`);
    assert.ok((await lstat(target)).isFile(), `Export is not a regular file: ${file.path}`);
  }
  await rm(destination, { recursive: true, force: true });
  await rename(staging, destination);
  await exec('tar', ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '-czf', archive, '-C', release, 'agentrun-dsl-source'], { maxBuffer: 16 * 1024 * 1024 });
  const archiveBytes = await readFile(archive);
  const listing = (await exec('tar', ['-tzf', archive], { maxBuffer: 16 * 1024 * 1024 })).stdout.trim().split('\n').filter(name => !name.endsWith('/'));
  assert.deepEqual(listing.map(name => name.replace(/^agentrun-dsl-source\//, '')).sort(), files.map(file => file.path).sort(), 'Archive file inventory differs from reviewed source');
  receipt.files = files.map(({ bytes, ...metadata }) => metadata).sort((a, b) => a.path.localeCompare(b.path));
  receipt.sourceTreeSha256 = sha256(receipt.files.map(file => `${file.path}\0${file.sha256}\n`).join(''));
  receipt.archive = { path: '.release/agentrun-dsl-source.tar.gz', sha256: sha256(archiveBytes), size: archiveBytes.length };
  receipt.status = 'passed';
  console.log(`Source export passed: ${files.length} files; ${rows.length} locked runtime package/version pairs; ${flagged.length} dependency license flags.`);
  console.log('Receipt: .release/source-export-receipt.json. Export validation does not authorize publication.');
} catch (error) {
  receipt.status = 'failed'; receipt.error = error instanceof Error ? error.message : 'Unknown export failure';
  console.error(receipt.error); process.exitCode = 1;
} finally {
  await writeFile(join(release, 'source-export-receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  await rm(staging, { recursive: true, force: true });
}
