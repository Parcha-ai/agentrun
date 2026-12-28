#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { constants, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { advisoryReport, auditBlockers, expiredExceptions } from './audit-exceptions.mjs';
import { publishedTextChecker } from './published-text.mjs';
import { assertArchiveContent } from './release-content-checks.mjs';
import { buildOverrides, findDrift } from './pi-family-pins.mjs';
import { checkPiFamily, developedVersions, laggingWorkspaces, listCopies } from './consumer-pi.mjs';
import { importsOf } from './package-imports.mjs';
import { npmTree } from './pnpm-lock.mjs';
import { RECORD as DAEMON_RECORD, sha256Of, sourceDigest as daemonSourceDigest } from '../packages/computer/scripts/daemon-source.mjs';
import { DAEMON_SHA256, DAEMON_SOURCE, DAEMON_VERSION } from '../packages/computer/src/daemon-version.ts';
import { runtimeSmokeChecks } from './release-preflight.mjs';
import { verifyEvePackage } from './verify-eve-package.mjs';
import { npmExecutableMode } from './npm-executable-mode.mjs';
import { ALLOWED_MARKS, attributionProblems, boundaryProblems, carriesUpstream } from './upstream-attribution.mjs';
import { connectorFiles } from '../packages/agentrun/scripts/pack-stage.mjs';
import { PACKED_DIRECTORIES, packPackage } from './pack-packages.mjs';

const exec = promisify(execFile);
// `--console`: the server's packed dist must carry the console it answers at "/" (apps/console, built before the server's
// build, which copies it in). Its files are scanned like every packed file either way.
const requireConsole = process.argv.includes('--console');
// The run in two halves, for the merge queue, which keeps the archives before anything resolved fresh from the registry runs (the
// clean consumer installs, which have no lockfile). `--pack-only`
// packs and inspects every package, keeps the archives in .release/packages and lists them in .release/packed.json (status
// 'packed'), and installs nothing. `--packed` takes those archives, each only at the sha256 packed.json lists, then installs and
// smokes them and writes .release/verification.json, as one run with neither flag does.
const packOnly = process.argv.includes('--pack-only');
const fromPacked = process.argv.includes('--packed');
assert.ok(!(packOnly && fromPacked), '--pack-only and --packed are the two halves of one run: pass one of them');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const receiptDir = join(root, '.release');
const [major, minor, patch] = process.versions.node.split('.').map(Number);
assert.ok(major > 24 || major === 24 && (minor > 22 || minor === 22 && patch >= 3), 'Package verification requires Node.js >=24.22.3');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/(?:API_KEY|TOKEN|SECRET|PASSWORD|PRIVATE_KEY|NODE_OPTIONS|NODE_PATH)/i.test(key)));
const receipt = { status: 'running', startedAt: new Date().toISOString(), node: process.version, packages: [], demos: [], checks: [], limitations: ['The content scan is heuristic, not proof of complete secret detection.', 'Smoke tests use fake adapters and prohibit networking; live provider behavior is verified separately.', 'License and publication ownership remain separate release decisions.'] };
await mkdir(receiptDir, { recursive: true });
await rm(join(receiptDir, 'typescript-diagnostics.txt'), { force: true });
const writeReceipt = () => writeFile(join(receiptDir, packOnly ? 'packed.json' : 'verification.json'), JSON.stringify(receipt, null, 2) + '\n');
await writeReceipt();
const temporary = await mkdtemp(join(tmpdir(), 'agentrun-package-check-'));
/** The archives in .release/packages, as the publish step uploads them. */
async function keepArchives(tarballs) {
  await rm(join(receiptDir, 'packages'), { recursive: true, force: true });
  await mkdir(join(receiptDir, 'packages'), { recursive: true });
  for (const tarball of tarballs) await cp(tarball, join(receiptDir, 'packages', tarball.split('/').at(-1)));
}
/** `--packed`: the archives a `--pack-only` run kept, copied to `temporary` in PACKED_DIRECTORIES order, each only when its bytes
 *  are the ones packed.json lists (sha256). Their inspection's checks and entries go into this receipt. */
async function loadPacked() {
  const kept = JSON.parse(await readFile(join(receiptDir, 'packed.json'), 'utf8'));
  assert.equal(kept.status, 'packed', '.release/packed.json is not the receipt of a --pack-only run that finished');
  assert.equal(kept.packages?.length, PACKED_DIRECTORIES.length, '.release/packed.json lists another set of packages');
  const tarballs = [];
  for (const [at, directory] of PACKED_DIRECTORIES.entries()) {
    const { name, filename, sha256 } = kept.packages[at];
    assert.equal(name, (await json(join(root, 'packages', directory, 'package.json'))).name, `.release/packed.json lists ${name} where packages/${directory} is`);
    assert.ok(typeof filename === 'string' && /^[\w.-]+\.tgz$/.test(filename), `.release/packed.json names no archive file for ${name}`);
    const tarball = join(temporary, filename);
    await cp(join(receiptDir, 'packages', filename), tarball);
    assert.equal(createHash('sha256').update(await readFile(tarball)).digest('hex'), sha256, `.release/packages/${filename} is not the archive .release/packed.json lists`);
    tarballs.push(tarball);
  }
  receipt.packages = kept.packages;
  receipt.checks.push(...kept.checks);
  return tarballs;
}
async function run(command, args, cwd = root, allowFailure = false, commandEnv = env) {
  try { return { ...(await exec(command, args, { cwd, env: commandEnv, maxBuffer: 16 * 1024 * 1024, timeout: 180_000 })), exitCode: 0 }; }
  catch (error) {
    if (args[0]?.endsWith('/typescript/bin/tsc')) await writeFile(join(receiptDir, 'typescript-diagnostics.txt'), String(error.stdout || error.stderr || ''));
    if (allowFailure && typeof error.code === 'number') return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', exitCode: error.code };
    throw new Error(`${command} ${args[0] ?? ''} failed (${error.code ?? 'unknown'}): ${String(error.stderr || error.stdout || '').slice(-5000)}`);
  }
}
const json = async path => JSON.parse(await readFile(path, 'utf8'));
// What published text never says, read once (published-text.mjs).
const publishedText = publishedTextChecker();

// Every file of the template packages the server ships: the server checks each package whole at its start
// (src/templates.ts readPackage), so what ships under templates/ is what the repository holds there.
function templateFiles() {
  const root = new URL('../packages/serve/templates/', import.meta.url);
  return readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => `package/templates/${relative(fileURLToPath(root), join(entry.parentPath, entry.name)).split(sep).join('/')}`).sort();
}

// Loopback and private endpoints are refused in every packed file. The browser package names a few loopback URLs on purpose, so
// those exact literals, in those exact files, are removed before the scan; any other loopback string, in any file of any package,
// still fails. Each entry says why it is there, and an entry that matches nothing fails too, so the list cannot go stale.
// Files beyond the common allowlist, by package. The browser package ships the provenance files of what it vendors (the Stagehand facade, and
// Browser Use Pi's snapshot and actions behind the raw-CDP driver) beside the compiled copies, so a reader of the tarball can check what was
// copied; no other package may carry them.
// An npm copy of the shared worker is reviewed under its canonical source path.
const observerSources = new Map((await connectorFiles(join(root, 'packages/agentrun')))
  .map(([name, source]) => [`package/connector/${name}`, relative(root, source)]));
const observerFiles = ['package/lib/connect.mjs', 'package/lib/connect-bootstrap.py', ...observerSources.keys()];
const allowedExtraFiles = {
  'pi-browser': ['package/src/vendor/stagehand-facade/UPSTREAM.json', 'package/src/vendor/browser-use-pi/UPSTREAM.json'],
  // The harness seam ships the provenance of the code it copies from vercel-labs/durable-harness (upstream-attribution.mjs),
  // and OpenAI's o200k_base vocabulary, unchanged, with its licenses (src/host/o200k.ts reads it to count input tokens).
  'run-adapters': ['package/vendor/durable-harness/UPSTREAM.json', 'package/vendor/o200k/o200k_base.tiktoken', 'package/vendor/o200k/LICENSE'],
  'run-adapters-claude-agent': ['package/vendor/durable-harness/UPSTREAM.json'],
  'run-adapters-codex': ['package/vendor/durable-harness/UPSTREAM.json'],
  // The ACP adapter reads Goose's and Cursor's recipes from its own folder (src/goose.ts recipeFile) and starts its stdio MCP
  // bridge by path (src/harness.ts STDIO_BRIDGE). Its ./testing export starts the fake ACP agent by path (src/testing.ts
  // FAKE_ACP_AGENT). The recipes it ships by name are files too (src/bundled.ts bundledRecipePath).
  'run-adapters-acp': ['package/recipes/goose.json', 'package/recipes/cursor.json', 'package/recipes/agy.json', 'package/recipes/muse.json', 'package/recipes/grok.json', 'package/recipes/bundled/antigravity.json', 'package/dist/host/mcp-stdio.js', 'package/dist/facts.js', 'package/testing/fake-acp-agent.mjs'],
  // The server's bin is its launcher, which hands the server its secrets over a pipe (launcher/agentrun-serve).
  // And the locks the CLI harnesses' first use installs by (src/harness-install.ts): each the package.json it locks and
  // npm's lock, metadata naming the package at its pin and every package of its tree by sha512, never the CLI itself.
  // And the template packages it ships, which it reads at its start (src/templates.ts), with their format (templates/README.md).
  // And the two subpaths a harness's author imports (HARNESS.md): the module's types and the conformance suite; and the
  // front-matter reader `agentrun deploy` imports to find what of a folder its package holds, and the GitHub package reader
  // `agentrun template install` imports for a server that takes uploads only.
  serve: ['package/launcher/agentrun-serve', 'package/dist/harness-module.js', 'package/dist/harness-module.d.ts', 'package/dist/conformance.js', 'package/dist/conformance.d.ts', 'package/dist/manifest.js', 'package/dist/manifest.d.ts', 'package/dist/template-source.js', 'package/dist/template-source.d.ts','package/harnesses/claude-agent/package.json', 'package/harnesses/claude-agent/package-lock.json', 'package/harnesses/codex/package.json', 'package/harnesses/codex/package-lock.json', ...templateFiles()],
  // `npx @parcha/agentrun` is a command, not a library: its bin and the module the bin loads (with the server package's name, serve-package.mjs), plain JavaScript with no build,
  // and the API's CLI with its command table generated from the server's OpenAPI document (scripts/generate-clients.mjs),
  // the list of its hand-written commands (local.mjs), its wait-and-follow module (follow.mjs), the commands that read a secret from stdin (login.mjs), its skill's
  // installer (skill.mjs), its template package check (template.mjs), its user service (service.mjs), its --public-url check (public-url.mjs) and its tailnet
  // step (tailscale.mjs), its launcher for the Slack bridge (slack.mjs), and the installer that brings its own Node (install.sh), which `agentrun service upgrade` runs.
  // The computer package ships its image recipe for remote computers with an Archil mount: the root helper, whose sha256
  // the provider reads at run time to check an image (src/mount-archil.ts), its Dockerfile and install.sh (the build's
  // steps, which a vendor that builds in its own account runs), and the scripts that build it
  // as a Daytona snapshot, a Modal image or an E2B template, and the recipe's hash with its types (dist/box-image.js names
  // the published image by it, which Agent37 registers as a template). And the media image's recipe (media/Dockerfile),
  // which an operator builds for a Docker box that renders video, and the documents image's (documents/Dockerfile and its
  // layer documents.sh, which build-daytona.py --documents runs on the box image too), for one that writes Office files.
  // And the dev box image's recipe (box/dev), whose hash names the dev image an Archil sandbox with image "dev" starts from.
  computer: ['package/media/Dockerfile', 'package/documents/Dockerfile', 'package/documents/documents.sh', 'package/box/agentrun-archil', 'package/box/Dockerfile', 'package/box/install.sh', 'package/box/build-daytona.py', 'package/box/build-modal.py', 'package/box/build-e2b.mjs', 'package/box/recipe.mjs', 'package/box/recipe.d.mts', 'package/box/README.md', 'package/box/dev/Dockerfile', 'package/box/dev/install-dev.sh', 'package/box/dev/agentrun-dev-services', 'package/box/dev/licenses.json', 'package/box/op'],
  agentrun: [...observerFiles, 'package/bin/agentrun.mjs', 'package/lib/start.mjs', 'package/lib/serve-package.mjs', 'package/lib/cli.mjs', 'package/lib/local.mjs', 'package/lib/follow.mjs', 'package/lib/commands.generated.mjs', 'package/lib/login.mjs', 'package/lib/https-proxy.mjs', 'package/lib/device.mjs', 'package/lib/skill.mjs', 'package/lib/template.mjs', 'package/lib/export.mjs', 'package/lib/share.mjs', 'package/lib/service.mjs', 'package/lib/tailscale.mjs', 'package/lib/harness.mjs', 'package/lib/public-url.mjs', 'package/lib/doctor.mjs', 'package/lib/deploy.mjs', 'package/lib/target.mjs', 'package/lib/tools.mjs', 'package/lib/own.mjs', 'package/lib/race.mjs', 'package/lib/team.mjs', 'package/lib/codex.mjs', 'package/lib/codex-gap.mjs', 'package/lib/codex-pin.mjs', 'package/lib/pin.mjs', 'package/lib/claude.mjs', 'package/lib/claude-shim.mjs', 'package/lib/pane.mjs', 'package/lib/pi-tui.mjs', 'package/lib/pi.mjs', 'package/lib/grok.mjs', 'package/lib/grok-leader.mjs', 'package/lib/muse.mjs', 'package/lib/muse-host.mjs', 'package/lib/tui-guard.mjs', 'package/lib/run-line.mjs', 'package/lib/run-tui.mjs', 'package/lib/slack.mjs', 'package/lib/pty-pane.mjs', 'package/lib/panes.mjs', 'package/install.sh'],
};
/** `allowances` (each `[file, ...]`, the file a path in the package) for an archive whose JavaScript is bundled
 *  (scripts/pack-packages.mjs, `bundledFrom`): an allowance reviewed for a dist module applies to the bundled file that holds
 *  that module's code. A pattern, or a file no bundle holds, stays as it is. */
