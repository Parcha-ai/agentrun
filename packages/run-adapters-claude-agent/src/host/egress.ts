// The way out of a login's CLI, written for AgentRun: with it, the CLI (which holds the login's token and calls its
// provider itself) can open a connection to the provider and to nothing else.
//  - The jail (`agentrun-jail pane --network-only`, packages/serve/runas/jail/pane_network.go) holds the CLI and what it
//    starts to one TCP port on this machine's loopback: no other connection, no UDP, so no DNS, nothing listening. The
//    kernel holds it, whatever the CLI does with its proxy variable.
//  - The forwarder is that port: an HTTP CONNECT proxy in this process, one per drive, on a key of its own. It takes a
//    connection only with the key and only from the CLI itself (its process, read from /proc: ./host's peerOf), only for
//    EGRESS_HOST, and only to a public address, which it looks up itself. It opens no TLS and sees no token.
// A CLI refused here asks again for minutes on its own, so what no retry can pass ends the turn (`EgressRefused`): the
// key used by a process that is not the CLI, another host, an address that is not public, the forwarder's own end. A
// caller with no key, or another user's, is refused and changes nothing for the turn.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup as resolveName } from "node:dns/promises";
import { createServer, type IncomingMessage } from "node:http";
import { type AddressInfo, BlockList, connect as openSocket, isIPv6, type Socket } from "node:net";
import { childRunning, holderNote, peerCheckable, peerOf, type PeerVerdict, pinOf, type ProcessPin, socketInodeNow } from "@parcha/agentrun-kernel/host";
import type { ChildCommand } from "./machine.js";

/** The one place a login's CLI reaches: the pinned CLI's requests on a login all go there (test/login-egress.test.mjs). */
export const EGRESS_HOST = "api.anthropic.com:443";

/** The first word of an `EgressRefused`. */
export const EGRESS_REFUSED = "model_login_egress";

/** A turn whose CLI could not go out, in words no retry changes. Nothing went out in its place. */
export class EgressRefused extends Error {
  readonly code = EGRESS_REFUSED;
  constructor(why: string) {
    super(`${EGRESS_REFUSED}: the CLI on this login reaches its provider only through this run's forwarder, and ${why}`);
    this.name = "EgressRefused";
  }
}

export interface LoginEgress {
  /** The jail's binary (agentrun-jail). */
  readonly jail: string;
  /** Under node --test only: a stand-in for the provider. `ca` is a certificate file the CLI trusts beside its own,
   *  `lookup` answers a name's addresses, `connect` opens the connection to one of them. */
  readonly test?: { readonly ca: string; readonly lookup?: (host: string) => Promise<string[]>; readonly connect?: (port: number, addresses: readonly string[]) => Socket };
}

/** Addresses no provider answers at: this machine, private and carrier networks, link-local (a cloud's metadata), and
 *  what is no single host. Of IPv6, only the global range is public, less the prefixes that carry an IPv4 address. */
const NOT_PUBLIC = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]] as const) NOT_PUBLIC.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["2001::", 32], ["2002::", 16]] as const) NOT_PUBLIC.addSubnet(net, bits, "ipv6");
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet("2000::", 3, "ipv6");

/** Whether `address` is one the forwarder connects to. */
export const publicAddress = (address: string): boolean => (isIPv6(address) ? GLOBAL_V6.check(address, "ipv6") && !NOT_PUBLIC.check(address, "ipv6") : !NOT_PUBLIC.check(address, "ipv4"));

/** How long a connection to the provider may take to open. */
const CONNECT_MS = 30_000;

const digest = (text: string) => createHash("sha256").update(text).digest();

/** Whether `verdict` leaves the CLI as the only one that can have sent the key. Where the CLI may be run and not read, no
 *  holder of its socket can be: it is the CLI's then unless another process of the user hides its files too, and one
 *  this process started itself (a jailed script's host, which opens no socket) is none of those. */
async function fromCli(verdict: PeerVerdict): Promise<boolean> {
  if (verdict.ok || verdict.step !== "unreadable-unknown-pid") return verdict.ok;
  return (await Promise.all(verdict.unknown.map(holderNote))).every((one) => one.ppid === process.pid);
}

export interface Forwarder {
  /** The CLI's `HTTPS_PROXY`: the forwarder's address, with its key. */
  readonly url: string;
  /** `command` as the jail starts it, its environment kept by the names in `env`. */
  jailed(command: ChildCommand, env: Readonly<Record<string, string>>): ChildCommand;
  /** The jail runs as `pid`, `program` in it: connections are answered once the process that runs it is known. */
  admit(pid: number, program: string): void;
  close(): Promise<void>;
}

