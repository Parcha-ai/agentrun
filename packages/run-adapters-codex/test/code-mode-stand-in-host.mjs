// A stand-in code-mode host for test/code-mode-host-down.test.mjs: it speaks Codex 0.164.0's host protocol (frames of a u32
// little-endian length, then JSON) as far as MODE says, then goes wrong in MODE's way. It never runs a script.
//   node code-mode-stand-in-host.mjs MODE
//   node code-mode-stand-in-host.mjs kill-on-execute REAL_HOST   (the real host, SIGKILLed as Codex hands it the script)
//   node code-mode-stand-in-host.mjs kill-after-call REAL_HOST   (the real host, SIGKILLed as Codex answers the script's first
//                                                                 nested call: the call ran, the script never ended)
import { spawn } from 'node:child_process';

const [mode, real] = process.argv.slice(2);

if (mode === 'kill-on-execute' || mode === 'kill-after-call') {
  // The real host behind a pipe that kills it the moment Codex asks it to run the script, or answers the script's nested call
  // (a `delegate/response`, after the tool ran): the host dies with the script in it.
  const kill = mode === 'kill-on-execute' ? '"session/execute"' : '"delegate/response"';
  const child = spawn(real, [], { stdio: ['pipe', 'pipe', 'inherit'] });
  process.stdin.on('data', (b) => (b.includes(kill) ? child.kill('SIGKILL') : child.stdin.write(b)));
  child.stdout.pipe(process.stdout);
  child.on('exit', (_code, signal) => process.kill(process.pid, signal ?? 'SIGTERM'));
} else {
  const send = (o) => {
    const body = Buffer.from(typeof o === 'string' ? o : JSON.stringify(o));
    const head = Buffer.alloc(4);
    head.writeUInt32LE(body.length);
    process.stdout.write(Buffer.concat([head, body]));
  };
  const READY = { type: 'connection/ready', selectedVersion: 1, capabilities: ['session-cell-execution-resource-limits', 'yield-observation'] };
  const ok = (id, value) => send({ type: 'operation/response', id, result: { status: 'ok', value } });
  const hang = () => setInterval(() => {}, 1 << 30);
  const opened = (m) => ok(m.id, { type: 'session/ready', sessionId: m.request.sessionId });
  const started = (m) => ok(m.id, { type: 'execution/started', cellId: '1' });

  const on = (m) => {
    const hello = m.type === 'connection/hello';
    const method = m.request?.method;
    switch (mode) {
      // The handshake.
      case 'reject-version': if (hello) send({ type: 'connection/rejected', reason: 'noCompatibleVersion', message: 'stand-in', supportedVersions: [99] }); return;
      case 'reject-version-tagged': if (hello) send({ type: 'connection/rejected', reason: { type: 'noCompatibleVersion', supportedVersions: [99] }, message: 'stand-in' }); return;
      case 'reject-capability': if (hello) send({ type: 'connection/rejected', reason: 'missingRequiredCapability', capability: 'x', message: 'stand-in' }); return;
      case 'reject-invalid': if (hello) send({ type: 'connection/rejected', reason: 'invalidHello', message: 'stand-in' }); return;
      case 'ready-badversion': if (hello) send({ ...READY, selectedVersion: 99 }); return;
      case 'ready-notjson': if (hello) send('not json at all'); return;
      case 'ready-wrongtype': if (hello) send({ type: 'operation/response', id: 0, result: { status: 'ok', value: {} } }); return;
      case 'ready-exit0': if (hello) { send(READY); setTimeout(() => process.exit(0), 50); } return;
      case 'ready-exit1': if (hello) { send(READY); setTimeout(() => process.exit(1), 50); } return;
      case 'ready-closeout': if (hello) { send(READY); setTimeout(() => { process.stdout.destroy(); hang(); }, 50); } return;
      case 'ready-hang': if (hello) { send(READY); hang(); } return;
      // The session.
      case 'open-error': if (hello) send(READY); else if (method === 'session/open') send({ type: 'operation/response', id: m.id, result: { status: 'error', error: { message: 'stand-in refuses the session' } } }); return;
      case 'open-exit1': if (hello) send(READY); else if (method === 'session/open') process.exit(1); return;
      case 'open-hang': if (hello) send(READY); return;
      case 'nolimits-hang': if (hello) send({ ...READY, capabilities: [] }); else if (method === 'session/open') opened(m); return;
      // The script.
      case 'execute-error': if (hello) send(READY); else if (method === 'session/open') opened(m); else if (method === 'session/execute') send({ type: 'operation/response', id: m.id, result: { status: 'error', error: { message: 'stand-in will not run it' } } }); return;
      case 'execute-exit1': if (hello) send(READY); else if (method === 'session/open') opened(m); else if (method === 'session/execute') process.exit(1); return;
      case 'execute-kill9': if (hello) send(READY); else if (method === 'session/open') opened(m); else if (method === 'session/execute') process.kill(process.pid, 'SIGKILL'); return;
      case 'started-exit1': if (hello) send(READY); else if (method === 'session/open') opened(m); else if (method === 'session/execute') { started(m); setTimeout(() => process.exit(1), 50); } return;
      case 'started-garbage': if (hello) send(READY); else if (method === 'session/open') opened(m); else if (method === 'session/execute') { started(m); process.stdout.write('garbage-garbage-garbage'); } return;
      case 'started-wrong-request': if (hello) send(READY); else if (method === 'session/open') opened(m); else if (method === 'session/execute') { started(m); send({ type: 'execute/initialResponse', id: 77, result: { status: 'ok', value: { Result: { cell_id: '9', content_items: [], error_text: null, result_buffered_for_ns: 0, code_mode_host_duration_ns: 1 } } } }); } return;
      case 'started-hang': if (hello) send(READY); else if (method === 'session/open') opened(m); else if (method === 'session/execute') started(m); return;
      default: process.exit(3);
    }
  };

  let buf = Buffer.alloc(0);
  process.stdin.on('data', (b) => {
    buf = Buffer.concat([buf, b]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
      const size = buf.readUInt32LE(0);
      const msg = JSON.parse(buf.subarray(4, 4 + size).toString());
      buf = buf.subarray(4 + size);
      on(msg);
    }
  });
  // Codex gone (its end of the pipe closed): a quiet stand-in goes too, never outliving the test.
  process.stdin.on('end', () => process.exit(0));
}
