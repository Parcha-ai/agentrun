// A stand-in code-mode host for test/code-mode-host-down.test.mjs. Codex 0.174.0 talks to its host over gRPC on the host's
// stdin and stdout (`--listen grpc+stdio://`: one HTTP/2 connection, service `codex.code_mode.v1.CodeModeHost`). The
// stand-in serves that connection with node:http2 and answers as a real host does as far as MODE says, then goes wrong in
// MODE's way. It never runs a script.
//   node code-mode-stand-in-host.mjs MODE
//   node code-mode-stand-in-host.mjs kill-on-execute REAL_HOST ARGS...   (the real host behind a relay that SIGKILLs it as
//                                                                         Codex hands it the script)
//   node code-mode-stand-in-host.mjs kill-after-call REAL_HOST ARGS...   (the same, SIGKILLed as Codex answers the script's
//                                                                         first nested call: the call ran, the script never
//                                                                         ended)
//   node code-mode-stand-in-host.mjs end-after-call REAL_HOST ARGS...    (the same, but the script's stream is ended in order
//                                                                         first, with no outcome, then the host is SIGKILLed)
//   node code-mode-stand-in-host.mjs quiet-after-call REAL_HOST ARGS...  (the same relay: the script's first nested call runs,
//                                                                         Codex is told the host took its result, and the
//                                                                         host is never handed it: the script goes quiet)
//   node code-mode-stand-in-host.mjs quiet-on-wait REAL_HOST ARGS...     (the same relay: a wait on a cell is never answered)
// ARGS are the arguments Codex started the host with, handed to the real host as they came.
// STAND_IN_QUIET, a file: written once the stand-in has gone quiet in MODE's way, so a test moves its clock only from there.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import http2 from 'node:http2';
import { Duplex } from 'node:stream';

const [mode, real, ...args] = process.argv.slice(2);

/** One duplex over a readable and a writable: the HTTP/2 connection's bytes. */
function duplexOf(readable, writable) {
  const duplex = new Duplex({
    read() {},
    write(chunk, _encoding, done) { writable.write(chunk, done); },
    final(done) { writable.end(); done(); },
  });
  readable.on('data', (chunk) => duplex.push(chunk));
  readable.on('end', () => duplex.push(null));
  return duplex;
}

// Codex gone (its end of the pipe closed): the stand-in goes too, never outliving the test.
process.stdin.on('end', () => process.exit(0));
const hang = () => setInterval(() => {}, 1 << 30);
/** The stand-in has gone quiet in MODE's way: it says so in STAND_IN_QUIET's file, if one is named. */
const quiet = () => { if (process.env.STAND_IN_QUIET) writeFileSync(process.env.STAND_IN_QUIET, mode); };
const method = (headers) => String(headers[':path'] ?? '').split('/').pop();

const MODES = ['open-unimplemented', 'open-error', 'open-exit0', 'open-exit1', 'open-hang', 'open-notproto', 'open-ended', 'opened-exit0', 'opened-exit1', 'opened-closeout', 'opened-hang', 'nolimits-hang', 'execute-error', 'execute-exit1', 'execute-kill9', 'started-exit1', 'started-garbage', 'started-stray', 'started-hang', 'started-ended', 'started-ended-exit', 'started-ended-late'];

/** The relay's modes that go quiet, each at the one call it keeps from the host. */
const QUIET_AT = { 'quiet-after-call': 'CompleteToolCall', 'quiet-on-wait': 'Wait' };

