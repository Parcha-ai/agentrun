// The commands a claim's calls have running in its computer, as the runner that holds the computer sees them: each noted
// from its start's answer until it is seen ended. They live in the computer by themselves (a computerd process outlives
// the connection that started it, and a pause), so a runner that closes ends them itself, and sees them ended, before
// the computer is let go of or kept for the run's next claim. The runner's side because the run's own is cut by then:
// the claim's signal refuses every call of the run's from the close on, its own KILL among them (computer-calls.ts
// claimCutClient), and a run's process may be gone altogether.
//
// Only what the claim's own calls started: a program by the daemon's id for it (process.start), a run of its own
// (exec.run) by its call, which the daemon ends when it is cancelled and answers once it has ended. A program started to
// live on (a background one: `waitGroup`, `orphans: "keep"`) is not a command, and is never ended here; nor is one the
// computer's owner started through the API's call channel (OwnersOptions), which runs on in the kept computer as in a
// held one.
import type { CallOptions, ComputerClient, DaemonMethods, ProcessExit, Result } from "@parcha/agentrun-computer";
import { END_LEFT } from "@parcha/agentrun-computer";
import { paidCallId } from "../paid-calls.js";
import { RunnerClosing } from "./archil-claim.js";
import { COMMANDS_END_MS } from "./synced-folder.js";

/** What a claim's computer asks of the runner that holds it. `closing`: the runner itself closes, the claim still its own:
 *  the run goes on at a later claim, on this computer where it is kept. `gone`: aborted once the claim is lost, or the
 *  close's window is over. */
export type RunnerClose = { closing(): boolean; readonly gone?: AbortSignal };
/** RunnerClose of the claim whose signal is `signal`, the runner's own: across a run's channel its reason is words alone. */
export const runnerCloseOf = (signal: AbortSignal | undefined, gone?: AbortSignal): RunnerClose => ({ closing: () => signal?.aborted === true && signal.reason instanceof RunnerClosing, ...(gone ? { gone } : {}) });

/** A call's options where the computer's owner makes it, not the run (runner/computer-channel.ts): what it starts is no
 *  command of the claim's. Every client laid over the computer's hands a call's options on, the run's channel too. */
export type OwnersOptions = { readonly signal?: AbortSignal; readonly owners?: true };

export { COMMANDS_END_MS };

/** What became of a command that was running as its runner closed. `ended`: "stopped", this runner ended it; "itself", it
 *  had ended before that, with `exitCode`; absent, nothing said it ended within the time. `ranMs`: from its start until it
 *  was seen ended, or until it was given up. `call`: the tool call that started it, where one did. `on`: the computer it
 *  ran in, and `at`: when it was started, by this runner's clock (LeftCommand). `killed`: this runner sent it KILL. `id`
 *  and `pid`: the daemon's for a program it named (process.start); a run of its own (exec.run) has none. */
export type CutCommand = { readonly id?: string; readonly call?: string; readonly on?: string; readonly at: number; readonly pid?: number; readonly argv: readonly string[]; readonly ranMs: number; readonly ended?: "stopped" | "itself"; readonly exitCode?: number; readonly killed?: true };

/** A command an earlier claim's runner did not see end: the computer it ran in, the daemon's id for it, its pid and when it
 *  was started. A daemon counts its programs from its own start and a pid is given again, so only all of them together
 *  name the command, on the same computer. */
export type LeftCommand = { readonly on: string; readonly id: string; readonly pid: number; readonly at: number };
/** What became of a LeftCommand: "itself", it had ended by the time it was looked for, with `exitCode` where it has one;
 *  "stopped", it still ran and was ended now; absent, it is not known. */
export type LeftEnd = { readonly ended?: "stopped" | "itself"; readonly exitCode?: number };
/** How far the computer's clock may be from this server's when a program's start is compared (LeftCommand). */
const START_SLACK_MS = 60_000;

