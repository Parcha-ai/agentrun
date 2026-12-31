// An explicit operation on one disk. Only the store decides which keys readers use.
// The disk's object listing cannot distinguish a regular file from a symbolic link.
// Run a fixed program under Archil's exclusive checkout, never an agent's command
// or image. Keep bytes on the volume and return counts, a tree checksum and any paths left behind.
import { createHash, randomUUID } from "node:crypto";
import { agentsOnDisk, DEFAULT_ARCHIL_EXEC_IMAGE, launchDiskKey, workspaceOfDisk } from "../archil-settings.js";
import type { Store } from "../store/store.js";
import { DiskHoldLost, HOLD_MS, serverFilesKey, type DiskState } from "../store/server-files.js";
import { DENY_EGRESS, type ArchilDisk } from "./archil-disk.js";
import { quote } from "./archil-exec.js";
import { agentDirName, serverKey } from "./paths.js";
export { serverFilesOn } from "../store/server-files.js";

export async function readyForWholeDisk(store: Pick<Store, "settings">, disk: string): Promise<boolean> {
  const state = await store.settings.get(serverFilesKey(disk)) as DiskState | undefined;
  return state?.switched === true && state.done === true;
}

type DiskStore = Pick<Store, "agents" | "runs" | "settings">;

// A workspace disk belongs to that workspace alone, including the unscoped
// workspace. Elsewhere require an agent pin or a run on this particular disk.
async function knownFolders(store: DiskStore, disk: string): Promise<string[]> {
  const workspace = await workspaceOfDisk(store, disk);
  const ids = new Set<string>();
  if (workspace !== undefined) {
    const rows = await store.agents.list({ archived: "any", ...(workspace === null ? {} : { workspace }) });
    for (const { id } of rows) {
      if (workspace !== null || await store.agents.workspace(id) === null) ids.add(id);
    }
  } else {
    const binding = await store.settings.get(launchDiskKey(disk)) as { workspace?: string; shared?: boolean } | undefined;
    if (binding?.shared) return [];
    const pinned = new Set(await agentsOnDisk(store, disk));
    for (const run of await store.runs.list({ disk })) pinned.add(run.agentId);
    for (const id of pinned) {
      if ((await store.agents.get(id))?.purgedAt !== null) continue;
      if (binding?.workspace !== undefined && await store.agents.workspace(id) !== binding.workspace) continue;
      ids.add(id);
    }
  }
  // The command only needs exact membership. Keep agent names out of its arguments.
  return Array.from(ids, id => createHash("sha256").update(agentDirName(id)).digest("hex"));
}

type Phase = "count" | "prepare" | "copy" | "verify" | "clean";
// Keep names available to the caller alone. Serializing the result exposes only the count.
type Progress = { unknownFolders: number; files: number; bytes: number; copied: number; copiedBytes: number; left: string[]; leftCount: number; done: boolean };
type Report = Omit<Progress, "done" | "leftCount"> & { sum: string; error?: string };

