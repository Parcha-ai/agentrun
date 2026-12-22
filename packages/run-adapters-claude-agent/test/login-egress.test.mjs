// A login's CLI with its network held to its provider (host/egress.ts): the real jail (agentrun-jail) and the pinned
// Claude CLI against a stand-in for api.anthropic.com behind its own certificate. Made-up tokens; no network.
//
// The jail is a Linux binary built from packages/serve/runas/jail: without it these skip, and with
// AGENTRUN_LOGIN_EGRESS_REQUIRE_JAIL=1 (the CI job that builds it) a missing one fails.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request as forward } from 'node:http';
import { createServer } from 'node:https';
import { connect, createServer as createTcpServer, Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test as nodeTest } from 'node:test';
import { fileURLToPath } from 'node:url';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { claudeAgentAdapter, verifyClaudeAgent } from '@parcha/agentrun-harness-claude';
import { fakeAnthropic } from '@parcha/agentrun-harness-claude/testing';
import { EGRESS_HOST, publicAddress } from '../dist/host/egress.js';
import { localMachine } from '../dist/host/machine.js';

const JAIL = process.env.AGENTRUN_SCRIPT_JAIL_PATH || '/usr/local/bin/agentrun-jail';
let problem = process.platform !== 'linux' ? 'needs Linux' : existsSync(JAIL) ? undefined : `no jail at ${JAIL}`;
try { verifyClaudeAgent({}); } catch (error) { problem ??= `${error.name}: ${error.message}`; }
const required = process.env.AGENTRUN_LOGIN_EGRESS_REQUIRE_JAIL === '1';
const test = (name, fn) => nodeTest(name, { skip: problem && !required ? problem : false, timeout: 60_000 }, fn);
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-claude-login-egress-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const PUBLIC = '203.0.113.7';
const [A, B] = ['a', 'b'].map((name) => `not-a-secret-egress-${name}`);
const PROBE = fileURLToPath(new URL('./fixtures/egress-probe.mjs', import.meta.url));

/** A certificate for api.anthropic.com, and the one the CLI must trust to take it. */
let pair;
function certificate() {
  if (pair) return pair;
  const at = (name) => join(ROOT, name);
  const openssl = (...args) => execFileSync('openssl', args, { stdio: 'ignore' });
  writeFileSync(at('leaf.cnf'), 'subjectAltName=DNS:api.anthropic.com\n');
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=stand-in CA', '-keyout', at('ca.key'), '-out', at('ca.pem'));
  openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=api.anthropic.com', '-keyout', at('leaf.key'), '-out', at('leaf.csr'));
  openssl('x509', '-req', '-days', '2', '-in', at('leaf.csr'), '-CA', at('ca.pem'), '-CAkey', at('ca.key'), '-CAcreateserial', '-extfile', at('leaf.cnf'), '-out', at('leaf.pem'));
  return (pair = { ca: at('ca.pem'), key: readFileSync(at('leaf.key')), cert: readFileSync(at('leaf.pem')) });
}

const environOf = (pid) => Object.fromEntries(readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(Boolean).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
const statOf = (pid) => { const s = readFileSync(`/proc/${pid}/stat`, 'utf8'); return s.slice(s.lastIndexOf(')') + 2).split(' '); };
/** The CLIs this process runs, each with its jail and its forwarder. */
function clis() {
  const found = [];
  for (const pid of readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
    try {
      const jail = Number(statOf(pid)[1]);
      if (!readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0].endsWith('/claude') || Number(statOf(jail)[1]) !== process.pid) continue;
      found.push({ pid: Number(pid), jail, jailExe: readlinkSync(`/proc/${jail}/exe`), proxy: environOf(jail).HTTPS_PROXY });
    } catch { /* gone, or not ours to read */ }
  }
  return found;
}
/** What the forwarder at `proxy` answers a CONNECT with: from this process, or one it starts. */
const CONNECT = `const [,port,host,auth]=process.argv;const s=require('net').connect(Number(port),'127.0.0.1',()=>s.write('CONNECT '+host+' HTTP/1.1\\r\\nHost: '+host+'\\r\\n'+(auth?'Proxy-Authorization: Basic '+Buffer.from(auth).toString('base64')+'\\r\\n':'')+'\\r\\n'));s.on('data',(d)=>{console.log(String(d).split(' ')[1]);process.exit()});s.on('error',(e)=>{console.log(e.code);process.exit()})`;
const askFrom = (proxy, key = true) => new Promise((resolve) => {
  const url = new URL(proxy);
  const child = spawn(process.execPath, ['-e', CONNECT, url.port, EGRESS_HOST, ...(key ? [`${url.username}:${url.password}`] : [])], { stdio: ['ignore', 'pipe', 'inherit'] });
  let said = '';
  child.stdout.on('data', (chunk) => (said += chunk)).on('end', () => resolve(said.trim()));
});