function bundledAllowances(allowances, bundledFrom) {
  if (!bundledFrom) return allowances;
  const holder = new Map(Object.entries(bundledFrom).flatMap(([file, modules]) => modules.map(module => [module, file])));
  return allowances.map(([file, ...rest]) => [typeof file === 'string' ? (holder.get(file) ?? file) : file, ...rest]);
}

const allowedEndpoints = {
  'run-adapters-claude-agent': [
    // The test kit's scripted Anthropic API (`./testing`) listens on the loopback interface, on a port it chose.
    ['dist/testing/fake-anthropic.js', 'http://127.0.0.1:${port}'],
    ['dist/testing/fake-anthropic.d.ts', 'http://127.0.0.1:<port>'],
  ],
  'run-adapters': [
    // The session's model proxy listens on the loopback interface, on the free port it chose; its type documents that.
    ['dist/host/proxy.js', 'http://127.0.0.1:${address.port}'],
    ['dist/host/proxy.d.ts', 'http://127.0.0.1:<port>'],
  ],
  'pi-browser': [
    // The DevTools endpoint of the Chrome the provider started itself, on the free port it chose.
    ['dist/providers/cdp.js', 'http://127.0.0.1:${port}'],
    ['dist/providers/cdp.js', 'http://127.0.0.1:${local.port}'],
    ['dist/providers/cdp.js', 'http://127.0.0.1:${own.port}'],
    // The fake provider in the test kit (`./testing`) serves its pages from a loopback server of its own.
    ['dist/testing/backend.js', 'http://127.0.0.1:${server.address().port}'],
    // The live view starts its own server when the host mounts none (loopback unless the host names another address with its proof), and tells the host the viewer's address.
    ['dist/live-view/server.js', 'http://${at.host}:${s.address().port}'],
  ],
  computer: [
    // The local browser asks the Chrome it started for its DevTools path, on the loopback port that Chrome chose.
    ['dist/chrome.js',
      'http://127.0.0.1:${port}/json/version'], // key-gate: loopback-rule the local Chrome's own DevTools socket
    // The network-open conformance case asks a hosted computer's egress proxy for metadata, a private address and the
    // vendor agent's loopback port, each of which it must refuse: addresses the case sends to be refused, never reached.
    ['dist/conformance/cases/provider.js', 'http://169.254.169.254/latest/meta-data/'],
    ['dist/conformance/cases/provider.js', 'https://169.254.169.254/'],
    ['dist/conformance/cases/provider.js', 'https://10.0.0.1/'],
    ['dist/conformance/cases/provider.js', 'http://127.0.0.1:${port}/'], // key-gate: loopback-rule the vendor agent's port, which the case's proxy must refuse
  ],
  'run-adapters-codex': [
    // A session's model proxy binds the loopback only, on a port it chose, and gives Codex that address as its provider.
    ['dist/host/proxy.js', 'http://127.0.0.1:${address.port}'],
  ],
  'run-adapters-acp': [
    // The adapter's MCP server listens on the loopback only, on a port the system chose, and the agent connects there.
    ['dist/host/mcp.js',
      'http://127.0.0.1/mcp'], // key-gate: loopback-rule the MCP server of the ACP adapter, on this machine only
    // Goose's recipe points its proxy variables at a closed loopback port, so a request that skips the model proxy fails.
    ['recipes/goose.json',
      'http://127.0.0.1:9'], // key-gate: loopback-rule a closed port so a request that skips the model proxy goes nowhere
    // agy's recipe does the same.
    ['recipes/agy.json',
      'http://127.0.0.1:9'], // key-gate: loopback-rule a closed port so a request that skips the model proxy goes nowhere
    // Muse Code's recipe does the same.
    ['recipes/muse.json',
      'http://127.0.0.1:9'], // key-gate: loopback-rule a closed port so a request that skips the model proxy goes nowhere
    // Grok Build's recipe does the same.
    ['recipes/grok.json',
      'http://127.0.0.1:9'], // key-gate: loopback-rule a closed port so a request that skips the model proxy goes nowhere
    // Grok Build's installer runs the binary once to unpack its runtime, its proxy variables at the same closed port.
    ['dist/grok-install.js',
      'http://127.0.0.1:9'], // key-gate: loopback-rule a closed port so the unpack reaches no network
  ],
  agentrun: [
    // The native harnesses send explicitly configured telemetry only to their local Collector.
    ['connector/agentrun_connector/cli.py', 'http://127.0.0.1:4318/v1/logs'],
    ['connector/agentrun_connector/telemetry.py', 'http://127.0.0.1:{port}/v1/logs'],
    // The CLI's last resort for the server started on this machine: the address agentrun-serve binds by default.
    ['lib/cli.mjs',
      'http://127.0.0.1:7340/v2'], // key-gate: loopback-rule the default address of the server started on this machine
    // The native-connect skill documents a loopback port placeholder for the server on the source machine.
    ['skills/agentrun-cli/SKILL.md', 'http://127.0.0.1:PORT'],
    // agentrun doctor's fix for a loopback server seen from a remote session: an SSH tunnel, then this address on the
    // person's own computer, its port the server's.
    ['lib/doctor.mjs', 'http://localhost:${port}/'],
    // agentrun claude's proxy for the Claude Code TUI: on the loopback interface, on the free port it chose, behind a
    // password made at each start.
    ['lib/claude-shim.mjs', 'http://127.0.0.1:${port}'],
    // agentrun grok and agentrun muse give the TUI a closed loopback port as its proxy, so a request of its own fails at once.
    ['lib/run-tui.mjs',
      'http://127.0.0.1:9'], // key-gate: loopback-rule a closed port so a request of the TUI's own goes nowhere
    // The --vps installer reads the server it started where its port is published, the server loopback, and the compose
    // file it writes checks the health of that server inside its own container.
    ['install.sh',
      'http://127.0.0.1:7340'], // key-gate: loopback-rule the port the --vps installer publishes on the server loopback
  ],
  serve: [
    // The address agentrun-serve binds by default, which its quick start points a client at.
    ['README.md', 'http://127.0.0.1:7340'],
    // Native connect uses the same public default and refuses a host outside loopback (src/native/cli.ts).
    ['dist/native/cli.js', 'http://127.0.0.1:7340'],
    // CLI capture uses the same public default and requires a credential-free loopback origin (src/cli-learning/install.ts).
    ['dist/cli-learning/install.js', 'http://127.0.0.1:7340'],
    // Reflection replaces inherited HTTP MCP transports with this inert placeholder only after disabling them;
    // it confirms every server is still disabled before dispatch (src/native/runtime.ts), so no endpoint is called.
    ['dist/native/runtime.js', 'http://127.0.0.1:1'],
    // The served skill and its source copy document that same local native-connect default.
    ['dist/skills/agentrun-serve/SKILL.md', 'http://127.0.0.1:7340'],
    ['skills/agentrun-serve/SKILL.md', 'http://127.0.0.1:7340'],
    // The agentrun.v2/0 contract, vendored unchanged for GET /v2/openapi.json: its servers list the local server's default address.
    ['dist/openapi/agentrun-v2.openapi.json', 'http://127.0.0.1:7340'],
    // The OpenCode adapter's MCP server listens on the loopback interface, on the free port it chose, and gives OpenCode that address.
    ['dist/harness-opencode/host/mcp.js',
      'http://127.0.0.1/mcp'], // key-gate: loopback-rule declares the MCP address of the OpenCode adapter, which listens on 127.0.0.1 only
    // An agy pane points agy's proxy variables at a closed loopback port, as agy's recipe does, so a request of agy's own
    // that skips the model proxy (an update, telemetry) fails at once.
    ['dist/runner/agy-attach.js',
      'http://127.0.0.1:9'], // key-gate: loopback-rule a closed port so a request that skips the model proxy goes nowhere
  ],
};

const usedEndpoints = new Set();

