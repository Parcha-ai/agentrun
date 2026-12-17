// A Codex pane's keys (pane-secrets.ts) where its commands run. Codex runs every command in the sandbox: the model's
// through `codex exec-server` there, whose stdio the runner relays line by line (runner/codex-attach.ts
// bridgeConnection), and a person's own (a `!command`, a view's `command/exec`) through the session's front
// (runner/codex-front.ts `run`). Each gets what the pane's tool bridge gives the other CLIs' commands (pane-bridge.ts
// /exec): `agentrun-secret` found in the command (secret-command.ts secretExec), the keys it asks for in that one
// process's environment and the shell function before its script, a refusal printed in one line with nothing it asked
// run, and every value granted to the agent cut from what the command prints (screen-mask.ts byteMask), as `*`s of its
// length, before Codex, its model, its rollout or a person's TUI gets it.
//
// Codex's own file operations through exec-server (`fs/readFile`: an @-mentioned file, a patch's read) are not cut: a
// patch writes back what it read, and a cut there would write `*`s over the key.
import type { FrontCommand, FrontRun } from "../runner/codex-front.js";
import { until } from "../until.js";
import type { PaneGrant, PaneSecrets } from "./pane-secrets.js";
import { byteMask, commandMask, lineMask, streamMask } from "./screen-mask.js";
import { SECRET_PROGRAM, secretAsk, secretExec, shellQuote } from "./secret-command.js";

/** The most chunks of one process's stream kept as they were cut, so a read answering chunks Codex was already sent
 *  answers them as sent. An older chunk read again is answered as `*`s. */
const KEPT = 4096;

/** How long a process's cut chunks are kept after it closes: Codex may still read them. */
const KEPT_MS = 60_000;

type Json = Record<string, unknown>;
const objectOf = (value: unknown): Json | undefined => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined);
const parse = (frame: string): Json | undefined => {
  try {
    return objectOf(JSON.parse(frame));
  } catch {
    return undefined;
  }
};

/** How long the relay waits for the pane's keys to answer a command's grant: every frame after it waits as long. */
export const GRANT_MS = 30_000;

/** Where a shell command's script is in `argv` (`<shell> -c <script>`: `bash -lc` where the sandbox's shell is bash,
 *  `/bin/sh -c` where it is sh, as a hosted box's is; after `env -u NAME …`, as the front runs a view's command that
 *  unsets variables), and whether its shell is bash; else undefined. */
function shellScript(argv: readonly string[]): { at: number; bash: boolean } | undefined {
  let at = 0;
  if (argv[0] === "env") for (at = 1; argv[at] === "-u" && at + 1 < argv.length; at += 2);
  const shell = /(^|\/)(bash|dash|sh)$/.exec(argv[at] ?? "")?.[2];
  return shell && argv.length === at + 3 && /^-[a-z]*c[a-z]*$/.test(argv[at + 1]!) ? { at: at + 2, bash: shell === "bash" } : undefined;
}

/** A pane's automatic connection and any keys requested with `agentrun-secret`. A plain command keeps its argv.
 *  Undefined when neither applies. */
async function secretArgv(argv: readonly string[], secrets: PaneSecrets | undefined, signal?: AbortSignal, deadline?: number): Promise<({ argv: string[] } & Partial<PaneGrant>) | { refused: string } | undefined> {
  const ask = secretAsk(argv.join(" "));
  if (!ask && !secrets?.tokenInBox) return undefined;
  const script = ask && shellScript(argv);
  if (ask && !script) return { refused: `${SECRET_PROGRAM}: it runs in a shell command (sh -c or bash -c), not as ${argv[0]}'s argument` };
  const asked = await secretExec(script ? argv[script.at]! : "", secrets, signal, deadline);
  if (!asked || "refused" in asked) return asked;
  const { prelude, ...grant } = asked;
  // Plain commands (even a program with no shell) need only the env. Keep the exact argv that Codex sent.
  if (!script) return { argv: [...argv], ...grant };
  // The shell function is named agentrun-secret, a name sh (dash) takes for no function: the command runs under bash,
  // which every sandbox has (the pane's tool bridge runs its commands with it), and keeps its flags.
  const shell = script.at - 2;
  const run = argv.map((arg, i) => (i === script.at ? prelude + arg : i === shell && !script.bash ? "/bin/bash" : arg));
  return { argv: run, ...grant };
}

