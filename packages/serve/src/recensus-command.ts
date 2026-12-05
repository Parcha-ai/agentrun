// `agentrun-serve recensus RUN [--data DIR] [--values FILE] [--timeout-ms N]`: a run whose end wrote "unscanned" (its
// census none within its wait, or one that failed, and the runner's one retry none either) counted again, so its files
// read again by ?cut=run, in a share and in an export. Its end erased what the run was handed, so the operator hands it
// again, as JSON on stdin or in FILE (the run's start's and messages' names: `mcp_auth`, `model_key`, `keys`, and
// `values` for any other value it was handed), never on the command line. They are used in this process alone and never
// written. A count is made only when their keyed MACs hold every value the end's marker recorded (run-census.ts
// countBase), and written only while the run's launch still holds that marker and no sealed secrets (Runs.recensus).
//
// The store is opened as a runner opens it (no owner lock: a running server keeps serving), and the seal key as scrub
// boots it (handed, else the data directory's; none made). The run's files are read as the server's file routes read
// them (serverRunWorkspace), so a Mode 2 run needs the Archil key the server reads (ARCHIL_API_KEY, or the saved one).
//
// Exit 0 once written, 1 when refused (each refusal in its own words: run-census.ts RecensusRefusal) or the count
// failed, 2 for bad arguments or a run the store does not hold.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { logLine } from "./print.js";
import { recensusRun, recensusValues } from "./run-census.js";
import { handedSecret, withSecrets } from "./secrets.js";
import { bootSealKey, SealKeyRefused } from "./seal-key.js";
import { defaultData } from "./server-fs.js";
import { openStore, SchemaVersionUnknown, type Store, storeTarget } from "./store/index.js";
import { STORE_FILE } from "./store/sqlite/store.js";
import { SEAL_KEY_ENV } from "./tool-keys.js";
import type { ServerRunWorkspaceOptions } from "./workspace/server-run-workspace.js";

/** Reads all of stdin as text. */
const readStdin = async (): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString("utf8");
};

export type RecensusIo = {
  out: (line: string) => void;
  err: (line: string) => void;
  /** The handed values' JSON when no --values FILE names it: stdin by default. */
  input?: () => Promise<string>;
  /** The environment the run's files are read with (the Archil key) and the seal key is handed in: the process's. */
  env?: NodeJS.ProcessEnv;
  /** A test's Archil disk. */
  makeDisk?: ServerRunWorkspaceOptions["makeDisk"];
};

/** `agentrun-serve recensus RUN ...`: the exit code (the file's head). The outcome goes to `out` as one line in the log's
 *  format (`event=recensus run ms files bytes capped`), a refusal to `err` in words. Never a value, a path or a name. */
export async function recensusMain(argv: readonly string[], usage: string, io: RecensusIo = { out: console.log, err: console.error }): Promise<number> {
  let values: { data?: string | undefined; values?: string | undefined; "timeout-ms"?: string | undefined };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({ args: [...argv], allowPositionals: true, options: { data: { type: "string" }, values: { type: "string" }, "timeout-ms": { type: "string" } } }));
  } catch (error) {
    io.err(`${(error as Error).message}\n\n${usage}`);
    return 2;
  }
  if (positionals.length !== 1) {
    io.err(`recensus takes one run id\n\n${usage}`);
    return 2;
  }
  const ms = values["timeout-ms"] === undefined ? undefined : Number(values["timeout-ms"]);
  if (ms !== undefined && (!Number.isSafeInteger(ms) || ms <= 0)) {
    io.err(`--timeout-ms takes a whole number of ms, more than 0\n\n${usage}`);
    return 2;
  }
  const runId = positionals[0]!;
  let text: string;
  try {
    text = values.values !== undefined ? readFileSync(values.values, "utf8") : await (io.input ?? readStdin)();
  } catch (error) {
    io.err(`agentrun-serve recensus: the values could not be read (${(error as NodeJS.ErrnoException).code ?? "unknown"}).`);
    return 2;
  }
  const handed = recensusValues(text.trim() === "" ? "{}" : text);
  if (!handed) {
    io.err(`agentrun-serve recensus: the values are not a JSON object of mcp_auth, model_key, keys and values (a list of text).\n\n${usage}`);
    return 2;
  }
  const dir = values.data ?? defaultData();
  const env = io.env ?? process.env;
  const unknown = () => (io.err(`agentrun-serve recensus: there is no run ${runId} in ${dir}.`), 2);
  if (storeTarget(dir, env).kind === "sqlite" && !existsSync(join(dir, STORE_FILE))) return unknown();
  let store: Store;
  try {
    store = await openStore({ dataDir: dir, role: "runner", env });
  } catch (error) {
    if (error instanceof SchemaVersionUnknown && error.found === null) return unknown();
    throw error;
  }
  const warnings: string[] = [];
  let release = (): void => undefined;
  try {
    let seal;
    try {
      seal = await bootSealKey(store, dir, { given: handedSecret(SEAL_KEY_ENV) ?? env[SEAL_KEY_ENV], role: "import", write: false, say: (line) => void warnings.push(line.trimEnd()) });
    } catch (error) {
      if (!(error instanceof SealKeyRefused)) throw error;
      io.err(`agentrun-serve recensus: run ${runId} can't be counted here: ${error.message}`);
      return 1;
    }
    if (seal) release = seal.release;
    const done = await recensusRun(store, runId, handed, { data: dir, sealKey: seal?.key, env: withSecrets(env, "own"), ...(ms !== undefined ? { ms } : {}), ...(io.makeDisk ? { makeDisk: io.makeDisk } : {}) });
    if ("refused" in done) {
      if (done.refused === "not_found") return unknown();
      io.err(`agentrun-serve recensus: run ${runId}: ${done.message}`);
      return 1;
    }
    io.out(logLine("recensus", { run: runId, ms: done.ms, files: done.tally.files, bytes: done.tally.bytes, capped: done.tally.capped ? 1 : 0 }));
    return 0;
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    io.err(`agentrun-serve recensus: run ${runId} could not be counted (${typeof code === "string" ? code : error instanceof Error ? error.name : "unknown"}). Nothing was written.`);
    return 1;
  } finally {
    for (const line of warnings) io.err(line);
    release();
    await store.close();
  }
}
