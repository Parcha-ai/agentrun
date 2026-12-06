// peerCheckable (host/peer.ts) learns that the TCP table reads from its head alone. The kernel writes the table as it is
// read, a row per socket of the namespace: on a host of many thousands of sockets, reading all of it at every session's
// start cost tens of milliseconds before the harness was even started.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { test } from 'node:test';

// In a process of its own: a table of well over a page (40 loopback connections, two rows each), every byte read from it
// through node:fs/promises counted, then peerCheckable.
const CHILD = `
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer, connect } from 'node:net';
const TABLE = '/proc/self/net/tcp';
let read = 0;
const readFile = fsp.readFile;
fsp.readFile = async (path, ...rest) => { const out = await readFile(path, ...rest); if (path === TABLE) read += out.length; return out; };
const open = fsp.open;
fsp.open = async (path, ...rest) => {
  const handle = await open(path, ...rest);
  if (path !== TABLE) return handle;
  const own = handle.read.bind(handle);
  handle.read = async (...args) => { const out = await own(...args); read += out.bytesRead; return out; };
  return handle;
};
syncBuiltinESMExports();
const server = createServer();
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const clients = await Promise.all(Array.from({ length: 40 }, () => new Promise((resolve) => { const c = connect(server.address().port, '127.0.0.1', () => resolve(c)); })));
const table = (await readFile(TABLE, 'utf8')).length;
const { peerCheckable } = await import(${JSON.stringify(new URL('../dist/host/peer.js', import.meta.url).href)});
const checkable = await peerCheckable();
for (const c of clients) c.destroy();
server.close();
process.stdout.write(JSON.stringify({ checkable, read, table }));
`;

// A host whose /proc has no TCP table to read (not Linux, or hidden) has nothing for this test to count: the proxy turns
// the check off there, as proxy-peer.test.mjs's own skip says.
const readable = (() => {
  try {
    closeSync(openSync('/proc/self/net/tcp', 'r'));
    return true;
  } catch {
    return false;
  }
})();

test('peerCheckable reads the head of the TCP table, never all of it, and says the table reads', { skip: readable ? false : 'reads Linux /proc' }, () => {
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', CHILD], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(out.status, 0, out.stderr);
  const { checkable, read, table } = JSON.parse(out.stdout);
  assert.equal(checkable, true, 'the table and the stat file read');
  assert.ok(table > 8192, `the table is over two pages here (${table} bytes)`);
  assert.ok(read > 0 && read <= 4096, `peerCheckable read ${read} bytes of a ${table}-byte table`);
});
