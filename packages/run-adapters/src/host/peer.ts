// Who is at the other end of a loopback connection to the model proxy, read from Linux's /proc. The session's key alone
// can't tell the session's harness from another process of the same user: such a process can read the harness's
// environment (/proc/<pid>/environ), where the key is. So the proxy also checks the caller. The client's socket is found
// in /proc/net/tcp (and tcp6) by the connection's two ends, address and port each. It must be held by a process the
// host admitted, or a descendant of one (each root pinned by its pid and start time, so a reused pid doesn't pass).
//
// A socket of another user is beyond that user's reach anyway: a process can't read the environment of another user's
// process, so it can't have the key. Its holders are not readable here either, so its key alone admits it, as before.
import { readdir, readFile, readlink } from "node:fs/promises";
import { endianness } from "node:os";

/** A process, pinned: its pid and its start time (in clock ticks since boot, /proc/<pid>/stat field 22), which a later
 *  process that takes the same pid doesn't share. */
export interface ProcessPin {
  readonly pid: number;
  readonly start: string;
}

/** The parent and start time of `pid`, from /proc/<pid>/stat, or undefined once it is gone. The command name (field 2) is
 *  in parentheses and may hold spaces and parentheses itself, so the fields are read after its last `)`. */
async function statOf(pid: number): Promise<{ ppid: number; start: string } | undefined> {
  let text: string;
  try {
    text = await readFile(`/proc/${pid}/stat`, "utf8");
  } catch {
    return undefined;
  }
  const after = text.slice(text.lastIndexOf(")") + 2).split(" ");
  // After the name: state (3), ppid (4), ... starttime (22).
  const ppid = Number(after[1]);
  const start = after[19];
  if (!Number.isSafeInteger(ppid) || typeof start !== "string" || !/^\d+$/.test(start)) return undefined;
  return { ppid, start };
}

/** `pid` pinned by its start time, or undefined when it is gone or /proc can't be read. */
export async function pinOf(pid: number): Promise<ProcessPin | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  const stat = await statOf(pid);
  return stat ? { pid, start: stat.start } : undefined;
}

/** Whether this host has the /proc files the check reads. */
export async function peerCheckable(): Promise<boolean> {
  try {
    await readFile("/proc/self/net/tcp", "utf8");
    await readFile("/proc/self/stat", "utf8");
    return true;
  } catch {
    return false;
  }
}

/** One end of a TCP connection: its address as Node gives it (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`) and its port. */
export interface Endpoint {
  readonly address: string;
  readonly port: number;
}

/** The 16 bytes of an IP address as Node writes it, an IPv4 one as its IPv4-mapped IPv6 form; undefined when it does not
 *  read as one. */