/**
 * A session on a login under the jail. The model calls `act` `acts` times, each running `during(n)`, then says "all
 * done". `answer(token, n)`: the status of the token's `n`th model request. `lookup`: what the provider's name resolves to.
 */
async function session(t, { acts = 1, during = async () => {}, answer = () => 200, lookup = async () => [PUBLIC], tokens = [A, B] } = {}) {
  const { ca, key, cert } = certificate();
  const calls = (request) => request.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === 'tool_result').length;
  const model = await fakeAnthropic({ reply: (request) => (calls(request) < acts ? { text: `Step ${calls(request) + 1}.`, tool: { name: 'mcp__hands__act', input: {} } } : { text: 'all done' }) });
  t.after(() => model.close());
  const asked = [];
  const provider = createServer({ key, cert }, (req, res) => {
    const token = (req.headers.authorization ?? '').replace('Bearer ', '');
    asked.push({ host: req.headers.host, path: req.url.split('?')[0], token });
    const status = req.url.startsWith('/v1/messages') ? answer(token, asked.filter((one) => one.token === token && one.path === '/v1/messages').length) : 200;
    if (status !== 200) return void (req.resume(), res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'made up' } })));
    req.pipe(forward(new URL(req.url, model.url), { method: req.method, headers: req.headers }, (answered) => answered.pipe(res.writeHead(answered.statusCode, answered.headers))).on('error', () => res.destroy()));
  });
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const opened = [];
  const refused = [];
  const events = [];
  let ran = 0;
  const adapter = claudeAgentAdapter({
    model: 'claude-haiku-4-5', sessionsDir: mkdtempSync(join(ROOT, 's-')),
    login: {
      token: async () => tokens[refused.length] ?? tokens.at(-1),
      refused: async (sent) => void refused.push(sent),
      egress: { jail: JAIL, test: { ca, lookup, connect: (port, addresses) => (opened.push({ port, addresses }), connect(provider.address().port, '127.0.0.1')) } },
    },
  });
  const store = memorySessionStore();
  const spec = { key: 'step:egress', label: 'egress', system: ['Answer.'], context: 'fresh', tools: [{ name: 'act', description: 'Acts once.', inputSchema: { type: 'object', properties: {} }, replay: 'never', call: async () => { ran += 1; await during(ran); return { text: `acted ${ran}` }; } }] };
  const live = await adapter.open(spec, {
    store, writer: await store.open(spec.key), signal: new AbortController().signal, onEvent: (event) => events.push(event),
    models: { beforeRequest: async () => 1, afterRequest: async () => {} },
  });
  t.after(() => live.close().catch(() => {}));
  return { live, opened, asked, refused, ran: () => ran, said: () => events.filter((e) => e.type === 'text').map((e) => e.delta).join('') };
}

/** The probe run as the CLI would be, on a machine with `egress` or without. */
async function probe(t, egress, command = process.execPath) {
  const tcp = createTcpServer((socket) => socket.destroy());
  await new Promise((resolve) => tcp.listen(0, '127.0.0.1', resolve));
  t.after(() => tcp.close());
  const heard = [];
  const udp = createSocket('udp4').on('message', (message) => heard.push(message));
  await new Promise((resolve) => udp.bind(0, '127.0.0.1', resolve));
  t.after(() => udp.close());
  const ended = [];
  const machine = await localMachine({ dir: mkdtempSync(join(ROOT, 'm-')), ...(egress ? { egress } : {}) })({ ctx: { runId: 'r', halt: (error) => ended.push(error.message) } });
  t.after(() => machine.close());
  const proc = machine.start({ command, args: [PROBE, JSON.stringify({ direct: tcp.address().port, udp: udp.address().port })], env: {} });
  let out = '';
  proc.child.stdout.on('data', (chunk) => (out += chunk));
  const exit = await proc.exited;
  assert.equal(exit.code, 0, proc.stderrTail());
  return { out: JSON.parse(out), heard: heard.length, ended };
}

