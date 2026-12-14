// A Docker computer's egress, moved from serve with its tests: the address table, then the proxy over its own Unix socket,
// attacked from the side a computer sits on; then the CIDR entries an allowlist may hold, and the proxy container's entry.
// No network: names resolve through an injected lookup, and the proxy's dials go through an injected dialer to a local
// fake origin. The dialer only ever gets an address the table passed, so it never widens what the proxy reaches.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect, createServer as createNetServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { parseAllow, startEgressProxy } from '../dist/docker/egress-proxy.js';
import { addressBytes, checkAddress, EGRESS_RANGES } from '../dist/docker/egress-table.js';

const MAIN = fileURLToPath(new URL('../dist/docker/egress-main.js', import.meta.url));

const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-egress-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
let made = 0;
const socketPath = () => join(ROOT, `run-${++made}`, 'egress.sock');

// Public-looking addresses the injected lookup hands out, and the names that resolve to them.
const PUBLIC = '93.184.215.14';
const PUBLIC_B = '93.184.215.15';
// The refused targets the tests reach for, each named once.
const PRIVATE = '10.0.0.1'; // key-gate: denylist a refused test target
const METADATA = '169.254.169.254'; // key-gate: denylist a refused test target
const LOOPBACK = '127.0.0.1';
const NAMES = { 'origin.test': [PUBLIC], 'other.test': [PUBLIC_B], 'evil.test': [LOOPBACK], 'split.test': [PUBLIC, PRIVATE], 'meta.test': [METADATA] };

/** A fake origin on loopback: what every dial reaches. `/302-meta` and `/302-loop` answer redirects to local addresses.
 *  `dial()` opens the proxy's connection to it, and only a request over one of those is kept in `seen` and `heads`: another
 *  process on the host that reaches its port (a scan probing each loopback port) is answered and never counted. */
async function origin() {
	const seen = [];
	const heads = [];
	const dialled = new Set();
	const server = createServer((req, res) => {
		if (dialled.has(req.socket.remotePort)) {
			seen.push(`${req.method} ${req.url} host=${req.headers.host}`);
			heads.push(req.headers);
		}
		if (req.url === '/hop') return res.writeHead(200, { connection: 'close, x-back', 'x-back': 'hop only', 'x-kept': 'yes' }).end('hop');
		if (req.url === '/302-meta') return res.writeHead(302, { location: `http://${METADATA}/latest/meta-data/` }).end();
		if (req.url === '/302-loop') return res.writeHead(302, { location: `http://${LOOPBACK}/` }).end();
		res.writeHead(200, { 'content-type': 'text/plain' }).end(`origin ${req.url}`);
	});
	await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
	const port = server.address().port;
	const dial = () => {
		const socket = connect(port, '127.0.0.1');
		socket.once('connect', () => dialled.add(socket.localPort));
		return socket;
	};
	return { seen, heads, port, dial, close: () => new Promise((ok) => { server.closeAllConnections(); server.close(ok); }) };
}

/** What a port scan on this host sends a new loopback listener: `GET /` at its address and again at localhost's. */
async function probe(port) {
	for (const host of ['127.0.0.1', 'localhost']) await fetch(`http://${host}:${port}/`).then((res) => res.body?.cancel());
}

/** A proxy with the injected seams; `lookups` and `dials` record what it asked for. */
async function proxy(extra = {}) {
	const fake = await origin();
	const lookups = [];
	const dials = [];
	const lines = [];
	const path = socketPath();
	mkdirSync(join(path, '..'), { recursive: true });
	const p = await startEgressProxy({
		socketPath: path,
		maxTunnels: 8,
		maxConnections: 64,
		log: (line) => lines.push(line),
		lookup: (name, _options, callback) => {
			lookups.push(name);
			const list = (extra.names ?? NAMES)[name];
			if (typeof list === 'function') return callback(null, list().map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
			if (!list) return callback(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }), []);
			callback(null, list.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
		},
		dial: (address, port) => {
			dials.push(`${address}:${port}`);
			return fake.dial();
		},
		...extra.options,
	});
	return { p, path, fake, lookups, dials, lines, close: async () => { await p.close(); await fake.close(); } };
}

/** Sends `bytes` to the proxy's socket and reads until the peer ends (or `until` says enough): the raw answer. */
function talk(path, bytes, until) {
	return new Promise((ok, fail) => {
		const socket = connect(path);
		let got = Buffer.alloc(0);
		socket.on('data', (chunk) => {
			got = Buffer.concat([got, chunk]);
			if (until?.(got)) ok({ got, socket });
		});
		socket.on('end', () => ok({ got, socket }));
		socket.on('error', fail);
		socket.write(bytes);
	});
}
const head = (raw) => {
	const text = raw.toString('latin1');
	const [status] = text.split('\r\n');
	return { status: Number(status.split(' ')[1]), line: status, text };
};
const ended = (raw) => raw.includes('\r\n\r\n');
const CONNECT = (target) => `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`;

test('the table refuses every private and local address by its named class, whatever form it is written in', (t) => {
	const cases = [
		['10.0.0.1', 'private'], // key-gate: denylist a refused test target
		['192.168.1.1', 'private'], // key-gate: denylist a refused test target
		['172.31.255.255', 'private'], // key-gate: denylist a refused test target
		['192.0.0.8', 'private'], // key-gate: denylist a refused test target
		['100.64.0.1', 'cgnat'], // key-gate: denylist a refused test target
		['169.254.169.254', 'link-local'], // key-gate: denylist a refused test target
		['127.0.0.1', 'loopback'],
		['0.0.0.0', 'unspecified'], // key-gate: denylist a refused test target
		['2130706433', 'loopback'],
		['0177.0.0.1', 'loopback'],
		['0x7f.1', 'loopback'],
		['127.1', 'loopback'],
		['100.100.100.200', 'metadata'], // key-gate: denylist a refused test target
		['168.63.129.16', 'metadata'], // key-gate: denylist a refused test target
		['fd00:ec2::254', 'metadata'], // key-gate: denylist a refused test target
		['224.0.0.1', 'multicast'], // key-gate: denylist a refused test target
		['255.255.255.255', 'broadcast'], // key-gate: denylist a refused test target
		['240.0.0.1', 'reserved'], // key-gate: denylist a refused test target
		['198.18.0.1', 'benchmarking'], // key-gate: denylist a refused test target
		['192.0.2.1', 'reserved'], // key-gate: denylist a refused test target
		['198.51.100.1', 'reserved'], // key-gate: denylist a refused test target
		['203.0.113.1', 'reserved'], // key-gate: denylist a refused test target
		['192.88.99.1', 'reserved'], // key-gate: denylist a refused test target
		['::1', 'loopback'],
		['[::1]', 'loopback'],
		['::', 'unspecified'], // key-gate: denylist a refused test target
		['fe80::1', 'link-local'], // key-gate: denylist a refused test target
		['fe80::1%eth0', 'link-local'], // key-gate: denylist a refused test target
		['fd00::1', 'private'], // key-gate: denylist a refused test target
		['fc00::1', 'private'], // key-gate: denylist a refused test target
		['ff02::1', 'multicast'], // key-gate: denylist a refused test target
		['::ffff:10.0.0.1', 'private'], // key-gate: denylist a refused test target
		['::ffff:127.0.0.1', 'loopback'],
		['::ffff:a00:1', 'private'], // key-gate: denylist a refused test target
		['64:ff9b::a00:1', 'private'], // key-gate: denylist a refused test target
		['64:ff9b::7f00:1', 'loopback'], // key-gate: denylist a refused test target
		['64:ff9b:1::5db8:d70e', 'private'], // key-gate: denylist a refused test target
		['2002:a00:1::', 'private'], // key-gate: denylist a refused test target
		['2002:7f00:1::1', 'loopback'], // key-gate: denylist a refused test target
		['::a00:1', 'reserved'], // key-gate: denylist a refused test target
		['100::1', 'reserved'], // key-gate: denylist a refused test target
		['2001::1', 'reserved'], // key-gate: denylist a refused test target
		['2001:0:5db8:d70e::1', 'reserved'], // key-gate: denylist a refused test target
		['2001:db8::1', 'reserved'], // key-gate: denylist a refused test target
	];
	for (const [address, kind] of cases) {
		assert.deepEqual(checkAddress(address, []), { ok: false, class: kind }, address);
		t.diagnostic(`refused ${kind.padEnd(12)} ${address}`);
	}
	assert.deepEqual(checkAddress(new Uint8Array([127, 0, 0, 1]), []), { ok: false, class: 'loopback' }, 'bytes are judged as bytes');
	assert.deepEqual(checkAddress('not-an-address', []), { ok: false, class: 'invalid' });
	for (const address of [PUBLIC, '172.32.0.1', '100.128.0.1', '8.8.8.8', '2606:4700::1111', '2a00:1450::1', '2002:5db8:d70e::1']) assert.deepEqual(checkAddress(address, []), { ok: true }, address);
});

