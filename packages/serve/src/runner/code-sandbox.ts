// A workflow's code nodes, run in a sandbox of the run's own and never in the runner's process.
//
// The first code node the run reaches claims the sandbox (computerForClaim, folderless: it holds no folder of the run's)
// and makes it there and then (a lazy sandbox); a run that reaches none rents nothing. Each node's program is the DSL's
// own (transformProgram: the same function compileTransform would build), written with its input into a directory of
// its own on the sandbox and run with node there. Its outcome comes back as a file. The sandbox's time is booked on the
// run's one ledger as an agent run's sandbox is (compute-cost.ts), and the claim's end, or its park, lets it go.

import { randomUUID } from "node:crypto";
import type { ComputerClient, DaemonMethods } from "@parcha/agentrun-computer";
import { type CodeNode, TRANSFORM_FILES, type TransformOutcome, transformProgram, WorkflowCodeError } from "@parcha/agentrun-dsl";
import { bookedIn, type Ledger } from "../paid-calls.js";
import { CODE_SANDBOX_ENV } from "../runnable.js";
import { CODE_NODE_FAILED_CODE, CodeNodesOff } from "./code-nodes-off.js";
import type { ClaimComputer } from "../workspace/computer-for-claim.js";
import type { Workspace } from "../workspace/workspace.js";

/** How long one code node's program may run on the sandbox. */
export const CODE_NODE_TIMEOUT_MS = 30_000;
/** The most a code node's input (its state and context, as JSON) or its outcome may be. */
export const CODE_NODE_MAX_BYTES = 8 * 1024 * 1024;
/** Each write or read of a file on the sandbox: under the daemon's 1 MiB request line once base64. */
const CHUNK_BYTES = 512 * 1024;
/** Where each node's directory is made on the sandbox. */
const CODE_ROOT = "/tmp/agentrun-code";
/** What node's exec is given: a PATH, nothing of the runner's. */
const CODE_ENV = { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" };

/** The DSL's runCode for a code node: the transform's value, or its error thrown. */
export type RunCode = (node: CodeNode, state: unknown, ctx: { readonly sop?: string; readonly label: string; readonly executionPath: string; readonly item?: unknown; readonly signal?: AbortSignal }) => Promise<unknown>;

export interface CodeSandbox {
  readonly runCode: RunCode;
  /** The sandbox's time booked up to now (ClaimComputer.settle), before the run's end or park is written. */
  settle(): Promise<void>;
  /** The sandbox let go, when one was claimed. */
  release(): Promise<void>;
}

/** A code node that did not run to an outcome on its sandbox (stopped at its time limit, no node, too large a state or
 *  result, a sandbox call that failed), in words that name it. Its code's own failure is the DSL's WorkflowCodeError. */
export class CodeNodeFailed extends Error {
  override name = "CodeNodeFailed";
  readonly code = CODE_NODE_FAILED_CODE;
}

/** The Workspace a folderless claim is given: it holds no folder, so nothing reads it (ClaimLaunch.folderless). A read
 *  of it is a bug, and fails loudly rather than reaching any folder of the runner's. */
export const NO_FOLDER: Workspace = new Proxy({} as Workspace, {
  get: (_target, key) => {
    if (key === "then") return undefined;
    throw new Error(`a folderless sandbox's claim read its Workspace (${String(key)})`);
  },
});

/**
 * The run's code sandbox. `claim` claims it (computerForClaim with a folderless sandbox setting), called once, at the
 * first code node; `ledger` is the run's one ledger for that node (its paid tool session and its park), under which the
 * lazy sandbox is made (it is made only inside one of the run's calls: paid-calls.ts inToolCall).
 */
export function codeSandbox(claim: () => Promise<ClaimComputer>, ledger: (call: string) => Ledger, { timeoutMs = CODE_NODE_TIMEOUT_MS, refused, failed }: { readonly timeoutMs?: number; readonly refused?: (error: CodeNodesOff) => void; readonly failed?: (error: CodeNodeFailed) => void } = {}): CodeSandbox {
  let claimed: Promise<ClaimComputer> | undefined;
  /** A run with no sandbox for its code nodes ends in words that say so (code_nodes_off), told to `refused` first. */
  const off = (label: string, why: string): CodeNodesOff => {
    const error = new CodeNodesOff(label, `This run's code nodes run in a sandbox, and the step "${label}" got none, so it did not run: ${why.replace(/[.!?]+$/, "")}.`);
    refused?.(error);
    return error;
  };
  const client = async (label: string): Promise<ComputerClient> => {
    let held: ClaimComputer;
    try {
      held = await (claimed ??= claim());
    } catch (error) {
      throw off(label, error instanceof Error ? error.message : String(error));
    }
    const computer = held.computer;
    if (computer?.kind !== "sandbox") throw off(label, `this server names no sandbox for code nodes (its operator sets ${CODE_SANDBOX_ENV})`);
    return computer.computer.client;
  };
  const runCode: RunCode = async (node, state, ctx) => {
    const label = ctx.label || node.label;
    const call = `code:${label}@${ctx.executionPath}`;
    // A node stopped short of an outcome is told to `failed` before it throws, so the run's end keeps its code and words.
    return bookedIn(ledger(call), () => ranOn(label, node, state, ctx)).catch((error: unknown) => {
      if (error instanceof CodeNodeFailed) failed?.(error);
      throw error;
    });
  };
  const ranOn = async (label: string, node: CodeNode, state: unknown, ctx: Parameters<RunCode>[2]): Promise<unknown> => {
    const own = await client(label);
    const said = <M extends keyof DaemonMethods>(method: M, params: DaemonMethods[M]["params"], doing: string) => daemonCall(own, method, params, ctx.signal, `code node "${label}" could not ${doing}`);
    const program = transformProgram(node.code);
    const input = Buffer.from(JSON.stringify({ state, ctx: { ...(ctx.sop === undefined ? {} : { sop: ctx.sop }) } }), "utf8");
    if (input.length > CODE_NODE_MAX_BYTES) throw new CodeNodeFailed(`code node "${label}" did not run: its state is ${input.length} bytes, over the ${CODE_NODE_MAX_BYTES} a code node is given.`);
    const dir = `${CODE_ROOT}/${randomUUID()}`;
    await said("files.mkdir", { path: dir, parents: true, mode: 0o700 }, "make its directory on the sandbox");
    try {
      await writeAll(said, `${dir}/${TRANSFORM_FILES.program}`, Buffer.from(program, "utf8"));
      await writeAll(said, `${dir}/${TRANSFORM_FILES.input}`, input);
      const ran = await said("exec.run", { argv: ["node", TRANSFORM_FILES.program], cwd: dir, env: CODE_ENV, timeoutMs, maxOutput: 16 * 1024 }, "run on the sandbox");
      if (ran.timedOut) throw new CodeNodeFailed(`code node "${label}" ran past ${Math.round(timeoutMs / 1000)} s and was stopped.`);
      if (ran.exitCode !== 0) {
        const stderr = Buffer.from(ran.stderr, "base64").toString("utf8").trim();
        if (ran.exitCode === 127 || /node: (command )?not found|no such file or directory.*node/i.test(stderr)) throw new CodeNodeFailed(`code node "${label}" did not run: this sandbox has no node (Node.js) to run it with.`);
        throw new CodeNodeFailed(`code node "${label}" failed on the sandbox (exit ${ran.exitCode ?? ran.signal ?? "unknown"})${stderr ? `: ${stderr.slice(-500)}` : "."}`);
      }
      const outcome = parseOutcome(await readAll(said, `${dir}/${TRANSFORM_FILES.output}`, label), label);
      // The code's own failure, in the words and class the DSL gives it when it runs one in process.
      if (!outcome.ok) throw new WorkflowCodeError(label, new Error(outcome.error));
      return outcome.undefined ? undefined : outcome.value;
    } finally {
      await own.call("files.remove", { path: dir, recursive: true }).catch(() => undefined);
    }
  };
  return {
    runCode,
    settle: async () => {
      const held = await claimed?.catch(() => undefined);
      await held?.settle?.();
    },
    release: async () => {
      const held = await claimed?.catch(() => undefined);
      await held?.release();
    },
  };
}

type Said = <M extends keyof DaemonMethods>(method: M, params: DaemonMethods[M]["params"], doing: string) => Promise<DaemonMethods[M]["result"]>;

/** One daemon call's value, or its error in words that name the node. */
async function daemonCall<M extends keyof DaemonMethods>(own: ComputerClient, method: M, params: DaemonMethods[M]["params"], signal: AbortSignal | undefined, lead: string): Promise<DaemonMethods[M]["result"]> {
  const answered = await own.call(method, params, signal ? { signal } : {});
  if (!answered.ok) throw new CodeNodeFailed(`${lead}: ${answered.error.message}`);
  return answered.value;
}

/** `bytes` written to `path` on the sandbox, a chunk at a time. */
async function writeAll(said: Said, path: string, bytes: Buffer): Promise<void> {
  if (bytes.length === 0) {
    await said("files.write", { path, data: "" }, "write its program");
    return;
  }
  for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
    const data = bytes.subarray(offset, offset + CHUNK_BYTES).toString("base64");
    await said("files.write", offset === 0 ? { path, data } : { path, data, append: true }, "write its program");
  }
}

