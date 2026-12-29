import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { text } from 'node:stream/consumers';
import test from 'node:test';
import { STAND_IN } from './stand-in.mjs';

async function failedTurn(t, refused, expected) {
  await using home = await mkdtempDisposable(join(tmpdir(), 'codex-failure-'));
  const model = createServer((_req, res) => res.writeHead(500).end());
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(async () => { if (model.listening) await model[Symbol.asyncDispose](); });
  await writeFile(join(home.path, 'config.toml'), `base_url = "http://127.0.0.1:${model.address().port}"\n`);

  using child = spawn(process.execPath, [STAND_IN, 'app-server', '--stdio'], {
    env: { CODEX_HOME: home.path, FAKE_CODEX_MODEL: 'responses' },
    timeout: 15_000,
  });
  const stderr = text(child.stderr);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await lines.next()).value);
  const send = (id, method, params) => child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  send(1, 'thread/start', { cwd: home.path });
  const { thread } = (await next()).result;
  if (refused) await model[Symbol.asyncDispose]();
  send(2, 'turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'hello' }] });
  let notice;
  let turn;
  while (!turn) {
    const { method, params } = await next();
    if (method === 'error') notice = params;
    if (method === 'turn/completed') turn = params.turn;
  }
  child.stdin.end();
  assert.equal(turn.status, 'failed');
  assert.equal(turn.error.message, expected);
  assert.equal(notice.willRetry, false);
  assert.equal(notice.error.message, expected);
  assert.equal(await stderr, `turn failed: ${expected}\n`);
  const rollout = (await readFile(thread.path, 'utf8')).trim().split('\n').map(JSON.parse);
  const errors = rollout.filter((line) => line.type === 'event_msg' && line.payload.type === 'error');
  assert.deepEqual(errors.map((line) => line.payload.message), [expected]);
}

test('a refused model connection names the cause', (t) => failedTurn(t, true, 'fetch failed: ECONNREFUSED'));
test('a model response with HTTP 500 keeps its status message', (t) => failedTurn(t, false, 'the model answered 500'));