test('the IPv6 forms that carry an IPv4 address are judged by it before the global-unicast rule: public ones pass', () => {
	// The mapped and NAT64 prefixes sit outside the global unicast range: refusing that range's outside first would refuse
	// these public addresses.
	const cases = [
		['::ffff:8.8.8.8', { ok: true }],
		['::ffff:10.0.0.1', { ok: false, class: 'private' }], // key-gate: denylist a refused test target
		['64:ff9b::808:808', { ok: true }],
		['64:ff9b::a00:1', { ok: false, class: 'private' }], // key-gate: denylist a refused test target
	];
	for (const [address, verdict] of cases) assert.deepEqual(checkAddress(address, []), verdict, address);
});

test("the host's own addresses are refused as this-host, in every form that carries them", () => {
	assert.deepEqual(checkAddress(PUBLIC, [PUBLIC]), { ok: false, class: 'this-host' });
	assert.deepEqual(checkAddress(`::ffff:${PUBLIC}`, [PUBLIC]), { ok: false, class: 'this-host' });
	assert.deepEqual(checkAddress('2606:4700::1111', ['2606:4700::1111']), { ok: false, class: 'this-host' });
	assert.deepEqual(checkAddress(PUBLIC, [PUBLIC_B]), { ok: true });
	// Every interface of the machine the test runs on is refused, by one class or another.
	for (const entry of Object.values(networkInterfaces()).flat()) {
		const local = Object.values(networkInterfaces()).flat().map((e) => e.address);
		assert.equal(checkAddress(entry.address, local).ok, false, entry.address);
	}
});

test('addressBytes reads what a resolver reads as an address, and never a name', () => {
	assert.deepEqual([...addressBytes('2130706433')], [127, 0, 0, 1]);
	assert.deepEqual([...addressBytes('0x7f.0.0.1')], [127, 0, 0, 1]);
	assert.deepEqual([...addressBytes('10.1')], [10, 0, 0, 1]);
	assert.equal(addressBytes('example.test'), undefined);
	assert.equal(addressBytes('256.0.0.1'), undefined);
	assert.equal(addressBytes('08.0.0.1'), undefined, 'not octal, not decimal');
});

test('the table is the pinned list: a change on either side (this file or the key gate) fails until both match', () => {
	// The key gate's denylist and loopback markers accept exactly these literals: equal, as a set, to the gate's own ranges
	// file (key-gate-ranges.txt, sha256 1e2b43fca6a108ce56d03c42391ef22e3c36ea357b02b7bd15d7449d8aabe476), which pins this
	// table back. A change here needs the same change there, and the gate's reviewer.
	assert.deepEqual(EGRESS_RANGES, [
		'0.0.0.0/8', // key-gate: denylist the pinned egress table
		'127.0.0.0/8',
		'10.0.0.0/8', // key-gate: denylist the pinned egress table
		'172.16.0.0/12', // key-gate: denylist the pinned egress table
		'192.168.0.0/16', // key-gate: denylist the pinned egress table
		'192.0.0.0/24', // key-gate: denylist the pinned egress table
		'100.100.100.200/32', // key-gate: denylist the pinned egress table
		'100.64.0.0/10', // key-gate: denylist the pinned egress table
		'168.63.129.16/32', // key-gate: denylist the pinned egress table
		'169.254.0.0/16', // key-gate: denylist the pinned egress table
		'198.18.0.0/15', // key-gate: denylist the pinned egress table
		'192.0.2.0/24', // key-gate: denylist the pinned egress table
		'198.51.100.0/24', // key-gate: denylist the pinned egress table
		'203.0.113.0/24', // key-gate: denylist the pinned egress table
		'192.88.99.0/24', // key-gate: denylist the pinned egress table
		'224.0.0.0/4', // key-gate: denylist the pinned egress table
		'255.255.255.255/32', // key-gate: denylist the pinned egress table
		'240.0.0.0/4', // key-gate: denylist the pinned egress table
		'::1/128',
		'::/128', // key-gate: denylist the pinned egress table
		'::ffff:0:0/96', // key-gate: denylist the pinned egress table
		'64:ff9b::/96', // key-gate: denylist the pinned egress table
		'64:ff9b:1::/48', // key-gate: denylist the pinned egress table
		'2002::/16', // key-gate: denylist the pinned egress table
		'2001::/32', // key-gate: denylist the pinned egress table
		'2001:db8::/32', // key-gate: denylist the pinned egress table
		'fd00:ec2::/32', // key-gate: denylist the pinned egress table
		'fc00::/7', // key-gate: denylist the pinned egress table
		'fe80::/10', // key-gate: denylist the pinned egress table
		'ff00::/8', // key-gate: denylist the pinned egress table
	]);
});

test('the socket is made 0600 and is gone after close, which ends every tunnel', async () => {
	const t = await proxy();
	const mode = statSync(t.path);
	assert.ok(mode.isSocket());
	assert.equal(mode.mode & 0o777, 0o600);
	const { socket } = await talk(t.path, CONNECT('origin.test:443'), ended);
	const closed = new Promise((ok) => socket.on('close', ok));
	await t.close();
	await closed;
	assert.equal(existsSync(t.path), false);
});

test('CONNECT to a private or local target is refused with its class, before any dial', async () => {
	const t = await proxy({ options: { alsoLocal: () => [PUBLIC_B] } });
	try {
		const cases = [
			['127.0.0.1:7340', 'loopback'],
			['10.0.0.1:443', 'private'], // key-gate: denylist a refused test target
			['192.168.1.1:443', 'private'], // key-gate: denylist a refused test target
			['100.64.0.1:443', 'cgnat'], // key-gate: denylist a refused test target
			['169.254.169.254:80', 'link-local'], // key-gate: denylist a refused test target
			['[::ffff:10.0.0.1]:443', 'private'], // key-gate: denylist a refused test target
			['[::ffff:127.0.0.1]:443', 'loopback'],
			['[64:ff9b::a00:1]:443', 'private'], // key-gate: denylist a refused test target
			['[fe80::1]:443', 'link-local'], // key-gate: denylist a refused test target
			['[fd00::1]:443', 'private'], // key-gate: denylist a refused test target
			['[::1]:443', 'loopback'],
			['0.0.0.0:443', 'unspecified'], // key-gate: denylist a refused test target
			['2130706433:80', 'loopback'],
			['0177.0.0.1:80', 'loopback'],
			['evil.test:443', 'loopback'],
			['meta.test:80', 'link-local'],
			['split.test:443', 'private'],
			[`${PUBLIC_B}:443`, 'this-host'],
			['other.test:443', 'this-host'],
		];
		for (const [target, kind] of cases) {
			const { got } = await talk(t.path, CONNECT(target));
			const answer = head(got);
			assert.equal(answer.status, 403, `${target}: ${answer.line}`);
			assert.match(answer.line, new RegExp(`Egress refused: ${kind}$`), target);
			assert.match(answer.text, new RegExp(`x-egress-refused: ${kind}\r\n`), target);
		}
		assert.deepEqual(t.dials, [], 'nothing was dialled');
	} finally {
		await t.close();
	}
});

test('a name is resolved once and the checked address is the one dialled', async () => {
	let n = 0;
	// A resolver that would point the name at loopback the second time it is asked.
	const t = await proxy({ names: { ...NAMES, 'flip.test': () => (n++ === 0 ? [PUBLIC] : ['127.0.0.1']) } });
	try {
		const { got, socket } = await talk(t.path, CONNECT('flip.test:443'), ended);
		assert.equal(head(got).status, 200);
		socket.destroy();
		assert.deepEqual(t.lookups, ['flip.test']);
		assert.deepEqual(t.dials, [`${PUBLIC}:443`]);
	} finally {
		await t.close();
	}
});

test('a public CONNECT tunnels to the checked address, and the bytes pass both ways', async () => {
	const t = await proxy();
	try {
		const { got, socket } = await talk(t.path, CONNECT('origin.test:443'), ended);
		assert.equal(head(got).status, 200);
		const answer = await new Promise((ok) => {
			let text = '';
			socket.on('data', (chunk) => { text += chunk; if (text.includes('origin /through')) ok(text); });
			socket.write('GET /through HTTP/1.1\r\nHost: origin.test\r\nConnection: close\r\n\r\n');
		});
		assert.match(answer, /^HTTP\/1\.1 200/);
		assert.deepEqual(t.dials, [`${PUBLIC}:443`]);
		socket.destroy();
	} finally {
		await t.close();
	}
});

