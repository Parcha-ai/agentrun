// A computer whose connection died, connected to again. A dead connection is not a lost computer: a server deploy closes
// the socket a dialing machine holds, a network drops a stream, and the machine runs on with its programs and files. So
// the claim connects again to the same computer for a fixed time (RECONNECT) before it gives it up (computer-for-claim.ts
// lostAware). What a try found is read from the provider's fields alone (ComputerError.standing, goneReason, code), never
// from its words. A computer is back only when the provider reads it as this claim's, its folder reads back as it did,
// and the machine has not started again since it last answered (startedSince): one that has may hold an empty folder,
// which must never pass for the run's.
import { broughtUnasked, type ComputerClient, type ComputerConnection, type ComputerError, type ComputerProvider, type ComputerRef, type DaemonMethod, type DaemonMethods, type MountWatch, type Result, UnaskedRecord } from "@parcha/agentrun-computer";
import { COMPUTER_ROOT } from "./paths.js";

/** How long a claim waits for a computer whose connection died, from when it found so (`withinMs`), the pauses between its
 *  tries (the last one repeats), how long the call it cut waits to say more than that it was cut (`sayMs`), how long a
 *  computer that was asked for a sign of life has to give one (`pingMs`), how long after a failed delete of one the
 *  claim is done with its provider is asked again (`deleteAgainMs`), and how long a call goes unanswered before the
 *  computer is asked for a sign of life, and between two asks (`quietMs`; computer-for-claim.ts SIGN_MS unless given). */
export type ReconnectBounds = { readonly withinMs: number; readonly pausesMs: readonly number[]; readonly sayMs: number; readonly pingMs: number; readonly deleteAgainMs: number; readonly quietMs?: number; readonly stays?: LostStays };
export const RECONNECT: ReconnectBounds = { withinMs: 90_000, pausesMs: [500, 1_000, 2_000, 4_000, 5_000], sayMs: 5_000, pingMs: 5_000, deleteAgainMs: 180_000 };

/** How long a call waits before it answers that the lost computer has not ended yet, where no new one may start beside it:
 *  the first such call the first pause, each later one the next, and the last repeats. A call that waits so answers within
 *  `answerMs`, with the delete's own tries before and after the pause: a stock Claude Code gives one that sends nothing
 *  60 s, and a delete may take minutes to fail. After `longMs` the answer says how long it has been. */
export type LostStays = { readonly pausesMs: readonly number[]; readonly answerMs: number; readonly longMs: number };
export const LOST_STAYS: LostStays = { pausesMs: [5_000, 10_000, 20_000, 40_000], answerMs: 55_000, longMs: 300_000 };

/** What one try found. back: connected to the same computer again. again: not reached now, so asked again. paused: there,
 *  and an attach runs it again. lost: its vendor no longer has it, says it failed, or stopped it; or it started again,
 *  or can't show that it did not. foreign: not this claim's, so never deleted by it; one that is, and whose folder alone
 *  does not read back, is asked again. One whose folder could not save (error.left) is asked again too, and never deleted
 *  while it can't. `unsaid`: it answered, but not
 *  whether it started again. */
export type Tried = { readonly is: "back" } | { readonly is: "again" | "paused" | "lost" | "foreign"; readonly error: ComputerError; readonly unsaid?: true };

/** What `error`, a failed connect's or attach's, says of the computer. */
export function triedOf(error: ComputerError): Tried {
  // Before not_connected: its connections are taken no more, so no later try reaches it.
  if (error.goneReason === "provider_deleted" || (error.unasked && error.standing === "failed")) return { is: "lost", error };
  if (error.goneReason === "not_connected") return { is: "again", error };
  // A shared disk that is not mounted in it as it was: no later try finds it there again.
  if (error.code === "stale") return { is: "lost", error };
  switch (error.standing) {
    case "failed":
    case "stopped":
      return { is: "lost", error };
    case "paused":
      return { is: "paused", error };
    case "other":
      // This computer, whose folder does not read back now: asked again to the end of the wait, then lost.
      return { is: error.folderOnly ? "again" : "foreign", error };
    case "starting":
      return { is: "again", error };
  }
  return { is: error.code === "not_found" ? "lost" : "again", error };
}

