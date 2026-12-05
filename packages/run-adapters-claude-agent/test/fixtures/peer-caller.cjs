// A caller of the session machine's model proxy, for proxy-peer.test.mjs: waits for a line on stdin, then asks
// `<url>/v1/messages` with `<key>` as the CLI does and prints the status on a line. With a depth above 0 it starts a copy
// of itself one level down instead, and the deepest asks: the CLI's tool's tool.
const { spawn } = require('node:child_process');

const [url, key, depth] = process.argv.slice(2);
const body = JSON.stringify({ model: 'claude-main', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] });
process.stdin.once('data', () => {
  if (Number(depth) > 0) {
    const child = spawn(process.execPath, [__filename, url, key, String(Number(depth) - 1)], { stdio: ['pipe', 'inherit', 'inherit'] });
    child.stdin.end('go\n');
    child.on('exit', (code) => process.exit(code ?? 1));
    return;
  }
  fetch(`${url}/v1/messages?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body })
    .then(async (res) => {
      // The whole answer, then out at once, as the CLI after its last answer.
      await res.text();
      process.stdout.write(`${res.status}\n`);
      process.exit(0);
    }, (error) => {
      process.stderr.write(String(error));
      process.exit(1);
    });
});
