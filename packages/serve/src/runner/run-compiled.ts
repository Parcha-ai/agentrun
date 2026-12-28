// The compiled code a run's process starts with, kept beside the runner's bundle.
//
// A run's process compiles its bundle's modules each time it starts. Node can keep what V8 compiled in a folder and read
// it back (module.enableCompileCache); the image's build writes that folder once (scripts/compile-runner.mjs), root's own
// and read-only like the bundle it is made from. An entry is used only for the very source it was made from: Node keeps
// each file's checksum beside it, and V8 the version and flags it was made with, so a module that changed is compiled
// again, as if nothing were kept.
//
// Node looks for that folder under a name of its own: its version, the machine's architecture, a tag V8 makes from its
// flags and the processor it finds, and the user's id. A build's machine is not the one that serves, and a run's process
// is a user of its own (run-child-host.ts slotId), so neither would find the build's. The runner, as it starts, asks the node
// its runs start with for this machine's name, and makes a folder that holds only links: one per slot's user, each to the
// build's files. That folder is the runner's own (0755), the files root's, so a run's process can read both and write to
// neither; and its name goes to each process from the runner alone, over what any setting says (run-child-host.ts
// childEnv, RUN_COMPILED_ENV), and off the process's environment as it is read (run-compiled-env.ts).
//
// Where a run is the runner's own user (AGENTRUN_RUN_USER=same) it could write to that folder, and so choose the code the
// next run starts with: no kept code is used there. Nor before the links are made, nor where anything here fails: the
// process then compiles its modules, as it does without this.
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { helperEnv } from "../helper-env.js";

/** The build's folder of compiled code, in the bundle's. */
export const COMPILED = "compiled";

/** Node's name for a user's compiled code on this machine, without the user's id: `node`'s own answer for a folder that is
 *  made for the question. Undefined where it gives none, or one that does not end in this user's id. */
async function compiledName(node: readonly string[], scratch: string): Promise<string | undefined> {
  const script = `const m = require("node:module"); m.enableCompileCache(${JSON.stringify(scratch)}); process.stdout.write(m.getCompileCacheDir() ?? "")`;
  const [program, ...flags] = node;
  const said = await new Promise<string>((resolve) => execFile(program!, [...flags, "-e", script], { env: helperEnv(), timeout: 20_000, encoding: "utf8" }, (error, stdout) => resolve(error ? "" : stdout)));
  const own = `-${process.getuid?.()}`;
  const name = basename(said);
  return name.endsWith(own) && name.length > own.length ? name.slice(0, -own.length) : undefined;
}

/** The compiled code of one runner's runs: `folder`, once its links are made (undefined until then, and for good where
 *  there is none to use), and `ready`, settled when that is known. */
export type RunCompiled = { readonly folder: string | undefined; readonly ready: Promise<void>; close(): void };

const NONE: RunCompiled = { folder: undefined, ready: Promise.resolve(), close: () => undefined };

/** The compiled code in `bundle` (the folder a run's process starts from) for runs that start as the users `uids`, none of them the
 *  runner's own: its links made in the background. `node`: the program and its own flags a run's process starts with. */
export function runCompiled(bundle: string, node: readonly string[], uids: readonly number[]): RunCompiled {
  if (uids.length === 0 || uids.includes(process.getuid?.() ?? -1)) return NONE;
  const kept = join(bundle, COMPILED);
  let built: string | undefined;
  try {
    // One build's files: a folder that holds anything else is none of the build's.
    const found = existsSync(kept) ? readdirSync(kept) : [];
    built = found.length === 1 ? join(kept, found[0]!) : undefined;
  } catch {}
  if (built === undefined) return NONE;
  const from = built;
  let folder: string | undefined;
  let made: string | undefined;
  let closed = false;
  const clear = (): void => {
    if (made !== undefined) rmSync(made, { recursive: true, force: true });
    made = undefined;
    folder = undefined;
  };
  const close = (): void => {
    closed = true;
    process.off("exit", close);
    try {
      clear();
    } catch {}
  };
  process.once("exit", close);
  const ready = (async () => {
    try {
      const asked = mkdtempSync(join(tmpdir(), "agentrun-compiled-name-"));
      let name: string | undefined;
      try {
        name = await compiledName(node, asked);
      } finally {
        rmSync(asked, { recursive: true, force: true });
      }
      if (name === undefined || closed) return;
      made = mkdtempSync(join(tmpdir(), "agentrun-compiled-"));
      for (const uid of uids) symlinkSync(from, join(made, `${name}-${uid}`));
      // Read by every slot's user, written by the runner's alone.
      chmodSync(made, 0o755);
      folder = made;
    } catch {
      close();
    }
  })();
  return { get folder() { return folder; }, ready, close };
}