export function addressBytes(address: string): number[] | undefined {
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (v4) {
    const octets = v4.slice(1).map(Number);
    return octets.every((o) => o <= 255) ? [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, ...octets] : undefined;
  }
  let text = address.toLowerCase().replace(/%.*$/, "");
  // An IPv4 tail (`::ffff:127.0.0.1`) as its two groups.
  const tail = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (tail) {
    const o = tail.slice(1).map(Number);
    if (!o.every((x) => x <= 255)) return undefined;
    text = `${text.slice(0, tail.index)}${((o[0]! << 8) | o[1]!).toString(16)}:${((o[2]! << 8) | o[3]!).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const groupsOf = (part: string) => (part === "" ? [] : part.split(":"));
  const head = groupsOf(halves[0]!);
  const rest = halves.length === 2 ? groupsOf(halves[1]!) : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  const groups = [...head, ...Array<string>(Math.max(fill, 0)).fill("0"), ...rest];
  if (groups.length !== 8 || fill < 0 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return undefined;
  return groups.flatMap((g) => [Number.parseInt(g, 16) >> 8, Number.parseInt(g, 16) & 0xff]);
}

/** The endpoint of a /proc/net/tcp{,6} address (`0100007F:1F90`): the address is its bytes in network order, written as
 *  32-bit words in this host's byte order, and the port is in hex. Its address as 16 bytes, an IPv4 one IPv4-mapped. */
function endpointOf(field: string, little: boolean): { bytes: number[]; port: number } | undefined {
  const [hex, portHex] = field.split(":");
  if (!hex || !portHex || (hex.length !== 8 && hex.length !== 32) || !/^[0-9A-Fa-f]+$/.test(hex)) return undefined;
  const bytes: number[] = [];
  for (let word = 0; word < hex.length; word += 8) {
    const four = [0, 2, 4, 6].map((i) => Number.parseInt(hex.slice(word + i, word + i + 2), 16));
    bytes.push(...(little ? four.reverse() : four));
  }
  return { bytes: bytes.length === 4 ? [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, ...bytes] : bytes, port: Number.parseInt(portHex, 16) };
}

const sameEnd = (row: { bytes: number[]; port: number } | undefined, end: { bytes: number[]; port: number }): boolean =>
  row !== undefined && row.port === end.port && row.bytes.length === 16 && row.bytes.every((b, i) => b === end.bytes[i]);

/** The socket of the client side of a loopback TCP connection, from the proxy's view of it (`proxy`, its own end; `client`,
 *  the other): the row whose local end is the client's and whose remote end is the proxy's, both addresses and both ports.
 *  The four together name one connection; two ports alone don't (a client on 127.0.0.2 can take the port another holds on
 *  127.0.0.1). Only an established connection is read. Undefined when no such socket is listed. */
async function clientSocket(proxy: Endpoint, client: Endpoint): Promise<{ inode: string; uid: number } | undefined> {
  const proxyBytes = addressBytes(proxy.address);
  const clientBytes = addressBytes(client.address);
  if (!proxyBytes || !clientBytes) return undefined;
  const little = endianness() === "LE";
  for (const table of ["/proc/self/net/tcp", "/proc/self/net/tcp6"]) {
    let text: string;
    try {
      text = await readFile(table, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n").slice(1)) {
      // sl local_address rem_address st tx:rx tr:when retrnsmt uid timeout inode ...
      const f = line.trim().split(/\s+/);
      if (f.length < 10 || f[3] !== "01") continue;
      if (!sameEnd(endpointOf(f[1]!, little), { bytes: clientBytes, port: client.port })) continue;
      if (!sameEnd(endpointOf(f[2]!, little), { bytes: proxyBytes, port: proxy.port })) continue;
      const uid = Number(f[7]);
      const inode = f[9]!;
      if (!/^\d+$/.test(inode) || inode === "0" || !Number.isSafeInteger(uid)) continue;
      return { inode, uid };
    }
  }
  return undefined;
}

/** The pids `pid`'s threads started that still run: /proc/<pid>/task/<tid>/children, one file per thread, since a child is
 *  listed under the thread that forked it. Undefined when the kernel has no such file. */
async function childrenOf(pid: number): Promise<number[] | undefined> {
  let tids: string[];
  try {
    tids = await readdir(`/proc/${pid}/task`);
  } catch {
    return [];
  }
  const found: number[] = [];
  let listed = false;
  for (const tid of tids) {
    try {
      const text = await readFile(`/proc/${pid}/task/${tid}/children`, "utf8");
      listed = true;
      for (const word of text.split(" ")) if (/^\d+$/.test(word)) found.push(Number(word));
    } catch {
      // The thread ended, or the kernel lists no children.
    }
  }
  return listed || tids.length === 0 ? found : undefined;
}

/** Every process's parent, read from each /proc/<pid>/stat: the slow way to a subtree, for a kernel without children
 *  files. */
async function parentsOfAll(): Promise<Map<number, number[]>> {
  const below = new Map<number, number[]>();
  let pids: string[];
  try {
    pids = (await readdir("/proc")).filter((name) => /^\d+$/.test(name));
  } catch {
    return below;
  }
  await Promise.all(pids.map(async (name) => {
    const stat = await statOf(Number(name));
    if (!stat) return;
    below.set(stat.ppid, [...(below.get(stat.ppid) ?? []), Number(name)]);
  }));
  return below;
}

/** The session's processes now: each root that is still the process it was pinned as, and everything below it. */
async function lineageOf(roots: readonly ProcessPin[]): Promise<number[]> {
  const queue: number[] = [];
  for (const root of roots) {
    const stat = await statOf(root.pid);
    if (stat?.start === root.start) queue.push(root.pid);
  }
  const seen = new Set<number>();
  let all: Map<number, number[]> | undefined;
  while (queue.length > 0 && seen.size < 4096) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    let children = await childrenOf(pid);
    if (children === undefined) children = (all ??= await parentsOfAll()).get(pid) ?? [];
    queue.push(...children);
  }
  return [...seen];
}

/** Whether `pid` holds the socket `inode` among its open files. */
async function holds(pid: number, inode: string): Promise<boolean> {
  const link = `socket:[${inode}]`;
  let fds: string[];
  try {
    fds = await readdir(`/proc/${pid}/fd`);
  } catch {
    return false;
  }
  for (const fd of fds) {
    try {
      if ((await readlink(`/proc/${pid}/fd/${fd}`)) === link) return true;
    } catch {
      // Closed while it was read.
    }
  }
  return false;
}

/** Whether `pid` is one of `roots` (same pid, same start time) or a descendant of one: its parents read up from it. */
async function descendsFrom(pid: number, roots: readonly ProcessPin[]): Promise<boolean> {
  let at = pid;
  for (let hops = 0; hops < 256 && at > 1; hops += 1) {
    const stat = await statOf(at);
    if (!stat) return false;
    if (roots.some((root) => root.pid === at && root.start === stat.start)) return true;
    at = stat.ppid;
  }
  return false;
}

/** What the check says of one connection: admitted, or refused with why (for the host's log, never for the client). */
export type PeerVerdict = { readonly ok: true; readonly by: "lineage" | "host" | "other-user" } | { readonly ok: false; readonly why: string };

/**
 * Whether the client of a loopback connection (`proxy`, the proxy's end of it; `client`, the client's) is one of `roots` or
 * a descendant of one: whether a process of the session's holds the client's socket, its parents read up from it to a
 * root again once found (a pid that ended and was taken while the tree was read is not the session's). Only the session's
 * processes are read, so the check costs what the session's tree holds, not the host's. Another process of the same user
 * can't put its socket into a process of the session's: that takes the session's own help, or tracing it (which Yama's
 * ptrace scope keeps from a process that is not its ancestor). A socket of another user passes on its key alone (see the
 * header). The proxy's own process (`host`, itself only, none of its other children) passes too: it holds the provider's
 * credential already, and asks on the host's behalf. A socket that can't be found, or that neither holds, is refused.
 */
export async function peerOf(proxy: Endpoint, client: Endpoint, roots: readonly ProcessPin[], uid: number, host: number = process.pid): Promise<PeerVerdict> {
  const socket = await clientSocket(proxy, client);
  if (!socket) return { ok: false, why: "the client's socket is not listed" };
  if (socket.uid !== uid) return { ok: true, by: "other-user" };
  for (const pid of await lineageOf(roots)) {
    if ((await holds(pid, socket.inode)) && (await descendsFrom(pid, roots))) return { ok: true, by: "lineage" };
  }
  if (await holds(host, socket.inode)) return { ok: true, by: "host" };
  return { ok: false, why: "no process of the session's holds the client's socket" };
}