test('a pinned CONNECT checks its logical host and all DNS answers, then tunnels to the selected address without forwarding its proxy header', async () => {
	const v6 = '2606:4700::1111';
	for (const [address, authority, canonical] of [[PUBLIC, PUBLIC, PUBLIC], [v6, `[${v6}]`, '2606:4700:0:0:0:0:0:1111']]) {
		let calls = 0;
		const t = await proxy({ names: { 'origin.test': () => calls++ === 0 ? [PUBLIC_B, address] : [LOOPBACK] }, options: { allow: ['origin.test'] } });
		try {
			const { got, socket } = await talk(t.path, `CONNECT ${authority}:443 HTTP/1.1\r\nHost: ${authority}:443\r\nX-AgentRun-Target-Host: origin.test\r\n\r\n`, ended);
			assert.equal(head(got).status, 200, head(got).line);
			const answer = await new Promise((ok) => {
				let text = '';
				socket.on('data', (chunk) => { text += chunk; if (text.includes('origin /pinned')) ok(text); });
				socket.write('GET /pinned HTTP/1.1\r\nHost: origin.test\r\nConnection: close\r\n\r\n');
			});
			assert.match(answer, /^HTTP\/1\.1 200/);
			assert.deepEqual(t.lookups, ['origin.test'], 'no second resolution can change the pinned target');
			assert.deepEqual(t.dials, [`${canonical}:443`], 'the selected answer, not the first answer, is dialled');
			assert.equal(t.fake.heads[0]['x-agentrun-target-host'], undefined);
			socket.destroy();
		} finally {
			await t.close();
		}
	}
});

test('a pinned CONNECT refuses a changed DNS answer, any private answer, local address, unlisted host or port before dialing', async () => {
	const cases = [
		['wrong address', 'origin.test', PUBLIC_B, 443, [PUBLIC], {}, 1],
		['private pin', 'origin.test', PRIVATE, 443, [PRIVATE], {}, 1],
		['mixed private answers', 'origin.test', PUBLIC, 443, [PUBLIC, PRIVATE], {}, 1],
		['mixed local answers', 'origin.test', PUBLIC, 443, [PUBLIC, PUBLIC_B], { alsoLocal: () => [PUBLIC_B] }, 1],
		['unlisted host', 'other.test', PUBLIC, 443, [PUBLIC], {}, 0],
		['unlisted port', 'origin.test', PUBLIC, 444, [PUBLIC], {}, 0],
		['invalid DNS answer', 'origin.test', PUBLIC, 443, [PUBLIC, 'not-an-address'], {}, 1, 502],
	];
	for (const [label, host, address, port, answers, options, lookups, status = 403] of cases) {
		const t = await proxy({ names: { [host]: answers }, options: { allow: ['origin.test'], ...options } });
		try {
			const { got, socket } = await talk(t.path, `CONNECT ${address}:${port} HTTP/1.1\r\nHost: ${address}:${port}\r\nX-AgentRun-Target-Host: ${host}\r\n\r\n`, ended);
			socket.destroy();
			assert.equal(head(got).status, status, label);
			assert.equal(t.lookups.length, lookups, label);
			assert.deepEqual(t.dials, [], label);
		} finally {
			await t.close();
		}
	}
});

test('the pinned target header is a single DNS hostname on an IP CONNECT only, never a plain HTTP forwarding header', async () => {
	const headers = [
		'X-AgentRun-Target-Host: origin.test\r\nX-AgentRun-Target-Host: origin.test',
		'X-AgentRun-Target-Host: origin.test,other.test',
		'X-AgentRun-Target-Host: origin.test:443',
		'X-AgentRun-Target-Host: https://origin.test',
		'X-AgentRun-Target-Host: *.origin.test',
		'X-AgentRun-Target-Host: origin..test',
		'X-AgentRun-Target-Host: ',
		`X-AgentRun-Target-Host: ${PUBLIC}`,
	];
	const requests = headers.map((header) => `CONNECT ${PUBLIC}:443 HTTP/1.1\r\nHost: ${PUBLIC}:443\r\n${header}\r\n\r\n`);
	requests.push('CONNECT origin.test:443 HTTP/1.1\r\nHost: origin.test:443\r\nX-AgentRun-Target-Host: origin.test\r\n\r\n');
	requests.push('GET http://origin.test/page HTTP/1.1\r\nHost: origin.test\r\nX-AgentRun-Target-Host: origin.test\r\nConnection: close\r\n\r\n');
	const t = await proxy();
	try {
		for (const request of requests) {
			const { got, socket } = await talk(t.path, request, ended);
			socket.destroy();
			assert.equal(head(got).status, 400, request);
		}
		assert.deepEqual(t.lookups, []);
		assert.deepEqual(t.dials, []);
		assert.deepEqual(t.fake.seen, []);
	} finally {
		await t.close();
	}
});

const RESOLVE = (target, headers = 'X-AgentRun-Resolve: 1') => `OPTIONS * HTTP/1.1\r\nHost: proxy.invalid\r\n${headers}\r\nX-AgentRun-Resolve-Target: ${target}\r\nConnection: close\r\n\r\n`;

test('proxy DNS returns every checked address without dialing, then a pinned CONNECT selects one of those answers', async () => {
	const t = await proxy({ names: { 'origin.test': [PUBLIC, PUBLIC_B, '2606:4700::1111'] }, options: { allow: ['origin.test'], maxConnections: 2 } });
	try {
		const response = head((await talk(t.path, RESOLVE('origin.test:443'))).got);
		assert.equal(response.status, 200, response.line);
		assert.match(response.text, /\r\nx-agentrun-resolve: 1\r\n/i);
		const body = response.text.split('\r\n\r\n')[1];
		assert.deepEqual(JSON.parse(body), { version: 1, addresses: [PUBLIC, PUBLIC_B, '2606:4700:0:0:0:0:0:1111'] });
		assert.match(response.text, new RegExp(`\\r\\ncontent-length: ${Buffer.byteLength(body)}\\r\\n`, 'i'));
		assert.deepEqual(t.lookups, ['origin.test']);
		assert.deepEqual(t.dials, [], 'resolution does not open a target connection');
		assert.deepEqual(t.fake.seen, []);
		assert.deepEqual(t.lines, [`egress resolve host="origin.test" port=443 ip=${PUBLIC},${PUBLIC_B},2606:4700:0:0:0:0:0:1111 class=ok`]);
		const { got, socket } = await talk(t.path, `CONNECT ${PUBLIC_B}:443 HTTP/1.1\r\nHost: ${PUBLIC_B}:443\r\nX-AgentRun-Target-Host: origin.test\r\n\r\n`, ended);
		assert.equal(head(got).status, 200);
		assert.deepEqual(t.dials, [`${PUBLIC_B}:443`]);
		socket.destroy();
		assert.equal(head((await talk(t.path, RESOLVE('origin.test:443'))).got).status, 429, 'resolution shares the request budget');
		assert.deepEqual(t.lookups, ['origin.test', 'origin.test'], 'budget refusal performs no lookup');
		assert.equal(t.lines.at(-1), 'egress resolve host="origin.test" port=443 ip=- class=connection budget');
	} finally { await t.close(); }
});

test('proxy DNS refuses unsupported framing or versions, unlisted targets, and any unsafe or oversized answer set without dialing', async () => {
	const cases = [
		['unlisted name', RESOLVE('other.test:443'), [PUBLIC], 403, 0],
		['unlisted port', RESOLVE('origin.test:444'), [PUBLIC], 403, 0],
		['literal target', RESOLVE(`${PUBLIC}:443`), [PUBLIC], 400, 0],
		['invalid name', RESOLVE('origin..test:443'), [PUBLIC], 400, 0],
		['wrong version', RESOLVE('origin.test:443', 'X-AgentRun-Resolve: 2'), [PUBLIC], 400, 0],
		['duplicate version', RESOLVE('origin.test:443', 'X-AgentRun-Resolve: 1\r\nX-AgentRun-Resolve: 1'), [PUBLIC], 400, 0],
		['duplicate target', RESOLVE('origin.test:443', 'X-AgentRun-Resolve: 1\r\nX-AgentRun-Resolve-Target: origin.test:443'), [PUBLIC], 400, 0],
		['pin header', RESOLVE('origin.test:443', 'X-AgentRun-Resolve: 1\r\nX-AgentRun-Target-Host: origin.test'), [PUBLIC], 400, 0],
		['body', RESOLVE('origin.test:443', 'X-AgentRun-Resolve: 1\r\nContent-Length: 1') + 'x', [PUBLIC], 400, 0],
		['transfer encoding', RESOLVE('origin.test:443', 'X-AgentRun-Resolve: 1\r\nTransfer-Encoding: chunked') + '0\r\n\r\n', [PUBLIC], 400, 0],
		['mixed private', RESOLVE('origin.test:443'), [PUBLIC, PRIVATE], 403, 1],
		['mixed local', RESOLVE('origin.test:443'), [PUBLIC, LOOPBACK], 403, 1],
		['invalid answer', RESOLVE('origin.test:443'), [PUBLIC, 'invalid'], 502, 1],
		['empty answers', RESOLVE('origin.test:443'), [], 502, 1],
		['too many answers', RESOLVE('origin.test:443'), Array.from({ length: 65 }, (_, i) => `93.184.215.${i + 1}`), 502, 1],
		['wrong method', RESOLVE('origin.test:443').replace('OPTIONS *', 'GET http://origin.test/'), [PUBLIC], 400, 0],
		['CONNECT misuse', RESOLVE('origin.test:443').replace('OPTIONS *', 'CONNECT origin.test:443'), [PUBLIC], 400, 0],
	];
	for (const [label, request, answers, status, lookups] of cases) {
		const t = await proxy({ names: { 'origin.test': answers }, options: { allow: ['origin.test'] } });
		try {
			const { got, socket } = await talk(t.path, request, ended);
			socket.destroy();
			assert.equal(head(got).status, status, label);
			assert.equal(t.lookups.length, lookups, label);
			assert.deepEqual(t.dials, [], label);
			if (label !== 'CONNECT misuse') {
				assert.equal(t.lines.length, 1, `${label}: one resolution decision is recorded`);
				const reason = /\r\nx-egress-refused: ([^\r\n]+)\r\n/i.exec(head(got).text)?.[1];
				assert.ok(reason, label);
				assert.ok(t.lines[0].endsWith(` class=${reason}`), label);
				assert.match(t.lines[0], /^egress resolve host="[^"]*" port=\d+ ip=\S+ class=/, label);
				if (label === 'mixed private') assert.ok(t.lines[0].includes(` ip=${PRIVATE} `), label);
			}
		} finally { await t.close(); }
	}
});

