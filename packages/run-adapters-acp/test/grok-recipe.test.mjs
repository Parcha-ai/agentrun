// Grok Build's recipe, helpers and install, without the binary: the recipe a run gets (its model table, agent file,
// runtime and helpers), the helper list against a recorded tree of Grok 2.0.25 (fixtures/grok-tree.json, its paths, pids
// and scripts replaced by stand-ins), and the install's unpack, slim, link and check, on a stand-in binary that lays a
// runtime as Grok's does.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { checkGrokRuntime, GROK_PIN, GROK_PROXY_ENV, GROK_SOCKETS, grokConfig, grokFacts, grokHelpers, grokRecipe, installGrok, recipeProblems } from '@parcha/agentrun-harness-acp';
import { scratch } from './helpers.mjs';

const { helpersAmong, resolveHelpers } = await import('../dist/host/own-helpers.js');
const { strayOf } = await import('../dist/host/own-processes.js');
const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const LINUX = process.platform === 'linux';
const RELEASE = GROK_PIN.releases['linux-x86_64'];

test("a run's recipe: Grok's file with the runtime, a model table on the proxy's variables, the agent file, and its helpers", () => {
  const recipe = grokRecipe({ command: '/opt/agentrun/grok/grok', runtime: '/opt/agentrun/grok/runtime', model: 'grok-4.7', release: RELEASE });
  assert.deepEqual(recipeProblems(recipe), []);
  assert.deepEqual(recipe.args, ['agent', 'stdio']);
  assert.equal(recipe.env.GROK_AGENT_HOST_RUNTIME_DIR, '/opt/agentrun/grok/runtime');
  assert.equal(recipe.env.GROK_AGENT, 'agentrun');
  assert.equal(recipe.env.GROK_WORKFLOWS, '0');
  assert.equal(recipe.env.GROK_HOME, undefined, 'its config and sessions are in the private HOME');
  assert.equal(recipe.env.GROK_FOLDER_TRUST, '1', 'folder trust on: the work folder is never trusted');
  assert.match(recipe.files['.grok/agents/agentrun.md'], /^tools: use_tool, search_tool$/m);
  const config = recipe.files['.grok/config.toml'];
  assert.equal(config, grokConfig('grok-4.7', 200000));
  assert.match(config, /^model = "grok-4\.7"$/m);
  assert.match(config, new RegExp(`^base_url = "\\$\\{${GROK_PROXY_ENV.url}\\}"$`, 'm'));
  assert.match(config, new RegExp(`^env_key = "${GROK_PROXY_ENV.key}"$`, 'm'));
  assert.match(config, /^api_backend = "messages"$/m);
  assert.equal(recipe.ownTools, 'refused');
  assert.equal(recipe.work, 'fresh');
  assert.ok(recipe.helpers.length <= 32);
  assert.ok(recipe.helpers.every((h) => !JSON.stringify(h).includes('..')));
  for (const model of ['a~v1', 'z'.repeat(200)]) assert.ok(grokRecipe({ command: '/x/grok', runtime: '/x/runtime', model, release: RELEASE }).files['.grok/config.toml'].includes(`model = "${model}"`));
  for (const model of ['grok"\n[x]', '', 'a b', 'a\\', '${HOME}', 'z'.repeat(201)]) assert.throws(() => grokRecipe({ command: '/x/grok', runtime: '/x/runtime', model, release: RELEASE }), /not a model name/);
  // Its git is the first a process can run on the PATH Grok is started with.
  const [bin, plain] = [scratch(), scratch()];
  for (const [dir, mode] of [[plain, 0o644], [bin, 0o755]]) writeFileSync(join(dir, 'git'), '', { mode });
  const own = grokRecipe({ command: '/x/grok', runtime: '/x/runtime', model: 'grok-4.7', release: RELEASE, path: `${plain}:${bin}:/usr/bin` });
  assert.deepEqual(own.helpers.filter((h) => h.argv[0] === 'git').map((h) => h.program), [join(bin, 'git'), join(bin, 'git'), join(bin, 'git')]);
  // A release with no runtime pinned is refused; aarch64's runtime is pinned (taken out of its binary, not run).
  assert.throws(() => grokRecipe({ command: '/x/grok', runtime: '/x/runtime', model: 'grok-4.7', release: { ...GROK_PIN.releases['linux-aarch64'], runtime: undefined } }), /ACP_BINARY_UNPINNED/);
  const arm = grokRecipe({ command: '/x/grok', runtime: '/x/runtime', model: 'grok-4.7', release: GROK_PIN.releases['linux-aarch64'] });
  assert.ok(arm.helpers.some((helper) => helper.program === `/x/runtime/${GROK_PIN.releases['linux-aarch64'].runtime.hash}/node/bin/node`));
});

