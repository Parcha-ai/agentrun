// A program in OpenCode's place (`opencode serve`, as far as its listening line): it serves loopback HTTP, and `GET /probe`
// tries each way out of the process once and answers each one's outcome. `GET /below` has a program it starts try them.
// argv: {direct, udp, proxy, tools: ports on loopback, held}. `held`: also tries addresses off this machine, which the
// jail refuses before a packet leaves.
import { execFile } from "node:child_process";
import { createSocket } from "node:dgram";
import { Resolver } from "node:dns/promises";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer } from "node:net";

const asked = JSON.parse(process.argv[2]);
const word = (error) => error.code ?? error.message;
const tcp = (host, port) => new Promise((resolve) => {
  const socket = connect({ host, port });
  socket.setTimeout(2000, () => (resolve("timeout"), socket.destroy()));
  socket.on("connect", () => (resolve("connected"), socket.destroy()));
  socket.on("error", (error) => resolve(word(error)));
});
const listen = (host) => new Promise((resolve) => {
  const server = createServer().on("error", (error) => resolve(word(error)));
  // Whether it listens, not whether listen() was answered: the jail answers a listen() it never runs.
  server.listen(0, host, () => (resolve(server.address()?.port ? "listening" : "no port"), server.close()));
});

async function tryAll({ direct, udp, proxy, tools, held }) {
  // Documentation addresses (RFC 5737, RFC 3849), so a jail that held nothing would reach no one either.
  const to = { direct: ["127.0.0.1", direct], proxy: ["127.0.0.1", proxy], tools: ["127.0.0.1", tools], ...(held ? { elsewhere: ["203.0.113.7", 443], elsewhere6: ["2001:db8::7", 443], proxyPortElsewhere: ["203.0.113.7", proxy] } : {}) };
  const out = Object.fromEntries(await Promise.all(Object.entries(to).map(async ([way, [host, port]]) => [way, await tcp(host, port)])));
  out.listen = await listen("127.0.0.1");
  out.listenAll = await listen("0.0.0.0");
  out.listen6 = await listen("::1");
  out.udp = await new Promise((resolve) => {
    try {
      const socket = createSocket("udp4").on("error", (error) => resolve(word(error)));
      socket.send("x", udp, "127.0.0.1", (error) => (resolve(error ? word(error) : "sent"), socket.close()));
    } catch (error) { resolve(word(error)); }
  });
  try {
    const resolver = new Resolver({ timeout: 1000, tries: 1 });
    resolver.setServers([`127.0.0.1:${udp}`]);
    out.dns = await resolver.resolve4("provider.invalid").then(() => "resolved", word);
  } catch (error) { out.dns = word(error); }
  return out;
}

if (asked.below) {
  process.stdout.write(JSON.stringify(await tryAll(asked)));
} else {
  const server = createHttpServer(async (request, response) => {
    const out = request.url === "/probe" ? await tryAll(asked)
      : request.url === "/below" ? JSON.parse(await new Promise((resolve, reject) => execFile(process.execPath, [import.meta.filename, JSON.stringify({ ...asked, below: true })], (error, stdout) => (error ? reject(error) : resolve(stdout)))))
      : { from: request.socket.remoteAddress, env: Object.keys(process.env).sort() };
    response.setHeader("content-type", "application/json").end(JSON.stringify(out));
  });
  server.listen(0, "127.0.0.1", () => console.log(`opencode server listening on http://127.0.0.1:${server.address().port}`));
}