test('a disconnected proxy DNS client releases its slot before a stalled lookup finishes', async (context) => {
	const started = Promise.withResolvers(), cancelled = Promise.withResolvers();
	let delayed;
	const t = await proxy({ options: {
		allow: ['origin.test'], maxTunnels: 1,
		lookup: (_host, _options, callback) => {
			if (!delayed) { delayed = callback; started.resolve(); }
			else callback(null, [{ address: PUBLIC, family: 4 }]);
		},
		log: (line) => { if (line.endsWith('class=resolution cancelled')) cancelled.resolve(); },
	} });
	context.after(() => t.close());
	try {
		const client = connect(t.path);
		client.on('error', () => {});
		client.write(RESOLVE('origin.test:443'));
		await started.promise;
		client.destroy();
		await cancelled.promise;
		const answer = head((await talk(t.path, RESOLVE('origin.test:443'))).got);
		assert.equal(answer.status, 200, 'the next request acquires the released slot');
		delayed(null, [{ address: PUBLIC, family: 4 }]);
		assert.deepEqual(t.dials, [], 'neither resolution nor the late answer opens a target connection');
	} finally { await t.close(); }
});

test("plain HTTP goes to the URI's host; a Host header naming another host is refused (400) before any dial", async () => {
	const t = await proxy();
	try {
		// Another process on this host probing the origin's port, as a port scan does, is not a request the proxy sent.
		await probe(t.fake.port);
		const ok = head((await talk(t.path, 'GET http://origin.test/page HTTP/1.1\r\nHost: origin.test\r\nConnection: close\r\n\r\n')).got);
		assert.equal(ok.status, 200);
		assert.match(ok.text, /origin \/page/);
		assert.deepEqual(t.fake.seen, ['GET /page host=origin.test']);
		const dials = t.dials.length;
		const bad = head((await talk(t.path, 'GET http://origin.test/page HTTP/1.1\r\nHost: other.test\r\nConnection: close\r\n\r\n')).got);
		assert.equal(bad.status, 400);
		assert.match(bad.line, /Egress refused: host mismatch$/);
		const local = head((await talk(t.path, `GET http://${PRIVATE}/ HTTP/1.1\r\nHost: ${PRIVATE}\r\nConnection: close\r\n\r\n`)).got);
		assert.equal(local.status, 403);
		assert.match(local.line, /Egress refused: private$/);
		assert.equal(t.dials.length, dials, 'neither was dialled');
	} finally {
		await t.close();
	}
});

test('a redirect is never followed: the 302 reaches the client as sent, and the next hop to a local address is refused', async () => {
	const t = await proxy();
	try {
		// Another process on this host probing the origin's port, as a port scan does, is not a request the proxy sent.
		await probe(t.fake.port);
		for (const [path, target, kind] of [['/302-meta', `http://${METADATA}/latest/meta-data/`, 'link-local'], ['/302-loop', `http://${LOOPBACK}/`, 'loopback']]) {
			const first = head((await talk(t.path, `GET http://origin.test${path} HTTP/1.1\r\nHost: origin.test\r\nConnection: close\r\n\r\n`)).got);
			assert.equal(first.status, 302, first.line);
			assert.match(first.text, new RegExp(`\r\nlocation: ${target.replace(/[.]/g, '\\.')}\r\n`, 'i'));
			const host = new URL(target).host;
			const next = head((await talk(t.path, `GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`)).got);
			assert.equal(next.status, 403, next.line);
			assert.match(next.line, new RegExp(`Egress refused: ${kind}$`));
		}
		assert.deepEqual(t.fake.seen, ['GET /302-meta host=origin.test', 'GET /302-loop host=origin.test'], 'the origin saw only the two first requests');
	} finally {
		await t.close();
	}
});

/** A SOCKS5 exchange: the greeting, then one request. Returns the two replies. */
async function socks(path, command, type, address, port) {
	const greeting = Buffer.from([5, 1, 0]);
	const body = type === 3 ? Buffer.concat([Buffer.from([address.length]), Buffer.from(address)]) : Buffer.from(address);
	const request = Buffer.concat([Buffer.from([5, command, 0, type]), body, Buffer.from([port >> 8, port & 0xff])]);
	const { got, socket } = await talk(path, Buffer.concat([greeting, request]), (raw) => raw.length >= 12);
	return { greet: [...got.subarray(0, 2)], reply: got[3], socket };
}

test('SOCKS5 offers CONNECT only: a public name tunnels, a local address is refused, BIND and UDP ASSOCIATE are refused by name', async () => {
	const t = await proxy();
	try {
		const good = await socks(t.path, 1, 3, 'origin.test', 443);
		assert.deepEqual(good.greet, [5, 0]);
		assert.equal(good.reply, 0);
		good.socket.destroy();
		assert.equal((await socks(t.path, 1, 1, [10, 0, 0, 1], 443)).reply, 2, 'a private v4 address');
		assert.equal((await socks(t.path, 1, 4, [...addressBytes('::ffff:127.0.0.1')], 443)).reply, 2, 'a mapped loopback v6 address');
		assert.equal((await socks(t.path, 1, 3, 'evil.test', 443)).reply, 2, 'a name for loopback');
		assert.equal((await socks(t.path, 2, 3, 'origin.test', 443)).reply, 7, 'BIND');
		assert.equal((await socks(t.path, 3, 1, [0, 0, 0, 0], 0)).reply, 7, 'UDP ASSOCIATE');
		assert.deepEqual(t.dials, [`${PUBLIC}:443`], 'only the public CONNECT was dialled');
		assert.ok(t.lines.some((line) => line.endsWith('class=socks bind')));
		assert.ok(t.lines.some((line) => line.endsWith('class=socks udp associate')));
	} finally {
		await t.close();
	}
});

test('a log line holds the host, the port, the address and the class: never a path, a query or a header', async () => {
	const t = await proxy();
	try {
		await talk(t.path, 'GET http://origin.test/secret-path?to' + 'ken=CANARY-QUERY HTTP/1.1\r\nHost: origin.test\r\nAuthorization: Bearer CANARY-HEADER\r\nConnection: close\r\n\r\n');
		await talk(t.path, `GET http://${PRIVATE}/x?to${"ken"}=CANARY-QUERY HTTP/1.1\r\nHost: ${PRIVATE}\r\nAuthorization: Bearer CANARY-HEADER\r\nConnection: close\r\n\r\n`);
		const { socket } = await talk(t.path, 'CONNECT origin.test:443 HTTP/1.1\r\nHost: origin.test:443\r\nProxy-Authorization: Basic CANARY-PROXY\r\n\r\n', ended);
		socket.destroy();
		await talk(t.path, RESOLVE('origin.test:443', 'X-AgentRun-Resolve: 1\r\nAuthorization: Bearer CANARY-HEADER'));
		await talk(t.path, RESOLVE('origin.test:443').replace('OPTIONS *', 'GET http://origin.test/secret-path?token=CANARY-QUERY'));
		assert.equal(t.lines.length, 5);
		for (const line of t.lines) {
			assert.doesNotMatch(line, /CANARY|secret-path|token/, line);
			assert.match(line, /^egress (connect|http|socks|resolve) host="[^"]*" port=\d+ ip=\S+ class=[a-z0-9 -]+$/, line);
		}
	} finally {
		await t.close();
	}
});

