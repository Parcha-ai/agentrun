// A Codex pane's keys (pane-secrets.ts) where its commands run. Codex runs every command in the sandbox: the model's
// through `codex exec-server` there, whose stdio the runner relays line by line (runner/codex-attach.ts
// bridgeConnection), and a person's own (a `!command`, a view's `command/exec`) through the session's front
// (runner/codex-front.ts `run`). Each gets what the pane's tool bridge gives the other CLIs' commands (pane-bridge.ts
// /exec): `agentrun-secret` found in the command (secret-command.ts secretExec), the keys it asks for in that one
// process's environment and the shell function before its script, a refusal printed in one line with nothing it asked
// run, and every value granted to the agent cut from what the command prints (screen-mask.ts byteMask), as `*`s of its
// length, before Codex, its model, its rollout or a person's TUI gets it.
//
// A run launched with `github: "operator"` (runner/operator-github.ts) gets its operator's GitHub token the same way the
// pane's tool bridge hands it to the other CLIs' commands: each command Codex starts and each command a person runs is
// handed the token's variables (GH_TOKEN, no prompts, git's credential helper as GIT_CONFIG_* entries) in that one
// process's environment. A command that asks for GH_TOKEN by name gets that key instead. Both values are cut from what
// any command prints. The token is added to the frame on its way to exec-server, never to the frame
// Codex sent or to its own environment, and never to a file, an argv, $HOME or a git config. A refused command gets none.
// The pane gets no `github` under a bash policy (pane-loop.ts), so such a pane's commands get none either.
//
// Codex's own file operations through exec-server (`fs/readFile`: an @-mentioned file, a patch's read) are not cut: a
// patch writes back what it read, and a cut there would write `*`s over the key.
import type { FrontCommand, FrontRun } from "../runner/codex-front.js";
import type { PaneGithub } from "../runner/pane-bridge.js";
import { until } from "../until.js";
import { type GrantChange, grantGuard, type GrantGuard, GRANTS_PAGE, type GrantStatus, INTERRUPTED, type PaneGrant, type PaneSecrets, STALE_CONNECTION, StaleGrant } from "./pane-secrets.js";
import { byteMask, commandMask, completedMask, lineMask, streamMask } from "./screen-mask.js";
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

const expiredMessage = (ms: number) => `${SECRET_PROGRAM}: this pane's keys did not answer in ${ms < 1000 ? `${ms} ms` : `${ms / 1000} s`}; run the command again`;
/** A recheck at handoff that ran past the claim transaction's budget, well before the command's own deadline. */
const OUT_OF_TIME = `${SECRET_PROGRAM}: the 1Password check did not finish in time; run the command again`;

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
 *  frame means the relay answered Codex directly, without starting a process in the sandbox. A recheck still
 *  waiting when `budget` aborts is this command's retryable refusal. */
export type QueuedFrame = {
  readonly check?: (...args: [...Parameters<PaneGrant["recheck"]>, budget?: AbortSignal]) => ReturnType<PaneGrant["recheck"]>;
  deliver(current: GrantStatus, reply?: (line: string) => void): string;
};

/** The relay's two directions between Codex and its exec-server (runner/codex-attach.ts bridgeConnection). */
export type CodexRelay = {
  /** A frame from Codex, as it goes on to exec-server: a `process/start` whose command uses `agentrun-secret` is granted
   *  (the keys in its `env`, the shell function before its script) or refused (the process prints the refusal and ends
   *  2; nothing it asked runs); with the run's operator GitHub token, every `process/start` not refused gets the token's
   *  variables in its `env` too. The caller sends frames on in the order they came, each after the one before. */
  inbound(frame: string): Promise<string>;
  /** Resolve the keys now. For a queued frame, make the delivery decision only at the guarded sandbox write. */
  prepare(frame: string): Promise<QueuedFrame>;
  /** A frame from exec-server, as it goes on to Codex: each chunk of a process's output, in a `process/output` or a
   *  `process/read` answer, cut of every value granted to the agent and every operator token handed. */
  outbound(frame: string): string;
};

/** Every value a command's output is cut of: the keys granted to the agent, and the operator tokens handed. */
const shownOf = (secrets: PaneSecrets | undefined, github: PaneGithub | undefined) => (): string[] => [...(secrets?.shown() ?? []), ...(github?.shown() ?? [])];

