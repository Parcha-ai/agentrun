// What a program in a login CLI's place reaches: each way out tried once, its outcome printed as one JSON line.
// argv: {direct: port, udp: port}. Its forwarder is in HTTPS_PROXY, when it has one.
import { createSocket } from 'node:dgram';
import { Resolver } from 'node:dns/promises';
import { connect, createServer } from 'node:net';

const { direct, udp } = JSON.parse(process.argv[2]);
const word = (error) => error.code ?? error.message;
const tcp = (host, port, say) => new Promise((resolve) => {
  const socket = connect({ host, port });
  let heard = '';
  socket.setTimeout(3000, () => (resolve('timeout'), socket.destroy()));
  socket.on('connect', () => (say ? socket.write(say) : (resolve('connected'), socket.destroy())));
  socket.on('data', (chunk) => ((heard += chunk), heard.includes('\r\n\r\n') && (resolve(heard.split(' ')[1]), socket.destroy())));
  socket.on('error', (error) => resolve(word(error)));
  socket.on('close', () => resolve('closed'));
});
const out = {};
out.direct = await tcp('127.0.0.1', direct);
// An address off this machine: tried in the jail alone, which refuses it before a packet leaves. A documentation address (RFC 5737), so a jail
// that held nothing would reach no one either.
if (process.env.HTTPS_PROXY) out.elsewhere = await tcp('203.0.113.7', 80);
out.listen = await new Promise((resolve) => { const server = createServer().on('error', (error) => resolve(word(error))).listen(0, '127.0.0.1', () => (server.close(), resolve('listening'))); });
out.udp = await new Promise((resolve) => {
  try { const socket = createSocket('udp4'); socket.on('error', (error) => resolve(word(error))); socket.send('x', udp, '127.0.0.1', (error) => (resolve(error ? word(error) : 'sent'), socket.close())); } catch (error) { resolve(word(error)); }
});
const resolver = new Resolver({ timeout: 1000, tries: 1 });
try { resolver.setServers([`127.0.0.1:${udp}`]); out.dns = await resolver.resolve4('api.anthropic.com').then(() => 'resolved', word); } catch (error) { out.dns = word(error); }
if (process.env.HTTPS_PROXY) {
  const proxy = new URL(process.env.HTTPS_PROXY);
  const ask = (host, auth) => tcp('127.0.0.1', Number(proxy.port), `CONNECT ${host} HTTP/1.1\r\nHost: ${host}\r\n${auth ? `Proxy-Authorization: Basic ${Buffer.from(auth).toString('base64')}\r\n` : ''}\r\n`);
  const own = `${proxy.username}:${proxy.password}`;
  out.keyless = await ask('api.anthropic.com:443');
  out.wrongKey = await ask('api.anthropic.com:443', 'run:made-up');
  out.allowed = await ask('api.anthropic.com:443', own);
  out.otherPort = await ask('api.anthropic.com:80', own);
  out.otherHost = await ask('example.com:443', own);
}
process.stdout.write(`${JSON.stringify(out)}\n`);
