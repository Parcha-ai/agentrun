// A route that saves a connection asking for source sync (POST /native/connect, POST /cli-learning/connections with
// source_sync) asks the server's refusal of a local capture first (LocalSources.mayCapture): refused, it answers 403 and
// saves no agent and no connection. The route's own check is the server's options as it started; the capture's is its
// facts now, its environment with them, so a server whose environment says it serves others passes the first and not
// the second.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve, withEnv } from './support.mjs';

const CODEX = `#!${process.execPath}\nconst args=process.argv.slice(2);\nif(args.includes('--version')){console.log('codex-cli 0.171.0');process.exit(0);}\nif(args[0]==='login'){process.stderr.write('Logged in using ChatGPT\\n');process.exit(0);}\nif(args.includes('mcp')&&args.includes('list')){console.log('[]');process.exit(0);}\nthrow new Error('no native call here');\n`;

test('a capture the server refuses saves nothing: native connect and CLI enrollment asking for source sync answer 403 and leave no agent or connection', { timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agentrun-source-refused-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const [bin, home, project] = ['bin', 'home', 'project'].map(name => join(dir, name));
  await Promise.all([mkdir(bin), mkdir(home), mkdir(project)]);
  await writeFile(join(project, 'AGENTS.md'), 'Keep the project instructions.\n');
  await writeFile(join(bin, 'codex'), CODEX, { mode: 0o755 });
  withEnv(t, { PATH: `${bin}:${process.env.PATH}`, CODEX_HOME: home });
  const s = await serve(t, { runner: false });
  // Started on loopback with no public URL; its environment now says it serves others.
  withEnv(t, { AGENTRUN_API_ONLY: '1' });
  const consent = { version: 1, scope: 'a'.repeat(64) };
  const agents = async () => (await s.api('GET', '/agents')).body.agents.length;
  const connections = async () => (await s.api('GET', '/cli-learning/connections')).body.connections.length;
  const [agentsBefore, connectionsBefore] = [await agents(), await connections()];
  const connected = await s.api('POST', '/native/connect', { project, runtime: 'codex', selector: { kind: 'project' }, source_sync: consent });
  assert.equal(connected.status, 403, JSON.stringify(connected.body));
  assert.match(JSON.stringify(connected.body), /Local source sync runs only on an AgentRun server/);
  const enrolled = await s.api('POST', '/cli-learning/connections', { runtime: 'codex', project, source_sync: consent });
  assert.equal(enrolled.status, 403, JSON.stringify(enrolled.body));
  assert.equal(await agents(), agentsBefore, 'a refused connect or enrollment saved an agent');
  assert.equal(await connections(), connectionsBefore, 'a refused enrollment saved a connection');
  // Not asking for source sync, the route's own check lets the connection through: the two checks differ here.
  assert.equal((await s.api('POST', '/native/connect', { project, runtime: 'codex', selector: { kind: 'project' } })).status, 200);
});