/** The age of the machine's first program, printed as two start times, its own and a program's started now, each in
 *  hundredths of a second on the one clock /proc keeps: no clock of this server's is read against the machine's. */
const AGE = `f() { s=$(cat "$1") && s=\${s##*) } && set -- $s && echo "\${20}"; }; a=$(f /proc/1/stat) && b=$(f /proc/self/stat) && echo "$a $b"`;

/** Whether the machine started again within the last `sinceMs`: true, false, or undefined when it does not say. */
async function startedSince(client: ComputerClient, shell: string, sinceMs: number, signal: AbortSignal): Promise<Result<boolean | undefined>> {
  const ran = await client.call("exec.run", { argv: [shell, "-c", AGE], timeoutMs: 5_000 }, { signal });
  if (!ran.ok) return ran;
  const said = /^(\d+) (\d+)\s*$/.exec(Buffer.from(ran.value.stdout, "base64").toString("utf8"));
  if (ran.value.exitCode !== 0 || !said) return { ok: true, value: undefined };
  return { ok: true, value: (Number(said[2]) - Number(said[1])) * 10 < sinceMs };
}

/** How long the two reads of mountedSince may take together. */
const MOUNTED_MS = 5_000;

/** What no later start of a computer whose folder is mounted has again, each read from the kernel's files by the
 *  computer's one long-lived program (init): the kernel's own start, that program's number and start, and the mount
 *  table's entry for the folder (its number, device, type and source). A container started again shares its host's
 *  kernel, and may be given the same mount number; its init began later. undefined when one can't be read, or no Archil
 *  mount is there. */
async function mountedSince(client: ComputerClient, signal?: AbortSignal): Promise<string | undefined> {
  const bound = AbortSignal.timeout(MOUNTED_MS);
  const read = async (path: string): Promise<string | undefined> => {
    const got = await client.call("files.read", { path }, { signal: signal ? AbortSignal.any([signal, bound]) : bound }).catch(() => undefined);
    return got?.ok ? Buffer.from(got.value.data, "base64").toString("utf8") : undefined;
  };
  const [boot, init, table] = await Promise.all([read("/proc/sys/kernel/random/boot_id"), read("/proc/self/stat"), read("/proc/self/mountinfo")]);
  // Its number first and, 20th after its name, its start in the kernel's clock ticks.
  const [pid, began] = [init?.split(" ", 1)[0], init?.slice(init.lastIndexOf(")") + 2).split(" ")[19]];
  const entry = table?.split("\n").map((line) => line.split(" ")).filter((fields) => fields[4] === COMPUTER_ROOT).at(-1);
  const [type, source] = entry?.slice(entry.indexOf("-") + 1) ?? [];
  if (!boot?.trim() || !pid || !/^\d+$/.test(began ?? "") || !entry || type !== "fuse.archil" || !source) return undefined;
  return JSON.stringify([boot.trim(), pid, began, ...entry.slice(0, 5), type, source]);
}

/** The one line a claim holds its computer on: a client that stays the same while the connection under it is replaced. */
export type Line = {
  readonly client: ComputerClient;
  close(): Promise<void>;
  /** When the computer last answered, on this runner's clock. */
  answeredAt(): number;
  /** How many connections it is past its first: a call that began on an earlier one was cut with it. */
  turn(): number;
  /** From here a computer that dials in is reached on its checked connection alone (ComputerConnection.stay): after a
   *  redial no call of any caller's is sent until reconnect has read the machine as the same one. */
  stay(): void;
  /** Which end the last connection to end by itself had (ComputerConnection.endedBy), once known. */
  endedBy(): "connection" | "program" | undefined;
  /** Whether its connections, those that never came up included, brought too many lines nobody asked for (UnaskedRecord):
   *  no other is made. */
  over(): boolean;
  /** Told what the folder read back as, so a computer that comes back is held to the same. */
  readAs(mount: unknown): void;
  /** Observe saves on the checked connection alone. */
  watchMount(watch: MountWatch): void;
  /** Tells `told` whether what a second connection to a computer with an Archil mount is held to could be read
   *  (mountedSince), once for each read; never for a computer with no such mount. */
  marking(told: (read: boolean) => void): void;
  /** Has the provider open a new way to the computer (ComputerProvider.renewLine), where it can. */
  renew?(signal: AbortSignal): Promise<Result<void>>;
  /** One try to connect again. Nothing is replaced once `signal` has aborted: a connection that comes late is closed. */
  reconnect(signal: AbortSignal): Promise<Tried>;
};