/** Check queued grants under the claim, then decide the whole batch synchronously at the write. An empty
 *  frame means the relay answered Codex directly, without starting a process in the sandbox. */
export type QueuedFrame = {
  readonly check?: PaneGrant["recheck"];
  deliver(current: boolean, reply?: (line: string) => void): string;
};

/** The relay's two directions between Codex and its exec-server (runner/codex-attach.ts bridgeConnection). */
export type CodexRelay = {
  /** A frame from Codex, as it goes on to exec-server: a `process/start` whose command uses `agentrun-secret` is granted
   *  (the keys in its `env`, the shell function before its script) or refused (the process prints the refusal and ends
   *  2; nothing it asked runs). The caller sends frames on in the order they came, each after the one before. */
  inbound(frame: string): Promise<string>;
  /** Resolve the keys now. For a queued frame, make the delivery decision only at the guarded sandbox write. */
  prepare(frame: string): Promise<QueuedFrame>;
  /** A frame from exec-server, as it goes on to Codex: each chunk of a process's output, in a `process/output` or a
   *  `process/read` answer, cut of every value granted to the agent. */
  outbound(frame: string): string;
};

export function codexRelay(secrets: PaneSecrets | undefined, grantMs = GRANT_MS): CodexRelay {
  const values = () => secrets?.shown() ?? [];
  const maskError = lineMask(values);
  // A read's request id, to its process: its answer names none.
  const reads = new Map<string, string>();
  // Match each stream and their interleaving once per process. Replay a notification's cut bytes on a read
  // without feeding them to either matcher twice.
  const history = () => ({ last: -Infinity, cut: new Map<number, string>() });
  const output = () => ({ mask: commandMask(values), stdout: history(), stderr: history() });
  const processes = new Map<string, ReturnType<typeof output>>();
  // A locally refused process can be read again just like a process that exited in the sandbox.
  const refusals = new Map<string, { seq: number; stream: string; chunk: string }>();
  const cut = (processId: string, stream: unknown, seq: unknown, chunk: string): string => {
    let process = processes.get(processId);
    if (!process) processes.set(processId, (process = output()));
    const channel = stream === "stderr" ? "stderr" : "stdout";
    const held = process[channel];
    const bytes = Buffer.from(chunk, "base64");
    // No seq (not exec-server's frame): cut in the order it came, with nothing to answer again.
    if (typeof seq !== "number") return process.mask(bytes, channel).toString("base64");
    const kept = held.cut.get(seq);
    if (kept !== undefined) return kept;
    // A chunk older than one already cut, its cut form no longer kept: all `*`s, since a value split across it and the
    // chunk before can't be found without that chunk.
    if (seq <= held.last) return Buffer.alloc(bytes.length, "*").toString("base64");
    held.last = seq;
    const out = process.mask(bytes, channel).toString("base64");
    held.cut.set(seq, out);
    if (held.cut.size > KEPT) held.cut.delete(held.cut.keys().next().value!);
    return out;
  };
  const closed = (processId: string) => {
    setTimeout(() => {
      processes.delete(processId);
      refusals.delete(processId);
    }, KEPT_MS).unref();
  };
  return {
    async inbound(frame) {
      const prepared = await this.prepare(frame);
      const current = await prepared.check?.();
      return prepared.deliver(current?.() ?? true);
    },
    async prepare(frame) {
      const asSent = { deliver: () => frame };
      if (!secrets?.tokenInBox && !frame.includes(SECRET_PROGRAM) && !(secrets && frame.includes('"process/read"'))) return asSent;
      const message = parse(frame);
      const params = objectOf(message?.params);
      if (!message || !params) return asSent;
      if (message.method === "process/read" && message.id !== undefined && typeof params.processId === "string") {
        const processId = params.processId;
        return { deliver(_current, reply) {
          const chunk = refusals.get(processId);
          if (chunk && reply) {
            const chunks = typeof params.afterSeq === "number" && params.afterSeq >= chunk.seq ? [] : [chunk];
            reply(JSON.stringify({ id: message.id, result: { chunks, nextSeq: 4, exited: true, exitCode: 2, closed: true, failure: null, sandboxDenied: false } }));
            return "";
          }
          reads.set(JSON.stringify(message.id), processId);
          return frame;
        } };
      }
      const argv = params.argv;
      if (message.method !== "process/start" || !Array.isArray(argv) || !argv.every((arg): arg is string => typeof arg === "string")) return asSent;
      // Never throws, and answers by the deadline: the relay sends each frame on after the one before, so a failure or a
      // grant still unanswered is this command's refusal (an answer after that is not used).
      // The grant is told when its command is refused, so an answer after that gives no value and is audited as refused.
      let timer: NodeJS.Timeout | undefined;
      const refusedAt = new AbortController();
      const deadline = performance.now() + grantMs;
      const expired = { refused: `${SECRET_PROGRAM}: this pane's keys did not answer in ${grantMs < 1000 ? `${grantMs} ms` : `${grantMs / 1000} s`}; run the command again` };
      const late = new Promise<typeof expired>((resolve) => {
        timer = setTimeout(() => (refusedAt.abort(), resolve(expired)), grantMs);
      });
      const asked = secretArgv(argv, secrets, refusedAt.signal, deadline).catch(() => ({ refused: `${SECRET_PROGRAM}: this pane's keys could not be read` }));
      const got = await Promise.race([asked, late]).finally(() => clearTimeout(timer));
      if (!got) return asSent;
      const refuse = (words: string) => {
        const argv = ["/bin/sh", "-c", `printf '%s\\n' ${shellQuote(streamMask(values)(words))}; exit 2`];
        return JSON.stringify({ ...message, params: { ...params, argv } });
      };
      if ("refused" in got) {
        const reason = performance.now() >= deadline ? expired.refused : got.refused;
        return { deliver: () => refuse(reason) };
      }
      const started = JSON.stringify({ ...message, params: { ...params, argv: got.argv, env: { ...objectOf(params.env), ...got.env } } });
      return {
        async check(readKey) {
          const remaining = Math.ceil(deadline - performance.now());
          if (!got.recheck || remaining <= 0) return () => true; // deliver checks the clock again.
          return until(got.recheck(readKey), AbortSignal.timeout(remaining)).catch(() => () => false);
        },
        deliver(current, reply) {
          // The timer may still be queued, or a prior write may have held this frame past the deadline.
          const inTime = performance.now() < deadline;
          got.audit?.(current && inTime ? got.env : undefined, current ? undefined : "the 1Password connection could not be confirmed at dispatch");
          if (current && inTime) return started;
          const processId = params.processId;
          if (current || !reply) return refuse(expired.refused);
          if (typeof processId !== "string") {
            reply(JSON.stringify({ id: message.id, error: { code: -32602, message: expired.refused } }));
            return "";
          }
          // Match exec-server's exit-2 refusal locally. No part of the stale request goes to the sandbox.
          const chunk = { seq: 1, stream: "stdout", chunk: Buffer.from(streamMask(values)(expired.refused) + "\n").toString("base64") };
          refusals.set(processId, chunk);
          reply(JSON.stringify({ id: message.id, result: { processId, sandboxType: "none" } }));
          reply(JSON.stringify({ method: "process/output", params: { processId, ...chunk } }));
          reply(JSON.stringify({ method: "process/exited", params: { processId, seq: 2, exitCode: 2, sandboxDenied: false } }));
          reply(JSON.stringify({ method: "process/closed", params: { processId, seq: 3 } }));
          return "";
        },
      };
    },
    outbound(frame) {
      if (!secrets) return frame;
      const message = parse(frame);
      if (!message) return maskError(frame);
      const params = objectOf(message.params);
      if (message.method === "process/closed" && typeof params?.processId === "string") {
        closed(params.processId);
        return maskError(frame);
      }
      if (message.method === "process/output" && params && typeof params.processId === "string" && typeof params.chunk === "string") {
        if (!values().length) return frame;
        const chunk = cut(params.processId, params.stream, params.seq, params.chunk);
        return chunk === params.chunk ? frame : JSON.stringify({ ...message, params: { ...params, chunk } });
      }
      if (message.method !== undefined || message.id === undefined) return frame;
      const read = JSON.stringify(message.id);
      const processId = reads.get(read);
      reads.delete(read);
      // A failed start can echo its input, including env, outside the base64 output stream.
      if (message.error !== undefined) return maskError(frame);
      const result = objectOf(message.result);
      if (processId === undefined || !result || !Array.isArray(result.chunks) || !values().length) return frame;
      let changed = false;
      const chunks = result.chunks.map((item) => {
        const one = objectOf(item);
        if (!one || typeof one.chunk !== "string") return item;
        const chunk = cut(processId, one.stream, one.seq, one.chunk);
        if (chunk !== one.chunk) changed = true;
        return { ...one, chunk };
      });
      return changed ? JSON.stringify({ ...message, result: { ...result, chunks } }) : frame;
    },
  };
}