export type OpenCommands = {
  /** Includes starts that never answered and programs that exited during a copy. */
  untouched(): boolean;
  /** The computer's client for the run's calls: each command they start noted. Once `end` was asked, it starts nothing. */
  readonly client: ComputerClient;
  /** Ends every command still running, all at once, and answers what became of each, within `COMMANDS_END_MS`. Once a
   *  claim, however often it is asked. Does nothing unless this runner is closing (RunnerClose): a claim lost to another
   *  runner sends its computer nothing. */
  end(): Promise<readonly CutCommand[]>;
  /** What became of each of `left`, in their order, within `COMMANDS_END_MS`: one that still runs in this computer is
   *  ended. One that ran in another computer, or that no program here is, is not known, and nothing is sent about it. */
  look(left: readonly LeftCommand[]): Promise<readonly LeftEnd[]>;
  /** Ends every program in the computer, the ones started to live on and its owner's among them, with all they left
   *  running, and starts none from then on, whoever asks: true only where the computer said that none is left, within
   *  twice `COMMANDS_END_MS`. What the computer itself runs (a mount's server) runs on. */
  quiet(): Promise<boolean>;
};

type Started = { readonly on: string | undefined; readonly call: string | undefined; readonly id: string; readonly pid: number; readonly argv: readonly string[]; readonly at: number; killed?: true };
/** A call the daemon ends when it is cancelled. */
type Sent = { readonly answer: Promise<Result<unknown>>; readonly cancel: () => void };
/** A process.start not answered yet. `over`: it was, or was given up. */
type Starting = { readonly cancel: () => void; readonly over: Promise<void> };
/** An exec.run not over yet. The daemon ends it when its call is cancelled, and answers that call once it has: `over`,
 *  absent where it answered nothing. Its call is on the computer it was sent to, so none is asked for it. */
type Run = Pick<Started, "call" | "argv" | "at"> & { readonly cancel: () => void; readonly over: Promise<Result<unknown> | undefined> };
type Call = (method: string, params: unknown, options?: CallOptions) => Promise<Result<unknown>>;

/** `client`'s commands, ended within `withinMs` as `close` says. `machine`: the computer its calls reach now, another once a
 *  lost one was replaced: a daemon counts its programs from its own start, so an id of the lost one's names a stranger's. */