test('the run has a cap on connections open at once and a budget in all, each refused by name', async () => {
	const t = await proxy({ options: { maxTunnels: 1, maxConnections: 2 } });
	try {
		const first = await talk(t.path, CONNECT('origin.test:443'), ended);
		assert.equal(head(first.got).status, 200);
		const second = head((await talk(t.path, CONNECT('origin.test:443'))).got);
		assert.equal(second.status, 429);
		assert.match(second.line, /Egress refused: tunnel cap$/);
		const gone = new Promise((ok) => first.socket.on('close', ok));
		first.socket.destroy();
		await gone;
		await new Promise((ok) => setImmediate(ok));
		const third = await talk(t.path, CONNECT('origin.test:443'), ended);
		assert.equal(head(third.got).status, 200, 'a slot is free again');
		third.socket.destroy();
		await new Promise((ok) => setTimeout(ok, 50));
		const fourth = head((await talk(t.path, CONNECT('origin.test:443'))).got);
		assert.equal(fourth.status, 429);
		assert.match(fourth.line, /Egress refused: connection budget$/);
		assert.equal(t.dials.length, 2);
	} finally {
		await t.close();
	}
});

test("plain HTTP is sent only to the checked address: a name the check passes is never dialled again by its own resolution", async () => {
	// The URI names localhost on a port where a canary listens. The injected resolver gives the check a public address, so
	// the proxy's one dial goes there (the fake origin). A forward that dialled the URI's host itself would resolve localhost
	// for real and reach the canary.
	// The request's path is the test's own, so a probe of the canary's port from another process on the host is not counted.
	const own = `/probe-${randomBytes(8).toString('hex')}`;
	const canary = [];
	const trap = createServer((req, res) => { if (req.url === own) canary.push(req.url); res.end('canary'); });
	await new Promise((ok) => trap.listen(0, LOOPBACK, ok));
	const port = trap.address().port;
	const t = await proxy({ names: { ...NAMES, localhost: [PUBLIC] } });
	try {
		// Another process on this host probing the canary's port, as a port scan does, is not the proxy reaching it.
		await probe(port);
		const answer = head((await talk(t.path, `GET http://localhost:${port}${own} HTTP/1.1\r\nHost: localhost:${port}\r\nConnection: close\r\n\r\n`)).got);
		assert.equal(answer.status, 200, answer.line);
		assert.ok(answer.text.includes(`origin ${own}`), answer.text);
		assert.deepEqual(t.dials, [`${PUBLIC}:${port}`]);
		assert.deepEqual(canary, [], 'nothing reached the canary on loopback');
	} finally {
		await t.close();
		trap.closeAllConnections();
		await new Promise((ok) => trap.close(ok));
	}
});

test("a live proxy's socket is never taken: a second start at its path is refused by name, and the first still serves", async () => {
	const first = await proxy();
	try {
		await assert.rejects(startEgressProxy({ socketPath: first.path, maxTunnels: 1, maxConnections: 1, log: () => {} }), { code: 'egress_socket_in_use' });
		const { got, socket } = await talk(first.path, CONNECT('origin.test:443'), ended);
		assert.equal(head(got).status, 200, 'the first proxy still answers at its path');
		socket.destroy();
	} finally {
		await first.close();
	}
});

/** A socket file at a fresh path whose listener was killed with SIGKILL: what a crashed session machine leaves. A connect
 *  to it is refused. */
async function deadSocket() {
	const path = socketPath();
	mkdirSync(join(path, '..'), { recursive: true });
	const child = spawn(process.execPath, ['-e', 'require("node:net").createServer().listen(process.env.EGRESS_TEST_SOCKET, () => console.log("up"))'], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, EGRESS_TEST_SOCKET: path } });
	try {
		await new Promise((ok, fail) => {
			const timer = setTimeout(() => fail(new Error('the listener did not start')), 10_000);
			child.stdout.once('data', () => { clearTimeout(timer); ok(); });
		});
		const gone = new Promise((ok) => child.once('exit', ok));
		child.kill('SIGKILL');
		await gone;
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
	}
	assert.ok(statSync(path).isSocket(), 'the dead listener left its socket');
	return path;
}

test('a socket its proxy left behind when it died (a connect is refused) is replaced, and the new proxy serves', async () => {
	const path = await deadSocket();
	const t = await proxy({ options: { socketPath: path } });
	try {
		const { got, socket } = await talk(path, CONNECT('origin.test:443'), ended);
		assert.equal(head(got).status, 200);
		socket.destroy();
	} finally {
		await t.close();
	}
});

test('a socket the probe cannot reach for another reason than a refusal (EACCES) is never removed: the start fails with that error', { skip: process.getuid?.() === 0 ? 'root connects to a mode-000 socket, so EACCES cannot happen' : false }, async () => {
	const path = await deadSocket();
	chmodSync(path, 0o000);
	const before = statSync(path).ino;
	await assert.rejects(startEgressProxy({ socketPath: path, maxTunnels: 1, maxConnections: 1, log: () => {} }), { code: 'EACCES' });
	assert.ok(statSync(path).isSocket(), 'the socket is still there');
	assert.equal(statSync(path).ino, before, 'the same socket, not a new one');
});

test('the temporary name the socket is made under is gone once it is in place, and close leaves nothing', async () => {
	const t = await proxy();
	const dir = join(t.path, '..');
	try {
		assert.deepEqual(readdirSync(dir), ['egress.sock']);
	} finally {
		await t.close();
	}
	assert.deepEqual(readdirSync(dir), []);
});

test('anything at the path that is not a socket is refused by name and left as it is', async () => {
	const path = socketPath();
	mkdirSync(join(path, '..'), { recursive: true });
	writeFileSync(path, 'not a socket');
	await assert.rejects(startEgressProxy({ socketPath: path, maxTunnels: 1, maxConnections: 1, log: () => {} }), { code: 'egress_socket_path_taken' });
	assert.equal(readFileSync(path, 'utf8'), 'not a socket');
});

test('a target that cannot be a host name is refused by name (400 "invalid host", SOCKS 4) before any lookup or dial', async () => {
	const t = await proxy();
	try {
		for (const target of ['bad!host.test:443', `${'a'.repeat(254)}:443`]) {
			const answer = head((await talk(t.path, CONNECT(target))).got);
			assert.equal(answer.status, 400, `${target.slice(0, 20)}: ${answer.line}`);
			assert.match(answer.line, /Egress refused: invalid host$/);
		}
		// A SOCKS5 domain may hold any byte, a space among them.
		assert.equal((await socks(t.path, 1, 3, 'bad host.test', 443)).reply, 4);
		assert.deepEqual(t.lookups, [], 'no name was looked up');
		assert.deepEqual(t.dials, [], 'nothing was dialled');
	} finally {
		await t.close();
	}
});

test("an address that carries an IPv4 one is still the host's own when the host holds that IPv6 address itself", () => {
	const cases = [
		'2002:808:808::1',
		'::ffff:8.8.8.8',
		'64:ff9b::808:808',
	];
	for (const address of cases) {
		assert.deepEqual(checkAddress(address, []), { ok: true }, `${address} alone`);
		assert.deepEqual(checkAddress(address, [address]), { ok: false, class: 'this-host' }, `${address} held by the host`);
	}
});

for (const kind of ['connect', 'http', 'socks']) {
	test(`a client that leaves while its ${kind} target is looked up frees its slot: the late connection is closed at once`, async () => {
		let release;
		const held = new Promise((resolve) => { release = resolve; });
		let asked = 0;
		const lookup = (_name, _options, callback) => { asked++; void held.then(() => callback(null, [{ address: PUBLIC, family: 4 }])); };
		// An origin that keeps its side open after the proxy's end of a connection, and never answers: only the proxy closing
		// the connection itself frees the slot.
		const accepted = new Set();
		const silent = createNetServer({ allowHalfOpen: true }, (socket) => { accepted.add(socket); socket.on('error', () => {}); });
		await new Promise((ok) => silent.listen(0, LOOPBACK, ok));
		const dials = [];
		const dial = (address, port) => { dials.push(`${address}:${port}`); return connect(silent.address().port, LOOPBACK); };
		const t = await proxy({ options: { maxTunnels: 1, lookup, dial } });
		try {
			const client = connect(t.path);
			await new Promise((ok) => client.once('connect', ok));
			if (kind === 'connect') client.write(CONNECT('slow.test:443'));
			else if (kind === 'http') client.write('GET http://slow.test/ HTTP/1.1\r\nHost: slow.test\r\n\r\n');
			else client.write(Buffer.concat([Buffer.from([5, 1, 0]), Buffer.from([5, 1, 0, 3, 9]), Buffer.from('slow.test'), Buffer.from([1, 187])]));
			for (let i = 0; i < 200 && asked === 0; i++) await new Promise((ok) => setTimeout(ok, 10));
			assert.equal(asked, 1, 'the lookup started');
			const gone = new Promise((ok) => client.once('close', ok));
			client.destroy();
			await gone;
			release();
			for (let i = 0; i < 200 && dials.length === 0; i++) await new Promise((ok) => setTimeout(ok, 10));
			assert.equal(dials.length, 1, 'the late dial was made');
			await new Promise((ok) => setTimeout(ok, 100));
			const next = await talk(t.path, CONNECT('origin.test:443'), ended);
			assert.equal(head(next.got).status, 200, `the only slot is free again: ${head(next.got).line}`);
			next.socket.destroy();
		} finally {
			await t.close();
			// The origin never closes what it accepted: they go here, or the server's close would wait on them forever.
			for (const socket of accepted) socket.destroy();
			await new Promise((ok) => silent.close(ok));
		}
	});
}

