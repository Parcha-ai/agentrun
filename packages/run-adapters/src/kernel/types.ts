// The kernel the harness code runs on: the slice of a durable driver's interface it calls, implemented over AgentRun's
// own SessionStore (drive.ts). Written for AgentRun; no longer pinned to vercel-labs/durable-harness's types (its
// process files, now AgentRun's own, read EffectRecord's fields as that file named them; see NOTICE).
import type { EditHunk, JsonValue, NestedCalls, SessionWriter, ToolImage } from "../types.js";

export type ReplayPolicy = "safe" | "never";
export type SubmissionKind = "prompt" | "steer" | "followUp" | "withdraw";

/** One input a person sent the session, as the host recorded it. */
export interface Submission {
  id: string;
  kind: SubmissionKind;
  /** What the person sent. In the session's state (foldSession), a prompt or follow-up after `carry` withdraws holds
   *  their words first (drive.ts `carrying`); the record keeps the person's own. */
  text?: string;
  /** For a withdraw: the submission it withdraws. */
  target?: string;
  /** For a withdraw of a prompt or follow-up: its text stays in the conversation, carried into the next prompt or
   *  follow-up, whose `text` in the session's state (foldSession) holds it first, pending or placed. A person's stop
   *  withdraws this way (settleTurn): what they asked is kept, never run on its own. */
  carry?: true;
  /** For a `carry` withdraw of a placed prompt or follow-up its CLI never recorded (process/settle.ts `unsent`):
   *  its text is carried as an unplaced one's is, and it stays placed, so nothing sends it on its own. */
  unsent?: true;
  /** For a `carry` withdraw: withdrawn as a stopped one is, and its words not carried. Its sender is told instead. */
  unquoted?: true;
  /** Who wrote it when the person did not, as the host named it (AdapterSession.send). Absent: the person's own, or a
   *  record of before a harness kept it. */
  origin?: { readonly [key: string]: unknown };
  receivedAt: Date;
}

export type EffectStatus = "pending" | "running" | "completed" | "failed";

export interface EffectError {
  message: string;
  /** The effect's drive went away before it reported an outcome: it may or may not have taken effect. */
  interrupted?: boolean;
  /** `message` is what the host knows of an interrupted one's end (OpenDriveOptions.cutWords), in the host's own words. */
  known?: true;
  /** What it reported before it was interrupted. */
  partial?: unknown[];
}

/** One effect as the session's records hold it: its intent, then at most one outcome. */
export interface EffectRecord {
  key: string;
  stepId: string;
  name: string;
  replay: ReplayPolicy;
  input: unknown;
  status: EffectStatus;
  output?: unknown;
  error?: EffectError;
  /** 0 for the first run; one more each time a `safe` effect a crash cut off is run again. */
  attempt: number;
  startedAt?: Date;
  /** Submissions this effect placed: taken out of `pending()` at its intent. */
  placed: string[];
}

/** The session as its records fold. */
export interface SessionState {
  runId: string;
  status: "running";
  submissions: Submission[];
  placed: Set<string>;
  withdrawn: Set<string>;
  /** By key: the first intent for a key wins. */
  effects: Map<string, EffectRecord>;
  /** In the order their intents were written. */
  effectOrder: EffectRecord[];
}

export interface EffectOptions {
  name: string;
  replay: ReplayPolicy;
  input: unknown;
  placed?: string[];
}

export interface EffectIO {
  signal: AbortSignal;
  progress(chunk: unknown): void;
  stepId: string;
}

/** A blob store for records too large to keep inline: pieces of text, content-addressed, kept in the session's own
 *  records, written through its writer. */
export interface KernelWorld {
  readonly store: SessionWriter;
}

/** What a copied harness drive gets: its session's state, effects that run at most once (or again, when `safe`, after a
 *  crash), its pending input, and its signal. One drive holds a session at a time: its writer is fenced once a newer
 *  drive opens, and the stale drive's next write is a `Restart`. */
export interface DriveContext {
  readonly runId: string;
  readonly world: KernelWorld;
  /** The session's folded state: one object, updated in place by each append (and replaced by `refresh`), not a
   *  snapshot. Read what you need from it before an await; a value kept across one sees the appends made meanwhile. */
  state(): SessionState;
  effect<T>(key: string, options: EffectOptions, fn: (io: EffectIO) => Promise<T>): Promise<T>;
  isMemoized(key: string): boolean;
  pending(): Submission[];
  /** Re-folds this drive's records; it reads nothing. This drive is the session's only writer (a newer `open` fences
   *  it), and door input is already folded by `submit`, which also wakes `onHint`. A fenced drive learns it on its
   *  next append, not here. */
  refresh(): Promise<void>;
  live(event: unknown): void;
  /** Called when new input may be waiting (a submission was recorded through this drive); returns the unsubscribe. */
  onHint?(listener: (hint: { eventType: "hook_received" | "reconnect" }) => void): () => void;
  readonly signal: AbortSignal;
  halt?(reason: unknown): void;
  /** How many times this session's drive has been rebuilt in this process (0 first). */
  readonly attempt: number;
  /** When this drive must have let go, on Date.now()'s clock, if it has a deadline. */
  readonly deadline?: number;
  /** The session writer's cut of a record's data (SessionWriter.cut), for a native journal on this drive. */
  cut?(data: unknown): unknown;
}

/** A tool the host runs for the harness, as the copied tool bridge calls it. */
export interface HostTool<Input = any> {
  name: string;
  label?: string;
  description: string;
  inputSchema: object;
  replay: ReplayPolicy;
  /** It only calls the session's other tools, each a call of its own (HostToolIO `nested`): the bridge writes no effect
   *  of its own for it, so a crash leaves it to run again, its nested calls answered from their records. */
  nests?: true;
  /** Callable by name (a nested call) but never listed to the model (the bridge leaves it out of `tools`). */
  deferred?: true;
  /** Its answer: the text, or the text with the images it shows. Recorded as the call's outcome, so a call answered
   *  from the record answers with the same images. */
  execute(input: Input, io: HostToolIO): Promise<string | ToolOutput>;
}

/** A tool's answer with images, its value where it gives one (a computer tool's: what a script reads), and an edit's
 *  hunks (HostTool `hunks`). */
export interface ToolOutput {
  text: string;
  images?: readonly ToolImage[];
  structured?: JsonValue;
  hunks?: EditHunk[];
}

export interface HostToolIO {
  signal: AbortSignal;
  progress(chunk: unknown): void;
  ctx: DriveContext;
  stepId?: string;
  /** For a tool that `nests`: the session's other tools by their names on the bridge, each call one of its own. */
  nested?: NestedCalls;
}

export type { JsonValue };
