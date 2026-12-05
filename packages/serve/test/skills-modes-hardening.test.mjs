// A moved project's skill modes (source-sync/workspace.ts runModes, the claim's lay's `modes`) are set only on what the
// claim itself laid in the run's own folder, and only modes a snapshot can hold. On this machine: a file with a second
// name (a hard link to a file anywhere else), a file whose kind changed (a FIFO, a folder) and a mode past 0777 are
// refused before any mode is set. On Archil, the mode script refuses a line it cannot trust (a tab, a CR or a DEL in a
// name, a ".." segment, an absolute path, a mode past 777, more lines than entries) before it sets any mode, and never
// sets one through a link. Only the files the claim wrote and the folders it made get a mode.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, closeSync, constants, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runModes } from "../dist/source-sync/workspace.js";
import { localWorkspace } from "../dist/workspace/local.js";
import { runFolder } from "../dist/workspace/paths.js";
import { layOwnSkills } from "../dist/workspace/revision-skills.js";

const AGENT = "agent-1", RUN = "run-1";
const TEXTS = {
  "check/SKILL.md": "---\nname: check\ndescription: Run the script.\n---\nRun scripts/check.sh.\n",
  "check/scripts/check.sh": "#!/bin/sh\nprintf checked\n",
};
const mode = (path) => lstatSync(path).mode & 0o7777;
const octal = (path) => mode(path).toString(8);

/** A data root with run `RUN`'s folder, and a file of another run of the same agent (outside the run's folder, on the
 *  same filesystem), 0600. */
function setup(t) {
  const data = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "skills-modes-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const run = runFolder(data, AGENT, RUN);
  mkdirSync(run, { recursive: true });
  const other = runFolder(data, AGENT, "run-2");
  mkdirSync(other, { recursive: true });
  const outside = join(other, "data.txt");
  writeFileSync(outside, "another run's file\n");
  chmodSync(outside, 0o600);
  return { data, run, outside, script: join(run, ".agents/skills/check/scripts/check.sh"), skillMd: join(run, ".agents/skills/check/SKILL.md") };
}

/** The pinned snapshot's modes, by path under .agents/skills/. */
const snapshot = (overrides = {}) => new Map(Object.entries({
  "check/SKILL.md": { path: ".agents/skills/check/SKILL.md", type: "file", mode: 0o644 },
  "check/scripts": { path: ".agents/skills/check/scripts", type: "directory", mode: 0o750 },
  "check/scripts/check.sh": { path: ".agents/skills/check/scripts/check.sh", type: "file", mode: 0o755 },
  ...overrides,
}));

/** One claim's lay on this machine with the real runModes; `between` runs after the lay and before the modes are set
 *  (where the run's computer can still act). Each set's paths are kept, sorted. */
async function lay(env, { between, entries = snapshot(), calls = [] } = {}) {
  const work = localWorkspace(env.run);
  const set = runModes("local", { data: env.data, sealKey: undefined, env: {} }, AGENT, RUN);
  const modes = {
    has: (path) => entries.has(path),
    set: async (paths) => {
      calls.push([...paths].sort());
      if (between) await between();
      await set(work, paths.map((path) => entries.get(path)));
    },
  };
  try {
    await layOwnSkills(work, TEXTS, { modes });
    return { calls };
  } catch (error) {
    return { calls, error };
  }
}

test("a file swapped for a hard link to another run's file after the lay: refused, and that file's mode is left", async (t) => {
  const env = setup(t);
  const { error } = await lay(env, { between: () => { rmSync(env.script); linkSync(env.outside, env.script); } });
  assert.equal(octal(env.outside), "600", "the other run's file keeps its mode");
  assert.equal(error?.name, "SnapshotError", "the claim is refused");
  assert.equal(error?.code, "conflict");
});

test("a mode past 0777 is refused before any mode is set: no bit is left on disk", async (t) => {
  const env = setup(t);
  // The script (set first: files before folders, deepest first) is fine; SKILL.md's mode asks for setuid.
  const { error } = await lay(env, { entries: snapshot({ "check/SKILL.md": { path: ".agents/skills/check/SKILL.md", type: "file", mode: 0o4644 } }) });
  assert.equal(error?.name, "SnapshotError", "the claim is refused");
  assert.equal(mode(env.skillMd) & 0o7000, 0, "no setuid, setgid or sticky bit is left");
  assert.notEqual(octal(env.script), "755", "no mode was set before the refusal");
});