test("close removes the path only while it holds this proxy's own socket, never one another start put there", async () => {
	const t = await proxy();
	rmSync(t.path);
	const other = createNetServer();
	await new Promise((ok) => other.listen(t.path, ok));
	try {
		await t.close();
		assert.ok(statSync(t.path).isSocket(), 'the other socket is still at the path');
		await new Promise((ok, fail) => { const probe = connect(t.path); probe.once('connect', () => { probe.destroy(); ok(); }); probe.once('error', fail); });
	} finally {
		await new Promise((ok) => other.close(ok));
	}
});

test('headers for this hop only never travel on: the fixed hop-by-hop names, and every name a Connection header lists, each way', async () => {
	const t = await proxy();
	try {
		const answer = head((await talk(t.path, 'GET http://origin.test/hop HTTP/1.1\r\nHost: origin.test\r\nConnection: close, x-private\r\nX-Private: hop only\r\nProxy-Authorization: Basic aG9wOm9ubHk=\r\nKeep-Alive: timeout=5\r\nX-Kept: yes\r\n\r\n')).got);
		assert.equal(answer.status, 200, answer.line);
		// Another process on this host probing the origin's port, as a port scan does, is not a request the proxy sent.
		await probe(t.fake.port);
		const sent = t.fake.heads.at(-1);
		assert.equal(sent['x-private'], undefined, 'a header the Connection header named stays on the client hop');
		assert.equal(sent['proxy-authorization'], undefined);
		assert.equal(sent['keep-alive'], undefined);
		assert.equal(sent['x-kept'], 'yes', 'an end-to-end header passes');
		assert.doesNotMatch(answer.text, /^x-back:/im, "a header the origin's Connection header named stays on that hop");
		assert.match(answer.text, /^x-kept: yes/im);
	} finally {
		await t.close();
	}
});

// A host list: the box reaches only the names on it, on ports 80 and 443, and a name off it is never looked up.
const LISTED = { ...NAMES, 'pypi.org': [PUBLIC], 'files.pythonhosted.org': [PUBLIC], 'pythonhosted.org': [PUBLIC], 'pythonhosted.org.evil.com': [PUBLIC], 'example.com': [PUBLIC], 'meta.pypi.org': [METADATA], 'FILES.PythonHosted.ORG.': [PUBLIC], 'pypi.org.': [PUBLIC] };
const ALLOW = ['pypi.org', '*.pythonhosted.org', 'meta.pypi.org'];
const HINT = 'use web_fetch for web pages, or ask the operator to add it to AGENTRUN_BOX_ALLOW';
const listed = (extra = {}) => proxy({ names: LISTED, options: { allow: ALLOW, allowHint: HINT, ...extra } });

test('with a host list, a name off it is refused 403 in plain words before any lookup: the name never leaves the host', async () => {
	const t = await listed();
	try {
		const answer = head((await talk(t.path, CONNECT('example.com:443'), ended)).got);
		assert.equal(answer.line, `HTTP/1.1 403 example.com is not on this box's network list: ${HINT}`);
		assert.match(answer.text, /^x-egress-refused: not-listed$/im);
		assert.match(answer.text, new RegExp(`\r\n\r\nexample\.com is not on this box's network list: ${HINT}\n$`));
		assert.deepEqual([t.lookups, t.dials], [[], []], 'the lookup seam was never called, and nothing was dialled');
		assert.deepEqual(t.lines, ['egress connect host="example.com" port=443 ip=- class=not-listed']);
	} finally {
		await t.close();
	}
});

test('an entry is an exact name or *.suffix (subdomains only), matched in any case and without a trailing dot', async () => {
	const t = await listed();
	try {
		for (const target of ['pypi.org:443', 'files.pythonhosted.org:443', 'FILES.PythonHosted.ORG.:443', 'pypi.org.:80']) {
			const { got, socket } = await talk(t.path, CONNECT(target), ended);
			assert.equal(head(got).status, 200, target);
			socket.destroy();
		}
		for (const target of ['pythonhosted.org:443', 'pythonhosted.org.evil.com:443', 'evilpypi.org:443', 'sub.pypi.org:443']) {
			assert.equal(head((await talk(t.path, CONNECT(target), ended)).got).status, 403, target);
		}
		assert.deepEqual(t.lookups, ['pypi.org', 'files.pythonhosted.org', 'FILES.PythonHosted.ORG.', 'pypi.org.'], 'only listed names were looked up');
	} finally {
		await t.close();
	}
});

test('a listed name that resolves to metadata space is still refused by the address rule', async () => {
	const t = await listed();
	try {
		const answer = head((await talk(t.path, CONNECT('meta.pypi.org:443'), ended)).got);
		const verdict = checkAddress(addressBytes(METADATA), []);
		assert.equal(verdict.ok, false);
		assert.equal(answer.line, `HTTP/1.1 403 Egress refused: ${verdict.class}`);
		assert.deepEqual([t.lookups, t.dials], [['meta.pypi.org'], []]);
	} finally {
		await t.close();
	}
});

test('a host or LAN service is reachable on no network setting: a private address or CIDR is no list entry, and a listed LAN name that resolves to one is refused', async () => {
	for (const [entry, words] of [
		[PRIVATE, /is not a name with at least two labels/],
		['10.0.0.0/24', /refused range/], // key-gate: denylist a refused test entry
		['192.168.1.0/24', /refused range/], // key-gate: denylist a refused test entry
	]) {
		assert.throws(() => parseAllow(entry), words, entry);
	}
	const t = await proxy({ names: { ...NAMES, 'nas.lan': [PRIVATE] }, options: { allow: ['nas.lan'], allowHint: HINT } });
	try {
		const answer = head((await talk(t.path, CONNECT('nas.lan:443'), ended)).got);
		assert.equal(answer.line, `HTTP/1.1 403 Egress refused: ${checkAddress(addressBytes(PRIVATE), []).class}`);
		assert.deepEqual([t.lookups, t.dials], [['nas.lan'], []], 'looked up, never dialled');
	} finally {
		await t.close();
	}
	// Open is no wider: the same private address is refused with no list at all.
	const open = await proxy({ names: { ...NAMES, 'nas.lan': [PRIVATE] } });
	try {
		assert.equal(head((await talk(open.path, CONNECT('nas.lan:443'), ended)).got).status, 403);
	} finally {
		await open.close();
	}
});

test('with a host list, an IP literal and any port but 80 and 443 are refused, before any lookup', async () => {
	const t = await listed();
	try {
		const literal = head((await talk(t.path, CONNECT(`${PUBLIC}:443`), ended)).got);
		assert.equal(literal.line, `HTTP/1.1 403 ${PUBLIC} is an address, not a name on this box's network list: ${HINT}`);
		assert.equal(head((await talk(t.path, CONNECT('[::ffff:5db8:d70e]:443'), ended)).got).status, 403, 'an IPv6 literal');
		const port = head((await talk(t.path, CONNECT('pypi.org:22'), ended)).got);
		assert.equal(port.line, "HTTP/1.1 403 pypi.org:22 is not open on this box's network list, which takes ports 80 and 443 only");
		const http = head((await talk(t.path, 'GET http://pypi.org:8080/simple/ HTTP/1.1\r\nHost: pypi.org:8080\r\n\r\n')).got);
		assert.equal(http.status, 403);
		assert.deepEqual([t.lookups, t.dials], [[], []]);
		assert.ok(t.lines.every((line) => line.endsWith('class=not-listed')), t.lines.join('\n'));
	} finally {
		await t.close();
	}
});