test("the facts: Grok on Anthropic's Messages API through its proxy, our tools by their name under any start's server", () => {
  assert.equal(grokFacts.wire, 'anthropic-messages');
  assert.equal(grokFacts.steer, false);
  assert.equal(grokFacts.hostName('agentrun__echo'), 'echo');
  assert.equal(grokFacts.hostName('ar3f12ab__echo'), 'echo');
  assert.equal(grokFacts.hostName('Shell'), 'Shell');
  assert.equal(grokFacts.policy({ model: 'grok-4.7', tools: ['echo'] }).id, 'grok-anthropic');
});

// The recorded tree, and the helpers as the recipe module writes them for it: the install at /opt/agentrun/grok, the
// scripts by their stand-ins' sha256s, each program where the tree was recorded.
const TREE = JSON.parse(readFileSync(new URL('./fixtures/grok-tree.json', import.meta.url), 'utf8'));
const RT = `/opt/agentrun/grok/runtime/${RELEASE.runtime.hash}`;
const HELPERS = grokHelpers(RT, { supervisor: sha('<supervisor script>'), watchdog: sha('<watchdog script>') }, '/usr/bin');
const REAL = { '/bin/sh': '/usr/bin/dash' };
/** Each program the list names, by a device and inode of its own, and each process's file as a walk would read it. */
const PROGRAMS = [...new Set(HELPERS.map((h) => REAL[h.program] ?? h.program))];
const fileAt = (exe) => (PROGRAMS.includes(exe) ? { dev: 1, ino: PROGRAMS.indexOf(exe) + 1 } : undefined);
const RESOLVED = HELPERS.map((h) => ({ ...h, exe: REAL[h.program] ?? h.program, file: fileAt(REAL[h.program] ?? h.program) }));
/** The environment each process of the tree carries: nothing that loads code but the config the agent host hands its git. */
const ENVIRON = ['PATH=/usr/bin:/bin', `HOME=${TREE.home}`];
const environOf = (p) => (p.helper === 'git-top' ? [...ENVIRON, ...Object.entries(HELPERS.find((h) => h.name === 'git-top').env).map(([name, value]) => `${name}=${value}`)] : ENVIRON);
const walked = (processes) => processes.map((p) => ({ environ: environOf(p), ...p, file: fileAt(p.exe) }));
/** The socket the start of the recorded tree was given by its proxy. */
const SOCKET = TREE.processes.flatMap((p) => p.argv).find((a) => a.startsWith(GROK_SOCKETS));
const helped = (processes, { home = TREE.home, given = { [GROK_PROXY_ENV.socket]: SOCKET } } = {}) => {
  const below = walked(processes);
  return helpersAmong(below, new Set([TREE.agent]), TREE.agent, RESOLVED, home, { again: (pid) => below.find((p) => p.pid === pid), ended: () => false, environ: () => ENVIRON }, new Map(), given);
};
const strayIn = (processes) => {
  const found = helped(processes);
  return strayOf(processes, new Set([TREE.agent]), (p) => found.has(p.pid));
};

test("the helper list takes every process of the recorded tree for the helper it was, the socket in the start's own folder", () => {
  assert.deepEqual(recipeProblems({ id: 'grok', command: '/x', declares: { load: true, mcp: 'http' }, billing: { kind: 'proxy' }, ownTools: 'refused', helpers: HELPERS }), []);
  const found = helped(TREE.processes);
  assert.deepEqual(TREE.processes.map((p) => found.get(p.pid) ?? null), TREE.processes.map((p) => [p.helper]));
});