// The checkout excludes concurrent changes. Check every parent before listing it,
// reject hard links too and use O_NOFOLLOW on both ends. The first pass checks all
// agents before creating anything. Metadata, including sync.json, is opaque.
const walk = String.raw`
import os, sys, stat, hashlib, json, time
phase, dest, owned, owner, limit, agents = sys.argv[1:]
known = set(agents.split())
limit = int(limit)
os.chdir('/mnt/archil/volume')
server = os.path.dirname(dest)
proof = '.' + owner
inventory = server + '/' + proof + '/verified'
result = dict(unknownFolders=0, files=0, bytes=0, copied=0, copiedBytes=0, left=[])
digest = hashlib.sha256()

def check():
    if time.time_ns() // 1000000 >= limit:
        raise TimeoutError()

def kind(path, cleaning=False):
    check()
    try:
        s = os.lstat(path)
    except FileNotFoundError:
        return None
    if stat.S_ISDIR(s.st_mode):
        return 'folder'
    if cleaning and (not stat.S_ISREG(s.st_mode) or s.st_nlink != 1):
        return 'special'
    if stat.S_ISREG(s.st_mode):
        if s.st_nlink != 1:
            raise ValueError('hard link')
        return 'file'
    for test, name in [(stat.S_ISLNK,'symbolic link'), (stat.S_ISFIFO,'fifo'),
                       (stat.S_ISSOCK,'socket'), (stat.S_ISCHR,'character device'), (stat.S_ISBLK,'block device')]:
        if test(s.st_mode):
            raise ValueError(name)
    raise ValueError('special file')

def folder(path, create=False):
    t = kind(path)
    if t == 'file':
        raise ValueError('file in place of a folder')
    if not t and create:
        os.mkdir(path)
    return t is not None

def children(path):
    return sorted(os.listdir(path)) if folder(path) else []

def recognized(agent):
    return hashlib.sha256(os.fsencode(agent)).hexdigest() in known

def roots():
    for agent in children('agents'):
        base = 'agents/' + agent
        if not recognized(agent):
            if kind(base, True) == 'folder':
                result['unknownFolders'] += 1
            continue
        if not folder(base):
            continue
        names = ['source-snapshots']
        for name in ['workspace', 'learning', 'source-snapshots']:
            names.extend([name + '.exec-out', name + '.sync.json'])
        for name in names:
            yield base + '/' + name
        runs = base + '/runs'
        for run in children(runs):
            path = runs + '/' + run
            # A run id itself can end in .exec-out or .sync.json.
            if folder(path):
                for name in ['source-control', 'recordings', 'exec-out', 'sync.json',
                             'source-control.exec-out', 'recordings.exec-out',
                             'source-control.sync.json', 'recordings.sync.json']:
                    yield path + '/' + name

def tree(path, cleaning=False):
    t = kind(path, cleaning)
    if t:
        yield path, t
        if t == 'folder':
            for name in sorted(os.listdir(path)):
                yield from tree(path + '/' + name, cleaning)

def source():
    for path in roots():
        yield from tree(path, phase == 'clean')

def remove(entries):
    for path, t in reversed(entries):
        check()
        if t == 'folder':
            os.rmdir(path)
        else:
            os.unlink(path)

def parents(path):
    here = server
    for part in path.split('/')[:-1]:
        here += '/' + part
        folder(here, True)

def checksum(path):
    sha = hashlib.sha256()
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as f:
        while True:
            check()
            data = f.read(1024 * 1024)
            if not data:
                return sha.hexdigest()
            sha.update(data)

def clean(entries):
    # The server is already using the new files. Only the verified inventory
    # describes what may be removed from the old locations.
    proof_dir = server + '/' + proof
    if not folder(proof_dir) or kind(inventory) != 'file':
        if entries:
            raise ValueError('missing inventory')
        if folder(proof_dir) and not children(proof_dir):
            os.rmdir(proof_dir)
        return
    with os.fdopen(os.open(inventory, os.O_RDONLY | os.O_NOFOLLOW)) as f:
        verified = json.load(f)
    if not isinstance(verified, dict):
        raise ValueError('invalid inventory')

    # A move can precede a failed unlink or a lost reply. Keep a receipt next
    # to the inventory so a retry still reports the move and keeps the list.
    receipt = lambda path: hashlib.sha256(os.fsencode(path)).hexdigest()
    receipts = set(children(proof_dir))
    left = {path for path in verified if receipt(path) in receipts}
    for path, t in reversed(entries):
        check()
        if t == 'folder':
            if path in verified and not os.listdir(path):
                os.rmdir(path)
            continue
        if path not in verified:
            left.add(path)
        elif t == 'file' and checksum(path) == verified[path]:
            check()
            os.unlink(path)
        else:
            # Rename the entry itself, including links. The checkout is exclusive.
            name = '/'.join(path.split('/')[:2]) + '/left/' + os.path.basename(path)
            parents(name)
            target = server + '/' + name
            while kind(target, True):
                target = os.path.dirname(target) + '/' + os.urandom(16).hex()
            if receipt(path) not in receipts:
                os.close(os.open(proof_dir + '/' + receipt(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
            os.rename(path, target)
            left.add(path)
    result['left'] = sorted(left)
    if not left:
        check()
        os.unlink(inventory)
        os.rmdir(proof_dir)

def process():
    exists = folder(server)
    if phase in ('copy', 'verify', 'clean') and owned != 'yes':
        raise ValueError('unowned server folder')
    if not exists and owned == 'yes':
        raise ValueError('missing server folder')
    # A random child identifies a preparation even if its reply was lost.
    # Only the database determines which tree to serve.
    if exists and phase != 'clean' and not folder(server + '/' + proof):
        raise ValueError('unexpected server folder')
    if phase == 'prepare':
        if not exists:
            staging = '.' + server + '-' + owner
            if folder(staging, True) and not folder(staging + '/' + proof):
                raise ValueError('unexpected staging folder')
            folder(staging + '/' + proof, True)
            if children(staging) != [proof]:
                raise ValueError('unexpected staging folder')
            os.rename(staging, server)
        return
    entries = list(source())
    if phase == 'clean':
        clean(entries)
        return
    verified = {}
    if phase == 'copy':
        # Discard an incomplete copy only under the folder made by this operation.
        if any(not recognized(agent) for agent in children(dest)):
            raise ValueError('unexpected agent folder')
        remove(list(tree(dest)))
    if phase == 'verify':
        expected = {}
        for path, t in entries:
            target = server + '/' + path
            expected[target] = t
            while os.path.dirname(target) != server:
                target = os.path.dirname(target)
                expected[target] = 'folder'
        if dict(tree(dest)) != expected:
            raise ValueError('checksum mismatch')
    for path, t in entries:
        check()
        target = server + '/' + path
        if phase == 'copy':
            parents(path)
        digest.update(os.fsencode(path) + b'\0' + t.encode() + b'\0')
        if t == 'folder':
            if phase == 'copy':
                os.mkdir(target)
            verified[path] = 'folder'
            continue
        size = os.lstat(path).st_size
        result['files'] += 1
        result['bytes'] += size
        if phase == 'count':
            continue
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as src:
            sha = hashlib.sha256()
            flags = os.O_NOFOLLOW | (os.O_WRONLY | os.O_CREAT | os.O_EXCL if phase == 'copy' else os.O_RDONLY)
            with os.fdopen(os.open(target, flags, 0o600), 'wb' if phase == 'copy' else 'rb') as dst:
                while True:
                    check()
                    data = src.read(1024 * 1024)
                    if phase == 'verify' and dst.read(1024 * 1024) != data:
                        raise ValueError('checksum mismatch')
                    if not data:
                        break
                    if phase == 'copy':
                        dst.write(data)
                    sha.update(data)
                    result['copiedBytes'] += len(data)
            digest.update(sha.digest())
            verified[path] = sha.hexdigest()
            result['copied'] += 1
    if phase == 'verify':
        if kind(inventory) not in (None, 'file'):
            raise ValueError('unexpected inventory')
        flags = os.O_CREAT | os.O_WRONLY | os.O_TRUNC | os.O_NOFOLLOW
        with os.fdopen(os.open(inventory, flags, 0o600), 'w') as f:
            json.dump(verified, f)

try:
    process()
except TimeoutError:
    result['error'] = 'timeout'
except ValueError as e:
    result['error'] = str(e)
except Exception:
    result['error'] = 'disk operation failed'
print(json.dumps(dict(result, sum=digest.hexdigest())))
`;