export function openCommands(client: ComputerClient, machine: () => string | undefined, { closing, gone }: RunnerClose, withinMs = COMMANDS_END_MS): OpenCommands {
  // Bound: a provider's DaemonClient reads its own fields through `this`.
  const send = client.call.bind(client) as Call;
  const running = new Map<string, Started>();
  const runs = new Set<Run>();
  const starting = new Set<Starting>();
  let ending: Promise<readonly CutCommand[]> | undefined;
  /** Set by `quiet`: nothing is started any more, by its owner neither. */
  let shut = false;
  let touched = false;
  const refused = (method: string): Result<never> => ({ ok: false, error: { code: "aborted", message: `${method} was not sent: the run's runner is stopping` } });

  /** Sends a call the daemon ends when it is cancelled, by its caller's signal or by `cancel`. `over` is told what the
   *  daemon answered, `late` where the call had been given up on this side; nothing where it gave no answer by this step's
   *  own bound for ending it, so a computer that never answers a cancelled call holds up only a close that comes right after. */
  const sendEnding = (method: string, params: unknown, signal: AbortSignal | undefined, over: (answer?: Result<unknown>, late?: true) => void): Sent => {
    const own = new AbortController();
    const cancel = (): void => own.abort(signal?.reason);
    signal?.addEventListener("abort", cancel, { once: true });
    const answer = send(method, params, { signal: own.signal, late: (given) => over(given, true) })
      .finally(() => signal?.removeEventListener("abort", cancel))
      .then((given) => {
        if (!given.ok && (given.error.code === "aborted" || given.error.code === "timeout")) setTimeout(over, withinMs).unref();
        else over(given);
        return given;
      }, (error: unknown) => { over(); throw error; });
    return { answer, cancel };
  };

  const start: Call = (method, params, options) => {
    const { argv } = params as DaemonMethods["process.start"]["params"];
    const [call, at] = [paidCallId(), Date.now()];
    let done!: () => void;
    const over = new Promise<void>((resolve) => (done = resolve));
    const { answer, cancel } = sendEnding(method, params, options?.signal, (started, late) => {
      starting.delete(one);
      if (started?.ok) {
        const { id, pid } = started.value as DaemonMethods["process.start"]["result"];
        running.set(id, { on: machine(), call, id, pid, argv: [...argv], at });
        // It ran before the cancel reached the daemon, and its caller was never told its id: nobody else can end it.
        if (late && !closing() && !gone?.aborted) void send("process.signal", { id, signal: "KILL" }).catch(() => undefined);
      }
      done();
    });
    const one: Starting = { cancel, over };
    starting.add(one);
    return answer;
  };

  const exec: Call = (method, params, options) => {
    const { argv } = params as DaemonMethods["exec.run"]["params"];
    let tell!: (answer?: Result<unknown>) => void;
    const over = new Promise<Result<unknown> | undefined>((resolve) => (tell = resolve));
    const { answer, cancel } = sendEnding(method, params, options?.signal, (given) => { runs.delete(run); tell(given); });
    const run: Run = { call: paidCallId(), argv: [...argv], at: Date.now(), cancel, over };
    runs.add(run);
    return answer;
  };

  const call = async (method: string, params: unknown, given?: OwnersOptions): Promise<Result<unknown>> => {
    const { owners, ...options } = given ?? {};
    const starts = method === "process.start" || method === "exec.run";
    if (shut && starts) return refused(method);
    if (starts) touched = true;
    if (owners) return await send(method, params, options);
    if (ending && starts) return refused(method);
    if (method === "process.start") {
      const { waitGroup, orphans } = params as DaemonMethods["process.start"]["params"];
      if (!waitGroup && orphans !== "keep" && !options.signal?.aborted) return start(method, params, options);
    }
    if (method === "exec.run" && !options.signal?.aborted) return exec(method, params, options);
    // The run's own, as its call is cut: the program may be gone before this step looks. Noted as it is sent, for a close may
    // come before it is answered.
    if (method === "process.signal" && !options.signal?.aborted) {
      const { id, signal } = params as DaemonMethods["process.signal"]["params"];
      const one = signal === "KILL" ? running.get(id) : undefined;
      if (one) one.killed = true;
    }
    const answer = await send(method, params, options);
    if (answer.ok && ((method === "process.wait" && !(answer.value as ProcessExit).running) || (method === "process.read" && (answer.value as DaemonMethods["process.read"]["result"]).exited))) running.delete((params as { id: string }).id);
    return answer;
  };

  /** Calls of this step's own, all of them together within `withinMs`, and none once the claim is `gone`. Until `close` is
   *  called or that time is over, it holds the process. */
  const bounded = () => {
    const over = new AbortController();
    const timer = setTimeout(() => over.abort(), withinMs);
    const by = Date.now() + withinMs;
    const cut = gone ? AbortSignal.any([over.signal, gone]) : over.signal;
    const cutOff = new Promise<undefined>((resolve) => { if (cut.aborted) resolve(undefined); else cut.addEventListener("abort", () => resolve(undefined), { once: true }); });
    /** A call past the claim's cut, answered by nothing once the time is over, whatever the client heeds. */
    const ask = async <M extends "process.signal" | "process.wait" | "process.list" | "exec.run">(method: M, params: DaemonMethods[M]["params"]): Promise<DaemonMethods[M]["result"] | undefined> => {
      if (cut.aborted) return undefined;
      const answer = await Promise.race([send(method, params, { signal: cut }).catch(() => undefined), cutOff]);
      return answer?.ok ? (answer.value as DaemonMethods[M]["result"]) : undefined;
    };
    /** Ends program `id` with all it started: how it ended, or nothing of that where nothing said that it did. `killed`: this
     *  runner sent it KILL before. */
    const kill = async (id: string, killed?: true): Promise<LeftEnd & { readonly killed?: true }> => {
      // Asked first: a KILL to a program that has ended is answered like any other, and one the machine itself killed (its
      // memory ran out) has no exit code either, so only what still runs now, or was sent one before, was ended from here.
      const now = await ask("process.wait", { id, timeoutMs: 0 });
      if (now && !now.running) return now.exitCode === null ? { ended: killed ? "stopped" : "itself" } : { ended: "itself", exitCode: now.exitCode };
      const signalled = await ask("process.signal", { id, signal: "KILL" });
      const exit = signalled && (await ask("process.wait", { id, timeoutMs: Math.max(1, by - Date.now()) }));
      if (!exit || exit.running) return signalled || killed ? { killed: true } : {};
      return exit.exitCode === null ? { ended: "stopped" } : { ended: "itself", exitCode: exit.exitCode };
    };
    return { ask, kill, cutOff, close: () => clearTimeout(timer) };
  };

  const endAll = async (): Promise<readonly CutCommand[]> => {
    // A start not answered yet is cancelled as a run is: the daemon ends it before its program runs, or answers that it
    // runs, and it is ended with the others.
    const going = [...runs];
    for (const { cancel } of [...starting, ...going]) cancel();
    // No computer was made yet: no call has reached one, and none will.
    if (machine() === undefined) return [];
    const { kill, cutOff, close } = bounded();
    if (starting.size > 0) await Promise.race([Promise.all([...starting].map((one) => one.over)), cutOff]);
    const here = machine();
    const where = here === undefined ? {} : { on: here };
    const cancelled = going.map(async ({ call, argv, at, over: ended }): Promise<CutCommand> => {
      const answer = await Promise.race([ended, cutOff]);
      const seen = { ...(call === undefined ? {} : { call }), ...where, at, argv, ranMs: Date.now() - at };
      // Any other error (the connection ended) says nothing of the program.
      if (!answer || (!answer.ok && answer.error.code !== "aborted")) return seen;
      if (!answer.ok) return { ...seen, ended: "stopped" };
      const { exitCode } = answer.value as DaemonMethods["exec.run"]["result"];
      return { ...seen, ended: "itself", ...(exitCode === null ? {} : { exitCode }) };
    });
    const killed = [...running.values()].filter(({ on }) => on === here).map(async ({ call, id, pid, argv, at, killed: before }): Promise<CutCommand> => {
      const how = await kill(id, before);
      if (how.ended) running.delete(id);
      return { id, ...(call === undefined ? {} : { call }), ...where, at, pid, argv, ranMs: Date.now() - at, ...how };
    });
    return await Promise.all([...killed, ...cancelled]).finally(close);
  };

  const look = async (left: readonly LeftCommand[]): Promise<readonly LeftEnd[]> => {
    const here = machine();
    if (here === undefined || !left.some(({ on }) => on === here)) return left.map(() => ({}));
    const { ask, kill, close } = bounded();
    const programs: DaemonMethods["process.list"]["result"]["processes"] = [];
    for (let from = 0; ; ) {
      const page = await ask("process.list", from === 0 ? {} : { from });
      programs.push(...(page?.processes ?? []));
      if (!page?.truncated || page.next <= from) break;
      from = page.next;
    }
    return await Promise.all(left.map(async ({ on, id, pid, at }): Promise<LeftEnd> => {
      const program = on === here ? programs.find((one) => one.id === id && one.pid === pid && Math.abs(one.startedAt - at) <= START_SLACK_MS) : undefined;
      if (!program) return {};
      if (program.running) return await kill(id);
      return { ended: "itself", ...(program.exitCode === null ? {} : { exitCode: program.exitCode }) };
    })).finally(close);
  };

  const quiet = async (): Promise<boolean> => {
    if (gone?.aborted || machine() === undefined) return false;
    shut = true;
    if ((await (ending ??= endAll())).some(({ ended }) => ended === undefined)) return false;
    const { ask, kill, close } = bounded();
    try {
      for (let from = 0; ; ) {
        const page = await ask("process.list", from === 0 ? {} : { from });
        if (!page) return false;
        if (page.processes.length) touched = true;
        const ends = await Promise.all(page.processes.filter(({ running: runs }) => runs).map(({ id }) => kill(id)));
        if (ends.some(({ ended }) => ended === undefined)) return false;
        if (!page.truncated) break;
        if (page.next <= from) return false;
        from = page.next;
      }
      // What a program that has ended left running (`orphans: "keep"`), and a run under way, are in no list.
      return (await ask("exec.run", { argv: ["/bin/sh", "-c", END_LEFT], timeoutMs: withinMs }))?.exitCode === 0;
    } finally {
      close();
    }
  };

  return {
    untouched: () => !touched,
    client: { call: call as ComputerClient["call"], close: () => client.close() },
    end: () => {
      if (ending) return ending;
      if (!closing() || gone?.aborted) return Promise.resolve([]);
      return (ending = endAll());
    },
    look,
    quiet,
  };
}