for (const [name, swap, kind] of [
  ["a FIFO", (env) => { rmSync(env.script); execFileSync("mkfifo", ["-m", "644", env.script]); }, "fifo"],
  ["a folder", (env) => { rmSync(env.script); mkdirSync(env.script); chmodSync(env.script, 0o700); }, "dir"],
  ["a file at the folder's path", (env) => { rmSync(join(env.run, ".agents/skills/check/scripts"), { recursive: true }); writeFileSync(join(env.run, ".agents/skills/check/scripts"), "x"); chmodSync(join(env.run, ".agents/skills/check/scripts"), 0o600); }, "file"],
]) test(`a laid path swapped for ${name} after the lay: refused, and its mode is left`, async (t) => {
  const env = setup(t);
  const at = kind === "file" ? join(env.run, ".agents/skills/check/scripts") : env.script;
  // Should anything open the FIFO to read without O_NONBLOCK, a writer opened here lets it go (in the body: a hook
  // after the test would run after the folder's removal waits on it).
  const unblock = setTimeout(() => { try { closeSync(openSync(at, constants.O_WRONLY | constants.O_NONBLOCK)); } catch {} }, 5000);
  let result;
  try {
    result = await lay(env, { between: () => swap(env) });
  } finally {
    clearTimeout(unblock);
  }
  const before = kind === "fifo" ? "644" : kind === "dir" ? "700" : "600";
  assert.equal(octal(at), before, `the ${name}'s mode is left`);
  assert.ok(result.error, "the claim is refused");
  // A file where the folder was fails the open of the script below it (ENOTDIR); a FIFO or a folder at the script's
  // path is opened, and refused for its kind.
  if (kind !== "file") assert.equal(`${result.error.name} ${result.error.code}`, "SnapshotError conflict");
});

test("only what the claim wrote or made gets a mode: a file whose bytes are the revision's keeps its own", async (t) => {
  const env = setup(t);
  const calls = [];
  assert.equal((await lay(env, { calls })).error, undefined);
  assert.deepEqual(calls, [["check/SKILL.md", "check/scripts", "check/scripts/check.sh"]], "the first claim lays, and sets, all three");
  assert.equal(octal(env.script), "755");
  // The run's computer rewrites the script and takes SKILL.md's read bit for others, its bytes the same.
  writeFileSync(env.script, "#!/bin/sh\nprintf EDITED\n");
  chmodSync(env.script, 0o600);
  chmodSync(env.skillMd, 0o640);
  calls.length = 0;
  assert.equal((await lay(env, { calls })).error, undefined);
  assert.deepEqual(calls, [["check/scripts/check.sh"]], "the next claim sets the mode of the file it wrote again, and nothing else");
  assert.equal(octal(env.script), "755");
  assert.equal(octal(env.skillMd), "640", "a file the claim did not write keeps its mode");
});

// ---------- On Archil: the mode script, run here by sh in a folder standing for the run's root ----------

/** A Workspace whose exec runs the argv here in `root`, as Archil's exec runs it in the run's root. `stdin(given)` is
 *  what the script reads instead of what runModes sent (a line runModes would never send, to test the script itself). */
function execHere(root, { stdin } = {}) {
  const calls = [];
  return {
    calls,
    work: {
      exec: async (argv, options) => {
        calls.push(argv);
        const input = stdin ? stdin(Buffer.from(options.stdin ?? []).toString("utf8")) : options.stdin;
        const ran = spawnSync(argv[0], argv.slice(1), { cwd: root, input, env: { PATH: "/usr/bin:/bin" } });
        return { stdout: ran.stdout, stderr: String(ran.stderr), code: ran.status, signal: ran.signal, timedOut: false, truncated: false };
      },
    },
  };
}
const archilModes = (env) => runModes("archil", { data: env.data, sealKey: undefined, env: {} }, AGENT, RUN);

/** A root, with `a`, `victim` and (beside the root, outside it) `above`, each 0600. */
function scriptRoot(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "skills-mode-script-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "root");
  mkdirSync(root);
  const files = { a: join(root, "a"), victim: join(root, "victim"), above: join(dir, "above") };
  for (const [name, path] of Object.entries({ ...files, tab: join(root, "x\ty"), cr: join(root, "a\rb"), del: join(root, "a\x7fb") })) {
    writeFileSync(path, name);
    chmodSync(path, 0o600);
    files[name] = path;
  }
  return { data: dir, root, files };
}