test('a program in the CLI\'s place reaches the provider through its forwarder, and nothing any other way', async (t) => {
  // Without the jail, the same program connects, listens and sends: what the rows below refuse is the jail's doing.
  const free = await probe(t, undefined);
  assert.deepEqual([free.out.direct, free.out.listen, free.out.udp], ['connected', 'listening', 'sent']);
  assert.ok(free.heard >= 2, 'its datagram and its DNS question arrived');

  const upstream = createTcpServer((socket) => socket.on('error', () => {}));
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const opened = [];
  const held = await probe(t, { jail: JAIL, test: { ca: certificate().ca, lookup: async (host) => (opened.push(host), [PUBLIC]), connect: () => connect(upstream.address().port, '127.0.0.1') } });
  for (const way of ['direct', 'elsewhere', 'listen', 'udp', 'dns']) assert.match(held.out[way], /^(EACCES|EPERM|EAFNOSUPPORT|ECONNREFUSED)$/, `${way}: ${held.out[way]}`);
  assert.equal(held.heard, 0, 'no datagram left');
  assert.deepEqual([held.out.keyless, held.out.wrongKey, held.out.allowed, held.out.otherPort, held.out.otherHost], ['407', '407', '200', '403', '403']);
  assert.deepEqual(opened, ['api.anthropic.com'], 'nothing is looked up for a refused host');
  assert.match(held.ended[0], /^model_login_egress: .*asked for api\.anthropic\.com:80/);
});

/** The processes of this user that hide their open files, this one's parents aside. */
function hidden() {
  const host = new Set();
  for (let pid = process.pid; pid > 1; pid = Number(statOf(pid)[1])) host.add(String(pid));
  return readdirSync('/proc').filter((name) => /^\d+$/.test(name) && !host.has(name)).filter((pid) => {
    try { if (!readFileSync(`/proc/${pid}/status`, 'utf8').includes(`Uid:\t${process.getuid()}\t`)) return false; } catch { return false; }
    try { readdirSync(`/proc/${pid}/fd`); return false; } catch (error) { return error.code === 'EACCES'; }
  });
}

test('a program its user may run and not read is known all the same, beside a script host this process started', async (t) => {
  if (hidden().length) return t.skip('other processes of this user hide their files here');
  const exec = join(ROOT, 'exec-only');
  copyFileSync(process.execPath, exec);
  chmodSync(exec, 0o111);
  const beside = spawn(exec, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => beside.kill('SIGKILL'));
  const held = await probe(t, { jail: JAIL, test: { ca: certificate().ca, lookup: async () => { throw new Error('made up'); } } }, exec);
  assert.deepEqual([held.out.keyless, held.out.allowed, held.out.otherHost], ['407', '502', '403'], 'taken as the CLI, then no address for its host');
  // One that is another's child is not told from the CLI: refused.
  const other = spawn('/bin/sh', ['-c', '"$0" -e "setInterval(() => {}, 1000)" & wait', exec], { stdio: 'ignore', detached: true });
  t.after(() => process.kill(-other.pid, 'SIGKILL'));
  await new Promise((resolve) => setTimeout(resolve, 300));
  const doubted = await probe(t, { jail: JAIL, test: { ca: certificate().ca } }, exec);
  assert.deepEqual([doubted.out.allowed, doubted.out.otherHost], ['403', '403']);
  assert.match(doubted.ended[0], /a process that is not the CLI/);
});

nodeTest('an address is public only where a provider could answer at it', () => {
  for (const address of ['203.0.113.7', '160.79.104.10', '2607:6bc0::10']) assert.equal(publicAddress(address), true, address);
  for (const address of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '100.64.0.1', '169.254.169.254', '0.0.0.0', '255.255.255.255', '::1', '::', 'fd00:ec2::254', 'fe80::1', '::ffff:10.0.0.1', '::ffff:203.0.113.7', '64:ff9b::a00:1', '2002:a00:1::', 'ff02::1']) assert.equal(publicAddress(address), false, address);
});

test('the pinned CLI runs a turn under the jail, every request of it to the one host', async (t) => {
  let seen;
  const s = await session(t, { during: async () => void (seen = clis()) });
  await s.live.send('Do it.');
  assert.deepEqual(await s.live.turnEnd(), { status: 'completed' });
  assert.equal(s.said(), 'Step 1.all done');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].jailExe, realpathSync(JAIL));
  assert.ok(s.asked.length >= 2 && s.asked.every((one) => one.host === 'api.anthropic.com' && ['', A].includes(one.token)), JSON.stringify(s.asked));
  assert.ok(s.opened.every((one) => one.port === 443 && one.addresses[0] === PUBLIC));
});