// Files a package's archive must hold. The computer package's providers start the daemon from its own dist: Docker binds
// dist/computerd-linux-<arch> into each computer, Daytona and Modal upload it. `pnpm --filter @parcha/agentrun-computer run build:daemon`
// (Go, after `npm run build`) writes both, and the check below requires each, executable by everyone (every computer drops
// every capability, so its root runs the mounted binary only if everyone may), an ELF for its architecture, stamped with the
// daemon's own version, the one its hello reports, and the very bytes packages/computer/src/daemon-version.ts records for it,
// so two releases of one daemon version ship one file. Beside them dist/computerd.json, the record of the daemon source they
// were built from (packages/computer/scripts/daemon-source.mjs), which must be this tree's: a checkout without Go takes the
// binaries from a published package by that record. Its ./mount subpath is what a host reads the mount rule from. The Docker
// provider binds dist/docker and package.json into each egress proxy container, which runs the egress files with Node alone.
// dist/box-image.js imports box/recipe.mjs at run time, to name the published box image Agent37 registers.
const daemonMachines = { amd64: 0x3e, arm64: 0xb7 };
const egressCode = ['egress-main.js', 'egress-proxy.js', 'egress-table.js'];
const creationManifest = await json(join(root, 'packages/serve/skills/agentrun-create/manifest.json'));
const creationFiles = ['manifest.json', ...Object.keys(creationManifest.files)];
const requiredFiles = {
  serve: creationFiles.flatMap(file => [`package/skills/agentrun-create/${file}`, `package/dist/skills/agentrun-create/${file}`]),
  agentrun: observerFiles,
  // The workflow views a host app installs: the bundled entry, its declarations, its stylesheet, and the files every
  // package carries.
  'workflow-ui': ['package/LICENSE', 'package/NOTICE', 'package/README.md', 'package/dist/index.js', 'package/dist/index.d.ts', 'package/dist/styles.css'],
  // The session readers behind serve's import, and the CLI that prints a home's per-session totals.
  import: ['package/LICENSE', 'package/NOTICE', 'package/dist/index.js', 'package/dist/index.d.ts', 'package/dist/cli.js'],
  // serve's web_search and web_fetch machinery: a caller's entry, the server's pieces (./server), and the link finder
  // the console's timeline compiles from source.
  web: ['package/LICENSE', 'package/NOTICE', 'package/README.md', 'package/dist/index.js', 'package/dist/index.d.ts', 'package/dist/server.js', 'package/dist/server.d.ts', 'package/dist/text-urls.js', 'package/dist/text-urls.d.ts'],
  computer: ['package/LICENSE', 'package/NOTICE', 'package/README.md', 'package/media/Dockerfile', 'package/documents/Dockerfile', 'package/documents/documents.sh', 'package/dist/index.js', 'package/dist/index.d.ts', 'package/dist/mount.js', 'package/dist/mount.d.ts', 'package/box/recipe.mjs', ...egressCode.map(file => `package/dist/docker/${file}`), ...Object.keys(daemonMachines).map(arch => `package/dist/computerd-linux-${arch}`), `package/dist/${DAEMON_RECORD}`],
  // What serve loads of the ACP adapter at runtime: its entry, Goose's and Cursor's recipes (recipeFile), and the stdio MCP
  // bridge an agent's MCP client starts by path (STDIO_BRIDGE), which no import reaches, so the import smoke alone misses it.
  // And the fake ACP agent a harness module's author tests on, which ./testing starts by path. And each recipe it ships by
  // name, which serve resolves to its file (bundledRecipePath) when an owner passes the name.
  'run-adapters-acp': ['package/dist/index.js', 'package/dist/index.d.ts', 'package/dist/facts.js', 'package/dist/host/mcp-stdio.js', 'package/recipes/goose.json', 'package/recipes/cursor.json', 'package/recipes/agy.json', 'package/recipes/muse.json', 'package/recipes/grok.json', 'package/recipes/bundled/antigravity.json', 'package/dist/testing.js', 'package/testing/fake-acp-agent.mjs'],
  eve: ['package/LICENSE', 'package/NOTICE', 'package/README.md', 'package/dist/index.mjs', 'package/dist/index.d.ts', 'package/dist/tools/index.mjs', 'package/dist/tools/index.d.ts', 'package/dist/extension/_manifest.json', 'package/dist/extension/extension.mjs', 'package/dist/extension/hooks/learning.mjs', 'package/dist/extension/instructions.mjs', 'package/dist/extension/tools/learned_workflow.mjs'],
};

/** Packs every published package into `temporary` and inspects each archive (paths, allowlist, secret scan, boundaries,
 *  attribution), listing each in the receipt with its sha256. Nothing installed from the registry runs here. Returns the archives. */
