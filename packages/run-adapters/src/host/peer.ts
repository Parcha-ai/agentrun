// Who is at the other end of a loopback connection to the model proxy, read from Linux's /proc. The session's key alone
// can't tell the session's harness from another process of the same user: such a process can read the harness's
// environment (/proc/<pid>/environ), where the key is. So the proxy also checks the caller:
//  - The connection is the proxy's own socket, by its inode (/proc/self/fd), established, with the two ends the proxy
//    reads. The client's socket is the established row with those ends the other way round: an end that was closed and
//    taken again by another connection is not it.
//  - Every process of the user that holds the client's socket must be a pin of the session: the exact process the host
//    named (its pid and its start time, /proc/<pid>/stat field 22, so a later process with the same pid is not it). A
//    child of a pin is not a pin: the harness's own tools don't call the provider with the session's key. But a child a
//    pin starts holds a copy of every descriptor of the pin's, the socket's too, from fork until exec closes it (it is
//    close-on-exec): a scan that lands in that window looks again, a little later each time, for about a second, while
//    every holder that is no pin is a pin's own child still running the pin's own program (not exec'd yet, so only the
//    pin's code has run in it), or is in the middle of its exec: the kernel gives it the new program before it closes
//    its close-on-exec descriptors, and until the new program's words are laid out (/proc/<pid>/cmdline reads empty)
//    only the kernel has run in it. The kernel clears the close-on-exec marks before it closes those descriptors (64 at
//    a time, then each one), so a copy it has yet to close can read as not close-on-exec: the pin's own copy at the same
//    number, which the child's exec doesn't touch, says what the child's was. A child that still holds it then (a fork
//    that keeps it) is refused, and a holder that is anything else, a child that has exec'd and kept it included, is
//    refused at once.
//  - A process can hide its open files (not dumpable: an unreadable binary, or prctl). When no holder can be read, the
//    socket can only be a pin's that can't be read either, and only while no other process of the user hides its files
//    (this process and its parents aside, and the processes its launcher started beside it, named by that launcher and
//    pinned: trustHostPeers). A pin of another session that hides its files counts: it could be the caller. When
//    another process of the user hides its files too, the check can't say which of them holds the socket: that verdict
//    (unreadable-unknown-pid) is unattributed, logged and never refused (peerOutcome). Where every program the user runs
//    is unreadable (an image whose binaries are exec-only), no holder is ever read, and any second session, or a pin's
//    own child still running, would otherwise refuse the session's own requests. Such a process is not dumpable, so no
//    other process of the user can read the key in its environment, which is what the check is for. Where programs are
//    readable, the check reads the holders and refuses on what it reads.
//  - No holder at all is a refusal.
//
// A socket of another user is admitted on its key alone: its holders can't be read from here (the open files of another
// user's process are closed to this one), and that user can't read the harness's environment either.
import { readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { open, readdir, readFile, readlink } from "node:fs/promises";
import { endianness } from "node:os";

/** A process, pinned: its pid and its start time (in clock ticks since boot, /proc/<pid>/stat field 22), which a later
 *  process that takes the same pid doesn't share. */
export interface ProcessPin {
  readonly pid: number;
  readonly start: string;
}

/** Process details for the refusal log. */
export interface HolderNote extends ProcessPin {
  readonly ppid: number | null;
  readonly comm: string | null;
}

export async function holderNote({ pid, start }: ProcessPin): Promise<HolderNote> {
  const stat = await statOf(pid);
  if (stat?.start !== start) return { pid, ppid: null, start, comm: null };
  const comm = await readFile(`/proc/${pid}/comm`, "utf8").then((name) => name.trim().slice(0, 64), () => "");
  // The name must belong to the same process even if the PID was reused during the read.
  const current = comm ? await statOf(pid) : undefined;
  return { pid, ppid: stat.ppid, start, comm: current?.start === start ? comm : null };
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
  return statIn(text);
}

/** statOf, read at once (no turn of the event loop between it and the read before it). */
function statNow(pid: number): { ppid: number; start: string } | undefined {
  try {
    return statIn(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return undefined;
  }
}

/** The parent and start time in the text of /proc/<pid>/stat. */
function statIn(text: string): { ppid: number; start: string } | undefined {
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

/** Whether this host has the /proc files the check reads: each opens and reads. Only the head of the TCP table is read:
 *  the kernel writes the table as it is read, a row per socket of the namespace, and on a host of many thousands of
 *  sockets writing all of it to learn that it reads costs tens of milliseconds at every session's start. */
export async function peerCheckable(): Promise<boolean> {
  try {
    const table = await open("/proc/self/net/tcp", "r");
    try {
      await table.read(Buffer.alloc(TABLE_HEAD), 0, TABLE_HEAD, 0);
    } finally {
      await table.close();
    }
    await readFile("/proc/self/stat", "utf8");
    return true;
  } catch {
    return false;
  }
}

/** The bytes of the TCP table peerCheckable reads: its header line and a little more. */
const TABLE_HEAD = 256;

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

/** One row of /proc/net/tcp{,6}: its two ends, its state, and its socket's user and inode. */
interface TcpRow {
  readonly local: { bytes: number[]; port: number } | undefined;
  readonly remote: { bytes: number[]; port: number } | undefined;
  readonly state: string;
  readonly uid: number;
  readonly inode: string;
}

/** Every row of this network namespace's TCP tables. A host of thousands of sockets writes thousands of rows: they are
 *  read in slices, the event loop let run between them (SCAN_SLICE_MS), as a walk of /proc is. */
async function tcpRows(): Promise<TcpRow[]> {
  const little = endianness() === "LE";
  const rows: TcpRow[] = [];
  const turn = slicer();
  for (const table of ["/proc/self/net/tcp", "/proc/self/net/tcp6"]) {
    let text: string;
    try {
      text = await readFile(table, "utf8");
    } catch {
      continue;
    }
    const lines = text.split("\n");
    for (let at = 1; at < lines.length; at += 1) {
      if (at % SCAN_LINKS === 0) {
        const due = turn();
        if (due) await due;
      }
      const line = lines[at]!;
      // sl local_address rem_address st tx:rx tr:when retrnsmt uid timeout inode ...
      const f = line.trim().split(/\s+/);
      if (f.length < 10) continue;
      const uid = Number(f[7]);
      const inode = f[9]!;
      if (!/^\d+$/.test(inode) || inode === "0" || !Number.isSafeInteger(uid)) continue;
      rows.push({ local: endpointOf(f[1]!, little), remote: endpointOf(f[2]!, little), state: f[3]!, uid, inode });
    }
  }
  return rows;
}

/** The inode of a socket of this process's, read now (as it is accepted), or undefined. */
export function socketInodeNow(socket: unknown): string | undefined {
  const fd = (socket as { _handle?: { fd?: unknown } } | undefined)?._handle?.fd;
  if (typeof fd !== "number" || fd < 0) return undefined;
  try {
    return /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/self/fd/${fd}`))?.[1];
  } catch {
    return undefined;
  }
}

/** A connection to the proxy as the proxy holds it: its own socket's inode, read as it was accepted (socketInodeNow), and
 *  the two ends it reads of it. */
export interface ProxyConnection {
  readonly socket: string | undefined;
  readonly proxy: Endpoint;
  readonly client: Endpoint;
}

/** The client's socket of a connection: the proxy's socket found by its inode, established with the ends it was read with,
 *  then the established row with those ends the other way round (one connection holds a pair of ends at a time). Matched
 *  on the proxy's own inode, a connection whose client went and whose ends another one took is not found. */
async function clientSocket(conn: ProxyConnection): Promise<{ inode: string; uid: number } | undefined> {
  const own = conn.socket;
  const proxyBytes = addressBytes(conn.proxy.address);
  const clientBytes = addressBytes(conn.client.address);
  if (!own || !proxyBytes || !clientBytes) return undefined;
  const proxyEnd = { bytes: proxyBytes, port: conn.proxy.port };
  const clientEnd = { bytes: clientBytes, port: conn.client.port };
  const rows = await tcpRows();
  const mine = rows.find((row) => row.inode === own);
  if (!mine || mine.state !== "01" || !sameEnd(mine.local, proxyEnd) || !sameEnd(mine.remote, clientEnd)) return undefined;
  const theirs = rows.find((row) => row.state === "01" && row.inode !== own && sameEnd(row.local, clientEnd) && sameEnd(row.remote, proxyEnd));
  return theirs ? { inode: theirs.inode, uid: theirs.uid } : undefined;
}

/** Whether `pid` runs as `uid` (any of its real, effective, saved and filesystem user ids). /proc/<pid> is owned by the
 *  process's user while it is dumpable; one that is not is shown as root's, so only for those is /proc/<pid>/status read
 *  (it stays readable when the open files don't). */
function runsAs(pid: number, uid: number): boolean {
  try {
    const owner = statSync(`/proc/${pid}`).uid;
    if (owner === uid) return true;
    if (owner !== 0) return false;
    const line = /^Uid:\s+(.*)$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1];
    return line !== undefined && line.trim().split(/\s+/).some((id) => Number(id) === uid);
  } catch {
    return false;
  }
}

/** Whether the open files in `dir` (/proc/<pid>/fd, or a thread's) hold `link`; undefined when they can't be read (not
 *  dumpable), null when the process is gone. */
function holdsIn(dir: string, link: string): boolean | undefined | null {
  let fds: string[];
  try {
    fds = readdirSync(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === "EACCES" || code === "EPERM" ? undefined : null;
  }
  for (const fd of fds) {
    try {
      if (readlinkSync(`${dir}/${fd}`) === link) return true;
    } catch {
      // Closed while it was read.
    }
  }
  return false;
}

/** holdsIn, for a walk: the same reads, the event loop let run between slices of a long table (`turn`). `held` is called
 *  on the read that finds `link`, in the same synchronous step, before anything else can run: a holder is judged as it
 *  was read, not after an await that lets it close the socket first. */
async function holdsInSliced(dir: string, link: string, turn: () => Promise<void> | undefined, held: () => void): Promise<boolean | undefined | null> {
  // Before each table too: a process of hundreds of threads has as many short tables, read one after another.
  const due = turn();
  if (due) await due;
  let fds: string[];
  try {
    fds = readdirSync(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === "EACCES" || code === "EPERM" ? undefined : null;
  }
  for (let at = 0; at < fds.length; at += 1) {
    if (at % SCAN_LINKS === SCAN_LINKS - 1) {
      const due = turn();
      if (due) await due;
    }
    let target: string;
    try {
      target = readlinkSync(`${dir}/${fds[at]}`);
    } catch {
      // Closed while it was read.
      continue;
    }
    if (target === link) {
      held();
      return true;
    }
  }
  return false;
}

/** The state, the kernel's flags and the number of threads of a process or a thread, from its `stat` file (fields 3, 9 and
 *  20), or undefined once it is gone. */
function lifeOf(stat: string): { ended: boolean; exiting: boolean; threads: number } | undefined {
  let fields: string[];
  try {
    const text = readFileSync(stat, "utf8");
    fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  } catch {
    return undefined;
  }
  return { ended: /^[ZX]/.test(fields[0]!), exiting: (Number(fields[9 - 3]) & PF_EXITING) !== 0, threads: Number(fields[20 - 3]) };
}

/** PF_EXITING, in the flags /proc/<pid>/stat shows. */
const PF_EXITING = 0x4;

/** Whether `pid` has exited and holds nothing open: gone, or a zombie with no thread left. A process whose first thread has
 *  ended reads as a zombie too while others of it live on, with its open files. */
function exited(pid: number): boolean {
  const life = lifeOf(`/proc/${pid}/stat`);
  return life === undefined || (life.ended && !(life.threads > 1));
}

/** The threads of `pid` but its first one, as /proc lists them. */
function otherThreads(pid: number): string[] {
  try {
    return readdirSync(`/proc/${pid}/task`).filter((tid) => tid !== String(pid));
  } catch {
    return [];
  }
}

/** Whether `pid` is gone or on its way out with every thread it has: the kernel marks each so before it takes the process's
 *  memory, from when its files can't be read, and closes them only then. No code of its program runs from that mark on, and
 *  nothing clears it. A live process that hides its files doesn't carry it. */
function exiting(pid: number): boolean {
  const life = lifeOf(`/proc/${pid}/stat`);
  if (life === undefined) return true;
  if (!life.exiting) return false;
  const others = otherThreads(pid);
  // More threads than are listed: one of them can't be spoken for.
  if (others.length < life.threads - 1) return false;
  return others.every((tid) => lifeOf(`/proc/${pid}/task/${tid}/stat`)?.exiting ?? true);
}

/** Whether the first thread of `pid` has ended or is on its way out: from then on the process's own table says nothing (it
 *  can't be read, or reads empty to a privileged reader), and what it holds open is in the tables of the threads that live
 *  on. Asked after the table was read. */
function firstThreadLeaves(pid: number): boolean {
  const life = lifeOf(`/proc/${pid}/stat`);
  return life !== undefined && (life.ended || life.exiting);
}

/** Whether thread `tid` of `pid`, whose table can't be read, lives on: neither ended nor on its way out, as it is now. Asked
 *  after its table was read, so one that ended in between is not taken for one that hides its files. */
function threadHides(pid: number, tid: string): boolean {
  const life = lifeOf(`/proc/${pid}/task/${tid}/stat`);
  return life !== undefined && !life.ended && !life.exiting;
}

/** holdsIn for the process `pid`, by the threads that live on once its first one doesn't: undefined also when one of those
 *  can't be read and none is read holding `link`. */
function holdsNow(pid: number, link: string): boolean | undefined | null {
  const own = holdsIn(`/proc/${pid}/fd`, link);
  if (own || own === null || !firstThreadLeaves(pid)) return own;
  let read: boolean | undefined;
  let hides = false;
  for (const tid of otherThreads(pid)) {
    const held = holdsIn(`/proc/${pid}/task/${tid}/fd`, link);
    if (held) return true;
    if (held === false) read = false;
    else if (held === undefined && threadHides(pid, tid)) hides = true;
  }
  return hides ? undefined : read;
}

/** The most a walk of /proc reads before it lets the event loop run, in milliseconds. Each read is a short system call,
 *  but a host of a thousand processes of the user, each with dozens of open files, takes over a second to walk: the
 *  proxy's host (a terminal pane's pty host among them) shares the loop, and runs between slices. */
const SCAN_SLICE_MS = 4;

/** How many links of one fd table a walk reads between looks at the clock: a process with thousands of open files is
 *  read a slice at a time too. */
const SCAN_LINKS = 64;

/** The walk's turn: a promise that lets the event loop run once SCAN_SLICE_MS has passed since it last did, else
 *  undefined (await it only when it is a promise: an await of undefined runs no I/O, only the microtasks). */
function slicer(): () => Promise<void> | undefined {
  let since = performance.now();
  return () => {
    if (performance.now() - since < SCAN_SLICE_MS) return undefined;
    return new Promise<void>((resolve) => setImmediate(() => {
      since = performance.now();
      resolve();
    }));
  };
}

/** The most processes treeOf reads. */
const TREE_MAX = 4096;

/** `roots` and the processes below them, breadth first, from each thread's /proc/<pid>/task/<tid>/children (a child is
 *  listed under the thread that started it). Only `roots` where the kernel doesn't list children. Like holdersOf, it
 *  lets the event loop run every SCAN_SLICE_MS (`turn`). */
async function treeOf(roots: readonly number[], turn: () => Promise<void> | undefined): Promise<number[]> {
  const seen = new Set<number>();
  const queue = [...roots];
  for (let at = 0; at < queue.length && seen.size < TREE_MAX; at += 1) {
    const pid = queue[at]!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const due = turn();
    if (due) await due;
    let tids: string[] = [];
    try {
      tids = readdirSync(`/proc/${pid}/task`);
    } catch {}
    for (const tid of tids) {
      // Between threads too: a process of hundreds of threads is as many reads.
      const next = turn();
      if (next) await next;
      try {
        for (const child of readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8").split(" ")) {
          if (/^\d+$/.test(child)) queue.push(Number(child));
        }
      } catch {
        // Gone, or not listed by this kernel.
      }
    }
  }
  return [...seen];
}

/** The processes of `uid` that hold socket `inode`, and those whose open files can't be read. `threads`: each thread's own
 *  table read too (a thread started without CLONE_FILES has one), for when the answer rests on what can't be seen. Read
 *  with plain system calls, the event loop let run every SCAN_SLICE_MS, within one process's table too: one asynchronous
 *  call per open file would queue tens of thousands of them on libuv's few threads. `first` (the session's pins) and the processes below them are read before
 *  any other: they are the ones a copy of the socket goes to (a child holds every descriptor of its parent's from fork),
 *  and a walk of every process of a busy host takes long enough for one read late in it to have let go already. */
async function holdersOf(
  uid: number,
  inode: string,
  threads: boolean,
  first: readonly number[],
  keptNow: (pid: number) => boolean,
): Promise<{ holders: number[]; unreadable: number[]; kept: number[] }> {
  const link = `socket:[${inode}]`;
  const holders: number[] = [];
  const unreadable: number[] = [];
  const kept: number[] = [];
  let pids: number[];
  try {
    // Listed off the event loop: on a host of a couple thousand processes, the list alone takes ~10 ms of system time.
    pids = (await readdir("/proc")).filter((name) => /^\d+$/.test(name)).map(Number);
  } catch {
    return { holders, unreadable, kept };
  }
  const turn = slicer();
  const tree = await treeOf(first, turn);
  const early = new Set(tree);
  pids = [...tree, ...pids.filter((pid) => !early.has(pid))];
  // A holder is judged by keptNow as soon as it is read holding the socket, in the same synchronous step as that read
  // (holdsInSliced's `held`): one that lets go of it later in the walk, or the moment after, was still read with it.
  const holding = (pid: number) => {
    holders.push(pid);
    if (keptNow(pid)) kept.push(pid);
  };
  const one = async (pid: number) => {
    if (!runsAs(pid, uid)) return;
    const held = await holdsInSliced(`/proc/${pid}/fd`, link, turn, () => holding(pid));
    if (held || held === null) return;
    const leaves = firstThreadLeaves(pid);
    // A zombie's files are closed: it holds nothing. One whose first thread alone has ended is read by the threads that
    // live on.
    if (leaves && exited(pid)) return;
    if (!leaves && held === undefined) return void (exited(pid) || unreadable.push(pid));
    if (!leaves && !threads) return;
    let read = !leaves;
    let hides = false;
    for (const tid of otherThreads(pid)) {
      const its = await holdsInSliced(`/proc/${pid}/task/${tid}/fd`, link, turn, () => holding(pid));
      if (its) return;
      if (its === false) read = true;
      else if (its === undefined && threadHides(pid, tid)) hides = true;
    }
    // A living thread that can't be read may hold the socket, whatever the others hold.
    if (hides || (!read && !exited(pid))) unreadable.push(pid);
  };
  for (const pid of pids) {
    const due = turn();
    if (due) await due;
    await one(pid);
  }
  return { holders, unreadable, kept };
}

/** This process and each of its parents, pinned: the host the proxy runs in (its supervisor, its init). */
async function hostChain(): Promise<ProcessPin[]> {
  const chain: ProcessPin[] = [];
  let at = process.pid;
  for (let hops = 0; hops < 64 && at >= 1; hops += 1) {
    const stat = await statOf(at);
    if (!stat) break;
    chain.push({ pid: at, start: stat.start });
    if (at === 1) break;
    at = stat.ppid;
  }
  return chain;
}

/** The processes this host's launcher started beside it, each pinned as it was when the host took them in
 *  (trustHostPeers): none until then. */
let hostPeers: readonly ProcessPin[] = [];

/** The most processes a launcher may name (launcherPeers). */
const LAUNCHER_PEERS_MOST = 8;

/**
 * `pids`, named by this process's launcher (the parent of its parent) as processes it started beside this one, each
 * pinned by its start time, or why they are refused. Each must have started no later than this process (a process
 * started after it, such as a session's own, can't be one), and its parent must be the launcher or another of `pids`,
 * whose own parent leads back to the launcher: a branch the launcher started. The pins are read from /proc here, never
 * taken from whoever named the pids.
 */
export async function launcherPeers(pids: readonly number[]): Promise<{ pins: ProcessPin[] } | { refused: string }> {
  if (pids.length === 0 || pids.length > LAUNCHER_PEERS_MOST) return { refused: `${pids.length} pids, not 1 to ${LAUNCHER_PEERS_MOST}` };
  if (pids.some((pid) => !Number.isSafeInteger(pid) || pid <= 1) || new Set(pids).size < pids.length) return { refused: "a pid that is not a process's, or one named twice" };
  const own = await statOf(process.pid);
  const parent = own ? await statOf(own.ppid) : undefined;
  if (!own || !parent) return { refused: "this process's own parents can't be read" };
  const launcher = parent.ppid;
  if (pids.includes(process.pid) || pids.includes(own.ppid) || pids.includes(launcher)) return { refused: "a pid of this process's own chain" };
  const stats = new Map<number, { ppid: number; start: string }>();
  for (const pid of pids) {
    const stat = await statOf(pid);
    if (!stat) return { refused: `${pid} can't be read` };
    if (BigInt(stat.start) > BigInt(own.start)) return { refused: `${pid} started after this process` };
    stats.set(pid, stat);
  }
  for (const pid of pids) {
    // Up through the named pids to the launcher; a parent outside them and not the launcher, or a loop, refuses.
    let at = pid;
    for (let hops = 0; ; hops += 1) {
      const up = stats.get(at)!.ppid;
      if (up === launcher) break;
      if (!stats.has(up) || hops >= pids.length) return { refused: `${pid} is not a branch the launcher started` };
      at = up;
    }
  }
  // Read again: a pid that ended and was taken by another process while these were read is not the one first read.
  for (const pid of pids) if ((await statOf(pid))?.start !== stats.get(pid)!.start) return { refused: `${pid} changed while it was read` };
  return { pins: pids.map((pid) => ({ pid, start: stats.get(pid)!.start })) };
}

/** The processes beside this one the check may let hide their files, as this one and its parents (hostChain): each
 *  matched by its pid and its start time at every verdict, so a later process that takes the pid is not it. */
export function trustHostPeers(pins: readonly ProcessPin[]): void {
  hostPeers = pins.map(({ pid, start }) => ({ pid, start }));
}

/** O_CLOEXEC, in the octal flags /proc/<pid>/fdinfo/<fd> shows. */
const O_CLOEXEC = 0o2000000;

/** What /proc shows of a holder that runs another program than its pin: the bytes its cmdline reads (undefined: not read),
 *  whether each of its descriptors of the socket is close-on-exec, whether the pin holds the socket at each one's number
 *  close-on-exec (`pinned`, in the same order), and whether it is in this process's user namespace. */
export interface ExecProbe {
  readonly cmdline: number | undefined;
  readonly cloexec: readonly boolean[];
  readonly pinned?: readonly boolean[];
  readonly userNs: boolean;
}

/**
 * Whether a holder that runs another program than its pin is in the middle of its exec, and will close the socket by
 * itself. The kernel gives the process its new program (its exe, its memory) before it closes the close-on-exec
 * descriptors, and lays out the new program's words only after that: until then its cmdline reads empty. A process
 * cannot empty its own words once its program runs without a capability (prctl PR_SET_MM, or PR_SET_MM_MAP in a user
 * namespace of its own), so the holder must be in this process's user namespace too. Every copy of the socket it holds
 * must be close-on-exec: a copy that is not survives the exec. The kernel clears the marks of the descriptors it closes
 * (Linux's do_close_on_exec: a word of 64 at a time, before it closes each of them), so a copy it has yet to close reads
 * as not close-on-exec: such a copy counts as close-on-exec when the pin holds the socket at the same number
 * close-on-exec. The child was forked with the pin's marks, and its exec doesn't touch the pin's, so only the pin's own
 * code could have made them differ.
 */
export function midExec(probe: ExecProbe): boolean {
  return probe.cmdline === 0 && probe.userNs && probe.cloexec.length > 0
    && probe.cloexec.every((own, at) => own || probe.pinned?.[at] === true);
}

/** Whether `pid`'s descriptor `fd` is `link`, close-on-exec, from /proc (undefined: it is not `link`, or can't be read). */
function cloexecOf(pid: number, fd: string, link: string): boolean | undefined {
  try {
    if (readlinkSync(`/proc/${pid}/fd/${fd}`) !== link) return undefined;
    const flags = /^flags:\s+([0-7]+)$/m.exec(readFileSync(`/proc/${pid}/fdinfo/${fd}`, "utf8"))?.[1];
    return flags !== undefined && (Number.parseInt(flags, 8) & O_CLOEXEC) !== 0;
  } catch {
    return undefined;
  }
}

/** The ExecProbe of `pid`, a child of the pin `parent`, for the socket `link` (socket:[inode]), read from /proc at once. */
function execProbe(pid: number, parent: number, link: string): ExecProbe {
  let cmdline: number | undefined;
  try {
    cmdline = readFileSync(`/proc/${pid}/cmdline`).length;
  } catch {
    cmdline = undefined;
  }
  const cloexec: boolean[] = [];
  const pinned: boolean[] = [];
  let fds: string[] = [];
  try {
    fds = readdirSync(`/proc/${pid}/fd`);
  } catch {}
  for (const fd of fds) {
    const own = cloexecOf(pid, fd, link);
    // Not the socket, or closed while it was read.
    if (own === undefined) continue;
    cloexec.push(own);
    pinned.push(cloexecOf(parent, fd, link) === true);
  }
  let userNs = false;
  try {
    userNs = readlinkSync(`/proc/${pid}/ns/user`) === readlinkSync("/proc/self/ns/user");
  } catch {}
  return { cmdline, cloexec, pinned, userNs };
}

/** The waits, in milliseconds, before each look again at a socket a pin's own child holds too: about a second in all, for
 *  a child between fork and exec, or in the middle of its exec, on a loaded host. */
const SETTLE_MS = [1, 2, 5, 10, 25, 50, 100, 200, 300, 500];

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Why the check admitted or refused a connection, by its step. */
export type PeerStep =
  /** Every holder is a pin of the session. */
  | "pinned"
  /** No holder can be read; a pin of the session can't be read, and no other process of the user hides its files. */
  | "pinned-unreadable"
  /** The client's socket is the session's run user's, not the proxy's: admitted on the key (its holders can't be read). */
  | "other-user"
  /** The client's socket is a user's that is neither the proxy's nor the session's run user. */
  | "wrong-user"
  /** The connection is not established with the ends the proxy reads, or the client's socket is not listed. */
  | "inode-not-found"
  /** A process that holds the client's socket is not a pin of the session (another process, a pin's child, a pid taken
   *  again by a later process). */
  | "pid-chain"
  /** No holder can be read, and a process of the user that is no pin and not the host hides its files: unattributed,
   *  admitted and logged (peerOutcome). */
  | "unreadable-unknown-pid"
  /** No process holds the client's socket, or none that could be the session's. */
  | "no-holder";

interface ChildCheck extends ProcessPin {
  imageEqual: boolean | null;
  layoutReadable?: boolean;
  layoutEqual?: boolean;
  cmdlineBytes?: number | null;
  allCloseOnExec?: boolean;
  pinCloseOnExec?: boolean;
  userNs?: boolean;
  kept?: boolean;
}

/** What the check says of one connection, for the host's log: never a key, never a value the client sent. */
export interface PeerVerdict {
  readonly ok: boolean;
  readonly step: PeerStep;
  /** The client's socket. */
  readonly inode?: string;
  /** Its user. */
  readonly uid?: number;
  /** The processes read holding it, each pinned as it was read. */
  readonly holders: readonly ProcessPin[];
  /** The processes of the user that hide their files and are no pin and not the host (step unreadable-unknown-pid). */
  readonly unknown: readonly ProcessPin[];
  /** The host the check let hide its files: this process and each of its parents, as read for this verdict, then the
   *  processes its launcher started beside it (trustHostPeers) (step unreadable-unknown-pid). */
  readonly host?: readonly ProcessPin[];
  /** How many times the check looked again while a pin's own child held the socket too (none: absent). */
  readonly rescans?: number;
  /** Checks observed for a refused holder that was a direct child of a pin. */
  readonly childChecks?: readonly ChildCheck[];
}

/** imageOf, read at once. */
function imageNow(pid: number): string | undefined {
  try {
    return `${readlinkSync(`/proc/${pid}/exe`)}\0\0${readFileSync(`/proc/${pid}/cmdline`, "latin1")}`;
  } catch {
    return undefined;
  }
}

/** The program `pid` runs and the words it was started with. A child forked and not yet exec'd shows its parent's both. */
async function imageOf(pid: number): Promise<string | undefined> {
  try {
    const [exe, cmdline] = await Promise.all([readlink(`/proc/${pid}/exe`), readFile(`/proc/${pid}/cmdline`, "latin1")]);
    return `${exe}\0\0${cmdline}`;
  } catch {
    return undefined;
  }
}

const samePin = (a: ProcessPin, b: ProcessPin): boolean => a.pid === b.pid && a.start === b.start;

// The first five settle waits total 43 ms.
const SAME_PROGRAM_RESCANS = 5;

const LAYOUT_FIELDS = [26, 27, 28, 48, 49, 50, 51];

function processLayout(pid: number): { ppid?: string; start?: string; layout: string } | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    // Code, stack, argument and environment addresses carry across fork. The kernel masks them when read access is denied.
    const addresses = LAYOUT_FIELDS.map((field) => fields[field - 3]);
    if (addresses.some((address) => address === undefined || !/^[1-9]\d*$/.test(address))) return undefined;
    return { ppid: fields[1], start: fields[19], layout: addresses.join(" ") };
  } catch {
    return undefined;
  }
}

function sameProgram(child: number, parent: number): boolean {
  const childProc = `/proc/${child}`;
  const parentProc = `/proc/${parent}`;
  try {
    if (readlinkSync(`${childProc}/exe`) !== readlinkSync(`${parentProc}/exe`)) return false;
    const childExe = statSync(`${childProc}/exe`, { bigint: true });
    const parentExe = statSync(`${parentProc}/exe`, { bigint: true });
    if (childExe.dev !== parentExe.dev || childExe.ino !== parentExe.ino) return false;
    return readFileSync(`${childProc}/comm`, "latin1") === readFileSync(`${parentProc}/comm`, "latin1");
  } catch {
    return false;
  }
}

/**
 * Whether the client of `conn` is the session's: see the header. `pins`: the session's own processes, the exact ones that
 * call the proxy. `uid`: the user the proxy runs as. `runUid`: the user the session's processes run as, when that is
 * another (the proxy's own by default); a socket of any other user is refused. The only processes that may hide their files without that being a
 * refusal are the session's own pins and this process and its parents. Another session's pin is not one of them: it could
 * hold this session's key as well as its own.
 */
export async function peerOf(conn: ProxyConnection, pins: readonly ProcessPin[], uid: number, runUid: number = uid): Promise<PeerVerdict> {
  const socket = await clientSocket(conn);
  if (!socket) return { ok: false, step: "inode-not-found", holders: [], unknown: [] };
  const { inode } = socket;
  if (socket.uid !== uid && socket.uid !== runUid) return { ok: false, step: "wrong-user", inode, uid: socket.uid, holders: [], unknown: [] };
  if (socket.uid !== uid) return { ok: true, step: "other-user", inode, uid: socket.uid, holders: [], unknown: [] };
  // The pins still running as the processes they were pinned as.
  const live = (await Promise.all(pins.map(async (pin) => {
    const now = await pinOf(pin.pid);
    return now && samePin(now, pin) ? pin : undefined;
  }))).filter((pin): pin is ProcessPin => pin !== undefined);
  const judge = async (found: number[]): Promise<{ held: ProcessPin[]; stranger: boolean }> => {
    const held = (await Promise.all(found.map(pinOf))).filter((pin): pin is ProcessPin => pin !== undefined);
    return { held, stranger: held.length < found.length || held.some((pin) => !live.some((own) => samePin(own, pin))) };
  };
  const shortSettle = new Map<number, string>();
  const childChecks = new Map<number, ChildCheck>();
  const canSettle = (child: ProcessPin, parent: ProcessPin, its?: string, parents?: string): boolean => {
    const imageEqual = its === undefined || parents === undefined ? null : its === parents;
    const check: ChildCheck = { ...child, imageEqual };
    childChecks.set(child.pid, check);
    if (imageEqual && shortSettle.get(child.pid) !== child.start) return true;
    const programMatches = sameProgram(child.pid, parent.pid);
    const now = processLayout(child.pid);
    const pinned = processLayout(parent.pid);
    check.layoutReadable = now !== undefined && pinned !== undefined;
    check.layoutEqual = check.layoutReadable && now?.layout === pinned?.layout;
    if (!programMatches || !check.layoutEqual || now?.ppid !== String(parent.pid)
      || now.start !== child.start || pinned?.start !== parent.start) return false;
    shortSettle.set(child.pid, child.start);
    return true;
  };
  /** The children read holding the socket while they still ran the pin's program, or in the middle of their exec, every
   *  copy they held close-on-exec: whatever such a child runs next doesn't have the socket. By pid, with the start time. */
  const closing = new Map<number, string>();
  const readExec = (pid: number, parent: number): boolean => {
    const probe = execProbe(pid, parent, `socket:[${inode}]`);
    const check = childChecks.get(pid)!;
    check.cmdlineBytes = probe.cmdline ?? null;
    check.allCloseOnExec = probe.cloexec.length > 0 && probe.cloexec.every(Boolean);
    check.pinCloseOnExec = probe.pinned !== undefined && probe.pinned.length > 0 && probe.pinned.every(Boolean);
    check.userNs = probe.userNs;
    return midExec(probe);
  };
  /** Whether every holder in `found` that is no pin is a live pin's own child that still runs the pin's own program (not
   *  exec'd yet: only the pin's code has run in it), is in the middle of its exec (midExec), or has let go of the socket
   *  since, or is gone, or was to close it at its exec (closing) and is on its way out (exiting). A child that runs
   *  another program and still holds the socket kept it across exec: it is refused at once, even if it lets go later. One
   *  that runs another program and holds it no more exec'd after the scan read it, and its exec closed it. */
  const settleLimit = async (found: number[]): Promise<number> => {
    let limit = SETTLE_MS.length;
    for (const pid of found) {
      const stat = await statOf(pid);
      if (!stat) continue;
      if (live.some((own) => samePin(own, { pid, start: stat.start }))) continue;
      const parent = live.find((own) => own.pid === stat.ppid);
      if (!parent) return 0;
      const [its, parents] = await Promise.all([imageOf(pid), imageOf(stat.ppid)]);
      if (canSettle({ pid, start: stat.start }, parent, its, parents)) {
        if (shortSettle.get(pid) === stat.start) limit = SAME_PROGRAM_RESCANS;
        continue;
      }
      let holds = holdsNow(pid, `socket:[${inode}]`);
      if (holds === true) {
        if (readExec(pid, parent.pid)) {
          if (shortSettle.get(pid) === stat.start) limit = SAME_PROGRAM_RESCANS;
          continue;
        }
        // Not in the middle of its exec when the probe read it: its exec may have ended since it was read holding the
        // socket, and closed it. It is read again, as it is now.
        holds = holdsNow(pid, `socket:[${inode}]`);
      }
      if (holds === null || (holds === undefined && (exited(pid) || (closing.get(pid) === stat.start && exiting(pid))))) continue;
      if (holds !== false) return 0;
    }
    return limit;
  };
  /** Whether `pid`, just read holding the socket, is a live pin's child that runs another program, is not in the middle
   *  of its exec, and holds the socket still: it kept the socket across its exec, read
   *  as the walk reads it rather than once the walk of every process is over, which on a busy host is hundreds of
   *  milliseconds on, time enough for it to have let go. */
  const keptNow = (pid: number): boolean => {
    const stat = statNow(pid);
    if (!stat || live.some((own) => samePin(own, { pid, start: stat.start }))) return false;
    const parent = live.find((own) => own.pid === stat.ppid);
    if (!parent) return false;
    closing.delete(pid);
    const runsPins = () => canSettle({ pid, start: stat.start }, parent, imageNow(pid), imageNow(stat.ppid));
    if (runsPins()) {
      // Its program is read again after the marks are: they are the marks of a process that hadn't exec'd.
      const { cloexec } = execProbe(pid, parent.pid, `socket:[${inode}]`);
      if (cloexec.length > 0 && cloexec.every(Boolean) && runsPins()) closing.set(pid, stat.start);
      return false;
    }
    if (readExec(pid, parent.pid)) {
      closing.set(pid, stat.start);
      return false;
    }
    // Its exec may have closed the socket since it was read: only one that holds it still kept it.
    const kept = holdsNow(pid, `socket:[${inode}]`) === true;
    childChecks.get(pid)!.kept = kept;
    return kept;
  };
  let rescans = 0;
  /** The holders of the socket, looked at again while the only ones that are no pin are pins' own children. */
  const scan = async (threads: boolean) => {
    for (;;) {
      childChecks.clear();
      const seen = await holdersOf(uid, inode, threads, live.map((pin) => pin.pid), keptNow);
      const judged = await judge(seen.holders);
      if (seen.kept.length > 0) return { seen, held: judged.held, stranger: true };
      if (!judged.stranger || rescans >= SETTLE_MS.length || rescans >= await settleLimit(seen.holders)) return { seen, ...judged };
      await pause(SETTLE_MS[rescans++]!);
    }
  };
  const looked = () => (rescans > 0 ? { rescans } : {});
  const refused = (holders: readonly ProcessPin[]): PeerVerdict => {
    const checks = holders.flatMap((holder) => {
      const check = childChecks.get(holder.pid);
      return check && samePin(check, holder) ? [check] : [];
    });
    return { ok: false, step: "pid-chain", inode, uid, holders, unknown: [], ...looked(),
      ...(checks.length > 0 ? { childChecks: checks } : {}) };
  };
  const seen = await scan(false);
  if (seen.stranger) return refused(seen.held);
  if (seen.held.length > 0) return { ok: true, step: "pinned", inode, uid, holders: seen.held, unknown: [], ...looked() };
  // No holder can be read. Only a pin that hides its files can hold it, and only if nothing else of the user hides them.
  const hidden = live.filter((pin) => seen.seen.unreadable.includes(pin.pid));
  if (hidden.length === 0) return { ok: false, step: "no-holder", inode, uid, holders: [], unknown: [], ...looked() };
  const close = await scan(true);
  if (close.stranger) return refused(close.held);
  if (close.held.length > 0) return { ok: true, step: "pinned", inode, uid, holders: close.held, unknown: [], ...looked() };
  const host = [...(await hostChain()), ...hostPeers];
  const trusted = [...live, ...host];
  const unknown = (await Promise.all(close.seen.unreadable.map(pinOf))).filter((pin): pin is ProcessPin => pin !== undefined && !trusted.some((ok) => samePin(ok, pin)));
  if (unknown.length > 0) return { ok: false, step: "unreadable-unknown-pid", inode, uid, holders: [], unknown, host, ...looked() };
  return { ok: true, step: "pinned-unreadable", inode, uid, holders: [], unknown: [], ...looked() };
}

/** The variable that turns the check from refusing (`enforce`, the default) to logging what it would refuse (`log`), or off. */
export const PEER_CHECK_ENV = "AGENTRUN_MODEL_PROXY_PEER_CHECK";

/** What the check does with a connection it would refuse: `enforce` refuses it; `log` admits it and logs `would_refuse`;
 *  `off` checks nothing. One it can't attribute is admitted under either (peerOutcome). */
export type PeerMode = "enforce" | "log" | "off";

/** The mode `env` asks for: `log` or `off` when PEER_CHECK_ENV says exactly that, `enforce` otherwise (unset, `enforce`,
 *  or a value it doesn't know: a misspelt opt-out still refuses). */
export function peerModeOf(env: Readonly<Record<string, string | undefined>>): PeerMode {
  const asked = env[PEER_CHECK_ENV];
  return asked === "log" || asked === "off" ? asked : "enforce";
}

/** What the proxy does with a connection, by its verdict: `admitted`, with no line; `unattributed`, admitted under either
 *  mode with one line: no holder of the socket could be read, and a process of the user that is no pin and not the host
 *  hides its files as well, so the check can't say which of them sent the key (unreadable-unknown-pid); `refused` under
 *  `enforce`, `would_refuse` under `log`, one line: every other verdict, each one that read the socket's holders or found
 *  none (pid-chain, no-holder, wrong-user, inode-not-found). */
export type PeerOutcome = "admitted" | "unattributed" | "refused" | "would_refuse";

/** The outcome of `verdict` under `mode` (PeerOutcome). */
export function peerOutcome(verdict: Pick<PeerVerdict, "ok" | "step">, mode: PeerMode): PeerOutcome {
  if (verdict.ok) return "admitted";
  if (verdict.step === "unreadable-unknown-pid") return "unattributed";
  return mode === "enforce" ? "refused" : "would_refuse";
}