export async function takeServerFiles(store: DiskStore, disk: Pick<ArchilDisk, "id" | "exec">, limitMs: number): Promise<Progress> {
  if (!Number.isSafeInteger(limitMs) || limitMs <= 0 || limitMs > 2_147_483_647) throw new RangeError("A positive time limit in milliseconds is required.");
  const holder = randomUUID(), deadline = Date.now() + limitMs;
  const progress: Progress = { unknownFolders: 0, files: 0, bytes: 0, copied: 0, copiedBytes: 0, left: [], leftCount: 0, done: false };
  Object.defineProperty(progress, "left", { enumerable: false });
  const move = (step: Parameters<Store["runs"]["diskStep"]>[2]) => store.runs.diskStep(disk.id, holder, step, limitMs);
  let state = await move("begin");
  if (state.done) { progress.done = true; return progress; }

  const expired = new Error("timeout");
  let reject!: (error: unknown) => void;
  const stop = new Promise<never>((_, fail) => { reject = fail; });
  void stop.catch(() => {});
  const heartbeat = setInterval(() => {
    void move("renew").catch(reject);
  }, HOLD_MS / 3);
  const run = async (phase: Phase) => {
    if (Date.now() >= deadline) throw expired;
    const folders = phase === "prepare" ? [] : await Promise.race([stop, knownFolders(store, disk.id)]);
    await move("renew");
    if (!state.owner || !/^[a-f0-9-]{36}$/.test(state.owner)) throw new DiskHoldLost();
    const args = [phase, serverKey("agents", true), state.owned ? "yes" : "no", state.owner, String(deadline), folders.join(" ")].map(quote).join(" ");
    const answer = await Promise.race([stop, disk.exec({
      mounts: { volume: "" }, queueMs: 0, image: { baseImage: DEFAULT_ARCHIL_EXEC_IMAGE }, network: DENY_EGRESS,
      command: `python3 -I - ${args} <<'PY'\n${walk}\nPY`,
    })]);
    if (answer.exitCode !== 0) throw new Error("Disk operation failed.");
    let report: Report;
    try { report = JSON.parse(answer.stdout.trim().split("\n").at(-1)!); }
    catch { throw new Error("Invalid disk report."); }
    if (phase === "count") Object.assign(progress, { files: report.files, bytes: report.bytes });
    if (phase === "copy") Object.assign(progress, { copied: report.copied, copiedBytes: report.copiedBytes });
    if (report.error === "timeout" || Date.now() >= deadline) throw expired;
    if (report.error) throw new Error(report.error);
    if (!/^[0-9a-f]{64}$/.test(report.sum) || ![report.unknownFolders, report.files, report.bytes, report.copied, report.copiedBytes].every(n => Number.isSafeInteger(n) && n >= 0)) {
      throw new Error("Invalid disk report.");
    }
    if (phase !== "prepare") progress.unknownFolders = report.unknownFolders;
    if ((phase === "copy" || phase === "verify") && (report.copied !== progress.files || report.copiedBytes !== progress.bytes)) {
      throw new Error("Disk checksum mismatch.");
    }
    if (phase === "clean") {
      if (!Array.isArray(report.left) || !report.left.every(path => typeof path === "string")) throw new Error("Invalid disk report.");
      progress.left = report.left;
      progress.leftCount = report.left.length;
    }
    return report.sum;
  };
  const timer = setTimeout(() => reject(expired), Math.max(1, deadline - Date.now()));
  try {
    if (!state.switched) {
      await run("count");
      if (!state.owned) {
        await run("prepare");
        state = await move("own");
      }
      const sum = await run("copy");
      if (await run("verify") !== sum) throw new Error("Disk checksum mismatch.");
      if (Date.now() >= deadline) throw expired;
      await move("switch");
    }
    await run("clean");
    await move("done");
    progress.done = true;
  } catch (error) {
    if (error !== expired && !(error instanceof DiskHoldLost && Date.now() >= deadline)) throw error;
  } finally {
    clearTimeout(timer);
    clearInterval(heartbeat);
    if (!progress.done) await move("release").catch(error => { if (!(error instanceof DiskHoldLost)) throw error; });
  }
  return progress;
}