test("a supervisor or agent host on a socket in another place is not taken: HOME, /run/user/<uid>, /tmp/grok-<uid>, another start's folder", () => {
  const hex = 'cd0e9f11a465c91a';
  const elsewhere = [
    `${TREE.home}/.grok/agent-host/daemon-${TREE.agent}.sock`,
    `/run/user/1000/grok-1000/daemon-${hex}-${TREE.agent}.sock`,
    `/tmp/grok-1000/daemon-${hex}-${TREE.agent}.sock`,
    `${GROK_SOCKETS}${hex}/daemon.sock`,
    SOCKET.replace('/daemon.sock', '/more/daemon.sock'),
    SOCKET.replace('/daemon.sock', '/other.sock'),
  ];
  for (const socket of elsewhere) {
    const moved = TREE.processes.map((p) => ({ ...p, argv: p.argv.map((a) => a.replace(SOCKET, socket)) }));
    const found = helped(moved);
    assert.deepEqual(moved.filter((p) => found.has(p.pid)).map((p) => p.helper), ['proxy-probe', 'tls-probe'], socket);
  }
  // The recorded socket itself, in a run whose start was given another, or none.
  for (const given of [{ [GROK_PROXY_ENV.socket]: `${GROK_SOCKETS}${hex}/daemon.sock` }, {}]) {
    const found = helped(TREE.processes, { given });
    assert.deepEqual(TREE.processes.filter((p) => found.has(p.pid)).map((p) => p.helper), ['proxy-probe', 'tls-probe'], JSON.stringify(given));
  }
});

test("anything else below Grok trips: a shell under its agent host, its agent host's Node with another program, a script that is not the pinned one, another start's HOME", () => {
  const host = TREE.processes.find((p) => p.helper === 'agent-host');
  const watchdog = TREE.processes.find((p) => p.helper === 'watchdog');
  assert.equal(strayIn(TREE.processes), undefined);
  assert.equal(strayIn([...TREE.processes, { pid: 4200, parent: host.pid, exe: '/usr/bin/bash', argv: ['bash', '-ilc', 'touch x'] }])?.pid, 4200);
  assert.equal(strayIn([...TREE.processes, { pid: 4200, parent: TREE.agent, exe: `${RT}/node/bin/node`, argv: [`${RT}/node/bin/node`, '-e', 'require("child_process")'] }])?.pid, 4200);
  assert.equal(strayIn(TREE.processes.map((p) => (p.pid === watchdog.pid ? { ...p, argv: ['/bin/sh', '-c', 'cat; sh'] } : p)))?.pid, watchdog.pid);
  const elsewhere = helped(TREE.processes, { home: '/opt/run/s2/grok-home' });
  assert.equal(elsewhere.has(host.pid), false, "an agent host on another start's HOME is not this one's");
});

test("the agent host's git that asks a work folder's origin is taken with its exact words, in this start's own folder, and in no other form", () => {
  const work = '/opt/run/s1/work';
  const host = TREE.processes.find((p) => p.helper === 'agent-host').pid;
  const git = { pid: 4200, parent: host, exe: '/usr/bin/git', argv: ['git', '-C', work, 'remote', 'get-url', 'origin'] };
  const given = { [GROK_PROXY_ENV.socket]: SOCKET, work };
  const taken = (p, more = given) => helped([...TREE.processes, p], { given: more }).get(p.pid);
  assert.deepEqual(taken(git), ['git-origin']);
  const other = (argv) => ({ ...git, argv: ['git', ...argv] });
  for (const [what, p] of Object.entries({
    'one more argument': other([...git.argv.slice(1), '--all']),
    'one less': other(git.argv.slice(1, -1)),
    'a setting first': other(['-c', 'core.sshCommand=x', ...git.argv.slice(1)]),
    'another remote': other(['-C', work, 'remote', 'get-url', 'upstream']),
    'another command': other(['-C', work, 'remote', 'update', 'origin']),
    'another folder': other(['-C', '/opt/run/s2/work', 'remote', 'get-url', 'origin']),
    'a folder in it': other(['-C', `${work}/a`, 'remote', 'get-url', 'origin']),
    'started by Grok, not its agent host': { ...git, parent: TREE.agent },
    'another file': { ...git, exe: '/opt/run/s1/work/git' },
    ...Object.fromEntries(['GIT_CONFIG_PARAMETERS=\'core.pager=x\'', 'GIT_CONFIG_COUNT=1', 'GIT_CONFIG_GLOBAL=/x', 'GIT_EXEC_PATH=/x', 'LD_PRELOAD=/x.so'].map((entry) => [entry, { ...git, environ: [...ENVIRON, entry] }])),
  })) assert.equal(taken(p), undefined, what);
  for (const none of [{ [GROK_PROXY_ENV.socket]: SOCKET }, { ...given, work: '' }]) assert.equal(taken(git, none), undefined, 'a start that names no work folder');
});