test('with a host list, SOCKS5 gets reply 2 for a domain off it or an address, and tunnels a listed name', async () => {
	const t = await listed();
	try {
		const good = await socks(t.path, 1, 3, 'pypi.org', 443);
		assert.equal(good.reply, 0);
		good.socket.destroy();
		assert.equal((await socks(t.path, 1, 3, 'example.com', 443)).reply, 2, 'a domain off the list');
		assert.equal((await socks(t.path, 1, 1, [93, 184, 215, 14], 443)).reply, 2, 'an address');
		assert.equal((await socks(t.path, 1, 3, 'pypi.org', 25)).reply, 2, 'another port');
		assert.deepEqual(t.lookups, ['pypi.org']);
	} finally {
		await t.close();
	}
});

test('with a host list, plain HTTP to a listed name reaches the origin with no proxy-authorization, and one off it is refused in words', async () => {
	const t = await listed();
	try {
		const answer = head((await talk(t.path, 'GET http://pypi.org/simple/six/ HTTP/1.1\r\nHost: pypi.org\r\nProxy-Authorization: Basic aG9wOm9ubHk=\r\nConnection: close\r\n\r\n')).got);
		assert.equal(answer.status, 200, answer.line);
		assert.equal(t.fake.heads.at(-1)['proxy-authorization'], undefined);
		const off = head((await talk(t.path, 'GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n')).got);
		assert.equal(off.line, `HTTP/1.1 403 example.com is not on this box's network list: ${HINT}`);
		assert.deepEqual(t.lookups, ['pypi.org']);
	} finally {
		await t.close();
	}
});

test('with no hint the refusal still names the list; an empty list refuses every host', async () => {
	const t = await proxy({ names: LISTED, options: { allow: [] } });
	try {
		assert.equal(head((await talk(t.path, CONNECT('pypi.org:443'), ended)).got).line, "HTTP/1.1 403 pypi.org is not on this box's network list");
		assert.deepEqual(t.lookups, []);
	} finally {
		await t.close();
	}
});

test('parseAllow takes names and *.suffixes (a list or a comma list), lowercase and without a trailing dot, and refuses anything else by name', () => {
	assert.deepEqual(parseAllow('PyPI.org., *.PythonHosted.org ,registry.npmjs.org'), ['pypi.org', '*.pythonhosted.org', 'registry.npmjs.org']);
	assert.deepEqual(parseAllow(['pypi.org', 'pypi.org']), ['pypi.org']);
	assert.deepEqual(parseAllow(''), []);
	for (const bad of ['*', '*.', '*.org', 'pypi org', 'http://pypi.org', 'pypi.org:443', '*.*.org', '-bad.org', `${PUBLIC}`, '::1', 'localhost', 'a..b']) {
		assert.throws(() => parseAllow([bad]), (error) => error.message.startsWith(`the network list's entry ${JSON.stringify(bad)} is not`), bad);
	}
	assert.throws(() => parseAllow(['*.org']), /a name with at least two labels/);
});

test('a hint that a status line cannot carry (a control character, or anything past printable ASCII) refuses the start', async () => {
	for (const allowHint of ['ask the operator \u2014 please', 'add it\r\nx-injected: yes', 'caf\u00e9']) {
		const path = socketPath();
		mkdirSync(join(path, '..'), { recursive: true });
		await assert.rejects(startEgressProxy({ socketPath: path, maxTunnels: 1, maxConnections: 1, log: () => {}, allow: ['pypi.org'], allowHint }), /allowHint holds a character a status line cannot carry/, JSON.stringify(allowHint));
		assert.equal(existsSync(path), false, 'no socket was made');
	}
});

// CIDR entries: an IP literal inside one is reached on ports 80 and 443; a name never is by its address, only by its own
// entry; and the address rule still decides, so a CIDR can never open a private or local address.
test('parseAllow takes a CIDR, IPv4 or IPv6, lowercased, and refuses one with host bits set, past its family, or over any range the table refuses', () => {
	assert.deepEqual(parseAllow(['93.184.215.0/24', '2606:4700::/32', 'pypi.org', '8.8.8.8/32', '2A00:1450::/32']), ['93.184.215.0/24', '2606:4700::/32', 'pypi.org', '8.8.8.8/32', '2a00:1450::/32']);
	assert.deepEqual(parseAllow('93.184.215.0/24, 93.184.215.0/24'), ['93.184.215.0/24']);
	for (const [bad, words] of [
		['93.184.215.1/24', /host bits/],
		['93.184.215.0/33', /not a CIDR/],
		['2606:4700::/129', /not a CIDR/],
		['93.184.215.0/', /not a CIDR/],
		['93.184.215/24', /not a CIDR/],
		['0x5d.184.215.0/24', /not a CIDR/],
		['fe80::1%eth0/64', /not a CIDR/], // key-gate: denylist a refused test entry
		['10.0.0.0/8', /refused range 10\.0\.0\.0\/8/], // key-gate: denylist a refused test entry
		['172.16.0.0/16', /refused range 172\.16\.0\.0\/12/], // key-gate: denylist a refused test entry
		['0.0.0.0/0', /refused range 0\.0\.0\.0\/8/], // key-gate: denylist a refused test entry
		['127.0.0.0/8', /refused range 127\.0\.0\.0\/8/],
		['169.254.169.254/32', /refused range 169\.254\.0\.0\/16/], // key-gate: denylist a refused test entry
		['::/0', /refused range/],
		['2001:db8::/32', /refused range 2001:db8::\/32/], // key-gate: denylist a refused test entry
		['2002::/16', /refused range 2002::\/16/], // key-gate: denylist a refused test entry
		['fd00::/8', /refused range fd00:ec2::\/32/], // key-gate: denylist a refused test entry
		['100::/64', /outside global unicast/], // key-gate: denylist a refused test entry
	]) {
		assert.throws(() => parseAllow([bad]), (error) => error.message.startsWith(`the network list's entry ${JSON.stringify(bad)} `) && words.test(error.message), `${bad}: ${words}`);
	}
});

const RANGED = ['pypi.org', '93.184.215.0/24', '2606:4700::/32'];

test('with a CIDR on the list, an IP literal inside it tunnels on 80 and 443, by any form that parses to it; one outside it, or on another port, is refused before any dial', async () => {
	const t = await listed({ allow: RANGED });
	try {
		for (const target of [`${PUBLIC}:443`, `${PUBLIC_B}:80`, '1572394766:443', '[2606:4700::1111]:443']) {
			const { got, socket } = await talk(t.path, CONNECT(target), ended);
			assert.equal(head(got).status, 200, `${target}: ${head(got).line}`);
			socket.destroy();
		}
		const outside = head((await talk(t.path, CONNECT('8.8.8.8:443'), ended)).got);
		assert.equal(outside.line, `HTTP/1.1 403 8.8.8.8 is not on this box's network list: ${HINT}`);
		// A CIDR matches an address of its own family only: an IPv6 form that carries an IPv4 address is not inside an IPv4 CIDR.
		const mapped = head((await talk(t.path, CONNECT('[::ffff:93.184.215.14]:443'), ended)).got);
		assert.equal(mapped.line, `HTTP/1.1 403 ::ffff:93.184.215.14 is not on this box's network list: ${HINT}`);
		const port = head((await talk(t.path, CONNECT(`${PUBLIC}:22`), ended)).got);
		assert.equal(port.line, `HTTP/1.1 403 ${PUBLIC}:22 is not open on this box's network list, which takes ports 80 and 443 only`);
		assert.equal((await socks(t.path, 1, 1, [93, 184, 215, 14], 443)).reply, 0, 'SOCKS5 to an address inside the CIDR');
		assert.equal((await socks(t.path, 1, 1, [8, 8, 8, 8], 443)).reply, 2, 'SOCKS5 to an address outside it');
		assert.deepEqual(t.lookups, [], 'an address is never looked up');
		assert.deepEqual(t.dials.map((dial) => dial.split(':').slice(-1)[0]).sort(), ['443', '443', '443', '443', '80'].sort());
	} finally {
		await t.close();
	}
});

test('a CIDR never admits a name: a name off the list is refused before its lookup, even one that would resolve inside the CIDR', async () => {
	const t = await listed({ allow: ['93.184.215.0/24'] });
	try {
		const answer = head((await talk(t.path, CONNECT('origin.test:443'), ended)).got);
		assert.equal(answer.line, `HTTP/1.1 403 origin.test is not on this box's network list: ${HINT}`);
		assert.deepEqual([t.lookups, t.dials], [[], []]);
	} finally {
		await t.close();
	}
});

test("an address inside a listed CIDR still meets the address rule: the host's own address is refused as this-host", async () => {
	const t = await listed({ allow: ['93.184.215.0/24'], alsoLocal: () => [PUBLIC] });
	try {
		const answer = head((await talk(t.path, CONNECT(`${PUBLIC}:443`), ended)).got);
		assert.equal(answer.line, 'HTTP/1.1 403 Egress refused: this-host');
		assert.deepEqual(t.dials, []);
	} finally {
		await t.close();
	}
});