test("on Archil, an entry runModes cannot trust is refused before the mode script runs", async (t) => {
  for (const [label, entry] of [
    ["a newline in the name", { path: "a\n777\tfile\tvictim", type: "file", mode: 0o755 }],
    ["a CR in the name", { path: "a\rb", type: "file", mode: 0o755 }],
    ["a tab in the name", { path: "x\ty", type: "file", mode: 0o755 }],
    ["a DEL in the name", { path: "a\x7fb", type: "file", mode: 0o755 }],
    ["a \"..\" segment", { path: "../above", type: "file", mode: 0o755 }],
    ["a mode past 0777", { path: "a", type: "file", mode: 0o4755 }],
  ]) {
    const env = scriptRoot(t);
    const { work, calls } = execHere(env.root);
    const refused = await archilModes(env)(work, [{ path: "a", type: "file", mode: 0o700 }, entry]).then(() => undefined, (error) => error);
    assert.equal(refused?.name, "SnapshotError", `${label}: refused`);
    assert.deepEqual(calls, [], `${label}: the script never ran`);
    for (const [name, path] of Object.entries(env.files)) assert.equal(octal(path), "600", `${label}: ${name} keeps its mode`);
  }
});

test("on Archil, the mode script itself refuses a line it cannot trust before it sets any mode", async (t) => {
  for (const [label, lines] of [
    ["an extra line (a newline in a name)", "700\tfile\ta\n755\tfile\tvictim\n777\tfile\ta\n"],
    ["a \"..\" segment", "700\tfile\ta\n755\tfile\t../above\n"],
    ["a CR in a name", "700\tfile\ta\n755\tfile\ta\rb\n"],
    ["a tab in a name", "700\tfile\ta\n755\tfile\tx\ty\n"],
    ["a DEL in a name", "700\tfile\ta\n755\tfile\ta\x7fb\n"],
    ["an absolute path", "700\tfile\ta\n755\tfile\t/etc/x\n"],
    ["a mode past 777", "700\tfile\ta\n4755\tfile\tvictim\n"],
  ]) {
    const env = scriptRoot(t);
    // runModes sends two clean lines; the script reads `lines` in their place.
    const { work, calls } = execHere(env.root, { stdin: () => lines });
    const refused = await archilModes(env)(work, [{ path: "a", type: "file", mode: 0o700 }, { path: "victim", type: "file", mode: 0o755 }]).then(() => undefined, (error) => error);
    assert.equal(refused?.name, "SnapshotError", `${label}: refused`);
    assert.equal(calls.length, 1, `${label}: the first exec (apply) failed`);
    for (const [name, path] of Object.entries(env.files)) assert.equal(octal(path), "600", `${label}: ${name} keeps its mode, a's included`);
  }
});

test("on Archil, the mode script never sets a mode through a link, at the file or on the way", async (t) => {
  const env = scriptRoot(t);
  mkdirSync(join(env.root, ".agents/skills/c/scripts"), { recursive: true });
  symlinkSync(env.files.above, join(env.root, ".agents/skills/c/scripts/l"));
  symlinkSync(env.data, join(env.root, ".agents/skills/c/mid"));
  for (const path of [".agents/skills/c/scripts/l", ".agents/skills/c/mid/above"]) {
    const { work } = execHere(env.root);
    const refused = await archilModes(env)(work, [{ path, type: "file", mode: 0o755 }]).then(() => undefined, (error) => error);
    assert.equal(refused?.name, "SnapshotError", `${path}: refused`);
    assert.equal(octal(env.files.above), "600", `${path}: the file outside keeps its mode`);
  }
});

test("on Archil, clean entries are set and verified by the mode script", async (t) => {
  const env = scriptRoot(t);
  mkdirSync(join(env.root, "d"));
  chmodSync(join(env.root, "d"), 0o700);
  const { work, calls } = execHere(env.root);
  await archilModes(env)(work, [{ path: "a", type: "file", mode: 0o755 }, { path: "d", type: "directory", mode: 0o750 }, { path: "victim", type: "file", mode: 0o640 }]);
  assert.equal(calls.length, 2, "apply, then verify");
  assert.equal(octal(env.files.a), "755");
  assert.equal(octal(join(env.root, "d")), "750");
  assert.equal(octal(env.files.victim), "640");
});
