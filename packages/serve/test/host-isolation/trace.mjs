// strace's log of a test process and every process under it, read into the facts the oracles judge: each successful
// execve (its process, binary, argv and environment), each successful open (its process, the file it resolved to and
// whether it reads), and each process's parent. Written by `strace -f -qq -v -y -s 4096 -e trace=execve,execveat,open,
// openat,openat2,clone,clone3,fork,vfork -o <log>` (run.mjs), which shows whole argv and envp arrays, and each returned
// descriptor with the path it names.
import { readFileSync } from "node:fs";

/** strace's quoted strings in `text`, in order, each with where it ends; `[` and `]` around them mark arrays. */
function tokens(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "[" || c === "]") out.push({ type: c, at: i });
    else if (c === '"') {
      let s = "";
      i++;
      for (; i < text.length && text[i] !== '"'; i++) {
        if (text[i] !== "\\") { s += text[i]; continue; }
        const e = text[++i];
        if (e === "n") s += "\n";
        else if (e === "t") s += "\t";
        else if (e === "x") { s += String.fromCharCode(parseInt(text.slice(i + 1, i + 3), 16)); i += 2; }
        else if (/[0-7]/.test(e)) { let o = e; while (o.length < 3 && /[0-7]/.test(text[i + 1])) o += text[++i]; s += String.fromCharCode(parseInt(o, 8)); }
        else s += e;
      }
      const cut = text.startsWith("...", i + 1);
      out.push({ type: "s", value: s, cut, at: i });
    }
  }
  return out;
}

/** The arrays of quoted strings in `text` (argv, envp), and the strings outside any array (paths). */
function shape(text) {
  const loose = [];
  const arrays = [];
  let current;
  for (const t of tokens(text)) {
    if (t.type === "[") current = [];
    else if (t.type === "]") { if (current) arrays.push(current); current = undefined; }
    else if (current) current.push(t.value);
    else loose.push(t.value);
  }
  return { loose, arrays };
}

const RESULT = /\)\s+=\s+(-?\d+|\?)(?:<([^>]*)>)?(?:\s+(\w+))?[^)]*$/;

/** Reads `file`. */
export function readTrace(file) {
  const lines = readFileSync(file, "utf8").split("\n");
  const pending = new Map();
  const calls = [];
  for (const line of lines) {
    const m = /^(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    let rest = m[2];
    const resumed = /^<\.\.\. (\w+) resumed>(.*)$/.exec(rest);
    if (resumed) {
      const start = pending.get(`${pid}:${resumed[1]}`);
      pending.delete(`${pid}:${resumed[1]}`);
      if (!start) continue;
      rest = start + resumed[2];
    } else {
      const unfinished = /^(\w+)\((.*) <unfinished \.\.\.>$/.exec(rest);
      if (unfinished) { pending.set(`${pid}:${unfinished[1]}`, `${unfinished[1]}(${unfinished[2]}`); continue; }
    }
    const call = /^(\w+)\((.*)$/.exec(rest);
    if (!call) continue;
    const result = RESULT.exec(rest);
    calls.push({ pid, name: call[1], args: call[2], ret: result?.[1], retPath: result?.[2], errno: result?.[3] });
  }
  const parent = new Map();
  const thread = new Set();
  const execs = [];
  const opens = [];
  const failedExecs = [];
  for (const c of calls) {
    if (/^(clone3?|v?fork)$/.test(c.name)) {
      const child = Number(c.ret);
      if (child > 0) {
        parent.set(child, c.pid);
        if (/CLONE_THREAD/.test(c.args)) thread.add(child);
      }
      continue;
    }
    if (c.name === "execve" || c.name === "execveat") {
      const { loose, arrays } = shape(c.args);
      const [argv = [], envp = []] = arrays;
      const path = loose[0] ?? "";
      const entry = { pid: c.pid, path, argv, env: envp.map((pair) => { const at = pair.indexOf("="); return at < 0 ? [pair, ""] : [pair.slice(0, at), pair.slice(at + 1)]; }) };
      (c.ret === "0" ? execs : failedExecs).push({ ...entry, errno: c.errno });
      continue;
    }
    if (/^open(at2?)?$/.test(c.name) && c.ret !== undefined && Number(c.ret) >= 0) {
      const { loose } = shape(c.args);
      const flags = /O_[A-Z_|]+/.exec(c.args)?.[0] ?? "";
      opens.push({ pid: c.pid, path: c.retPath ?? loose[0] ?? "", asked: loose[0] ?? "", flags, reads: !/O_WRONLY/.test(flags) && !/O_DIRECTORY/.test(flags) && !/O_PATH/.test(flags) });
    }
  }
  /** The process (thread group) `tid` belongs to. */
  const processOf = (tid) => {
    let t = tid;
    for (let hops = 0; thread.has(t) && parent.has(t) && hops < 10_000; hops++) t = parent.get(t);
    return t;
  };
  const root = calls[0]?.pid;
  // Each process's binaries, newest last, by the execs it made.
  const binaries = new Map();
  for (const e of execs) {
    const p = processOf(e.pid);
    binaries.set(p, [...(binaries.get(p) ?? []), e.path]);
  }
  /** Who ran process `pid`: its binary and each ancestor's, newest first (`sh <- claude <- setpriv <- node`). */
  const lineage = (pid) => {
    const out = [];
    for (let p = processOf(pid), hops = 0; p !== undefined && hops < 64; hops++) {
      out.push((binaries.get(p) ?? ["?"]).at(-1).split("/").at(-1));
      const up = parent.get(p);
      if (up === undefined) break;
      p = processOf(up);
    }
    return out.join(" <- ");
  };
  return { root, execs, failedExecs, opens, lineage, processOf };
}