/** Runs the proxy container's entry on this machine (after `node` flags such as an --import): its exit, what it printed, and the child, once `until` says so. */
function entry(args, until = () => false, node = []) {
	const child = spawn(process.execPath, [...node, MAIN, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
	let out = '';
	const exited = new Promise((ok) => child.once('exit', (code, signal) => ok({ code, signal })));
	const seen = new Promise((ok) => {
		const read = (chunk) => {
			out += chunk;
			if (until(out)) ok();
		};
		child.stdout.on('data', read);
		child.stderr.on('data', read);
		void exited.then(ok);
	});
	return { child, exited, seen, out: () => out };
}

test("the proxy container's entry refuses to start with no list, an empty one, a bad entry, or no socket or deadline: a proxy with none would reach every public host", async () => {
	const path = socketPath();
	mkdirSync(join(path, '..'), { recursive: true });
	const deadline = new Date(Date.now() + 60_000).toISOString();
	for (const [args, words] of [
		[['--socket', path, '--deadline', deadline], /no host list/],
		[['--socket', path, '--deadline', deadline, '--allow', ''], /no host list/],
		[['--socket', path, '--deadline', deadline, '--allow', '10.0.0.0/8'], /refused range/], // key-gate: denylist a refused test entry
		[['--deadline', deadline, '--allow', 'pypi.org'], /no socket/],
		[['--socket', path, '--allow', 'pypi.org'], /no deadline/],
		[['--socket', path, '--deadline', 'tomorrow', '--allow', 'pypi.org'], /no deadline/],
		[['--socket', path, '--deadline', deadline, '--allow', 'pypi.org', '--colour', 'red'], /--colour/],
		[['--socket', path, '--deadline', deadline, '--open', 'all'], /--open takes "public"/],
		[['--socket', path, '--deadline', deadline, '--open', 'public', '--allow', 'pypi.org'], /both --open and --allow/],
		...['0', '257', '064', '12a', '1e2', '-1', ''].map((cap) => [['--socket', path, '--deadline', deadline, '--allow', 'pypi.org', '--max-tunnels', cap], /--max-tunnels takes a whole number from 1 to 256/]),
	]) {
		const run = entry(args);
		const { code } = await run.exited;
		assert.equal(code, 2, `${args.join(' ')}: ${run.out()}`);
		assert.match(run.out(), words, args.join(' '));
		assert.equal(existsSync(path), false, 'no socket was made');
	}
});

test("the proxy container's entry listens on its socket (0600), says it is ready with its list, refuses a host off it in words, and ends on SIGTERM leaving no socket", async () => {
	const path = socketPath();
	mkdirSync(join(path, '..'), { recursive: true });
	const deadline = new Date(Date.now() + 60_000).toISOString();
	const run = entry(['--socket', path, '--deadline', deadline, '--allow', 'PyPI.org,93.184.215.0/24', '--local', `${PUBLIC},2606:4700::1111`, '--hint', 'ask the operator'], (out) => out.includes('egress ready'));
	try {
		await run.seen;
		assert.match(run.out(), /^egress ready allow=pypi\.org,93\.184\.215\.0\/24$/m);
		assert.equal(statSync(path).mode & 0o777, 0o600);
		const off = head((await talk(path, CONNECT('other.test:443'), ended)).got);
		assert.equal(off.line, 'HTTP/1.1 403 other.test is not on this box\'s network list: ask the operator');
		const self = head((await talk(path, CONNECT(`${PUBLIC}:443`), ended)).got);
		assert.equal(self.line, 'HTTP/1.1 403 Egress refused: this-host', '--local is refused as the host\'s own');
		assert.match(run.out(), /^egress connect host="other\.test" port=443 ip=- class=not-listed$/m);
		run.child.kill('SIGTERM');
		assert.deepEqual(await run.exited, { code: 0, signal: null });
		assert.equal(existsSync(path), false, 'the socket went with it');
	} finally {
		if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGKILL');
	}
});

test("the proxy container's entry with --open public says it is ready open, takes a public host off any list, and still refuses the host's own addresses and private ones", async () => {
	const path = socketPath();
	mkdirSync(join(path, '..'), { recursive: true });
	const deadline = new Date(Date.now() + 60_000).toISOString();
	const run = entry(['--socket', path, '--deadline', deadline, '--open', 'public', '--local', PUBLIC], (out) => out.includes('egress ready'));
	try {
		await run.seen;
		assert.match(run.out(), /^egress ready open$/m);
		const self = head((await talk(path, CONNECT(`${PUBLIC}:443`), ended)).got);
		assert.equal(self.line, 'HTTP/1.1 403 Egress refused: this-host', '--local is refused as the host\'s own');
		const meta = head((await talk(path, CONNECT(`${METADATA}:80`), ended)).got);
		assert.match(meta.line, /^HTTP\/1\.1 403 Egress refused: /, 'metadata is refused under open');
		assert.doesNotMatch(run.out(), /not-listed/, 'open has no list to be off');
		run.child.kill('SIGTERM');
		assert.deepEqual(await run.exited, { code: 0, signal: null });
	} finally {
		if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGKILL');
	}
});

test("the proxy container's entry holds connections open at once to the operator's --max-tunnels, 64 without one, and says the cap it holds", async () => {
	for (const [cap, held] of [[[], 64], [['--max-tunnels', '1'], 1], [['--max-tunnels', '256'], 256]]) {
		const path = socketPath();
		mkdirSync(join(path, '..'), { recursive: true });
		const deadline = new Date(Date.now() + 60_000).toISOString();
		const run = entry(['--socket', path, '--deadline', deadline, '--allow', 'pypi.org', ...cap], (out) => out.includes('egress ready'));
		try {
			await run.seen;
			assert.match(run.out(), new RegExp(`^egress cap tunnels=${held}\negress ready allow=pypi\\.org$`, 'm'), run.out());
			run.child.kill('SIGTERM');
			assert.deepEqual(await run.exited, { code: 0, signal: null });
		} finally {
			if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGKILL');
		}
	}
});

test("the proxy container's entry refuses a tunnel past the operator's --max-tunnels while the ones under it stay open", async () => {
	// The fake network: origin.example is a public address, and every dial reaches a local origin that holds the tunnel.
	const node = ['--import', fileURLToPath(new URL('./fixtures/egress/preload.mjs', import.meta.url))];
	for (const cap of [1, 2]) {
		const path = socketPath();
		mkdirSync(join(path, '..'), { recursive: true });
		const deadline = new Date(Date.now() + 60_000).toISOString();
		const run = entry(['--socket', path, '--deadline', deadline, '--allow', 'origin.example', '--max-tunnels', String(cap)], (out) => out.includes('egress ready'), node);
		const held = [];
		try {
			await run.seen;
			for (let n = 0; n < cap; n++) {
				const tunnel = await talk(path, CONNECT('origin.example:443'), ended);
				held.push(tunnel.socket);
				assert.equal(head(tunnel.got).status, 200, `cap ${cap}: tunnel ${n + 1} opens`);
			}
			const over = head((await talk(path, CONNECT('origin.example:443'), ended)).got);
			assert.equal(over.status, 429, `cap ${cap}: one more is refused while ${cap} stay open`);
			assert.match(over.line, /tunnel cap/);
			run.child.kill('SIGTERM');
			assert.deepEqual(await run.exited, { code: 0, signal: null });
		} finally {
			for (const socket of held) socket.destroy();
			if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGKILL');
		}
	}
});

test("the proxy container's entry ends itself at its deadline: an orphaned proxy forwards nothing past its computer's end", async () => {
	const path = socketPath();
	mkdirSync(join(path, '..'), { recursive: true });
	const run = entry(['--socket', path, '--deadline', new Date(Date.now() + 1500).toISOString(), '--allow', 'pypi.org']);
	try {
		const { code } = await run.exited;
		assert.equal(code, 0, run.out());
		assert.match(run.out(), /egress: the deadline .* has come/);
		assert.equal(existsSync(path), false);
	} finally {
		if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGKILL');
	}
});

test("the proxy container's code imports only node: modules and its own files: it runs in a bare Node image", () => {
	const dir = join(MAIN, '..');
	for (const file of ['egress-main.js', 'egress-proxy.js', 'egress-table.js']) {
		const text = readFileSync(join(dir, file), 'utf8');
		const imports = [...text.matchAll(/^import\s[^'"]*['"]([^'"]+)['"]/gm), ...text.matchAll(/\bimport\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
		assert.ok(imports.length > 0, `${file} imports something`);
		for (const specifier of imports) assert.ok(specifier.startsWith('node:') || ['./egress-proxy.js', './egress-table.js'].includes(specifier), `${file} imports ${specifier}`);
	}
});