/** One try to reach a computer its last runner handed over (dial-handover.ts): back only when the provider still has it as
 *  this server's and it has not started again since that runner let it go, `awayMs` ago. The connection made for the
 *  asking is closed again. */
export async function dialedBack(provider: ComputerProvider, ref: ComputerRef, awayMs: () => number, signal: AbortSignal): Promise<Tried> {
  const connected = await provider.connect(ref);
  if (!connected.ok) return triedOf(connected.error);
  try {
    const { hello, client } = connected.value;
    const restarted = await startedSince(client, hello.os === "android" ? "/system/bin/sh" : "/bin/sh", awayMs(), signal);
    if (!restarted.ok) return { is: "again", error: restarted.error };
    if (restarted.value === undefined) return { is: "again", error: { code: "timeout", message: "the computer does not say whether it started again" } };
    return restarted.value ? { is: "lost", error: { code: "stale", message: "the computer started again since its last runner let it go" } } : { is: "back" };
  } finally {
    await connected.value.close().catch(() => undefined);
  }
}

/** The codes a client gives a call itself, when no answer came. */
const UNHEARD: ReadonlySet<string> = new Set(["gone", "timeout", "aborted", "limit"]);

/** `first`, the connection to `ref` of `provider`, as a Line. */
export function lineOf(provider: ComputerProvider, ref: ComputerRef, first: ComputerConnection, now: () => number = Date.now): Line {
  // Android keeps its shell in /system/bin, and promises no /bin.
  const shell = first.hello.os === "android" ? "/system/bin/sh" : "/bin/sh";
  let current = first;
  let heard = now();
  let turns = 0;
  let watch: MountWatch | undefined;
  const observe = (on: ComputerConnection) => on.watchMount?.(async look => {
    if (!closed && current === on) await watch?.(look);
  });
  let closed = false;
  let mount: string | undefined;
  /** What mountedSince read as this claim took the computer. */
  let since: Promise<string | undefined> | undefined;
  let marks: boolean | undefined;
  let marked: ((read: boolean) => void) | undefined;
  const sameMount = async (on: ComputerClient, signal: AbortSignal): Promise<boolean> => {
    const [then, now] = await Promise.all([since, mountedSince(on, signal)]);
    return then !== undefined && then === now;
  };
  let last: "connection" | "program" | undefined;
  const unasked = new UnaskedRecord();
  /** What a try that failed says, the one connection it made (`on`) counted. */
  const read = (error: ComputerError, on: object): Tried => {
    unasked.note(on, error);
    return unasked.over ? { is: "lost", error } : triedOf(error);
  };
  const client: ComputerClient = {
    async call<M extends DaemonMethod>(method: M, params: DaemonMethods[M]["params"], options?: { signal?: AbortSignal }): Promise<Result<DaemonMethods[M]["result"]>> {
      const on = current;
      const answered = await on.client.call(method, params, options);
      if (!answered.ok) unasked.note(on, answered.error);
      // What still comes over a connection that was replaced says nothing of the one in its place.
      if (on === current && (answered.ok || !UNHEARD.has(answered.error.code))) heard = now();
      return answered;
    },
    close() {
      current.client.close();
    },
  };
  return {
    client,
    async close() {
      closed = true;
      await current.close().catch(() => undefined);
    },
    answeredAt: () => heard,
    turn: () => turns,
    stay() {
      current.stay?.();
    },
    endedBy: () => current.endedBy?.() ?? last,
    over: () => unasked.over,
    watchMount(listen) {
      watch = listen;
      observe(current);
    },
    readAs(read) {
      mount = JSON.stringify(read);
      if ((read as { kind?: unknown } | undefined)?.kind !== "archil") return;
      // One that failed is made again as the folder is next read back.
      const on = current.client;
      since = Promise.resolve(since).then(async (before) => {
        if (before !== undefined) return before;
        const said = await mountedSince(on);
        marks = said !== undefined;
        marked?.(marks);
        return said;
      });
    },
    marking(told) {
      marked = told;
      if (marks !== undefined) told(marks);
    },
    ...(provider.renewLine ? { renew: (signal: AbortSignal) => provider.renewLine!(ref, { signal }) } : {}),
    async reconnect(signal) {
      const connected = await provider.connect(ref);
      if (!connected.ok) return read(connected.error, {});
      const fresh = connected.value;
      // Before its checks: what they read is of the machine on this socket, never of one that dialed in since.
      fresh.stay?.();
      const late: Tried = { is: "again", error: { code: "aborted", message: "the wait for the computer ended" } };
      // However it is left, what it brought counts: its machine may answer every check wrongly and never hang up.
      const leave = async (tried: Tried): Promise<Tried> => {
        unasked.left(fresh, fresh.client.brought?.());
        await fresh.close().catch(() => undefined);
        return unasked.over && tried.is === "again" && tried !== late ? { is: "lost", error: tried.error } : tried;
      };
      if (closed || signal.aborted) return leave(late);
      let answered = heard;
      const [attached, restarted] = await Promise.all([
        provider.attach({ id: ref.id }, { signal }),
        startedSince(fresh.client, shell, now() - heard, signal)
          .catch((error: unknown): Result<never> => ({ ok: false, error: { code: "unreachable", message: String(error) } }))
          .finally(() => (answered = now())),
      ]);
      // The provider's word comes first: a machine it no longer has answers nothing inside.
      if (!attached.ok) return leave(triedOf(attached.error));
      if (mount !== undefined && JSON.stringify(attached.value.spec.mount) !== mount) return leave({ is: "lost", error: { code: "stale", message: "the computer no longer holds the run's folder as it did" } });
      if (!restarted.ok) return leave(broughtUnasked(restarted.error) ? read(restarted.error, fresh) : { is: "again", error: restarted.error });
      // A computer with an Archil mount hides its first program from the run's user: there what mountedSince read as this
      // claim took it, all of it the same, says that it did not.
      const mounted = restarted.value === undefined && since !== undefined && (await sameMount(fresh.client, signal));
      // One that does not say is asked again, to the end of the wait: a check that could not run is no sign of a restart.
      if (restarted.value === undefined && !mounted) return leave({ is: "again", error: { code: "timeout", message: "the computer does not say whether it started again" }, unsaid: true });
      if (restarted.value) return leave({ is: "lost", error: { code: "stale", message: "the computer started again since it last answered" } });
      if (closed || signal.aborted) return leave(late);
      const old = current;
      last = old.endedBy?.();
      unasked.left(old, old.client.brought?.());
      current = fresh;
      turns += 1;
      if (watch) observe(fresh);
      // When it answered, not when the slower of the two was done: a restart in between is found by the next check.
      heard = answered;
      void old.close().catch(() => undefined);
      return { is: "back" };
    },
  };
}

