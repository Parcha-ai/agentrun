// The computer call channel: how a server sends a run's computer one protocol call, from any server process. The server
// writes a `computer_call` row; the runner that holds the run runs the call on the run's computer (runner/computer-
// channel.ts), behind a person's hold as the agent's own calls are, and the journal commit that writes the call's record
// takes the row with the call's answer. The server reads that answer once (Store.answerOf). Nothing is kept in a
// server's memory, so any server answers the same.
//
// A write wakes its reader in this process (Store.watchCommands): the runner beside the server hands the row on at once,
// and the server reads the answer as soon as it is in. A runner in another process finds the row at its next command
// poll, and the server finds its answer at its own (CHANNEL_POLL_MS).
//
// The journal contract (the runner writes it; the server's hold reads it, computer-held.ts):
//   computer.call, `{ by, at, method, ok, ms, code?, steps?, expect? }`: row `by`'s call, as computer-calls.ts records one:
//     never a param's value, never the answer's bytes.
// The row: computer_call `{ method, params, answers: false }`, `params` the call's params as one JSON text (a call answers
// no park: it never wakes a parked run).
//
// POST /v2/runs/{id}/computer/call is the owner's door to it (computer-held-routes.ts); another door, such as an MCP
// route, calls callComputer the same way.
import type { InputIssue } from "./errors.js";
import { seal, unseal } from "./sealing.js";
import { ApiError } from "./errors.js";
import { RunFinal, type Store } from "./store/index.js";
import { unknownFields } from "./validate.js";
import { BODY_FIELDS } from "./body-fields.js";

/** The command row kind the server writes. */
export const COMPUTER_CALL = "computer_call";
/** The journal entry kind the runner commits for each call. */
export const CALL_KIND = "computer.call";
/** A server's wait for a process exit. Only an owner's call counts as activity on a held computer. */
export const PROCESS_WATCH = "computer.process_watch";

/** The longest a call that names no time of its own runs on the computer, a wait for a person's hand-back included,
 *  before the runner ends it (callBudgetMs). */
export const CALL_MS = 120_000;
/** The time on top of an exec.run's or a process.wait's own timeoutMs for its answer to come back (callBudgetMs). */
export const CALL_GRACE_MS = 15_000;
/** The longest any one call runs (callBudgetMs). Longer work is process.start, then process.wait calls. */
export const CALL_MAX_MS = 30 * 60_000;

/** The methods whose params name how long the call itself runs, as timeoutMs. */
const TIMED_METHODS: ReadonlySet<string> = new Set(["exec.run", "process.wait"]);

/** How long `call` runs on the channel: the server waits this long for its answer (after a runner takes its row), and the
 *  runner cuts it here (runner/adapter-loop.ts). An exec.run or a process.wait runs its own timeoutMs and CALL_GRACE_MS,
 *  never less than CALL_MS and at most CALL_MAX_MS; any other call, or one whose timeoutMs is not a finite number 0 or
 *  more, runs CALL_MS. */
export function callBudgetMs(call: ComputerCall): number {
  const asked = TIMED_METHODS.has(call.method) ? call.params?.timeoutMs : undefined;
  if (typeof asked !== "number" || !Number.isFinite(asked) || asked < 0) return CALL_MS;
  return Math.min(CALL_MAX_MS, Math.max(CALL_MS, asked + CALL_GRACE_MS));
}
/** How long the server waits for a runner to take a call's row, on top of the call's own time. */
export const TAKE_MS = 60_000;
/** How often the server reads a call's row when no wake comes (a runner in another process). */
export const CHANNEL_POLL_MS = 250;

/** Methods accepted by the generic computer call route and the corresponding runner channel. */
export const CHANNEL_METHODS: readonly string[] = [
  "apps.install", "apps.launch", "apps.list", "apps.terminate", "deadline.extend", "exec.run", "files.list", "files.mkdir",
  "files.move", "files.read", "files.remove", "files.stat", "files.write", "hello", "input.actions", "mount.sync", "ping", "process.list",
  "process.read", "process.resize", "process.signal", "process.start", "process.wait", "process.write", "screen.read", "screen.shot",
  "screen.watch", "tar.pull.begin", "tar.pull.end", "tar.pull.read", "tar.push.begin", "tar.push.end", "tar.push.write", "ui.act", "ui.observe",
];

/** The full protocol in spec/computer/protocol.json. Only the permissioned embedded tool can submit a Wasm
 *  program, with the run's file and microphone event checks. A generic call cannot submit one directly. */
