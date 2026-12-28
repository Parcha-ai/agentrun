// What a program in Codex's place reaches: each way out tried once, its outcome printed as one JSON line.
// argv: {direct: port, udp: port, proxy: the model proxy's url, held, below}. `held`: also tries addresses off this machine,
// which the jail refuses before a packet leaves. `below`: a program this one starts tries them all instead.
import { spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { Resolver } from 'node:dns/promises';
import { connect, createServer } from 'node:net';

const { below, ...asked } = JSON.parse(process.argv[2]);
if (below) {
  spawn(process.execPath, [import.meta.filename, JSON.stringify(asked)], { stdio: 'inherit' }).on('exit', (code) => process.exit(code ?? 1));
} else {
  const { direct, udp, proxy, held } = asked;
  const word = (error) => error.code ?? error.message;
  const tcp = (host, port) => new Promise((resolve) => {
    const socket = connect({ host, port });
    socket.setTimeout(3000, () => (resolve('timeout'), socket.destroy()));
    socket.on('connect', () => (resolve('connected'), socket.destroy()));
    socket.on('error', (error) => resolve(word(error)));
  });
  const out = {};
  out.direct = await tcp('127.0.0.1', direct);
  // Documentation addresses (RFC 5737, RFC 3849), so a jail that held nothing would reach no one either.
  if (held) {
    out.elsewhere = await tcp('203.0.113.7', 443);
    out.elsewhere6 = await tcp('2001:db8::7', 443);
    out.proxyPortElsewhere = await tcp('203.0.113.7', Number(new URL(proxy).port));
  }
  out.listen = await new Promise((resolve) => { const server = createServer().on('error', (error) => resolve(word(error))).listen(0, '127.0.0.1', () => (server.close(), resolve('listening'))); });
  out.udp = await new Promise((resolve) => {
    try { const socket = createSocket('udp4'); socket.on('error', (error) => resolve(word(error))); socket.send('x', udp, '127.0.0.1', (error) => (resolve(error ? word(error) : 'sent'), socket.close())); } catch (error) { resolve(word(error)); }
  });
  const resolver = new Resolver({ timeout: 1000, tries: 1 });
  try { resolver.setServers([`127.0.0.1:${udp}`]); out.dns = await resolver.resolve4('api.openai.com').then(() => 'resolved', word); } catch (error) { out.dns = word(error); }
  out.proxy = await tcp('127.0.0.1', Number(new URL(proxy).port));
  process.stdout.write(`${JSON.stringify(out)}\n`);
}
