// Computers that mount a fake Archil disk (archil-fake.mjs) themselves, for the runs whose computer mounts its
// workspace's disk: a computer provider a test gives the server's runner (`computers.load`), whose computer is a
// computerd client (workspace-fake-computer.mjs) over a folder of this machine, with real processes. That folder is what
// the computer's mount shows of the disk: all of it but the server's own folder, or one agent's folder alone
// (SharedDisk `alone`). The two are kept the same around every call, as a mount would: what a program wrote is on the
// disk, and what the disk was given is in the computer. Nothing else of the disk is in it.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readBackOf } from "@parcha/agentrun-computer";
import { fakeComputer } from "../workspace-fake-computer.mjs";
import { realProcesses } from "../workspace-fake-processes.mjs";

const HELLO = { version: "0", os: "linux", kind: "linux", arch: "amd64", groups: ["exec", "files", "processes"] };
const signed = (bytes) => `f:${createHash("sha256").update(bytes).digest("hex")}`;

/** The disk and one computer's view of it: `sync` takes to each side what changed on the other since the last one. */
function mounted(disk, root, spec) {
  const shown = (key) => (spec.alone ? key.startsWith(`${spec.cwd}/`) : !(spec.hidden ?? []).some((hidden) => key === hidden || key.startsWith(`${hidden}/`)));
  const onDisk = () => {
    const all = new Map();
    for (const dir of disk.dirs) if (shown(dir)) all.set(dir, { sign: "d" });
    for (const [key, bytes] of disk.files) if (shown(key)) all.set(key, { sign: signed(bytes), bytes });
    for (const [key, target] of disk.links) if (shown(key)) all.set(key, { sign: `l:${target}`, target });
    return all;
  };
  const inBox = () => {
    const all = new Map();
    const walk = (dir, under) => {
      for (const name of readdirSync(dir)) {
        const key = under ? `${under}/${name}` : name;
        const path = join(dir, name);
        const stats = lstatSync(path);
        if (stats.isDirectory()) {
          if (shown(key)) all.set(key, { sign: "d" });
          walk(path, key);
        } else if (!shown(key)) continue;
        else if (stats.isSymbolicLink()) all.set(key, { sign: `l:${readlinkSync(path)}`, target: readlinkSync(path) });
        else if (stats.isFile()) {
          const bytes = readFileSync(path);
          all.set(key, { sign: signed(bytes), bytes });
        }
      }
    };
    walk(root, "");
    return all;
  };
  let last = new Map();
  const toDisk = (key, now) => {
    disk.files.delete(key);
    disk.links.delete(key);
    disk.dirs.delete(key);
    if (!now) return;
    const parts = key.split("/");
    for (let i = 1; i < parts.length; i++) disk.dirs.add(parts.slice(0, i).join("/"));
    if (now.sign === "d") disk.dirs.add(key);
    else if (now.target !== undefined) disk.links.set(key, now.target);
    else disk.files.set(key, Buffer.from(now.bytes));
  };
  const toBox = (key, now) => {
    const path = join(root, key);
    if (!now) return void rmSync(path, { recursive: true, force: true });
    if (now.sign === "d") return void mkdirSync(path, { recursive: true });
    mkdirSync(dirname(path), { recursive: true });
    rmSync(path, { recursive: true, force: true });
    if (now.target !== undefined) symlinkSync(now.target, path);
    else writeFileSync(path, now.bytes);
  };
  return () => {
    const there = onDisk();
    const here = inBox();
    const keys = [...new Set([...last.keys(), ...there.keys(), ...here.keys()])].sort();
    // What is gone goes first, deepest first; what is new comes after, folders before what they hold.
    const gone = (side) => keys.filter((key) => last.has(key) && !side.has(key)).reverse();
    for (const key of gone(here)) if (there.has(key)) { toDisk(key); there.delete(key); }
    for (const key of gone(there)) if (here.has(key)) { toBox(key); here.delete(key); }
    for (const key of keys) {
      const mine = here.get(key);
      if (mine && mine.sign !== last.get(key)?.sign) { toDisk(key, mine); there.set(key, mine); }
      else if (there.has(key) && there.get(key).sign !== mine?.sign) { toBox(key, there.get(key)); here.set(key, there.get(key)); }
    }
    if (spec.alone) mkdirSync(join(root, spec.cwd), { recursive: true });
    last = new Map([...here].filter(([key]) => there.has(key)));
  };
}

/**
 * The computers of `disk`, under `dir`. `provider`: what the runner loads. `computers`: every one made, each
 * `{ id, mount, epoch, root, options, ended, released, calls }` (`mount`: the spec it was made with; `options`: what its
 * provider was loaded with; `released`: how it was let go). `live()`: those that have not ended. `close()`: every program
 * in them killed.
 */