/** How many tries in a row a computer's way in turns away (ComputerError.refusal connection) before it gets a new one. */
export const RENEW_AFTER = 3;

/** What asking for a new way in came to. on: there is one, and whether it answers the next try says. none: the old one is
 *  gone and no new one came. failed: nothing is known to have changed. */
export type Renewed = "on" | "none" | "failed";

/** How the wait for a computer ended. gaveUp: its time passed. */
export type Ended = { readonly is: "back" | "stopped" } | { readonly is: "lost" | "foreign"; readonly error: ComputerError; readonly gaveUp?: true };

/** `work`, or undefined once `signal` aborts or `ms` pass first. */
export async function within<T>(work: Promise<T>, signals: readonly (AbortSignal | undefined)[], ms?: number): Promise<T | undefined> {
  const on = signals.filter((one) => one !== undefined);
  if (on.some((one) => one.aborted)) return undefined;
  let end: () => void = () => {};
  const cut = new Promise<undefined>((resolve) => (end = () => resolve(undefined)));
  const timer = ms === undefined ? undefined : setTimeout(end, ms);
  for (const one of on) one.addEventListener("abort", end, { once: true });
  try {
    return await Promise.race([work, cut]);
  } finally {
    clearTimeout(timer);
    for (const one of on) one.removeEventListener("abort", end);
  }
}