/** Count named Git entries before appending the operator helper. Other grants override their own defaults. */
async function envOf(github: PaneGithub | undefined, sent: Readonly<Record<string, string>>, grant?: Partial<PaneGrant>) {
  const audit = grant?.audit;
  if (!grant?.env) return { env: github ? await github.commandEnv(sent) : sent, audit };
  if (!github) return { env: { ...sent, ...grant.env }, audit };

  const { GIT_CONFIG_COUNT: count, ...named } = grant.env;
  const base = { ...sent };
  if (count !== undefined) base.GIT_CONFIG_COUNT = count;
  const size = Number(base.GIT_CONFIG_COUNT);
  const changes = new Map<string, GrantChange>();
  for (const [name, value] of Object.entries(named)) {
    const index = /^GIT_CONFIG_(?:KEY|VALUE)_(\d+)$/.exec(name)?.[1];
    if (index === undefined) continue;
    delete named[name];
    if (Number.isSafeInteger(size) && String(Number(index)) === index && Number(index) < size) base[name] = value;
    else changes.set(name, { outcome: "refused", reason: "collides with the run's Git helper" });
  }
  const defaults = await github.commandEnv(base);
  // Without an operator token no slots are reserved. Deliver the original named grants as usual.
  if (defaults.GIT_CONFIG_COUNT === base.GIT_CONFIG_COUNT) return { env: { ...defaults, ...grant.env }, audit };
  if (count !== undefined) changes.set("GIT_CONFIG_COUNT", { outcome: "merged" });
  const adjusted: PaneGrant["audit"] = (delivered, why) => audit?.(delivered, why, changes);
  return { env: { ...defaults, ...named }, audit: audit && changes.size ? adjusted : audit };
}

/** `github`: the run's operator GitHub tokens (runner/operator-github.ts), for a run launched with `github: "operator"`;
 *  none, no command gets a token. */