async function packAndInspect() {
  // JSON keeps the last of two equal keys, so a merge that leaves a key twice passes every later check.
  for (const entry of await readdir(join(root, 'packages'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const text = await readFile(join(root, 'packages', entry.name, 'package.json'), 'utf8').catch(error => { if (error.code === 'ENOENT') return undefined; throw error; });
    if (text === undefined) continue;
    assert.equal(text, JSON.stringify(JSON.parse(text), null, 2) + '\n', `packages/${entry.name}/package.json is not canonical two-space JSON: a key appears twice, or the layout differs`);
  }
  receipt.checks.push('Every packages/*/package.json is canonical two-space JSON, so no key appears twice.');
  const packageDirectories = PACKED_DIRECTORIES;
  const tarballs = [];
  const attributed = [];
  for (const directory of packageDirectories) {
    const cwd = join(root, 'packages', directory);
    const manifest = await json(join(cwd, 'package.json'));
    const packed = await packPackage(root, directory, temporary, env);
    const endpoints = bundledAllowances(allowedEndpoints[directory] ?? [], packed.bundledFrom);
    assert.equal(packed.name, manifest.name);
    assert.equal(packed.version, manifest.version);
    const tarball = join(temporary, packed.filename);
    const names = (await run('tar', ['-tzf', tarball])).stdout.trim().split('\n');
    for (const name of names) {
      assert.ok(name.startsWith('package/') && !name.split('/').includes('..'), `Unsafe archive path in ${manifest.name}`);
      assert.ok(name.endsWith('/') || (allowedExtraFiles[directory] ?? []).includes(name) || /^package\/(?:package\.json|README(?:\.md)?|CHANGELOG\.md|LICENSE(?:\.txt|\.md)?|NOTICE(?:\.txt|\.md)?|dist\/.+|schema\/.+|skills\/.+)$/.test(name), `File outside the public package allowlist: ${name}`);
      assert.ok(!/(?:^|\/)(?:\.env(?:\..*)?|node_modules|\.git|\.cascade|\.release|test|tests)(?:\/|$)/.test(name), `Unexpected packed path: ${name}`);
      assert.ok(!/\.(?:pem|key|p12|pfx|map)$/.test(name), `Unexpected packed file: ${name}`);
    }
    const listing = (await run('tar', ['-tvzf', tarball])).stdout.trim().split('\n');
    assert.ok(listing.every(line => line.startsWith('-') || line.startsWith('d')), 'Packed symlinks and special files are not allowed');
    const extracted = join(temporary, `inspect-${directory}`);
    await mkdir(extracted);
    await run('tar', ['-xzf', tarball, '-C', extracted]);
    for (const name of requiredFiles[directory] ?? []) assert.ok(names.includes(name), `${manifest.name} must hold ${name.slice('package/'.length)}${name.includes('/computerd') ? ': run pnpm --filter @parcha/agentrun-computer run build:daemon after the build' : ''}`);
    if (directory === 'serve') {
      for (const file of creationFiles) {
        const source = await readFile(join(cwd, 'skills/agentrun-create', file));
        for (const prefix of ['skills', 'dist/skills']) assert.deepEqual(await readFile(join(extracted, 'package', prefix, 'agentrun-create', file)), source, `Published creation skill ${prefix}/${file} matches the canonical source`);
      }
      receipt.checks.push('The server archive carries the exact canonical creation manifest, adapters and five use cases for CLI and HTTP readers.');
    }
    if (directory === 'computer') {
      for (const [arch, machine] of Object.entries(daemonMachines)) {
        const name = `package/dist/computerd-linux-${arch}`;
        assert.ok(listing.some(line => line.startsWith('-rwxr-xr-x') && line.endsWith(` ${name}`)), `${name} is packed executable by everyone (0755)`);
        const bytes = await readFile(join(extracted, name));
        assert.ok(bytes.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) && bytes.readUInt16LE(18) === machine, `${name} is a Linux ${arch} ELF`);
        assert.ok(bytes.includes(Buffer.from(DAEMON_VERSION)), `${name} is stamped with ${DAEMON_VERSION}, the daemon's version: build the daemon again after it changes`);
        assert.equal(sha256Of(join(extracted, name)), DAEMON_SHA256[arch], `${name} is the build packages/computer/src/daemon-version.ts records for ${DAEMON_VERSION}: a change to the daemon, its Go version or its build raises that version and records the new sha256`);
      }
      const record = JSON.parse(await readFile(join(extracted, 'package', 'dist', DAEMON_RECORD), 'utf8'));
      assert.equal(daemonSourceDigest(join(cwd, 'daemon')), DAEMON_SOURCE, `packages/computer/src/daemon-version.ts records this tree's daemon source: raise the daemon's version with a change to it`);
      assert.deepEqual(record, { version: DAEMON_VERSION, source: DAEMON_SOURCE }, `dist/${DAEMON_RECORD} names the daemon's version and this tree's daemon source: build the daemon again after either changes`);
      receipt.checks.push(`${manifest.name} holds LICENSE, NOTICE, its ./mount subpath, the egress proxy's code, and the daemon for linux ${Object.keys(daemonMachines).join(' and ')}, each an executable ELF stamped ${DAEMON_VERSION} with the sha256 recorded for it, and the record of the daemon source they were built from.`);
    }
    for (const name of names.filter(n => !n.endsWith('/'))) {
      const content = await readFile(join(extracted, name), 'utf8');
      const scanned = endpoints.reduce((text, [file, literal]) => (name === `package/${file}` && text.includes(literal) ? (usedEndpoints.add(`${file} ${literal}`), text.replaceAll(literal, '')) : text), content);
      assertArchiveContent(scanned, `${manifest.name}/${name}`);
      // What published text never says (published-text.denylist): a packed file is checked under its repository path, where
      // its reviewed exceptions (published-text.allowlist) are named; a built file has none.
      const sourcePath = (directory === 'agentrun' && observerSources.get(name)) || `packages/${directory}/${name.slice('package/'.length)}`;
      const blocked = publishedText.check(sourcePath, content).blocked;
      assert.deepEqual(blocked.map(finding => `${finding.rule} at line ${finding.line}`), [], `published-text rule found in ${manifest.name}/${name} (scripts/published-text.denylist); content omitted`);
      if (name.endsWith('.js') || name.endsWith('.mjs') || name.endsWith('.d.ts')) {
        // The workflow views import the DSL as @dsl/<subpath> in source; the build writes each specifier (an import, an export
        // from, or a declaration's import() type) as @parcha/agentrun-dsl/<subpath>. A comment may still say @dsl/.
        if (directory === 'workflow-ui') assert.ok(!/(?:\bfrom|\bimport)\s*\(?\s*["']@dsl\//.test(content), `${manifest.name}/${name} imports a @dsl/ specifier, which no consumer resolves: build it again`);
        const imports = importsOf(content);
        for (const dependency of imports) {
          if (dependency.startsWith('.')) {
            const target = resolve(dirname(join(extracted, name)), dependency);
            assert.ok(target.startsWith(join(extracted, 'package') + '/'), `Import escapes package: ${name}`);
          } else if (!dependency.startsWith('node:')) {
            const packageName = dependency.startsWith('@') ? dependency.split('/').slice(0, 2).join('/') : dependency.split('/')[0];
            assert.ok(manifest.dependencies?.[packageName] || manifest.peerDependencies?.[packageName], `Undeclared dependency ${packageName} in ${name}`);
          }
        }
      }
    }
    const fileHash = createHash('sha256').update(await readFile(tarball)).digest('hex');
    receipt.packages.push({ name: manifest.name, version: manifest.version, filename: packed.filename, sha256: fileHash, files: names, size: packed.size, unpackedSize: packed.unpackedSize, license: manifest.license });
    tarballs.push(tarball);
    for (const [file, literal] of endpoints) assert.ok(usedEndpoints.has(`${file} ${literal}`), `Allowed endpoint literal no longer in ${manifest.name}: ${file} ${literal}`);
    // Every package, as packed: no dependency on or import of @workflow/*, @vercel/sandbox or @vercel/agent-runs, no Vercel
    // name or mark beyond the listed allowances, no image file, and a copied-file header only where UPSTREAM.json records it.
    // A package that carries vercel-labs/durable-harness code also ships NOTICE (upstream's copyright line verbatim), LICENSE
    // and UPSTREAM.json, no pristine upstream copy, and no SVG markup.
    if (await carriesUpstream(cwd)) {
      assert.deepEqual(await attributionProblems(join(extracted, 'package')), [], `${manifest.name}: the durable-harness attribution and boundary rules (scripts/upstream-attribution.mjs)`);
      attributed.push(manifest.name);
    } else {
      assert.deepEqual(await boundaryProblems(join(extracted, 'package'), { allow: bundledAllowances(ALLOWED_MARKS[directory] ?? [], packed.bundledFrom) }), [], `${manifest.name}: the boundary rules every package keeps (scripts/upstream-attribution.mjs)`);
    }
    console.log(`Packed and inspected ${manifest.name}@${manifest.version} (${names.length} files)`);
  }
  assert.ok(attributed.includes('@parcha/agentrun-kernel'), 'the harness seam is checked for its attribution');
  assert.ok(attributed.includes('@parcha/agentrun-harness-claude'), 'the Claude Agent adapter is checked for its attribution');
  assert.ok(attributed.includes('@parcha/agentrun-harness-codex'), 'the Codex adapter is checked for its attribution');
  receipt.checks.push(`Boundary rules passed on every package; attribution rules for vercel-labs/durable-harness code passed: ${attributed.join(', ')}.`);
  receipt.checks.push('Archive paths, file allowlist, heuristic secret scan, and dependency boundary inspection passed.');
  return tarballs;
}

/** The workflow views, from their archive and the DSL's, in an empty app on each React they take as a peer (18 and 19),
 *  each with the newest release of that major from the registry: a NodeNext type-check of a page that renders them, and
 *  the page run in jsdom, where the graph draws the workflow's nodes. Returns `{ react18: true, react19: true }`. */
async function workflowUiSmoke(tarballs, packageDirectories) {
  const archives = ['dsl', 'workflow-ui'].map(directory => tarballs[packageDirectories.indexOf(directory)]);
  const typescript = (await json(join(root, 'node_modules', 'typescript', 'package.json'))).version;
  const rendered = {};
  for (const major of ['18', '19']) {
    const app = join(temporary, `workflow-ui-react-${major}`);
    await mkdir(app);
    await writeFile(join(app, 'package.json'), JSON.stringify({ name: `workflow-ui-react-${major}`, version: '1.0.0', private: true, type: 'module' }));
    await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact', ...archives, `react@^${major}`, `react-dom@^${major}`], app);
    await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--save-dev', '--save-exact', `typescript@${typescript}`, `@types/react@^${major}`, `@types/react-dom@^${major}`, 'jsdom@25.0.1'], app);
    await writeFile(join(app, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'ES2023', module: 'NodeNext', moduleResolution: 'NodeNext', jsx: 'react-jsx', strict: true, noEmit: true, lib: ['ES2023', 'DOM'], types: [] }, include: ['page.tsx'] }));
    await writeFile(join(app, 'page.tsx'), `import "@parcha/agentrun-workflow-ui/styles.css";
import { workflowGraph } from "@parcha/agentrun-dsl/graph";
import { GraphLegend, NodeForm, RunGraphView, WorkflowEditor, WorkflowGraph, type LoadRunGraph, type RunGraph, type ValidateWorkflow } from "@parcha/agentrun-workflow-ui";
declare const workflow: Parameters<typeof workflowGraph>[0];
declare const validate: ValidateWorkflow;
declare const load: LoadRunGraph;
export const page = <div className="agentrun-wf"><WorkflowGraph graph={workflowGraph(workflow)} label="smoke" /><GraphLegend run /></div>;
export const parts: unknown[] = [RunGraphView, WorkflowEditor, NodeForm, validate, load, null as RunGraph | null];
`);
    await run(process.execPath, [join(app, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.json'], app);
    await writeFile(join(app, 'render.mjs'), `import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
const dom = new JSDOM('<!doctype html><div class="agentrun-wf" id="root"></div>', { pretendToBeVisual: true });
for (const name of ['window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement', 'SVGElement', 'MutationObserver', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame']) Object.defineProperty(globalThis, name, { value: dom.window[name], configurable: true, writable: true });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const React = await import('react');
const { createRoot } = await import('react-dom/client');
const act = React.act ?? (await import('react-dom/test-utils')).act;
const { WorkflowGraph } = await import('@parcha/agentrun-workflow-ui');
const { workflowGraph } = await import('@parcha/agentrun-dsl/graph');
const workflow = { v: 2, name: 'smoke', root: { node: 'chain', label: 'main', steps: [{ node: 'code', label: 'add', code: 's => s' }, { node: 'code', label: 'copy', code: 's => s' }] } };
const root = createRoot(document.getElementById('root'));
await act(async () => root.render(React.createElement(WorkflowGraph, { graph: workflowGraph(workflow), label: 'smoke' })));
const svg = document.querySelector('.agentrun-wf svg.wf');
assert.ok(svg, 'the graph is an svg.wf inside the root class');
for (const label of ['add', 'copy']) assert.ok([...svg.querySelectorAll('.label')].some(node => node.textContent === label), 'the graph draws ' + label);
assert.match(readFileSync(new URL(import.meta.resolve('@parcha/agentrun-workflow-ui/styles.css')), 'utf8'), /\.agentrun-wf svg\.wf \{/);
await act(async () => root.unmount());
console.log(JSON.stringify({ react: React.version }));
`);
    const { react } = JSON.parse((await run(process.execPath, ['render.mjs'], app)).stdout);
    assert.equal(react.split('.')[0], major, `the app runs React ${major}`);
    rendered[`react${major}`] = true;
    // The views' production dependencies are in neither the server consumer nor the harness module, so their audit is
    // here, on each app, under the same exceptions and the same AGENTRUN_AUDIT mode as the server consumer's.
    const auditRun = await run('npm', ['audit', '--omit=dev', '--json'], app, true);
    const audit = JSON.parse(auditRun.stdout);
    assert.ok(audit.metadata?.vulnerabilities, `npm audit could not produce a vulnerability report for the React ${major} app`);
    const appLock = JSON.parse(await readFile(join(app, 'package-lock.json'), 'utf8'));
    const installed = Object.fromEntries(Object.values(audit.vulnerabilities ?? {}).flatMap(entry => entry.nodes ?? []).map(node => [node, appLock.packages[node]?.version]));
    const { accepted, blocking } = auditBlockers(audit, Date.now(), undefined, installed);
    (receipt.workflowUiAudit ??= {})[`react${major}`] = { vulnerabilities: audit.metadata.vulnerabilities, accepted, blocking, installed };
    await writeFile(join(receiptDir, `npm-audit-workflow-ui-react-${major}.json`), JSON.stringify(audit, null, 2) + '\n');
    if (blocking.length && process.env.AGENTRUN_AUDIT === 'report') console.log(`::warning::The workflow views' production dependencies on React ${major} have high or critical advisories: ${blocking.map(entry => entry.package).join(', ')} (AGENTRUN_AUDIT=report: reported, not blocking)`);
    else assert.deepEqual(blocking, [], `The workflow views' production dependencies on React ${major} have high or critical advisories; see .release/npm-audit-workflow-ui-react-${major}.json`);
    receipt.checks.push(`The workflow views, from their archive and the DSL's, type-checked under NodeNext and drew a workflow's graph in jsdom on React ${react}.`);
    console.log(`Workflow views: NodeNext type-check and the graph drawn on React ${react}.`);
  }
  return rendered;
}

/** Installs `tarballs` in clean consumers (no lockfile: dependencies resolve from the registry) and runs the smoke, the type
 *  checks and the dependency audit there. This runs code from the registry, so the merge queue keeps the archives before it
 *  (--pack-only, then --packed in a job of its own). */
async function smoke(tarballs) {
  const packageDirectories = PACKED_DIRECTORIES;
  const consumer = join(temporary, 'consumer');
  await mkdir(consumer);
  // The consumer has no lockfile, so the @earendil-works packages that an upstream @earendil-works package depends on by
  // range float to the newest release, and an upstream package then runs beside siblings it was not released with (a
  // coding agent at one version, its codemode at the next). Each such edge is pinned to the version this repository's
  // lockfile resolves for that parent. Our own packages' peer ranges are not touched: they select what they select.
  const rootLock = npmTree(root);
  const npmMajor = Number((await run('npm', ['--version'])).stdout.trim().split('.')[0]);
  // The drift check below fails the run if a future npm resolves either override shape differently.
  const pinned = buildOverrides(rootLock, npmMajor);
  const { overrides, held } = pinned;
  await writeFile(join(consumer, 'package.json'), JSON.stringify({ name: 'agentrun-clean-consumer', version: '1.0.0', private: true, type: 'module', overrides }));
  // npm normalizes executable archive entries to its file baseline before both masks apply.
  // In a group-writable environment (system umask 002), a correct 0755 archive installs as 0775.
  const npmUmask = Number((await run('npm', ['config', 'get', 'umask'], consumer)).stdout.trim());
  const installedDaemonMode = npmExecutableMode(npmUmask, process.umask());
  receipt.installedPermissions = { npmUmask, systemUmask: process.umask(), daemonMode: installedDaemonMode };
  // The workflow views are a browser package with React as a peer: in this consumer npm would install a React for them,
  // which @earendil-works/chord's optional React peer (one exact version) then refuses. The server's packages and the
  // harness module below install without them; the views are smoked in apps of their own (workflowUiSmoke).
  const browserPackages = ['workflow-ui'];
  const together = tarballs.filter((_, index) => !browserPackages.includes(packageDirectories[index]));
  const installedTogether = receipt.packages.filter((_, index) => !browserPackages.includes(packageDirectories[index]));
  await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact', ...together], consumer);
  const typescript = await json(join(root, 'node_modules', 'typescript', 'package.json'));
  const nodeTypes = await json(join(root, 'node_modules', '@types', 'node', 'package.json'));
  const zod = await json(join(root, 'node_modules', 'zod', 'package.json'));
  // The Pi packages, at the repository's versions: a host or application supplies them, so the consumer does.
  const peers = [];
  for (const name of ['@earendil-works/pi-coding-agent', '@earendil-works/pi-agent-core', '@earendil-works/pi-tui', '@earendil-works/pi-ai', 'typebox']) peers.push(`${name}@${(await json(join(root, 'node_modules', name, 'package.json'))).version}`);
  await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--save-dev', '--save-exact', `typescript@${typescript.version}`, `@types/node@${nodeTypes.version}`, `zod@${zod.version}`, ...peers], consumer);
  // Every @earendil-works package in the consumer is at a version the repository's lockfile holds for that name.
  const consumerLock = JSON.parse(await readFile(join(consumer, 'package-lock.json'), 'utf8'));
  const drifted = findDrift(consumerLock.packages, held);
  assert.deepEqual(drifted, [], `The consumer holds @earendil-works packages the repository does not hold, or at versions it does not hold: ${drifted.join(', ')}`);
  receipt.checks.push('Every @earendil-works package in the consumer resolves at a version the repository lockfile holds for it.');
  // The versions the consumer landed on are printed and filed before they are judged, so a failure shows what was installed.
  const copies = listCopies(consumerLock.packages);
  const developed = developedVersions(rootLock);
  const peerRanges = {};
  for (const packed of installedTogether) {
    const ranges = Object.fromEntries(Object.entries((await json(join(consumer, 'node_modules', packed.name, 'package.json'))).peerDependencies ?? {}).filter(([name]) => name in developed));
    if (Object.keys(ranges).length) peerRanges[packed.name] = ranges;
  }
  receipt.piFamily = { developedOn: developed, copies };
  for (const copy of copies) console.log(`Consumer holds ${copy.name}@${copy.version} at ${copy.location}`);
  const piProblems = checkPiFamily(copies, developed, peerRanges, laggingWorkspaces(rootLock, developed));
  if (piProblems.length) throw new Error(`The packages installed together do not land on the pi version the repository develops on:\n${piProblems.join('\n')}`);
  receipt.checks.push(`The consumer holds one pi-durable and one chord, at ${developed['@earendil-works/pi-durable']} and ${developed['@earendil-works/chord']}, the versions the repository develops the durable packages on.`);
  for (const packed of installedTogether) {
    const installed = await json(join(consumer, 'node_modules', packed.name, 'package.json'));
    assert.equal(installed.version, packed.version, `Installed version mismatch: ${packed.name}`);
  }
  receipt.checks.push('Exact tarballs installed in an empty consumer with lifecycle scripts disabled.');

  // Preload before imports: even a dependency cannot quietly call a model in these smoke tests.
  await writeFile(join(consumer, 'deny-network.mjs'), `import net from 'node:net';
import http from 'node:http'; import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
const denied = () => { throw new Error('Networking prohibited during package smoke tests'); };
globalThis.fetch = denied; net.Socket.prototype.connect = denied;
http.request = denied; http.get = denied; https.request = denied; https.get = denied;
syncBuiltinESMExports();
`);
  const starter = join(temporary, 'starter');
  await cp(join(root, 'examples/starter'), starter, {
    recursive: true, filter: path => !['node_modules', 'dist'].includes(basename(path)),
  });
  receipt.starter = { commands: [], network: 'Build, tests and demonstrations prohibited; installation allowed.' };
  const starterEnv = { ...env, NODE_OPTIONS: `--import=${join(consumer, 'deny-network.mjs')}` };
  async function starterCommand(args, expectedExit = 0, offline = true) {
    const result = await run('npm', args, starter, true, offline ? starterEnv : env);
    receipt.starter.commands.push({ command: ['npm', ...args], ...result });
    assert.equal(result.exitCode, expectedExit, `Standalone starter: npm ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
    return result.stdout;
  }
  const starterTarballs = tarballs.filter((_, index) => ['dsl', 'jev'].includes(packageDirectories[index]));
  await starterCommand(['install', '--ignore-scripts', '--no-audit', '--no-fund', ...starterTarballs], 0, false);
  assert.ok((await lstat(join(starter, 'node_modules/@parcha/agentrun-dsl'))).isDirectory(), 'Starter must install the DSL package, not a workspace symlink');
  await starterCommand(['test']);
  const starterOutput = await starterCommand(['start']);
  assert.match(starterOutput, /\[review-policy\]/);
  assert.match(starterOutput, /\[incident-policy\]/);
  assert.doesNotMatch(starterOutput, /\[advert\]/);
  assert.match(starterOutput, /2 passages retained\. The exception stays with the rule\./);
  const missingEvidence = await starterCommand(['start', '--', '--no-evidence'], 2);
  assert.match(missingEvidence, /Needs research: No selected evidence answers:/);
  assert.doesNotMatch(missingEvidence, /passages retained/);
  receipt.starter.status = 'passed';
  receipt.checks.push('Standalone TypeScript starter installed only DSL/Jev tarballs and its own dependencies; strict build, component tests, success and missing-evidence exit 2 passed offline.');
  console.log('Standalone starter: installed packages, strict compilation, tests, evidence selection and missing-evidence exit 2 passed without runtime network.');
  receipt.eve = await verifyEvePackage({ root, parentDirectory: temporary,
    tarballs: Object.fromEntries(['client', 'dsl', 'eve'].map(directory => [directory, tarballs[packageDirectories.indexOf(directory)]])) });
  receipt.checks.push('Standalone eve project installed client/DSL/eve archives; mount types, production build without agent overrides, deployed schema assets and original callback execution passed offline.');
  console.log('Installed eve extension: mount, production build, package assets and workflow callback passed without network.');

  // The harness module HARNESS.md walks through, outside this checkout on the packed tarballs: it typechecks against the
  // installed @parcha/agentrun-serve/harness and /conformance types, and passes the conformance suite on the installed
  // fake ACP agent. The suite's cases reach the fake over loopback (MCP over HTTP), so the deny-network preload is off.
  const harnessModule = join(temporary, 'harness-module');
  await cp(join(root, 'examples/harness-module'), harnessModule, {
    recursive: true, filter: path => !['node_modules', 'dist'].includes(basename(path)),
  });
  receipt.harnessModule = { commands: [], network: 'Installation, and loopback alone during the tests: the suite reaches the fake ACP agent on this machine.' };
  async function harnessModuleCommand(args) {
    const result = await run('npm', args, harnessModule, true, env);
    receipt.harnessModule.commands.push({ command: ['npm', ...args], ...result });
    assert.equal(result.exitCode, 0, `Harness module example: npm ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
    return result.stdout;
  }
  await harnessModuleCommand(['install', '--ignore-scripts', '--no-audit', '--no-fund', ...together]);
  assert.ok((await lstat(join(harnessModule, 'node_modules/@parcha/agentrun-harness-acp'))).isDirectory(), 'The harness module must install the ACP adapter package, not a workspace symlink');
  const harnessModuleOutput = await harnessModuleCommand(['test']);
  assert.match(harnessModuleOutput, /ℹ fail 0/);
  // 28: the goose facts rule out four of the suite's 32 cases (three need a message taken mid-turn, one a cut answer the run goes on from).
  assert.match(harnessModuleOutput, /ℹ pass 28/);
  receipt.harnessModule.status = 'passed';
  receipt.checks.push('The harness module example installed from the tarballs, typechecked against the installed harness and conformance types, and passed the conformance suite on the installed fake ACP agent.');
  console.log('Harness module example: installed packages, typecheck and the conformance suite on the fake ACP agent passed.');
  const offlineNode = args => run(process.execPath, ['--import', './deny-network.mjs', ...args], consumer);
  const skillData = join(temporary, 'creation-skills');
  const skillRead = async (name, ...args) => JSON.parse((await offlineNode(['node_modules/@parcha/agentrun/bin/agentrun.mjs', 'skill', 'read', '--name', name, '--data', skillData, ...args])).stdout);
  const pinnedSkill = await skillRead('agentrun-create');
  assert.equal(pinnedSkill.bundle_sha256, creationManifest.sha256);
  assert.equal(pinnedSkill.version, creationManifest.version);
  for (const file of creationFiles) assert.deepEqual(await readFile(join(pinnedSkill.release, file)), await readFile(join(root, 'packages/serve/skills/agentrun-create', file)), `Installed CLI retained exact ${file} without a network request`);
  for (const file of Object.keys(creationManifest.files).filter(file => file.startsWith('use-cases/'))) {
    const name = file.split('/')[1];
    const module = await skillRead(name, '--revision', pinnedSkill.bundle_sha256);
    assert.equal(module.sha256, creationManifest.files[file]);
    assert.equal(module.bundle_sha256, pinnedSkill.bundle_sha256);
    assert.equal(module.path, join(pinnedSkill.release, file));
  }
  receipt.checks.push('The installed CLI reads the shared creation workflow and all five use cases with one immutable revision, without credentials or network.');
  for (const scenario of ['billing', 'technical', 'ambiguous']) {
    const result = JSON.parse((await offlineNode(['node_modules/@parcha/agentrun-dsl/dist/cli.js', 'demo', '--scenario', scenario, '--json'])).stdout);
    assert.equal(result.mode, 'scripted');
    assert.equal(result.scenario, scenario);
    assert.equal(result.result.status, scenario === 'ambiguous' ? 'escalated' : 'complete');
    if (scenario !== 'ambiguous') assert.deepEqual(result.result.output, { queue: scenario, priority: scenario === 'technical' ? 'high' : 'normal' });
    else assert.equal(result.result.escalation.kind, 'human_review');
    assert.ok(result.events.some(event => event.type === 'judge.answered'));
    receipt.demos.push({ scenario, status: result.result.status, output: result.result.output ?? null, events: result.events.map(event => ({ type: event.type, label: event.label })) });
  }
  console.log('Installed CLI: billing, technical, and ambiguous scenarios passed without network.');
  await writeFile(join(consumer, 'smoke.mjs'), `import assert from 'node:assert/strict';
import { runWorkflow, validateWorkflow, defineWorkflow, runTypedWorkflow, inspectWorkflow, formatWorkflowTree, authorWorkflow, authorContract, loadAuthorReference } from '@parcha/agentrun-dsl';
import { z } from 'zod';
import { supportTriage } from '@parcha/agentrun-dsl/demo';
import { openRecovery, withRecovery, memoryStore } from '@parcha/agentrun-dsl/recovery';
import { registerStoreConformance } from '@parcha/agentrun-dsl/recovery/testing';
import { WORKFLOW_NODE_KINDS } from '@parcha/agentrun-dsl/vocabulary';
import { formatPointerWarning, parsePointerWarning } from '@parcha/agentrun-dsl/pointer-warning';
import { compileQuestions } from '@parcha/agentrun-dsl/system-one';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJevRunner } from '@parcha/agentrun-jev';
import * as browser from '@parcha/pi-browser';
import * as browserDurable from '@parcha/pi-browser/durable';
import * as browserTesting from '@parcha/pi-browser/testing';
import * as browserCdp from '@parcha/pi-browser/providers/cdp';
import * as decisions from '@parcha/agentrun-decisions';
import * as client from '@parcha/agentrun-client';
import agentrunEve from '@parcha/agentrun-eve';
import { learned_workflow as eveWorkflow } from '@parcha/agentrun-eve/tools';
import { judgeFromProvider } from '@parcha/agentrun-dsl';
import { registerDecisionProviderConformance } from '@parcha/agentrun-dsl/testing';
import * as adapters from '@parcha/agentrun-kernel';
import * as adaptersTesting from '@parcha/agentrun-kernel/testing';
import * as adaptersKernel from '@parcha/agentrun-kernel/kernel';
import * as adaptersProcess from '@parcha/agentrun-kernel/process';
import { createRegistry, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import { createModels } from '@earendil-works/pi-ai/models';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { execFileSync } from 'node:child_process';
import * as serve from '@parcha/agentrun-serve';
import * as serveHarness from '@parcha/agentrun-serve/harness';
import * as serveConformance from '@parcha/agentrun-serve/conformance';
import * as acp from '@parcha/agentrun-harness-acp';
import * as acpFacts from '@parcha/agentrun-harness-acp/facts';
import * as acpTesting from '@parcha/agentrun-harness-acp/testing';
import * as computer from '@parcha/agentrun-computer';
import * as computerMount from '@parcha/agentrun-computer/mount';
import * as sessions from '@parcha/agentrun-import';
import * as web from '@parcha/agentrun-web';
import * as webServer from '@parcha/agentrun-web/server';
import * as webUrls from '@parcha/agentrun-web/text-urls';
assert.equal(validateWorkflow(supportTriage).ok,true);
const schema=JSON.parse(await readFile(new URL(import.meta.resolve('@parcha/agentrun-dsl/schema')),'utf8'));
assert.equal(schema.$id,'https://agentrun.ai/schema/v2/workflow.schema.json');
const workflow = { v:2, name:'consumer', schemas:{Result:{type:'object',properties:{total:{type:'number'}},required:['total'],additionalProperties:false}},output:{schemaId:'Result',path:'result'},root:{node:'code',label:'add',code:'s => ({result:{total:s.left+s.right}})'}};
assert.equal(validateWorkflow(workflow).ok,true);
assert.deepEqual((await runWorkflow(workflow,{left:2,right:3},{})).output,{total:5});
const recovery=await openRecovery(memoryStore(),workflow,{key:'consumer'});
assert.deepEqual((await runWorkflow(workflow,{left:2,right:3},withRecovery(recovery,{}))).output,{total:5});
await recovery.close(); assert.equal(recovery.resumed,false); assert.equal(typeof registerStoreConformance,'function');
const typed=defineWorkflow({name:'installed-authoring',schemas:{Input:z.strictObject({text:z.string()}),Output:z.strictObject({text:z.string()})},input:'Input',output:{schema:'Output',path:'result'},steps:[{node:'code',label:'copy',code:'s => ({result:{text:s.text}})'}]});
assert.deepEqual((await runTypedWorkflow(typed,{text:'installed'},{})).output,{text:'installed'});
assert.equal(inspectWorkflow(typed).checked,'structure-only');
assert.ok(formatWorkflowTree(inspectWorkflow(typed)).includes('copy [code]'));
assert.deepEqual((await runWorkflow(JSON.parse(JSON.stringify(typed)),{text:'serialized'},{})).output,{text:'serialized'});
const judge=createJevRunner({client:{async systemOne(){return {model:'fake',answers:{ok:{type:'noul',noul:.9}},usage:{input_tokens:1,output_tokens:1}};}}});
assert.equal((await judge({label:'check',kind:'judge',state:{ok:true},questions:{ok:{type:'noul',instructions:'Is it okay?'}}})).answers.ok.noul,.9);
assert.equal(typeof authorWorkflow,'function');
assert.ok(browser.BROWSER_TOOLS.length>0); assert.equal(typeof browserDurable.createBrowserExtension,'function'); assert.equal(typeof browserTesting.FakeBackend,'function'); assert.equal(typeof browserCdp.cdpProvider,'function');
assert.ok(loadAuthorReference('language').includes(authorContract()));
{ assert.equal(typeof serve.startServe,'function'); const servePkg=join(process.cwd(),'node_modules','@parcha','agentrun-serve'); assert.ok(JSON.parse(await readFile(join(servePkg,'dist','openapi','agentrun-v2.openapi.json'),'utf8')).openapi,'the install has the contract its build copies, dist/openapi/agentrun-v2.openapi.json'); const caps=await serve.capabilities({}); assert.equal(caps.contract,'agentrun.v2/0'); assert.equal(caps.backend,'local'); assert.deepEqual(caps.models,{source:'providers',route_prefix:null,fast:null,default:null,strong:null,ready:false,needs:'key',priced:null}); assert.deepEqual(caps.harnesses.map((h)=>[h.id,h.default_model]),[['pi',null],['claude-agent',null],['codex',null],['opencode',null]]); assert.equal(serve.ERROR_STATUS.unsupported_here,501); }
{ assert.deepEqual(Object.keys(serveHarness),[],'the harness subpath is types alone: a module that imports it loads nothing of serve'); assert.deepEqual(Object.keys(serveConformance).sort(),['MAX_RESTARTS','createAdapterLoop','registerHarnessConformance','suiteHostTools']); assert.equal(typeof serveConformance.registerHarnessConformance,'function'); assert.equal(typeof serveConformance.suiteHostTools,'function'); assert.equal(typeof serveConformance.createAdapterLoop,'function'); assert.equal(serveConformance.MAX_RESTARTS,5); }
{ assert.equal(typeof acp.acpAdapter,'function'); assert.equal(acpFacts.acpFacts,acp.acpFacts); assert.equal(acp.gooseFacts.id,'goose'); assert.equal(acp.recipeFile('goose').id,'goose','the install reads Goose\\'s recipe from its own recipes/goose.json'); assert.ok(acp.GOOSE_PIN.version,'Goose\\'s pin'); }
{ assert.deepEqual(Object.keys(acpTesting).sort(),['FAKE_ACP_AGENT','fakeAgentRecipe']); assert.ok(acpTesting.FAKE_ACP_AGENT.endsWith('/testing/fake-acp-agent.mjs')); await readFile(acpTesting.FAKE_ACP_AGENT,'utf8'); const recipe=acpTesting.fakeAgentRecipe('packed',await mkdtemp(join(tmpdir(),'fake-acp-')),[]); assert.equal(recipe.args[0],acpTesting.FAKE_ACP_AGENT,'the fake agent a module tests on is the one in its own install'); }
{ const faux=adaptersTesting.fauxAdapter({script:()=>[{submit:{answer:'ok'}}]}); const runNode=adapters.createHarnessRunner(faux,{store:adaptersTesting.memorySessionStore()}); assert.deepEqual(await runNode({kind:'agent',label:'smoke',system:[],user:'{}',schema:{type:'object',required:['answer'],properties:{answer:{type:'string'}}}}),{answer:'ok'}); assert.equal(faux.requests,1); assert.equal(typeof adapters.HarnessRunError,'function'); assert.equal(adapters.SUBMIT_TOOL,'submit'); }
{ const drive=await adaptersKernel.openDrive({writer:await adaptersTesting.memorySessionStore().open('packed'),signal:new AbortController().signal}); assert.equal(await drive.effect('k',{name:'k',replay:'never'},async()=>'ok'),'ok'); await drive.submit({id:'p',kind:'prompt',text:'hi'}); await adaptersProcess.placeSubmissions(drive,drive.pending()); assert.deepEqual(drive.pending(),[]); assert.equal(typeof adaptersKernel.Restart,'function'); assert.equal(typeof adaptersProcess.NativeJournal,'function'); }
{ const fetch=async()=>new Response(JSON.stringify({mode:'fast',answers:{holds:{type:'noul',noul:0.9},pick:{type:'choice',choice:'a',probabilities:{a:0.75,b:0.25}}},citations:[{url:'https://example.org/a',excerpts:[]}],usage:{input_tokens:1,output_tokens:0},decision_id:'decisions_0'}),{status:200,headers:{'content-type':'application/json'}}); const result=await judgeFromProvider(decisions.parallelProvider({apiKey:'fake-test-key',fetch}))({label:'smoke',kind:'judge',state:{},questions:{holds:{type:'noul',instructions:'Q?'},pick:{type:'choice',instructions:'Which?',criteria:{a:null,b:null}}}}); assert.equal(result.answers.holds.noul,0.9); assert.equal(result.answers.pick.confidence,0.5); assert.deepEqual([result.cost_basis,result.evidence.length,result.confidence_source.pick],['estimate',1,'derived']); assert.equal(typeof registerDecisionProviderConformance,'function'); }
{ assert.deepEqual(Object.keys(computerMount).sort(),['MOUNT_KINDS','WORKSPACE','checkMount','epochProblem','readBackOf']); for (const name of Object.keys(computerMount)) assert.equal(computerMount[name],computer[name],name); assert.equal(computerMount.WORKSPACE,'/workspace'); assert.deepEqual(computerMount.checkMount({kind:'bind',path:'relative'},['bind']).map(r=>r.field),['mount']); assert.deepEqual(computerMount.readBackOf({kind:'archil',disk:'d',region:'r',folder:'f',token:'t'},7),{kind:'archil',disk:'d',region:'r',folder:'f',exclusive:true,epoch:7}); assert.ok('other' in computerMount.readBackOf({kind:'archil',disk:'d',region:'r',folder:'f',token:'t'}),'an Archil read-back with no epoch is refused'); assert.ok(computer.providerIds.length>0); for (const id of computer.providerIds) { const module=await computer.providerModule(id); const mounts=computer.descriptorOf(id)?.mounts; assert.ok(Array.isArray(mounts)&&mounts.every(kind=>computerMount.MOUNT_KINDS.includes(kind)),id+' mounts'); assert.equal(module.MOUNT,undefined,id+' exports no MOUNT: the descriptor holds its mounts'); assert.equal(typeof module.create,'function',id+' create'); assert.equal(module.fromEnv,undefined,id+' has no fromEnv'); } const pkg=join(process.cwd(),'node_modules','@parcha','agentrun-computer'); for (const arch of ['amd64','arm64']) assert.equal((await stat(join(pkg,'dist','computerd-linux-'+arch))).mode&0o7777,${installedDaemonMode},'the install has dist/computerd-linux-'+arch+', executable with npm and system umasks applied'); }
{ assert.deepEqual(sessions.normalizeUsage('openai',{input_tokens:10,cached_input_tokens:4,output_tokens:3,reasoning_output_tokens:1}),{input:6,output:3,cacheRead:4,cacheWrite:0,reasoning:1},'input excludes the cache'); assert.deepEqual([...sessions.SOURCES].sort(),['claude-code','codex','copilot','cursor','opencode','pi']); assert.deepEqual(await sessions.parseHome(await mkdtemp(join(tmpdir(),'import-home-')),{env:{}}),[],'an empty home has no sessions'); }
{ assert.equal(webServer.parallelExtractFee(1).usd,0.001); assert.ok(new web.PaidRefused('no price') instanceof Error); assert.equal(typeof web.createWeb,'function'); assert.equal(web.fetchPage,undefined,'a server piece is in ./server alone'); assert.deepEqual([...webUrls.linksOf('see https://example.org/a and more')],['https://example.org/a']); const page=await webServer.fetchPage('https://example.org/'); assert.equal(page.ok,false,'with no guard nothing is fetched'); assert.match(page.error,/no public-host guard/); }
{ const key='fake-test-key-0123456789'; const seen=[]; const fetch=async(url,init)=>{ seen.push([url,init.headers.authorization]); return new Response(JSON.stringify({error:{code:'bad_request',message:'echo '+key}}),{status:400,headers:{'content-type':'application/json'}}); }; const c=new client.AgentRun({baseUrl:'https://agentrun.example.com/v2',apiKey:key,fetch}); await assert.rejects(c.runs.get('..'),client.AgentRunUsage); assert.throws(()=>new client.AgentRun({baseUrl:'https://agentrun.example.com/v2',apiKey:'a\\nb'}),client.AgentRunAuthError); const refused=await c.agents.get('a b').catch((error)=>error); assert.ok(refused instanceof client.AgentRunRefused); assert.deepEqual([refused.status,refused.code,refused.error.message],[400,'bad_request','echo [hidden]']); assert.ok(!refused.message.includes(key)); assert.deepEqual(seen,[['https://agentrun.example.com/v2/agents/a%20b','Bearer '+key]]); }
assert.equal(typeof agentrunEve,'function'); assert.ok(eveWorkflow);
{ assert.ok(WORKFLOW_NODE_KINDS.includes('judge')); assert.deepEqual(parsePointerWarning(formatPointerWarning('X','/root','m')),{code:'X',pointer:'/root',message:'m'}); assert.equal(compileQuestions({type:'object',properties:{ok:{type:'boolean',description:'Okay?'}},required:['ok']}).ok,true,'the browser subpaths an editor reads: ./vocabulary, ./pointer-warning and ./system-one'); }
console.log(JSON.stringify({core:true,jev:true,browser:true,serve:true,decisions:true,adapters:true,computer:true,import:true,web:true,client:true,eve:true,network:'prohibited'}));
`);
  const smoke = { ...JSON.parse((await offlineNode(['smoke.mjs'])).stdout), workflowUi: await workflowUiSmoke(tarballs, packageDirectories) };
  assert.deepEqual(smoke, runtimeSmokeChecks);
  receipt.runtimeSmoke = smoke;
  assert.match((await offlineNode(['node_modules/@parcha/agentrun-serve/dist/cli.js', '--help'])).stdout, /^usage: agentrun-serve /, 'the installed agentrun-serve bin prints its usage');
  assert.match((await offlineNode(['node_modules/@parcha/agentrun/bin/agentrun.mjs', '--help'])).stdout, /^Usage: npx @parcha\/agentrun /, 'the installed agentrun bin prints its usage');
  // A host that checks a run folder's mount imports @parcha/agentrun-computer/mount: in a fresh process, the loader loads
  // dist/mount.js and node's built-ins, and no provider, vendor SDK or conformance module.
  await writeFile(join(consumer, 'computer-mount.mjs'), `import { registerHooks } from 'node:module';
const loaded = [];
registerHooks({ load(url, context, next) { loaded.push(url); return next(url, context); } });
const mount = await import('@parcha/agentrun-computer/mount');
console.log(JSON.stringify({ loaded: loaded.filter(url => !url.startsWith('node:')), resolved: import.meta.resolve('@parcha/agentrun-computer/mount'), names: Object.keys(mount).sort() }));
`);
  const mountLoad = JSON.parse((await offlineNode(['computer-mount.mjs'])).stdout);
  assert.match(mountLoad.resolved, /\/node_modules\/@parcha\/agentrun-computer\/dist\/mount\.js$/, 'the installed ./mount subpath is dist/mount.js');
  assert.deepEqual(mountLoad.loaded, [mountLoad.resolved], 'importing @parcha/agentrun-computer/mount loads dist/mount.js and node built-ins alone');
  assert.deepEqual(mountLoad.names, ['MOUNT_KINDS', 'WORKSPACE', 'checkMount', 'epochProblem', 'readBackOf']);
  receipt.checks.push('The installed @parcha/agentrun-computer/mount loads dist/mount.js and node built-ins alone, in a fresh process: no provider, vendor SDK or conformance module.');
  // The egress proxy runs in a bare Node container from two binds of the installed package: dist/docker at /code/docker and
  // package.json at /code/package.json. Laid out the same way with nothing else beside it, the proxy refuses a missing list
  // in words, and with one listens on its socket, logs its ready line, and ends itself at its deadline.
  {
    const installed = join(consumer, 'node_modules/@parcha/agentrun-computer');
    const proxy = await mkdtemp(join(tmpdir(), 'agentrun-egress-'));
    try {
      await cp(join(installed, 'dist/docker'), join(proxy, 'code/docker'), { recursive: true });
      await cp(join(installed, 'package.json'), join(proxy, 'code/package.json'));
      await mkdir(join(proxy, 'egress'));
      const main = join(proxy, 'code/docker/egress-main.js');
      const refused = await run(process.execPath, [main], proxy, true);
      assert.equal(refused.exitCode, 2, `the packed egress proxy refuses a missing list with exit 2: ${refused.stderr || refused.stdout}`);
      assert.match(refused.stdout, /^egress: no host list was given/, 'the packed egress proxy says why it does not start');
      const deadline = new Date(Date.now() + 3_000).toISOString();
      const ran = await run(process.execPath, [main, '--socket', join(proxy, 'egress/egress.sock'), '--deadline', deadline, '--allow', 'example.org'], proxy, true);
      assert.equal(ran.exitCode, 0, `the packed egress proxy runs to its deadline: ${ran.stderr || ran.stdout}`);
      assert.match(ran.stdout, /^egress ready allow=example\.org$/m, 'the packed egress proxy logs its ready line');
      assert.match(ran.stdout, /the deadline .* has come, the proxy ends/, 'the packed egress proxy ends itself at its deadline');
    } finally {
      await rm(proxy, { recursive: true, force: true });
    }
  }
  receipt.checks.push('The installed @parcha/agentrun-computer egress proxy, laid out as its container binds it (dist/docker and package.json alone), refuses a missing list with exit 2, and with one logs its ready line and ends itself at its deadline.');
  if (requireConsole) {
    const index = await readFile(join(consumer, 'node_modules/@parcha/agentrun-serve/dist/console/index.html'), 'utf8').catch(() => '');
    assert.match(index, /\ssrc="\.\/assets\/[^"]+\.js"/, 'the installed agentrun-serve has the console, dist/console/index.html');
    // The console bundles third-party code; its notices ship beside it, one section per bundled package with its license
    // text, and NOTICE points to them. React and the fonts are in every console bundle, so a notices file without them is not
    // this bundle's.
    const notices = await readFile(join(consumer, 'node_modules/@parcha/agentrun-serve/dist/console/THIRD-PARTY-NOTICES.txt'), 'utf8').catch(() => '');
    assert.match(notices, /^Third-party software in the AgentRun console\n/, 'the installed agentrun-serve has the console\'s notices, dist/console/THIRD-PARTY-NOTICES.txt');
    for (const name of ['react', 'react-dom']) assert.match(notices, new RegExp(`^${name} \\d+\\.\\d+\\.\\d+ \\(MIT\\)\\n\\n\\S`, 'm'), `the console's notices list ${name} with its license text`);
    // Its fonts reach the bundle as assets a stylesheet imports, not as modules: their license is listed too.
    for (const font of ['jetbrains-mono', 'schibsted-grotesk']) assert.match(notices, new RegExp(`^@fontsource/${font} \\d+\\.\\d+\\.\\d+ \\(OFL-1\\.1\\)\\n\\n\\S`, 'm'), `the console's notices list its font @fontsource/${font} with its license text`);
    const serveNotice = await readFile(join(consumer, 'node_modules/@parcha/agentrun-serve/NOTICE'), 'utf8');
    assert.match(serveNotice, /dist\/console\/THIRD-PARTY-NOTICES\.txt/, "agentrun-serve's NOTICE points to the console's notices");
    receipt.checks.push('The installed agentrun-serve carries the console (dist/console/index.html) and its third-party notices (dist/console/THIRD-PARTY-NOTICES.txt, which NOTICE names); its files passed the same scans.');
  }
  const auditRun = await run('npm', ['audit', '--omit=dev', '--json'], consumer, true);
  const audit = JSON.parse(auditRun.stdout);
  await writeFile(join(receiptDir, 'npm-audit.json'), JSON.stringify(audit, null, 2) + '\n');
  assert.ok(audit.metadata?.vulnerabilities, 'npm audit could not produce a vulnerability report');
  // The version the consumer installed at each copy the report names: a `requiredBy` exception reads its packages' versions
  // here, and the release preflight reads them again from the receipt.
  const auditedVersions = Object.fromEntries(Object.values(audit.vulnerabilities ?? {}).flatMap(entry => entry.nodes ?? [])
    .map(node => [node, consumerLock.packages[node]?.version]));
  const { accepted, blocking } = auditBlockers(audit, Date.now(), undefined, auditedVersions);
  // AGENTRUN_AUDIT=report (the caller's choice: ci.yml for a change that leaves the dependencies alone, the release, the
  // nightly audit) reports what the audit finds and fails on none of it; anything else blocks on a high or critical
  // advisory no exception accepts. Either way the advisories are written to .release/audit-advisories.md.
  const reportOnly = process.env.AGENTRUN_AUDIT === 'report';
  receipt.audit = { vulnerabilities: audit.metadata.vulnerabilities, accepted, blocking, installed: auditedVersions, exitCode: auditRun.exitCode, mode: reportOnly ? 'report' : 'block' };
  // The views' apps (workflowUiSmoke) follow, so the release notes and the nightly issue read their advisories as well.
  const views = await Promise.all(Object.entries(receipt.workflowUiAudit ?? {}).map(async ([app, result]) => {
    const viewsAudit = JSON.parse(await readFile(join(receiptDir, `npm-audit-workflow-ui-react-${app.slice('react'.length)}.json`), 'utf8'));
    return `\nThe workflow views in a React ${app.slice('react'.length)} app: ${advisoryReport(viewsAudit, result.accepted, result.blocking)}`;
  }));
  await writeFile(join(receiptDir, 'audit-advisories.md'), [advisoryReport(audit, accepted, blocking), ...views].join(''));
  const unlisted = accepted.length + blocking.length !== audit.metadata.vulnerabilities.high + audit.metadata.vulnerabilities.critical;
  const problems = [
    ...(unlisted ? ['npm audit counts high or critical advisories it does not list; see .release/npm-audit.json'] : []),
    ...(blocking.length ? ['Production dependencies have high or critical advisories; see .release/npm-audit.json', ...expiredExceptions(audit, Date.now(), undefined, auditedVersions)] : []),
  ];
  if (reportOnly) {
    for (const problem of problems) console.log(`::warning::${problem} (AGENTRUN_AUDIT=report: reported, not blocking)`);
    receipt.checks.push(problems.length ? `Production dependency audit, report only: ${blocking.length} high or critical package(s) not accepted (${blocking.map(entry => entry.package).join(', ') || 'none'}); see .release/audit-advisories.md.` : 'Production dependency audit, report only: no high or critical advisory beyond the accepted exceptions.');
  } else {
    assert.ok(!unlisted, problems[0]);
    assert.deepEqual(blocking, [], problems.join(' '));
    receipt.checks.push(accepted.length ? `Production dependency audit contains no high or critical advisories beyond the accepted, expiring exceptions (${accepted.map(entry => `${entry.package} until ${entry.expires}`).join(', ')}).` : 'Production dependency audit contains no high or critical advisories.');
  }
  await writeFile(join(consumer, 'consumer.ts'), `import { runWorkflow, desugarWorkflow, defineWorkflow, runTypedWorkflow, type Workflow, type WorkflowDeps, type Predicate, type CallPredicate } from '@parcha/agentrun-dsl';
import { z } from 'zod';
import { createJevRunner, type JevOptions } from '@parcha/agentrun-jev';
import { authorWorkflow, type AuthorWorkflowOptions } from '@parcha/agentrun-dsl';
import { openRecovery, withRecovery, memoryStore } from '@parcha/agentrun-dsl/recovery';
const jevOptions: JevOptions = {client:{async systemOne(){return {answers:{ok:{type:'noul',noul:1}}};}}};
const deps: WorkflowDeps = { runJudge: createJevRunner(jevOptions) };
const workflow: Workflow = {v:2,name:'typed',schemas:{Result:{type:'object'}},output:{schemaId:'Result'},root:{node:'chain',steps:[]}};
async function useAll(author: AuthorWorkflowOptions) {
  const result = await runWorkflow(workflow,{}, deps);
  const candidate = await authorWorkflow(author);
  return [result.status,candidate.workflow.name];
}
void useAll;
async function recover(){ const driver=await openRecovery(memoryStore(),workflow,{key:'typed'}); const wrapped: WorkflowDeps = withRecovery(driver,deps); await driver.close(); return wrapped; }
void recover;
const equality: Predicate = {predicate:'field_equals',path:'ready',value:true};
const membership: Predicate = {predicate:'in',path:'status',values:['ready']};
// @ts-expect-error enum_equals is not a workflow poll predicate.
const invalidPoll: CallPredicate = {predicate:'enum_equals',value:'ready'};
const normalized = desugarWorkflow({...workflow,root:{node:'artifact',label:'write',type:'markdown',instructions:'Write'}});
// @ts-expect-error Normalization changes the node discriminant, so the result requires narrowing.
const stillArtifact: 'artifact' = normalized.root.node;
void [equality,membership,invalidPoll,stillArtifact];
const typed = defineWorkflow({name:'consumer-types',schemas:{Input:z.strictObject({text:z.string()}),Output:z.strictObject({text:z.string()})},input:'Input',output:{schema:'Output',path:'result'},steps:[{node:'code',label:'copy',code:'s => ({result:{text:s.text}})'}]});
async function typedConsumer(){
 const result=await runTypedWorkflow(typed,{text:'hello'},{});
 if(result.status==='complete'){
  const text:string=result.output.text;
  // @ts-expect-error inferred output is not a number.
  const invalid:number=result.output.text;
  void [text,invalid];
 }
 // @ts-expect-error input is inferred from the schema.
 await runTypedWorkflow(typed,{text:42},{});
}
void typedConsumer;
`);
  await run(process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit', '--strict', '--target', 'ES2023', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', 'consumer.ts'], consumer);
  await writeFile(join(consumer, 'jev-consumer.ts'), `import { createJevRunner, type JevJudge, type JevImage } from '@parcha/agentrun-jev';
import type { WorkflowDeps } from '@parcha/agentrun-dsl';
const image: JevImage = { bytes: new Uint8Array([0x89]), mime: 'image/png' };
const judge: JevJudge = createJevRunner({ model: 'jev-1.16.0' });
const asDep: NonNullable<WorkflowDeps['runJudge']> = judge;
const call = (): ReturnType<JevJudge> => judge({ label: 'door', kind: 'judge', state: '<photo>', questions: { door: { type: 'box', instructions: 'the door in <photo>' } }, assets: { '<photo>': image } });
void [asDep, call];
`);
  await run(process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit', '--strict', '--target', 'ES2023', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', 'jev-consumer.ts'], consumer);
  await writeFile(join(consumer, 'adapters-consumer.ts'), `import { openDrive, Restart, type Drive, type EffectRecord } from '@parcha/agentrun-kernel/kernel';
import { NativeJournal, placeSubmissions } from '@parcha/agentrun-kernel/process';
const place = async (drive: Drive): Promise<[EffectRecord | undefined, NativeJournal]> => { await placeSubmissions(drive, drive.pending()); return [drive.state().effects.get('k'), new NativeJournal(drive)]; };
const kernel: [typeof openDrive, typeof Restart] = [openDrive, Restart];
void [place, kernel];
`);
  await run(process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit', '--strict', '--skipLibCheck', '--target', 'ES2023', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', 'adapters-consumer.ts'], consumer);
  await writeFile(join(consumer, 'browser-consumer.ts'), `import { BROWSER_TOOLS, type BrowserPolicy } from '@parcha/pi-browser';
import { createBrowserExtension } from '@parcha/pi-browser/durable';
import { FakeBackend } from '@parcha/pi-browser/testing';
const browser: [typeof BROWSER_TOOLS, typeof createBrowserExtension, typeof FakeBackend, BrowserPolicy | undefined] = [BROWSER_TOOLS, createBrowserExtension, FakeBackend, undefined];
void browser;
`);
  await run(process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit', '--strict', '--skipLibCheck', '--target', 'ES2023', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', 'browser-consumer.ts'], consumer);
  await writeFile(join(consumer, 'computer-consumer.ts'), `import { checkMount, MOUNT_KINDS, readBackOf, WORKSPACE, type MountKind, type MountReadBack, type MountSpec } from '@parcha/agentrun-computer/mount';
import { descriptorOf, type ComputerProvider } from '@parcha/agentrun-computer';
// A host checks a run folder's mount from the subpath, and reads a provider's mount kinds from its descriptor.
const spec: MountSpec = { kind: 'bind', path: WORKSPACE };
const back: MountReadBack = readBackOf(spec);
const kinds: readonly MountKind[] = MOUNT_KINDS;
const takes = (id: string): readonly MountKind[] => descriptorOf(id)?.mounts ?? [];
// @ts-expect-error a read-back never holds the token.
const leaked: MountReadBack = { kind: 'archil', disk: 'd', region: 'r', folder: 'f', token: 't' };
void [back, checkMount(spec, kinds), takes, leaked, undefined as ComputerProvider | undefined];
`);
  await run(process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit', '--strict', '--skipLibCheck', '--target', 'ES2023', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', 'computer-consumer.ts'], consumer);
  // A harness module's author (HARNESS.md) types a module and a conformance subject from serve's two subpaths alone.
  await writeFile(join(consumer, 'harness-consumer.ts'), `import type { HarnessEntry, HarnessLaunch, HarnessModuleKit, HarnessTableModule, ModuleLaunch, RunnerHarness } from '@parcha/agentrun-serve/harness';
import { createAdapterLoop, MAX_RESTARTS, registerHarnessConformance, suiteHostTools, type ConformanceSubject, type TestFunction } from '@parcha/agentrun-serve/conformance';
const runner: RunnerHarness = { record: 'loop', adapter: async (launch: HarnessLaunch) => { throw new Error('not in this check: ' + launch.model); } };
export const entries: HarnessTableModule['entries'] = (builtins: Readonly<Record<string, HarnessEntry>>, kit: HarnessModuleKit) => ({
  mine: { ...builtins.pi, label: 'Mine', runner },
  theirs: kit.acpEntry({
    facts: builtins['claude-agent']!.facts!,
    recipe: (launch: ModuleLaunch) => ({ id: 'theirs', command: '/opt/theirs/bin/agent', args: ['acp', '--model', launch.model], declares: { load: true, mcp: 'http' }, billing: { kind: 'proxy' } }),
    proxy: () => async () => ({ env: {}, close: async () => {} }),
  }),
  unfinished: kit.acpEntry({
    facts: builtins['claude-agent']!.facts!,
    // @ts-expect-error a recipe names its id, command, declares and billing
    recipe: (launch: ModuleLaunch) => ({ model: launch.model }),
    proxy: () => async () => ({ env: {}, close: async () => {} }),
  }),
});
const subject: ConformanceSubject = { name: 'mine', createLoop: () => createAdapterLoop(async () => { throw new Error('not in this check'); }, { restartLimit: MAX_RESTARTS }) };
void [subject, suiteHostTools({}), registerHarnessConformance as (subject: ConformanceSubject, options: { test: TestFunction }) => void];
`);
  await run(process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit', '--strict', '--skipLibCheck', '--target', 'ES2023', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', 'harness-consumer.ts'], consumer);
  // The Claude Agent adapter installed without its SDK (an optional peer the host brings) says so in one line that ends with
  // the line installing the pinned SDK. That line, run exactly as printed in a consumer of its own, is all it takes for the
  // adapter's checks to pass: the SDK, its platform package (the CLI) and the MCP library it brings as a peer.
  const claudeConsumer = join(temporary, 'consumer-claude-agent');
  await mkdir(claudeConsumer);
  await writeFile(join(claudeConsumer, 'package.json'), JSON.stringify({ name: 'agentrun-claude-agent-consumer', version: '1.0.0', private: true, type: 'module' }));
  await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact', ...['dsl', 'run-adapters', 'run-adapters-claude-agent'].map(directory => tarballs[packageDirectories.indexOf(directory)])], claudeConsumer);
  const claudeChecks = async () => JSON.parse((await run(process.execPath, ['--input-type=module', '-e', `import { verifyClaudeAgent } from '@parcha/agentrun-harness-claude';
try { console.log(JSON.stringify({ cliPath: verifyClaudeAgent({}).cliPath })); } catch (e) { console.log(JSON.stringify({ name: e.name, message: e.message, install: e.install })); }`], claudeConsumer)).stdout.trim());
  const missing = await claudeChecks();
  assert.equal(missing.name, 'ClaudeAgentNotInstalled', `the adapter without its SDK: ${JSON.stringify(missing)}`);
  assert.match(missing.install ?? '', /^npm install --save-exact @anthropic-ai\/claude-agent-sdk@\d+\.\d+\.\d+$/, 'one install line, the exact pinned SDK');
  assert.ok(!missing.message.includes('\n') && missing.message.endsWith(`; install it with: ${missing.install}`), `the message is one line ending with it: ${missing.message}`);
  const [installCommand, ...installArgs] = missing.install.split(' ');
  await run(installCommand, installArgs, claudeConsumer);
  const installed = await claudeChecks();
  assert.ok(installed.cliPath, `after "${missing.install}", the adapter's checks still fail: ${JSON.stringify(installed)}`);
  receipt.checks.push(`@parcha/agentrun-harness-claude without its SDK prints one install line ("${missing.install}"); run as printed in a clean consumer, it makes the adapter's pins pass.`);
  receipt.checks.push('Installed ESM imports, core execution, fake Jev/Pi adapters, and strict TypeScript consumer compilation passed.');
}

try {
  const tarballs = fromPacked ? await loadPacked() : await packAndInspect();
  if (packOnly) {
    await keepArchives(tarballs);
    receipt.status = 'packed';
    console.log('Packed and inspected every package; the archives are in .release/packages. Receipt: .release/packed.json');
  } else {
    await smoke(tarballs);
    if (!fromPacked) await keepArchives(tarballs);
    receipt.status = 'passed';
    console.log('Clean consumer execution, declarations, and dependency audit passed. Receipt: .release/verification.json');
  }
} catch (error) {
  receipt.status = 'failed';
  receipt.error = error instanceof Error ? error.message : 'Unknown verification failure';
  console.error(receipt.error);
  // A step stopped by a signal (verify-eve-package's runStep) ends this process with that signal's status, once cleaned up.
  process.exitCode = error?.stoppedBy ? 128 + constants.signals[error.stoppedBy] : 1;
} finally {
  receipt.finishedAt = new Date().toISOString();
  await writeReceipt();
  await rm(temporary, { recursive: true, force: true });
}
