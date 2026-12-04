// A caller of a model proxy, for goose-proxy-peer.test.mjs: waits for a line on stdin, then sends one request (argv: the
// URL, its headers as JSON, its body or "", a depth) and prints the status on a line. With a depth above 0 it starts a
// copy of itself one level down instead, and the deepest asks: the agent's tool's tool.
const { spawn } = require('node:child_process');

const [url, headers, body, depth] = process.argv.slice(2);
process.stdin.once('data', () => {
  if (Number(depth) > 0) {
    const child = spawn(process.execPath, [__filename, url, headers, body, String(Number(depth) - 1)], { stdio: ['pipe', 'inherit', 'inherit'] });
    child.stdin.end('go\n');
    child.on('exit', (code) => process.exit(code ?? 1));
    return;
  }
  fetch(url, { method: body ? 'POST' : 'GET', headers: JSON.parse(headers), ...(body ? { body } : {}) })
    .then((res) => {
      process.stdout.write(`${res.status}\n`);
      process.exit(0);
    }, (error) => {
      process.stderr.write(String(error));
      process.exit(1);
    });
});