export const PROTOCOL_METHODS: readonly string[] = [...CHANNEL_METHODS, "wasm.run"];

/** The channel's one call that is no protocol method: a port of the run's computer opened through its provider's tunnel
 *  (ClaimComputer.port), params `{ port }`, answered `{ url, auth }`. The runner runs it on the provider, never on the
 *  computer (runner/computer-channel.ts); only POST /computers/held/{id}/ports sends it (computer-ports.ts), and the
 *  call route refuses it as no protocol method. */
export const PORT_OPEN = "port.open";

/** A call's answer, the computer's own: the method's result, or its error as the protocol gives it. */
export type ComputerAnswer = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: { readonly code: string; readonly message: string; readonly data?: unknown } };

/** One call: a protocol method and its params. `sealed_as`: the caller's name for this call, when its params are to be
 *  kept sealed in the store (rowParams). */
export type ComputerCall = { readonly method: string; readonly params: Record<string, unknown>; readonly sealed_as?: string };

/** The most characters a call's `sealed_as` has. */
export const SEALED_AS_MAX = 200;
/** What a call's `sealed_as` is made of: printable ASCII with no space. The name stands in the row as it came, and the
 *  row is read as JSON when the call settles, where an escaped NUL or half of a surrogate pair is refused. */
export const SEALED_AS_PATTERN = `^[!-~]{1,${SEALED_AS_MAX}}$`;
const SEALED_AS = new RegExp(SEALED_AS_PATTERN, "u");
/** What a sealed call's params are bound to: its run, its method and the caller's name for it, so one call's params never
 *  open as another's. */
const sealedFor = (runId: string, method: string, name: string): string => JSON.stringify(["computer_call", runId, method, name]);

/** A row's params as the server seals them: `{ sealed_as, sealed }` in place of the JSON text. */
type SealedParams = { readonly sealed_as: string; readonly sealed: string };

/** `call`'s params as its row holds them: one JSON text, or that text sealed under the server's seal key when the call
 *  names `sealed_as`. With no key it is refused, never written plain. */
function rowParams(runId: string, call: ComputerCall, sealKey: Buffer | undefined): string | SealedParams {
  const text = JSON.stringify(call.params ?? {});
  if (call.sealed_as === undefined) return text;
  if (!sealKey) throw new ApiError("unavailable", "this server cannot keep a call's params sealed: the call was not sent");
  return { sealed_as: call.sealed_as, sealed: seal(sealKey, Buffer.from(text, "utf8"), sealedFor(runId, call.method, call.sealed_as)).toString("base64") };
}

/** Run `runId`'s computer_call row as its runner hands it to the run's loop: a sealed one's params opened under the
 *  runner's seal key, any other as it is. Refused in words when they do not open for this run, method and name. */
export function openedCall<Row extends { readonly kind: string; readonly body: unknown }>(runId: string, row: Row, sealKey: Buffer | undefined): Row | { readonly refused: string } {
  const body = row.kind === COMPUTER_CALL ? (row.body as { method?: unknown; params?: unknown } | null) : null;
  if (!body || typeof body.params !== "object" || body.params === null) return row;
  const { sealed_as, sealed } = body.params as Partial<SealedParams>;
  try {
    if (!sealKey || typeof body.method !== "string" || typeof sealed_as !== "string" || typeof sealed !== "string") throw new Error("not a sealed call");
    return { ...row, body: { ...body, params: unseal(sealKey, Buffer.from(sealed, "base64"), sealedFor(runId, body.method, sealed_as)).toString("utf8") } };
  } catch {
    return { refused: "The call's sealed params did not open, so the call was not run." };
  }
}

/** A call body's issues: `method` one of CHANNEL_METHODS, `params` an object and `sealed_as` a short plain name when given, no
 *  other field. */
export function callIssues(body: Record<string, unknown>): InputIssue[] {
  const issues = unknownFields(body, BODY_FIELDS.callRunComputer);
  if (typeof body.method !== "string" || !CHANNEL_METHODS.includes(body.method)) {
    issues.push({ field: "method", reason: body.method === undefined ? "missing" : "not_an_option", message: `method is one of the computer call channel's methods: ${CHANNEL_METHODS.join(", ")}` });
  }
  if (body.params !== undefined && (typeof body.params !== "object" || body.params === null || Array.isArray(body.params))) {
    issues.push({ field: "params", reason: "wrong_type", message: "params is an object: the method's params" });
  }
  if (body.sealed_as !== undefined && (typeof body.sealed_as !== "string" || !SEALED_AS.test(body.sealed_as))) {
    issues.push({ field: "sealed_as", reason: "wrong_type", message: `sealed_as is a text of 1 to ${SEALED_AS_MAX} printable ASCII characters with no space: the call's name, when its params are to be kept sealed` });
  }
  return issues;
}