test('a name that resolves to a private address ends the turn, and nothing is connected to', async (t) => {
  const s = await session(t, { lookup: async () => [PUBLIC, '10.0.0.8'] });
  await s.live.send('Do it.');
  const end = await s.live.turnEnd();
  assert.equal(end.status, 'failed');
  assert.match(end.error, /^model_login_egress: .*resolves here to 10\.0\.0\.8, which is not a public address/);
  assert.deepEqual([s.opened, s.asked], [[], []]);
});

test('another process with no key is refused and the turn goes on; one that has the key is refused and the turn ends', async (t) => {
  let answered;
  const s = await session(t, { during: async () => void (answered = await askFrom(clis()[0].proxy, false)) });
  await s.live.send('Do it.');
  assert.deepEqual(await s.live.turnEnd(), { status: 'completed' });
  assert.equal(answered, '407');

  const taken = await session(t, { during: async () => void (answered = await askFrom(clis()[0].proxy)) });
  await taken.live.send('Do it.');
  const end = await taken.live.turnEnd();
  assert.equal(answered, '403');
  assert.match(end.error, /^model_login_egress: .*a process that is not the CLI/);
});

test('a forwarder that ends mid-turn ends the turn at once, not after the CLI\'s own retries', async (t) => {
  const s = await session(t, { during: async () => {
    const port = Number(new URL(clis()[0].proxy).port);
    const handles = process._getActiveHandles();
    handles.find((one) => one instanceof Server && one.address()?.port === port).close();
    for (const one of handles) if (one instanceof Socket && one.localPort === port) one.destroy();
  } });
  await s.live.send('Do it.');
  const from = Date.now();
  const end = await s.live.turnEnd();
  assert.match(end.error, /^model_login_egress: .*that forwarder ended/);
  assert.ok(Date.now() - from < 20_000);
});

test('a jail that starts nothing ends the turn in its words', async (t) => {
  const refusing = join(ROOT, 'refusing-jail');
  writeFileSync(refusing, '#!/bin/sh\necho "agentrun-jail: gate: made up; nothing ran" >&2\nexit 126\n', { mode: 0o755 });
  const ended = [];
  const machine = await localMachine({ dir: mkdtempSync(join(ROOT, 'm-')), egress: { jail: refusing } })({ ctx: { runId: 'r', halt: (error) => ended.push(error.message) } });
  t.after(() => machine.close());
  await machine.start({ command: process.execPath, args: [], env: {} }).exited;
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(ended[0], /^model_login_egress: .*its jail started nothing \(agentrun-jail: gate: made up; nothing ran\)/);
});

test('a CLI that dies mid-turn is started again in a new jail, on a new forwarder and key', async (t) => {
  const seen = [];
  const s = await session(t, { acts: 2, during: async (n) => {
    seen.push(...clis());
    if (n === 1) process.kill(seen[0].jail, 'SIGKILL');
  } });
  await s.live.send('Do it.');
  assert.deepEqual(await s.live.turnEnd(), { status: 'completed' });
  const [first, second] = [seen[0], seen.at(-1)];
  assert.ok(second.pid !== first.pid && second.jail !== first.jail && second.proxy !== first.proxy);
  assert.ok(!existsSync(`/proc/${first.pid}`), 'the CLI ended with its jail');
});

test('a token refused mid-turn: the turn goes on in a new CLI, in a new jail, through a new forwarder that refuses the old key', async (t) => {
  const seen = [];
  const answers = [];
  const s = await session(t, { acts: 2, answer: (token, n) => (token === A && n > 1 ? 401 : 200), during: async (n) => {
    seen.push(...clis());
    if (n !== 2) return;
    const [before, now] = [new URL(seen[0].proxy), new URL(seen[1].proxy)];
    const crossed = new URL(now);
    crossed.password = before.password;
    answers.push(await askFrom(before.href), await askFrom(crossed.href));
  } });
  await s.live.send('Do it.');
  assert.deepEqual(await s.live.turnEnd(), { status: 'completed' });
  assert.deepEqual(s.refused, [A]);
  assert.equal(s.ran(), 2, 'each call ran once');
  assert.equal(s.said(), 'Step 1.Step 2.all done');
  assert.equal(seen.length, 2);
  assert.ok(seen[0].pid !== seen[1].pid && seen[0].jail !== seen[1].jail && seen[0].proxy !== seen[1].proxy);
  assert.deepEqual(answers, ['ECONNREFUSED', '407'], 'the old forwarder is gone, and its key opens nothing on the new one');
  assert.ok(s.asked.some((one) => one.token === B) && s.asked.every((one) => one.host === 'api.anthropic.com'));
});