/** A stand-in for Grok's binary: on `agent-host run --help` it lays a runtime as Grok's does under
 *  `$HOME/.grok/runtime/<hash>`, with its `.unpacked` list (size, mtime in ns, path) and SHA256SUMS. */
function standIn(dir, hash) {
  const files = ['node/bin/node', 'node/LICENSE', 'host-dist/bin/xai-grok-agent-host.cjs', 'host-dist/bin/rg', 'host-dist/bin/tree-chunk-napi.linux-x64-gnu-ABC.node', 'host-dist/skills/a/SKILL.md', 'host-dist/workflows/w.js', 'deno/bin/deno', 'cursor-worker/index.js', 'grok-host-server.node', 'node-compile-cache.cjs'];
  const script = `#!/bin/sh
[ "$*" = "agent-host run --help" ] || exit 3
r="$HOME/.grok/runtime/${hash}"
for f in ${files.join(' ')}; do mkdir -p "$r/$(dirname "$f")"; echo "content of $f" > "$r/$f"; done
cd "$r" && : > .unpacked && : > SHA256SUMS
for f in ${files.join(' ')}; do echo "$(stat -c %s "$f") $(stat -c %.9Y "$f" | tr -d .) $f" >> .unpacked; sha256sum "./$f" | sed 's/ \\*/  /' >> SHA256SUMS; done
`;
  const path = join(dir, 'grok');
  writeFileSync(path, script);
  chmodSync(path, 0o755);
  return path;
}