export function codexRelay(secrets: PaneSecrets | undefined, grantMs = GRANT_MS, github?: PaneGithub): CodexRelay {
  const values = shownOf(secrets, github);
  const maskError = lineMask(values);
  const cutting = secrets !== undefined || github !== undefined;
  // A read's request id, to its process: its answer names none.
  const reads = new Map<string, string>();
  // Match each stream and their interleaving once per process. Replay a notification's cut bytes on a read
  // without feeding them to either matcher twice.
  const history = () => ({ last: -Infinity, cut: new Map<number, string>() });
  const output = () => ({ mask: commandMask(values), stdout: history(), stderr: history() });
  const processes = new Map<string, ReturnType<typeof output>>();
  // A locally refused process can be read again just like a process that exited in the sandbox.
  const refusals = new Map<string, { chunk: { seq: number; stream: string; chunk: string }; retryable: boolean }>();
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
      const unchanged = { deliver: () => frame };
      if (!secrets?.tokenInBox && !frame.includes(SECRET_PROGRAM) && !(cutting && frame.includes('"process/read"')) && !(github && frame.includes('"process/start"'))) return unchanged;
      const message = parse(frame);
      const params = objectOf(message?.params);
      if (!message || !params) return unchanged;
      if (message.method === "process/read" && message.id !== undefined && typeof params.processId === "string") {
        const processId = params.processId;
        return { deliver(_current, reply) {
          const refusal = refusals.get(processId);
          if (refusal && reply) {
            const { chunk, retryable } = refusal;
            const chunks = typeof params.afterSeq === "number" && params.afterSeq >= chunk.seq ? [] : [chunk];
            reply(JSON.stringify({ id: message.id, result: { chunks, nextSeq: 4, exited: true, exitCode: 2, closed: true, failure: null, sandboxDenied: false, retryable } }));
            return "";
          }
          reads.set(JSON.stringify(message.id), processId);
          return frame;
        } };
      }
      const argv = params.argv;
      if (message.method !== "process/start" || !Array.isArray(argv) || !argv.every((arg): arg is string => typeof arg === "string")) return unchanged;
      const sent = (objectOf(params.env) ?? {}) as Record<string, string>;
      // A command that does not use `agentrun-secret` goes on as Codex sent it, the run's operator token in its env alone
      // (commandEnv answers the same object when the run holds no token: the frame then goes on as it came).
      const asSent = async (): Promise<QueuedFrame> => {
        if (!github) return unchanged;
        const { env } = await envOf(github, sent);
        return env === sent ? unchanged : { deliver: () => JSON.stringify({ ...message, params: { ...params, env } }) };
      };
      if (!secrets?.tokenInBox && !secretAsk(argv.join(" "))) return asSent();
      // Never throws, and answers by the deadline: the relay sends each frame on after the one before, so a failure or a
      // grant still unanswered is this command's refusal (an answer after that is not used).
      // The grant is told when its command is refused, so an answer after that gives no value and is audited as refused.
      let timer: NodeJS.Timeout | undefined;
      const refusedAt = new AbortController();
      const deadline = performance.now() + grantMs;
      const expired = { refused: expiredMessage(grantMs) };
      const late = new Promise<typeof expired>((resolve) => {
        timer = setTimeout(() => (refusedAt.abort(), resolve(expired)), grantMs);
      });
      // Prepare the final environment within the same deadline. A refusal never asks for an operator token.
      const asked = secretArgv(argv, secrets, refusedAt.signal, deadline).then(async (got) => {
        if (!got || "refused" in got) return got;
        if (refusedAt.signal.aborted || performance.now() >= deadline) {
          got.audit?.(undefined);
          return expired;
        }
        const prepared = await envOf(github, sent, got);
        if (refusedAt.signal.aborted) got.audit?.(undefined);
        return { ...got, ...prepared };
      }).catch(() => ({ refused: `${SECRET_PROGRAM}: this pane's keys could not be read` }));
      const got = await Promise.race([asked, late]).finally(() => clearTimeout(timer));
      if (!got) return asSent();
      const refuse = (words: string) => {
        const argv = ["/bin/sh", "-c", `printf '%s\\n' ${shellQuote(streamMask(values)(words))}; exit 2`];
        return JSON.stringify({ ...message, params: { ...params, argv } });
      };
      if ("refused" in got) {
        const reason = performance.now() >= deadline ? expired.refused : got.refused;
        return { deliver: () => refuse(reason) };
      }
      const started = JSON.stringify({ ...message, params: { ...params, argv: got.argv, env: got.env } });
      let recheckTimedOut = false;
      let outOfTime = false;
      return {
        async check(readKey, settings, budget) {
          const remaining = Math.ceil(deadline - performance.now());
          if (!got.recheck || remaining <= 0) return () => true; // deliver checks the clock again.
          const expiry = AbortSignal.timeout(remaining);
          const timeout = budget ? AbortSignal.any([expiry, budget]) : expiry;
          return until(got.recheck(readKey, settings), timeout).catch((error: unknown) => {
            // The timer can fire just before the deadline on the performance clock.
            recheckTimedOut = timeout.aborted && error === timeout.reason;
            outOfTime = recheckTimedOut && !expiry.aborted;
            return () => false;
          });
        },
        deliver(current, reply) {
          // The timer may still be queued, or a prior write may have held this frame past the deadline.
          const inTime = !recheckTimedOut && performance.now() < deadline;
          if (current === true && inTime) {
            got.audit?.(got.env);
            return started;
          }
          const retryable = !inTime;
          const withdrawal = typeof current === "object" ? current : undefined;
          if (withdrawal && inTime) withdrawal.audit();
          else got.audit?.(undefined, retryable ? undefined : STALE_CONNECTION);
          const reason = retryable ? (outOfTime ? OUT_OF_TIME : expired.refused) : withdrawal?.refused ?? `${SECRET_PROGRAM}: ${STALE_CONNECTION}. Reconnect in ${GRANTS_PAGE}.`;
          const processId = params.processId;
          if (current === true || !reply) return refuse(reason);
          const masked = streamMask(values)(reason);
          if (typeof processId !== "string") {
            reply(JSON.stringify({ id: message.id, error: { code: -32602, message: masked, data: { retryable } } }));
            return "";
          }
          // Match exec-server's exit-2 refusal locally. No part of the stale request goes to the sandbox.
          const chunk = { seq: 1, stream: "stdout", chunk: Buffer.from(masked + "\n").toString("base64") };
          refusals.set(processId, { chunk, retryable });
          reply(JSON.stringify({ id: message.id, result: { processId, sandboxType: "none" } }));
          reply(JSON.stringify({ method: "process/output", params: { processId, ...chunk } }));
          reply(JSON.stringify({ method: "process/exited", params: { processId, seq: 2, exitCode: 2, sandboxDenied: false, retryable } }));
          reply(JSON.stringify({ method: "process/closed", params: { processId, seq: 3 } }));
          return "";
        },
      };
    },
    outbound(frame) {
      if (!cutting) return frame;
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

/** A front command has only the time left at dispatch, after provisioning and the locked key read. */
export type FrontGuard = (...args: Parameters<GrantGuard>) => Promise<() => number>;

type StartFront = (command: FrontCommand, dispatched: () => void, guard?: FrontGuard) => ReturnType<FrontRun>;
type FrontResult = Awaited<ReturnType<FrontRun>>;

/** The command owns one deadline through lookup, acquisition and the locked handoff. After dispatch
 *  the sandbox owns the remaining time and a lost answer can mean an unknown outcome. */
async function frontCommand(command: FrontCommand, run: StartFront, secrets: PaneSecrets | undefined, github?: PaneGithub): Promise<FrontResult | { refused: string } | undefined> {
  command.signal?.throwIfAborted();
  if (!github && !secrets?.tokenInBox && !command.argv.some((word) => word.includes(SECRET_PROGRAM))) return run(command, () => {});
  const { signal, timeoutMs = GRANT_MS } = command;
  if (timeoutMs <= 0) return undefined;
  const deadline = performance.now() + timeoutMs;
  const timeout = new AbortController();
  const stops = [timeout.signal];
  if (signal) stops.push(signal);
  if (secrets?.tokenInBox) stops.push(secrets.tokenInBox);
  const active = AbortSignal.any(stops);
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  const timeLeft = () => {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) timeout.abort();
    active.throwIfAborted();
    return remaining;
  };
  let prepared: PaneGrant["audit"] | undefined;
  let sent = false;
  let answer: ReturnType<FrontRun> | undefined;
  try {
    active.throwIfAborted();
    const got = await until(secretArgv(command.argv, secrets, active, deadline), active);
    if (got && "refused" in got) return performance.now() < deadline ? got : undefined;
    prepared = got?.audit;
    timeLeft();
    if (!got && !github) return run(command, () => {});
    const env = command.env ?? {};
    const { env: handed, audit } = await until(envOf(github, env, got), active);
    // A GitHub lookup can outlive the connection. Refuse before acquiring a box, then check again at handoff.
    const guard = grantGuard(got);
    const check = github && guard ? await until(guard(), active) : undefined;
    const remaining = timeLeft();
    check?.();
    const ready = {
      ...command, argv: got?.argv ?? command.argv,
      ...(remaining < command.timeoutMs ? { timeoutMs: remaining } : {}),
      ...(handed !== env ? { env: handed } : {}),
    };
    const dispatched = () => {
      if (sent) return;
      sent = true;
      clearTimeout(timer);
      audit?.(ready.env);
    };
    const atDispatch: FrontGuard = async (...args) => {
      timeLeft();
      const current = await guard?.(...args);
      return () => {
        if (signal?.aborted) audit?.(undefined, INTERRUPTED);
        const left = timeLeft();
        current?.();
        return left;
      };
    };
    // Leave a pending claim transaction to finish its own read. Its guard above prevents a late start.
    answer = run(ready, dispatched, atDispatch);
    const result = await until(answer, active);
    dispatched(); // A completed call also confirms dispatch for runners without a handoff callback.
    return result;
  } catch (error) {
    // An interrupt after handoff belongs to the running command. Preserve its result or unknown outcome.
    if (sent && answer) return answer;
    if (timeout.signal.aborted || performance.now() >= deadline) {
      prepared?.(undefined);
      if (!prepared) return undefined;
      return { exitCode: null, stdout: `${expiredMessage(timeoutMs)}\n`, stderr: "", timedOut: true };
    }
    if (secrets?.tokenInBox?.aborted) return { refused: `${SECRET_PROGRAM}: the pane has ended` };
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** The front's `run` (a person's `!command`, a view's `command/exec`), with `agentrun-secret` granted or refused as the
 *  relay does it, the run's operator GitHub token (`github`) in the environment of each command not refused, and every
 *  value granted to the agent and every token handed cut from both of its streams. A refused command is not run. */
export function secretRun(run: StartFront, secrets: PaneSecrets | undefined, github?: PaneGithub): FrontRun {
  const values = shownOf(secrets, github);
  const shown = (text: string) => byteMask(values)(Buffer.from(text, "utf8")).toString("utf8");
  return async (command) => {
    try {
      const result = await frontCommand(command, run, secrets, github);
      if (!result) return { exitCode: null, stdout: "", stderr: "", timedOut: true };
      if ("refused" in result) return { exitCode: 2, stdout: shown(`${result.refused}\n`), stderr: "", timedOut: false };
      return { ...result, ...completedMask(values(), result.stdout, result.stderr) };
    } catch (error) {
      if (error instanceof StaleGrant) return { exitCode: 2, stdout: shown(`${error.message}\n`), stderr: "", timedOut: false };
      // Preserve typed failures such as CommandOutcomeUnknown unless the message itself needs masking.
      const message = error instanceof Error ? error.message : String(error);
      const safe = shown(message);
      if (safe !== message) throw new Error(safe);
      throw error;
    }
  };
}
