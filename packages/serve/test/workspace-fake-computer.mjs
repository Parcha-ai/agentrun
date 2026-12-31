// A fake attachable computer (serve/src/workspace/attach.ts) for the attach tests: a computerd client (the computer
// module's ComputerClient: call(method, params), bytes in base64) over a bind of the host folder `root` at /workspace,
// written with plain node:fs and never fsynced (as computerd writes into a bind); exec.run answers what the test
// scripts; process calls answer ok (realProcesses, in workspace-fake-processes.mjs, runs them for real). A handler
// may answer a promise. It records every call, in order, as [method, params], so a test can show what an
// attached Workspace asked the computer for, without the computer module's daemon.
import { appendFileSync, closeSync, existsSync, fchmodSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readlinkSync, readSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { untar } from "@parcha/agentrun-computer";

const ok = (value) => ({ ok: true, value });
const fail = (code, message) => ({ ok: false, error: { code, message } });
const CODES = { ENOENT: "not_found", EISDIR: "is_dir", ENOTDIR: "not_dir", EEXIST: "exists", ENOTEMPTY: "invalid", EACCES: "denied" };
const b64 = (bytes) => Buffer.from(bytes).toString("base64");

/** Every name under `dir`, `depth` levels down, as computerd walks one: by name, a folder before what it holds, no link
 *  entered. */
const walked = (dir, depth) => readdirSync(dir).sort().flatMap((name) => [name, ...(depth > 1 && lstatSync(join(dir, name)).isDirectory() ? walked(join(dir, name), depth - 1).map((under) => `${name}/${under}`) : [])]);

/**
 * root: the host folder the computer binds at /workspace.
 * options.folders: the folders the computer has in place of /workspace, each absolute path there to the host folder that
 * holds it ({ "/work/repo": dir }): a machine whose own disk a run works on. A path outside them is refused.
 * options.readBack: what readBack() answers (a value, or a Result to answer as is); default the bind of root.
 * options.page: the most entries one files.list returns. options.chunk: the most bytes one files.read returns.
 * options.exec: (params) => the exec.run value with stdout and stderr as bytes, default an exit 0 with no output.
 * options.onRead: called after each files.read (a test replaces the file between chunks there).
 * options.deep: files.list gives the whole tree below a folder.
 * options.onMove: called with each files.move's params before it moves (a test lands a file at its target there).
 */
export function fakeComputer(root, options = {}) {
  const calls = [];
  const pushes = new Map();
  let begun = 0;
  const chunk = options.chunk ?? 512 * 1024;
  const folders = Object.entries(options.folders ?? { "/workspace": root });
  /** The host path of `path`, or undefined when it is in no folder the computer has. */
  const placed = (path) => {
    const held = folders.find(([at]) => path === at || path.startsWith(`${at}/`));
    return held && join(held[1], path.slice(held[0].length));
  };
  const host = (path) => {
    const at = placed(path);
    if (at === undefined) throw new Error(`the fake computer was asked for ${path}, outside ${folders.map(([at]) => at).join(" and ")}`);
    return at;
  };
  const statOf = (stats) => ({ type: stats.isSymbolicLink() ? "symlink" : stats.isFile() ? "file" : stats.isDirectory() ? "dir" : "other", size: stats.size, mode: stats.mode & 0o7777, mtimeMs: stats.mtimeMs, uid: stats.uid, gid: stats.gid });
  const methods = {
    "files.read": ({ path, offset = 0, length = chunk }) => {
      const fd = openSync(host(path), "r");
      try {
        const size = lstatSync(host(path)).size;
        const buffer = Buffer.alloc(Math.max(0, Math.min(length, chunk, size - offset)));
        const got = buffer.length === 0 ? 0 : readSync(fd, buffer, 0, buffer.length, offset);
        return { data: b64(buffer.subarray(0, got)), eof: offset + got >= size, size };
      } finally {
        closeSync(fd);
        options.onRead?.({ path, offset, length });
      }
    },
    // As computerd's: appended, or opened (truncated, unless at an offset), then the mode set, then the bytes written.
    "files.write": ({ path, data, mode, parents, offset, append }) => {
      if (parents) mkdirSync(dirname(host(path)), { recursive: true });
      const bytes = Buffer.from(data, "base64");
      if (append) {
        appendFileSync(host(path), bytes);
      } else {
        const fd = openSync(host(path), offset === undefined ? "w" : "r+");
        try {
          if (mode !== undefined) fchmodSync(fd, mode);
          writeSync(fd, bytes, 0, bytes.length, offset ?? 0);
        } finally {
          closeSync(fd);
        }
      }
      return { size: lstatSync(host(path)).size };
    },
    // One level, or with options.deep every entry below `path`, as computerd's lists them (a synced folder's sync needs it).
    "files.list": ({ path, depth = 1, offset = 0, after }) => {
      const names = depth > 1 && !options.deep ? walked(host(path), depth) : readdirSync(host(path), { recursive: Boolean(options.deep) }).sort();
      const page = options.page ?? names.length;
      if (after !== undefined) offset = names.indexOf(after.slice(path.length + 1)) + 1;
      // A link's target, as computerd's listing gives it (entry.go), never followed.
      const entries = names.slice(offset, offset + page).map((name) => {
        const stats = lstatSync(join(host(path), name));
        return { path: `${path}/${name}`, ...statOf(stats), ...(stats.isSymbolicLink() ? { target: readlinkSync(join(host(path), name)) } : {}) };
      });
      return { entries, truncated: offset + page < names.length };
    },
    "files.mkdir": ({ path, parents, mode = 0o755 }) => { mkdirSync(host(path), { recursive: Boolean(parents), mode }); return {}; },
    // As computerd: what is at `to` is replaced only with overwrite; without it the move never replaces (a link, then
    // the source unlinked: EEXIST, "exists", when anything is there).
    "files.move": (params) => {
      const { from, to, overwrite } = params;
      options.onMove?.(params);
      // A folder is renamed, as the daemon does: it can't be linked.
      if (overwrite || (lstatSync(host(from)).isDirectory() && !existsSync(host(to)))) renameSync(host(from), host(to));
      else { linkSync(host(from), host(to)); unlinkSync(host(from)); }
      return {};
    },
    "files.remove": ({ path, recursive }) => {
      if (!lstatSync(host(path)).isDirectory()) unlinkSync(host(path));
      else if (recursive) rmSync(host(path), { recursive: true });
      else rmdirSync(host(path));
      return {};
    },
    "files.stat": ({ path }) => statOf(lstatSync(host(path))),
    // A tar push, held whole and extracted at its end by the system's tar, which keeps each file's mode and mtime and
    // makes dirs and links, as computerd's extraction does.
    "tar.push.begin": ({ path }) => {
      const id = `push-${++begun}`;
      pushes.set(id, { dir: path, bytes: [] });
      return { id };
    },
    "tar.push.write": ({ id, data }) => { pushes.get(id).bytes.push(Buffer.from(data, "base64")); return {}; },
    "tar.push.end": ({ id }) => {
      const { dir, bytes } = pushes.get(id);
      pushes.delete(id);
      const tar = Buffer.concat(bytes);
      mkdirSync(host(dir), { recursive: true });
      const extracted = spawnSync("tar", ["-x", "-p", "--no-same-owner", "-C", host(dir)], { input: tar });
      if (extracted.status !== 0) throw new Error(`the fake computer's tar refused the push: ${extracted.stderr}`);
      return { entries: untar(tar).length };
    },
    ping: () => ({}),
    // A picture of one byte: what a phone's start asks for before the phone is handed over.
    "screen.shot": () => ({ data: "AA==", size: 1, eof: true }),
    "exec.run": (params) => {
      // The claim's own question after a dead connection: when the machine's first program and one now started, in ticks.
      if (params.argv?.[2]?.includes("/proc/1/stat")) return { exitCode: 0, stdout: b64(Buffer.from(`100 ${100 + Math.round(computer.upMs / 10)}\n`)), stderr: "", timedOut: false, truncated: false };
      const ran = options.exec?.(params) ?? { exitCode: 0, stdout: new Uint8Array(0), stderr: new Uint8Array(0), timedOut: false, truncated: false };
      return { ...ran, stdout: b64(ran.stdout), stderr: b64(ran.stderr) };
    },
    "process.start": () => ({ id: "p1", pid: 42 }),
    "process.read": () => ({ data: b64(Buffer.from("out")), nextOffset: 3, dropped: 0, exited: true }),
    "process.write": () => ({}),
    "process.signal": () => ({}),
    "process.wait": () => ({ running: false, exitCode: 0, signal: null }),
    "process.list": () => ({ processes: [], truncated: false, next: 0 }),
  };
  const computer = {
    id: "fake-1",
    calls,
    ...(options.folders ? { placed } : {}),
    client: {
      async call(method, params) {
        calls.push([method, params]);
        const handler = computer.overrides[method] ?? methods[method];
        if (!handler) return fail("unsupported", `the fake computer has no ${method}`);
        try {
          return "ok" in (handler.result ?? {}) ? handler.result : ok(await handler(params));
        } catch (error) {
          return fail(CODES[error.code] ?? "invalid", error.message);
        }
      },
      close() {},
    },
    /** How long the machine has been up, in ms: a test sets a small one for a machine that started again. */
    upMs: 86_400_000,
    /** A test's answers in place of a method's: overrides[method] = (params) => value, or { result } to answer as is. */
    overrides: {},
    async readBack() {
      calls.push(["readBack", undefined]);
      const back = options.readBack ?? { kind: "bind", path: root };
      return "ok" in back ? back : ok(back);
    },
    /** Test seams: plant a file or a link in the bound folder, as the computer's own programs could; `at`: where it is here. */
    plant: {
      at: (path) => host(path),
      file: (path, data) => { mkdirSync(dirname(host(path)), { recursive: true }); writeFileSync(host(path), data); },
      link: (path, target = "/etc") => { mkdirSync(dirname(host(path)), { recursive: true }); symlinkSync(target, host(path)); },
    },
    /** The calls made, by method name only. */
    methods: () => calls.map(([method]) => method),
    clear: () => { calls.length = 0; },
  };
  return computer;
}