/** The file at `path` on the sandbox, read a chunk at a time up to CODE_NODE_MAX_BYTES. */
async function readAll(said: Said, path: string, label: string): Promise<string> {
  const parts: Buffer[] = [];
  let read = 0;
  for (;;) {
    const chunk = await said("files.read", { path, offset: read, length: CHUNK_BYTES }, "read its result");
    if (chunk.size > CODE_NODE_MAX_BYTES) throw new CodeNodeFailed(`code node "${label}" gave a result of ${chunk.size} bytes, over the ${CODE_NODE_MAX_BYTES} a code node may give.`);
    const bytes = Buffer.from(chunk.data, "base64");
    parts.push(bytes);
    read += bytes.length;
    if (chunk.eof || bytes.length === 0) break;
  }
  return Buffer.concat(parts).toString("utf8");
}

/** The program's outcome file, read as TransformOutcome; anything else is the node's failure. */
function parseOutcome(text: string, label: string): TransformOutcome {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CodeNodeFailed(`code node "${label}" gave no result the runner could read.`);
  }
  const outcome = parsed as Partial<{ ok: boolean; error: unknown }>;
  if (outcome && outcome.ok === true) return parsed as TransformOutcome;
  if (outcome && outcome.ok === false && typeof outcome.error === "string") return parsed as TransformOutcome;
  throw new CodeNodeFailed(`code node "${label}" gave no result the runner could read.`);
}