/** Start one drive's forwarder. `onRefused` hears what ends the turn. */
export async function startForwarder(egress: LoginEgress, onRefused: (error: EgressRefused) => void, log?: (message: string, detail?: Record<string, unknown>) => void): Promise<Forwarder> {
  if (egress.test && !process.env.NODE_TEST_CONTEXT) throw new Error("agentrun-harness-claude: a stand-in provider is for tests only");
  if (process.platform !== "linux" || !(await peerCheckable())) throw new EgressRefused("this machine can't tell the CLI's connections from another process's (Linux's /proc)");
  const key = randomBytes(32).toString("base64url");
  const keyed = digest(`Basic ${Buffer.from(`run:${key}`).toString("base64")}`);
  const uid = process.getuid!();
  const pins: Promise<ProcessPin | undefined>[] = [];
  const inodes = new WeakMap<Socket, string | undefined>();
  const open = new Set<Socket>();
  let closed = false;

  const keep = (socket: Socket) => {
    open.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => open.delete(socket));
  };
  const answer = (client: Socket, status: string) => {
    client.write(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    client.destroySoon();
  };
  const end = (why: string) => {
    if (!closed) onRefused(new EgressRefused(why));
  };

  const tunnel = async (request: IncomingMessage, client: Socket, head: Buffer): Promise<void> => {
    if (!timingSafeEqual(digest(request.headers["proxy-authorization"] ?? ""), keyed)) return answer(client, "407 Proxy Authentication Required");
    const own = (await Promise.all(pins)).filter((pin): pin is ProcessPin => pin !== undefined);
    const verdict = await peerOf({ socket: inodes.get(client), proxy: { address: client.localAddress!, port: client.localPort! }, client: { address: client.remoteAddress!, port: client.remotePort! } }, own, uid);
    if (!(await fromCli(verdict))) {
      log?.("claude-agent: refused a connection on the login's forwarder that is not its CLI's", { step: verdict.step });
      answer(client, "403 Forbidden");
      // A caller already gone, or another user's, says nothing of this run's CLI. The rest hold its key and are not it.
      if (verdict.step === "pid-chain" || verdict.step === "unreadable-unknown-pid") end("its key came from a process that is not the CLI");
      return;
    }
    if (request.url !== EGRESS_HOST) {
      answer(client, "403 Forbidden");
      return end(`the CLI asked for ${String(request.url).replace(/[^\w.:[\]-]/g, "").slice(0, 100)}, which is not ${EGRESS_HOST}`);
    }
    const [host, port] = EGRESS_HOST.split(":") as [string, string];
    let addresses: string[];
    try {
      addresses = await (egress.test?.lookup ?? (async (name) => (await resolveName(name, { all: true })).map((one) => one.address)))(host);
    } catch {
      return answer(client, "502 Bad Gateway");
    }
    const inside = addresses.find((address) => !publicAddress(address));
    if (inside !== undefined) {
      answer(client, "403 Forbidden");
      return end(`${host} resolves here to ${inside}, which is not a public address`);
    }
    if (client.destroyed || closed || addresses.length === 0) return answer(client, "502 Bad Gateway");
    const upstream = egress.test?.connect?.(Number(port), addresses)
      // The addresses just checked, never the name looked up again.
      ?? openSocket({ host, port: Number(port), autoSelectFamily: true, lookup: (_name, _options, done) => (done as (error: null, found: { address: string; family: number }[]) => void)(null, addresses.map((address) => ({ address, family: isIPv6(address) ? 6 : 4 }))) });
    keep(upstream);
    let connected = false;
    const late = setTimeout(() => upstream.destroy(), CONNECT_MS);
    upstream.once("connect", () => {
      connected = true;
      clearTimeout(late);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    upstream.once("close", () => {
      clearTimeout(late);
      // What the provider sent last is still written.
      if (connected) client.destroySoon();
      else answer(client, "502 Bad Gateway");
    });
    client.once("close", () => upstream.destroy());
  };

  const server = createServer((_request, response) => void response.writeHead(405, { connection: "close" }).end());
  server.on("connection", (socket) => inodes.set(socket, socketInodeNow(socket)));
  server.on("connect", (request, stream, head) => {
    const client = stream as Socket;
    keep(client);
    tunnel(request, client, head).catch(() => client.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  const died = () => end("that forwarder ended");
  server.on("error", died);
  server.on("close", died);

  return {
    url: `http://run:${key}@127.0.0.1:${port}`,
    jailed: (command, env) => ({
      command: egress.jail,
      // The jail ends with this process (`--parent`), and the CLI with the jail, so it needs no other watch on its parent.
      args: ["pane", "--network-only", "--parent", String(process.pid), "--connect", String(port), ...Object.keys(env).flatMap((name) => ["--keep-env", name]), "--", command.command, ...command.args],
    }),
    admit: (pid, program) => void pins.push(childRunning(pid, program).then((cli) => (cli === undefined ? undefined : pinOf(cli))).catch(() => undefined)),
    close: async () => {
      if (closed) return;
      closed = true;
      const ended = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const socket of open) socket.destroy();
      server.closeAllConnections();
      await ended;
    },
  };
}

/** Why the jail started nothing, from how it ended (its status and its own last words), or undefined where it did. */
export function jailRefused(exit: { code: number | null }, stderr: string): string | undefined {
  const words = exit.code === 126 ? stderr.split("\n").findLast((line) => line.startsWith("agentrun-jail:") && line.endsWith("nothing ran")) : undefined;
  return words?.slice(0, 300);
}