export function sharedDiskComputers(disk, dir) {
  const computers = [];
  const by = new Map();
  let loadedWith;
  /** `lost`: true while no computer answers a release, a connection or a call. */
  /** `saving`: what every computer's save answers in place of doing it, where it has no `saving` of its own. `accepts`:
   *  whether the disk still takes a computer's token, which its save needs. */
  const hooks = {};
  const provider = {
    id: "daytona",
    version: "0",
    capabilities: () => ({ lifetime: "janitor", maxLifetimeMs: 86_400_000 }),
    check: () => [],
    prepareImage: async () => ({ ok: true, value: "agentrun/computer:prepared" }),
    // A lost one is listed still: it has not been read back as ended.
    list: async (labels) => ({ ok: true, value: computers.filter((one) => !one.ended && Object.entries(labels).every(([name, value]) => one.labels[name] === value)).map((one) => ({ ref: { id: one.id, name: one.id }, id: one.id, name: one.id, labels: one.labels, state: "running", ...(one.deadline ? { deadline: one.deadline } : {}) })) }),
    async create(spec) {
      const id = `c${computers.length + 1}`;
      const root = mkdtempSync(join(dir, "box-"));
      const epoch = Number(spec.labels["agentrun.epoch"]);
      // `asked`: every release of it, `save` (it saves first) or `no save`.
      const one = { id, mount: spec.mount, epoch, root, labels: spec.labels, options: loadedWith, ended: false, released: undefined, calls: [], asked: [] };
      const box = realProcesses(fakeComputer(root, { readBack: readBackOf(spec.mount, epoch), deep: true }), root);
      const sync = spec.mount?.shared ? mounted(disk, root, spec.mount) : () => {};
      const saving = async () => (hooks.accepts && !hooks.accepts(spec.mount.token) ? { exitCode: 1 } : await (one.saving ?? hooks.saving)?.());
      // A shared mount's save, as computerd answers it. `one.saving`: a test's answer in its place.
      box.overrides["mount.sync"] = async () => {
        const answered = await saving();
        if (answered) return answered;
        one.sync();
        return { exitCode: 0 };
      };
      const started = [];
      const { "process.start": start, "process.signal": signal, "process.wait": wait } = box.overrides;
      box.overrides["process.start"] = async (params) => {
        const made = await start(params);
        started.push({ id: made.id, pid: made.pid, argv: params.argv, startedAt: Date.now() });
        return made;
      };
      box.overrides["process.list"] = async () => ({ processes: await Promise.all(started.map(async (each) => ({ ...each, ...(await wait({ id: each.id, timeoutMs: 0 })) }))), truncated: false, next: 0 });
      one.saveFails = saving;
      one.running = async () => (await box.overrides["process.list"]()).processes.filter((each) => each.running).length;
      one.kill = async () => { for (const each of started) await (async () => signal({ id: each.id, signal: "KILL" }))().catch(() => {}); };
      one.sync = () => { if (!one.ended) sync(); };
      one.client = {
        async call(method, params, options) {
          if (one.ended) return { ok: false, error: { code: "gone", message: `no computer ${id}` } };
          if (one.lost) return { ok: false, error: { code: "unreachable", message: `${id} does not answer` } };
          one.calls.push([method, params]);
          // A shared mount that is gone: the computer answers, and what is read or written under it is refused.
          if (one.unmounted && method.startsWith("files.")) return { ok: false, error: { code: "stale", message: "The shared disk is not mounted on this computer." } };
          one.sync();
          const answer = await box.client.call(method, params, options);
          one.sync();
          return answer;
        },
        close() {},
      };
      one.readBack = async () => (await box.readBack()).value;
      one.sync();
      computers.push(one);
      by.set(id, one);
      return { ok: true, value: { id, name: id } };
    },
    async connect({ id }) {
      const one = by.get(id);
      if (!one || one.ended) return { ok: false, error: { code: "not_found", message: `no computer ${id}` } };
      if (one.lost) return { ok: false, error: { code: "unreachable", message: `${id} does not answer` } };
      return { ok: true, value: { client: one.client, hello: HELLO, close: async () => {} } };
    },
    async attach(ref) {
      const one = by.get(ref.id);
      if (!one || one.ended) return { ok: false, error: { code: "not_found", message: `no computer ${ref.id}` } };
      return { ok: true, value: { id: one.id, name: one.id, spec: { image: "i", user: "1000:1000", network: "none", mount: await one.readBack() } } };
    },
    async release(ref, how, context = {}) {
      const one = by.get(ref.id);
      if (!one) return { ok: false, error: { code: "not_found", message: `no computer ${ref.id}` } };
      // A delete of one that is gone already is done, as the hosted provider answers it.
      if (one.ended) return { ok: true, value: undefined };
      if (one.lost || hooks.lost) return { ok: false, error: { code: "unreachable", message: `${ref.id} does not answer` } };
      // The end of a shared mount: every program ended, what it wrote saved, the disk let go. One whose save fails
      // stands (ComputerError.left), unless it is let go without one: `withoutSave`.
      await one.kill();
      one.asked.push(context.withoutSave ? "no save" : "save");
      if (!context.withoutSave) {
        const cut = new Promise((resolve) => context.signal?.addEventListener("abort", () => resolve({ exitCode: 1 }), { once: true }));
        const answered = await Promise.race([one.saveFails(), ...(context.signal ? [cut] : [])]);
        if (answered && answered.exitCode !== 0) {
          one.deadline ??= new Date(Date.now() + 3_600_000);
          context.onUnsaved?.({ code: "refused", left: true }, one.deadline);
          return { ok: false, error: { code: "refused", left: true, message: `${ref.id} was not deleted: files in it are not saved yet` } };
        }
        one.sync();
        context.onSaved?.();
      }
      one.released = context.withoutSave ? "without a save" : how;
      if (how === "delete") one.ended = true;
      return { ok: true, value: undefined };
    },
  };
  return {
    computers,
    hooks,
    provider,
    load: async (_id, options) => { loadedWith = options; return provider; },
    live: () => computers.filter((one) => !one.ended),
    close: async () => { for (const one of computers) await one.kill(); },
  };
}