/** Only the lookup races the command's clock. Once dispatched the box owns the remaining timeout and
 *  an interrupted call can have an unknown outcome. Undefined means time ran out before dispatch. */
async function frontCommand(command: FrontCommand, secrets: PaneSecrets | undefined): Promise<(FrontCommand & { audit?: PaneGrant["audit"] }) | { refused: string } | undefined> {
  if (!secrets?.tokenInBox && !command.argv.some((word) => word.includes(SECRET_PROGRAM))) return command;
  const { signal, timeoutMs = GRANT_MS } = command;
  if (timeoutMs <= 0) return undefined;
  const deadline = performance.now() + timeoutMs;
  const timeout = new AbortController();
  const stops = [timeout.signal];
  if (signal) stops.push(signal);
  if (secrets?.tokenInBox) stops.push(secrets.tokenInBox);
  const active = AbortSignal.any(stops);
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  try {
    // A shared lease read may finish later. Stop waiting now and tell the grant to refuse a late answer.
    active.throwIfAborted();
    const got = await until(secretArgv(command.argv, secrets, active, deadline), active);
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) {
      if (got && !("refused" in got)) got.audit?.(undefined);
      return undefined;
    }
    if (!got) return command;
    if ("refused" in got) return got;
    return {
      ...command, argv: got.argv,
      ...(got.audit ? { audit: got.audit } : {}),
      ...(remaining < command.timeoutMs ? { timeoutMs: remaining } : {}),
      ...(got.env ? { env: { ...command.env, ...got.env } } : {}),
    };
  } catch (error) {
    if (timeout.signal.aborted || performance.now() >= deadline) return undefined;
    if (secrets?.tokenInBox?.aborted) return { refused: `${SECRET_PROGRAM}: the pane has ended` };
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** The front's `run` (a person's `!command`, a view's `command/exec`), with `agentrun-secret` granted or refused as the
 *  relay does it, and every value granted to the agent cut from both of its streams. A refused command is not run. */
export function secretRun(run: (command: FrontCommand, dispatched: () => void) => ReturnType<FrontRun>, secrets: PaneSecrets | undefined): FrontRun {
  const values = () => secrets?.shown() ?? [];
  const shown = (text: string) => byteMask(values)(Buffer.from(text, "utf8")).toString("utf8");
  return async (command) => {
    try {
      const got = await frontCommand(command, secrets);
      command.signal?.throwIfAborted();
      if (!got) return { exitCode: null, stdout: "", stderr: "", timedOut: true };
      if ("refused" in got) return { exitCode: 2, stdout: shown(`${got.refused}\n`), stderr: "", timedOut: false };
      secrets?.tokenInBox?.throwIfAborted();
      // Acquiring the box can still fail. Record the grant at the sandbox call, even if its result is lost.
      const { audit, ...ready } = got;
      let pending = audit;
      const dispatched = () => {
        pending?.(ready.env);
        pending = undefined;
      };
      const ran = await run(ready, dispatched);
      dispatched(); // A completed call also confirms dispatch for runners without a handoff callback.
      if (!values().length) return ran;
      // The front sends each stream to command/exec and joins stdout then stderr for a !command.
      const mask = commandMask(values);
      const stdout = mask(Buffer.from(ran.stdout), "stdout").toString();
      const stderr = mask(Buffer.from(ran.stderr), "stderr").toString();
      return { ...ran, stdout, stderr };
    } catch (error) {
      // Preserve typed failures such as CommandOutcomeUnknown unless the message itself needs masking.
      const message = error instanceof Error ? error.message : String(error);
      const safe = shown(message);
      if (safe !== message) throw new Error(safe);
      throw error;
    }
  };
}