/** The slice of the store the channel reads and writes. */
export type ChannelStore = Pick<Store, "command" | "commands" | "runs" | "answerOf" | "watchCommands">;

/** A test's own waits: how often the server reads the row with no wake, and how long it waits for a runner to take it.
 *  `sealKey`: the server's seal key, for a call that names `sealed_as`. */
export type ChannelOptions = { readonly pollMs?: number; readonly takeMs?: number; readonly sealKey?: Buffer };

/** Resolves at run `runId`'s next answered wake, or after `ms`; one per wait. */
function wakes(store: ChannelStore, runId: string): { next(ms: number): Promise<void>; close(): void } {
  let poke: (() => void) | undefined;
  let woke = false;
  const unwatch = store.watchCommands((event) => {
    if (event.runId !== runId || event.what !== "answered") return;
    woke = true;
    poke?.();
  });
  return {
    next: (ms) => {
      if (woke) {
        woke = false;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        const timer = setTimeout(done, Math.max(0, ms));
        function done(): void {
          clearTimeout(timer);
          poke = undefined;
          woke = false;
          resolve();
        }
        poke = done;
      });
    },
    close: unwatch,
  };
}

/**
 * Writes row `command` for run `runId` and waits for its runner to deal with it: taken (with the row's id, so its answer
 * can be read), or refused in the runner's words (409 computer_not_live). 409 too when the run ended before the write;
 * 503 when no runner dealt with it within `waitMs`. The channel's write, and a held computer's start and release
 * (computer-held-routes.ts).
 */
export async function sendRow(store: ChannelStore, runId: string, command: { kind: string; body: unknown }, waitMs: number, pollMs: number = CHANNEL_POLL_MS): Promise<number> {
  // Watched before the write, so an answer that lands before the first read still wakes the wait.
  const wait = wakes(store, runId);
  try {
    let row;
    try {
      row = await store.command(runId, command);
    } catch (error) {
      if (error instanceof RunFinal) throw new ApiError("computer_not_live", `run ${runId} ended, and its computer was let go with it`);
      throw error;
    }
    const deadline = Date.now() + waitMs;
    for (;;) {
      const now = (await store.commands(runId, row.id - 1)).find((one) => one.id === row.id);
      if (now?.refused !== null && now?.refused !== undefined) throw new ApiError("computer_not_live", now.refused);
      if (now?.takenAt !== null && now?.takenAt !== undefined) return row.id;
      const left = deadline - Date.now();
      if (left <= 0) throw new ApiError("unavailable", `run ${runId}'s runner did not take the row in time: is a runner up?`);
      await wait.next(Math.min(pollMs, left));
    }
  } finally {
    wait.close();
  }
}

/**
 * Sends run `runId`'s computer one call and answers what the computer answered. 404 for no such run; 409
 * computer_not_live when the run is not running (queued, parked, over) or its runner refused the call (no computer that
 * takes calls, its computer let go), in the runner's words; 503 when no runner took the row in time. A call that fails
 * on the computer is still an answer: `{ ok: false, error }`.
 */
export async function callComputer(store: ChannelStore, runId: string, call: ComputerCall, options: ChannelOptions & { watchExit?: boolean } = {}): Promise<ComputerAnswer> {
  const run = await store.runs.get(runId);
  if (!run) throw new ApiError("not_found", `no run ${runId}`);
  if (run.state !== "running") throw new ApiError("computer_not_live", `run ${runId}'s computer is not up now: the run is ${run.state}`);
  // The params as one JSON text: the store never reads into them, and a string Postgres's jsonb refuses (an escaped NUL, a
  // lone surrogate) is only escaped text inside it, so the row settles (store/dialect.ts settledBody) whatever was typed.
  const id = await sendRow(store, runId, { kind: COMPUTER_CALL, body: { method: call.method, ...(options.watchExit ? { watchExit: true } : {}), params: rowParams(runId, call, options.sealKey), answers: false } }, (options.takeMs ?? TAKE_MS) + callBudgetMs(call), options.pollMs);
  const answer = await store.answerOf(runId, id);
  return (answer?.value as ComputerAnswer | undefined) ?? { ok: false, error: { code: "gone", message: "the call's answer was already read" } };
}