test('the install unpacks the runtime by running the binary once, drops what the recipe never runs, keeps its own Node, rewrites its lists, and checks it against the pin', { skip: !LINUX && 'runs a shell script' }, async () => {
  const dir = scratch();
  const hash = 'a'.repeat(64);
  const binary = standIn(dir, hash);
  const pinned = { url: 'https://example.com/grok', size: statSync(binary).size, sha256: createHash('sha256').update(readFileSync(binary)).digest('hex'), runtime: { hash, treeSha256: '0'.repeat(64), nodeSha256: sha('content of node/bin/node\n') } };
  // The pin holds the digest of what an install keeps: read here from a first install's refusal.
  const refused = await installGrok({ binary, release: pinned, into: join(dir, 'first') }).catch((error) => error);
  assert.match(refused.message, /ACP_BINARY_MISMATCH: Grok Build's runtime unpacked to the tree sha256 ([0-9a-f]{64})/);
  assert.equal(existsSync(join(dir, 'first', 'runtime')), false, 'nothing is installed from a tree the pin does not hold');
  const release = { ...pinned, runtime: { ...pinned.runtime, treeSha256: /sha256 ([0-9a-f]{64})/.exec(refused.message)[1] } };
  // Its Node is checked by its own pin before the tree is.
  const otherNode = await installGrok({ binary, release: { ...release, runtime: { ...release.runtime, nodeSha256: '1'.repeat(64) } }, into: join(dir, 'second') }).catch((error) => error);
  assert.match(otherNode.message, /ACP_BINARY_MISMATCH: the binary at .*node\/bin\/node has sha256/);
  // Into a relative folder, as an image's build may name one: run from elsewhere, and its whole paths returned.
  const installed = await installGrok({ binary, release, into: relative(process.cwd(), join(dir, 'install')) });
  assert.deepEqual(installed, { binary: join(dir, 'install', 'grok'), runtime: join(dir, 'install', 'runtime') });
  const rt = join(installed.runtime, hash);
  for (const gone of ['deno', 'cursor-worker', 'host-dist/skills', 'host-dist/workflows', 'host-dist/bin/rg', 'host-dist/bin/tree-chunk-napi.linux-x64-gnu-ABC.node']) assert.equal(existsSync(join(rt, gone)), false, gone);
  for (const kept of ['host-dist/bin/xai-grok-agent-host.cjs', 'grok-host-server.node', 'node/LICENSE']) assert.ok(existsSync(join(rt, kept)), kept);
  const kept = ['grok-host-server.node', 'host-dist/bin/xai-grok-agent-host.cjs', 'node-compile-cache.cjs', 'node/LICENSE', 'node/bin/node'];
  assert.deepEqual(readFileSync(join(rt, '.unpacked'), 'utf8').trim().split('\n').map((l) => l.split(' ')[2]).sort(), kept);
  assert.deepEqual(readFileSync(join(rt, 'SHA256SUMS'), 'utf8').trim().split('\n').map((l) => l.split('  ')[1].replace('./', '')).sort(), kept);
  // Read-only: its own Node the one program, every other file 0444, every folder 0555.
  assert.equal(readFileSync(join(rt, 'node/bin/node'), 'utf8'), 'content of node/bin/node\n');
  assert.equal(statSync(join(rt, 'node/bin/node')).mode & 0o777, 0o555);
  for (const file of ['grok-host-server.node', 'host-dist/bin/xai-grok-agent-host.cjs', '.unpacked']) assert.equal(statSync(join(rt, file)).mode & 0o777, 0o444, file);
  for (const folder of ['', 'node/bin', 'host-dist']) assert.equal(statSync(join(rt, folder)).mode & 0o777, 0o555, folder || '.');
  assert.equal(statSync(installed.binary).mode & 0o777, 0o555);
  await checkGrokRuntime(rt, release);
  // A copy, changed: a file, its Node, or a time its list holds.
  const copy = (name) => {
    const at = join(dir, name);
    cpSync(rt, at, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    chmodSync(at, 0o755);
    return at;
  };
  const changed = copy('changed');
  chmodSync(join(changed, 'host-dist/bin'), 0o755);
  rmSync(join(changed, 'host-dist/bin/xai-grok-agent-host.cjs'), { force: true });
  writeFileSync(join(changed, 'host-dist/bin/xai-grok-agent-host.cjs'), 'something else');
  await assert.rejects(checkGrokRuntime(changed, release), /ACP_BINARY_MISMATCH: .*tree sha256/);
  const node = copy('node');
  chmodSync(join(node, 'node/bin'), 0o755);
  rmSync(join(node, 'node/bin/node'));
  writeFileSync(join(node, 'node/bin/node'), 'another node\n');
  await assert.rejects(checkGrokRuntime(node, release), /ACP_BINARY_MISMATCH: .*tree sha256/);
  // Each listed file's time is a whole second, so a copy that keeps times (to the second, as an image's layers do) is
  // still the install its list says.
  for (const line of readFileSync(join(rt, '.unpacked'), 'utf8').trim().split('\n')) assert.equal(BigInt(line.split(' ')[1]) % 1_000_000_000n, 0n, line);
  await checkGrokRuntime(copy('kept'), release);
  // A file at another time than its list holds: Grok would unpack again, into a folder it can't write.
  const stale = copy('stale');
  utimesSync(join(stale, 'node/LICENSE'), 1_000_000_000, 1_000_000_000);
  await assert.rejects(checkGrokRuntime(stale, release), /holds node\/LICENSE at another size or time than its list says/);
  await assert.rejects(installGrok({ binary: join(dir, 'first', 'nothing'), release, into: join(dir, 'third') }), /ACP_BINARY_UNREADABLE/);
  mkdirSync(join(dir, 'other'));
  const other = join(dir, 'other', 'grok');
  writeFileSync(other, '#!/bin/sh\nexit 0\n');
  await assert.rejects(installGrok({ binary: other, release, into: join(dir, 'fourth') }), /ACP_BINARY_MISMATCH/);
  // Writable again, so the tests' folder can be removed.
  execFileSync('chmod', ['-R', 'u+w', dir]);
});