/**
 * Waits for `line`'s computer: tries until one says it is back, lost or not this claim's, or until bounds.withinMs passed
 * since the wait began. A paused one is attached, which runs it again; an attach that fails says of the computer what a
 * failed try does, so one that fails for the moment is made again. One whose way in took none of RENEW_AFTER tries in a
 * row gets a new one, once in the whole wait and inside its time (line.renew); a renewal that left it none is its loss.
 * Past its time it is lost, save where the last answer
 * was a refusal that gave no reason: that may be a machine held by someone else, so it is left alone. `asked`: told each
 * answer, with how long it took. `resume`: the attach of a paused one.
 */
export async function comeBack(line: Pick<Line, "reconnect" | "renew">, given: { readonly bounds: ReconnectBounds; readonly signal: AbortSignal; readonly resume: (signal: AbortSignal) => Promise<Result<unknown>>; readonly asked?: (tried: Tried, ms: number) => void; readonly renewed?: (how: Renewed, ms: number) => void }): Promise<Ended> {
  const { bounds, signal, resume, asked, renewed } = given;
  const over = new AbortController();
  const timer = setTimeout(() => over.abort(), bounds.withinMs);
  const cut = AbortSignal.any([signal, over.signal]);
  let last: ComputerError = { code: "timeout", message: "the computer did not answer" };
  let resumed = false;
  let refused = 0;
  let renew = line.renew;
  try {
    for (let n = 0; !cut.aborted; n += 1) {
      const at = Date.now();
      const tried = await within(line.reconnect(cut).catch((error: unknown): Tried => ({ is: "again", error: { code: "unreachable", message: String(error) } })), [cut]);
      if (tried === undefined) break;
      asked?.(tried, Date.now() - at);
      if (tried.is === "back") return { is: "back" };
      last = tried.error;
      if (tried.is === "lost" || tried.is === "foreign") return { is: tried.is, error: last };
      refused = tried.is === "again" && last.refusal === "connection" ? refused + 1 : 0;
      if (refused >= RENEW_AFTER && renew) {
        const from = Date.now();
        const asking = renew;
        renew = undefined;
        const got = await within(asking(cut).catch((error: unknown): Result<never> => ({ ok: false, error: { code: "unreachable", message: String(error) } })), [cut]);
        if (got === undefined) break;
        renewed?.(got.ok ? "on" : got.error.standing === "failed" ? "none" : "failed", Date.now() - from);
        if (got.ok) continue;
        if (got.error.standing === "failed") return { is: "lost", error: got.error };
      }
      if (tried.is === "paused") {
        const from = Date.now();
        const ran = await within(resume(cut).catch((error: unknown): Result<never> => ({ ok: false, error: { code: "unreachable", message: String(error) } })), [cut]);
        if (ran === undefined) break;
        if (!ran.ok) {
          const refused = triedOf(ran.error);
          asked?.(refused, Date.now() - from);
          last = ran.error;
          if (refused.is === "lost" || refused.is === "foreign") return { is: refused.is, error: last };
        } else if (!resumed) {
          resumed = true;
          continue;
        }
      }
      await within(new Promise<never>(() => {}), [cut], bounds.pausesMs[Math.min(n, bounds.pausesMs.length - 1)] ?? 0);
    }
  } finally {
    clearTimeout(timer);
  }
  if (signal.aborted) return { is: "stopped" };
  return { is: last.code === "refused" && last.standing === undefined ? "foreign" : "lost", error: last, gaveUp: true };
}