if (mode === 'kill-on-execute' || mode === 'kill-after-call' || mode === 'end-after-call' || QUIET_AT[mode]) {
  // The real host behind an HTTP/2 relay: each call goes through as it came, until the one MODE names (Execute, or the
  // CompleteToolCall that answers the script's nested call after the tool ran), which kills the host before it reaches it.
  const kill = mode === 'kill-on-execute' ? 'Execute' : 'CompleteToolCall';
  const child = spawn(real, args, { stdio: ['pipe', 'pipe', 'inherit'] });
  child.on('exit', (_code, signal) => process.kill(process.pid, signal ?? 'SIGTERM'));
  /** The script's own stream to Codex, open while it runs. */
  let execute;
  const upstream = http2.connect('http://code-mode-host', { createConnection: () => duplexOf(child.stdout, child.stdin) });
  upstream.on('error', () => {});
  const server = http2.createServer();
  server.on('stream', (stream, headers) => {
    stream.on('error', () => {});
    if (method(headers) === QUIET_AT[mode]) {
      stream.resume();
      // The nested call's result is taken (one empty message, OK), so Codex waits on the script; a wait is left open.
      if (mode === 'quiet-after-call') {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
        stream.once('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
        stream.end(Buffer.alloc(5));
      }
      return quiet();
    }
    if (!QUIET_AT[mode] && method(headers) === kill) {
      if (mode === 'end-after-call' && execute) {
        execute.once('close', () => setImmediate(() => child.kill('SIGKILL')));
        execute.end();
      } else child.kill('SIGKILL');
      return;
    }
    if (method(headers) === 'Execute') execute = stream;
    const sent = { ':method': headers[':method'], ':path': headers[':path'] };
    for (const [key, value] of Object.entries(headers)) if (!key.startsWith(':')) sent[key] = value;
    const call = upstream.request(sent);
    call.on('error', () => stream.close());
    stream.pipe(call);
    let trailers = { 'grpc-status': '0' };
    const early = [];
    let responded = false;
    call.on('response', (answer) => {
      const { ':status': status, date: _date, ...rest } = answer;
      stream.respond({ ':status': status, ...rest }, { waitForTrailers: true });
      responded = true;
      for (const chunk of early.splice(0)) stream.write(chunk);
    });
    call.on('data', (chunk) => (responded ? stream.write(chunk) : early.push(chunk)));
    call.on('trailers', (got) => { trailers = got; });
    stream.on('wantTrailers', () => stream.sendTrailers(trailers));
    call.on('end', () => (responded ? stream.end() : stream.close()));
  });
  server.emit('connection', duplexOf(process.stdin, process.stdout));
} else if (!MODES.includes(mode)) {
  process.exit(3);
} else {
  // Protocol buffers, as much as the stand-in writes and reads.
  const varint = (n) => {
    const out = [];
    let v = BigInt(n);
    do {
      let byte = Number(v & 0x7fn);
      v >>= 7n;
      if (v) byte |= 0x80;
      out.push(byte);
    } while (v);
    return Buffer.from(out);
  };
  const bytes = (no, value) => {
    const b = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
    return Buffer.concat([varint((no << 3) | 2), varint(b.length), b]);
  };
  const uint = (no, n) => Buffer.concat([varint(no << 3), varint(n)]);
  /** A message's length-delimited field `no`, as text. */
  const text = (buf, no) => {
    let i = 0;
    const read = () => {
      let r = 0;
      let shift = 0;
      for (;;) {
        const byte = buf[i++];
        r += (byte & 0x7f) * 2 ** shift;
        shift += 7;
        if (!(byte & 0x80)) return r;
      }
    };
    while (i < buf.length) {
      const key = read();
      if ((key & 7) === 0) read();
      else if ((key & 7) === 2) {
        const n = read();
        if (key >> 3 === no) return buf.subarray(i, i + n).toString('utf8');
        i += n;
      } else return '';
    }
    return '';
  };
  /** One gRPC message on the wire: uncompressed, its length, its bytes. */
  const frame = (body) => {
    const head = Buffer.alloc(5);
    head.writeUInt32BE(body.length, 1);
    return Buffer.concat([head, body]);
  };

  // SessionEvent.opened: the session, server-side truncation as Codex asked, and the two capabilities a real host offers.
  const OPENED = frame(bytes(1, Buffer.concat([bytes(1, 'stand-in-session'), uint(2, 2), uint(3, 1), uint(4, 1)])));
  // The same with none of them: no truncation agreed and no limits.
  const NO_LIMITS = frame(bytes(1, bytes(1, 'stand-in-session')));
  // ExecuteEvent.started, for the execution Codex named, on cell 1.
  const started = (execution) => frame(bytes(1, Buffer.concat([bytes(1, execution), bytes(2, '1')])));
  // ExecuteEvent.outcome of a cell Codex never started (9): completed, with text.
  const STRAY = frame(bytes(2, Buffer.concat([bytes(1, '9'), bytes(2, bytes(1, bytes(1, 'stray'))), bytes(5, Buffer.alloc(0)), uint(6, 1)])));

  const respond = (stream) => stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
  const finish = (stream) => {
    stream.once('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
    stream.end();
  };
  /** A call refused before any answer: gRPC's trailers-only response. */
  const refuse = (stream, status, message) => stream.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-status': status, 'grpc-message': message }, { endStream: true });

  const steps = {
    OpenSession(stream) {
      switch (mode) {
        case 'open-unimplemented': return refuse(stream, '12', 'stand-in serves no such service');
        case 'open-error': return refuse(stream, '14', 'stand-in refuses the session');
        case 'open-exit0': return process.exit(0);
        case 'open-exit1': return process.exit(1);
        case 'open-hang': return hang();
        case 'open-notproto': respond(stream); stream.write(frame(Buffer.from('not a protocol buffer at all'))); return;
        case 'open-ended': respond(stream); return finish(stream);
      }
      respond(stream);
      stream.write(mode === 'nolimits-hang' ? NO_LIMITS : OPENED);
      if (mode === 'opened-exit0') setTimeout(() => process.exit(0), 50);
      if (mode === 'opened-exit1') setTimeout(() => process.exit(1), 50);
      if (mode === 'opened-closeout') setTimeout(() => { process.stdout.destroy(); hang(); quiet(); }, 50);
    },
    SubscribeToToolCalls(stream) {
      respond(stream);
    },
    Execute(stream, request) {
      switch (mode) {
        case 'opened-hang': case 'nolimits-hang': return quiet();
        case 'execute-error': return refuse(stream, '13', 'stand-in will not run it');
        case 'execute-exit1': return process.exit(1);
        case 'execute-kill9': return process.kill(process.pid, 'SIGKILL');
      }
      respond(stream);
      stream.write(started(text(request, 2)));
      switch (mode) {
        case 'started-exit1': return setTimeout(() => process.exit(1), 50);
        case 'started-garbage': return setTimeout(() => process.stdout.write('garbage-garbage-garbage'), 50);
        case 'started-stray': stream.write(STRAY); return finish(stream);
        case 'started-hang': return quiet();
        case 'started-ended': return finish(stream);
        case 'started-ended-exit': stream.once('close', () => setImmediate(() => process.exit(1))); return finish(stream);
        case 'started-ended-late': setTimeout(() => process.exit(1), 400); return finish(stream);
      }
    },
  };

  const server = http2.createServer();
  server.on('stream', (stream, headers) => {
    stream.on('error', () => {});
    const name = method(headers);
    // The streaming calls are answered on their request's headers; the rest once their request is whole.
    if (name === 'OpenSession' || name === 'SubscribeToToolCalls') return steps[name](stream);
    let body = Buffer.alloc(0);
    stream.on('data', (chunk) => { body = Buffer.concat([body, chunk]); });
    stream.on('end', () => {
      const request = body.length >= 5 ? body.subarray(5) : Buffer.alloc(0);
      if (steps[name]) return steps[name](stream, request);
      respond(stream);
      stream.write(frame(Buffer.alloc(0)));
      finish(stream);
    });
  });
  server.emit('connection', duplexOf(process.stdin, process.stdout));
}
