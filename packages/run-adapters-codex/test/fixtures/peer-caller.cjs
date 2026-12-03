// A caller of the session machine's model proxy, for proxy-peer.test.mjs: waits for a line on stdin, then asks
// `<url>/v1/responses` with `<key>` and prints the status on a line. With a depth above 0 it starts a copy of itself one
// level down instead, and the deepest asks: a harness's tool's tool.
const { spawn } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const [url, key, depth] = process.argv.slice(2);
const body = readFileSync(join(__dirname, 'responses-request-recorded.json'), 'utf8');
process.stdin.once('data', () => {
  if (Number(depth) > 0) {
    const child = spawn(process.execPath, [__filename, url, key, String(Number(depth) - 1)], { stdio: ['pipe', 'inherit', 'inherit'] });
    child.stdin.end('go\n');
    child.on('exit', (code) => process.exit(code ?? 1));
    return;
  }
  fetch(`${url}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, accept: 'text/event-stream' }, body })
    .then(async (res) => {
      // The whole answer, then out at once, as Codex after its last answer.
      await res.text();
      process.stdout.write(`${res.status}\n`);
      process.exit(0);
    }, (error) => {
      process.stderr.write(String(error));
      process.exit(1);
    });
});
