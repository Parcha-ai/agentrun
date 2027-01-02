// An ended run's answers kept in memory: GET /runs/{id}, its timeline's final pages, its usage and its trace, so a client
// that polls a run long over never has its journal read, its rows rendered or its view built again.
//
// No one number of the store says that such an answer still stands. It is built from the run's journal and row, and also
// from what moves after the run's end with no write to the run: the server's secrets, its agent's archive, learning and
// sign-ins, a trigger's name, its learning's own runs, a computer still billed. So an answer is kept with everything it was
// built from. Its build reads through a recorder (Recorder), which notes each read of the store and each value taken from
// outside it, by its arguments and its answer's digest. A later request asks the same again (KeptAnswers.standing), and the
// kept bytes are served only when every answer is the one the build had. Any other answer builds again, as with none kept.
//
// Two reads are not asked again, each too large to make at every request. The run's own journal only grows, and each commit
// moves its next_seq in the commit's transaction, so Runs.timelineActivity, which reads next_seq, is asked in its place. And
// its agent's revisions are read for the run's version number alone: its revision's place among them, oldest first, which a
// later one never moves.
//
// One build may make more answers than the one asked for (Built.ahead: the timeline pages after it). They stand on the same
// reads, so each is kept with them and checked by itself at its own request, as if that request had built it.
//
// The server's secrets are compared last, and one kind of change to them leaves an answer standing (sameCut): a short-lived
// token (token-made.ts) made since the answer's reads were last done can't be in anything it was built from, and one gone
// since changes nothing of an answer that nothing was cut of. A server with many runs makes and drops one every minute or
// two, and an ended run's whole journal was read again for each. Any other change of them builds again.
//
// It fails closed. A store method that is not in ASKED_AGAIN (a write, a read nobody listed) makes the answer one that is
// never kept, and so does a read that answered two things during one build. Only digests are kept of what was read.
import { createHash } from "node:crypto";
import { serialize } from "node:v8";
import { setImmediate as nextTurn } from "node:timers/promises";
import { purgingKey } from "./agent-delete.js";
import { EndedBuilds, type Waiter } from "./ended-builds.js";
import { logLine } from "./log-line.js";
import { cutBudget, servedSince } from "./store-reads/journal.js";
import type { Store } from "./store/store.js";
import { redactionWindow } from "./key-refusal.js";
import { type HeldApart, heldApart, type MadeAt } from "./token-made.js";

/** The bound of all kept answers: half the cut memo's (AGENTRUN_CUT_CACHE_MB), 64 MiB by default. One run's answers take
 *  at most a quarter of it, so a run read at every cursor drops its own answers and never every other run's. */
export const keptBudget = { bytes: Math.floor(cutBudget.bytes / 2) };
const RUN_SHARE = 4;
/** An answer built from more reads than this, or from more bytes of them, is not kept: to ask them all again would cost
 *  about what the build does (a served run's share of its agent's whole ledger, for an agent of many runs). */
const MOST_READS = 64;
const MOST_READ_BYTES = 1024 * 1024;
/** The bytes one build's further answers (Built.ahead) may take together, as counted. */
const AHEAD_BYTES = 8 * 1024 * 1024;
/** How many of an answer's reads are asked again at once, so a check never takes the store's whole pool. */
const AT_ONCE = 4;
/** What a kept answer costs beyond its bytes, and each read beside it, as counted. */
const ANSWER_COST = 512;
const READ_COST = 256;
/** And the digest of each short-lived secret it was built under. */
const TOKEN_COST = 128;

/** The store's reads a kept answer may be built from, each asked again as it was asked. Reads alone: a method here is
 *  called again at each request. */
const ASKED_AGAIN: ReadonlySet<string> = new Set([
  "runs.get", "runs.launch", "runs.launchWithCensusDigest", "runs.timelineActivity", "runs.list", "commands", "refusedMessages", "live.read",
  "agents.get", "agents.revision",
  "settings.get", "mcp.pin", "triggers.get", "computerIntervals.forRun", "computerIntervals.owedForRun", "runAttempts.forRun",
  "learning.ledger", "learning.proposal", "learning.records", "learning.kept", "runs.learningStarts", "runs.seededBefore",
]);

/** Why an ended run's answer was not kept, or did not stand: built from over MOST_READS reads (`reads`) or MOST_READ_BYTES
 *  of them (`read_bytes`); a store call not in ASKED_AGAIN (`unlisted`); a read that answered two things in one build
 *  (`moved`); a read or a shared build that could not be noted (`unnoted`); over one run's share (`too_large`); the run
 *  forgotten since the build began (`purged`); an answer that still moves with the clock (`not_final`); or one kept whose
 *  reads answer otherwise now (`changed`). */
type Unkept = "reads" | "read_bytes" | "unlisted" | "moved" | "unnoted" | "too_large" | "purged" | "not_final" | "changed";

/** The server's secrets an answer was built under: their digest, how long the longest makes a preview's read
 *  (key-refusal.ts redactionWindow), and the lasting and the short-lived ones apart. */
type Held = HeldApart & { readonly digest: string; readonly window: number };

type Ask = { readonly again: () => unknown; readonly was: string };

const digestOf = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("base64");
/** A failure as it is compared: its class and code, never its words. */
const failureOf = (error: unknown): string => `failed ${(error as Error | undefined)?.name ?? typeof error} ${String((error as { code?: unknown } | undefined)?.code ?? "")}`;
const isPromise = (value: unknown): value is Promise<unknown> => value !== null && typeof value === "object" && typeof (value as { then?: unknown }).then === "function";
async function asked(ask: Ask): Promise<boolean> {
  try {
    return digestOf(serialize(await ask.again())) === ask.was;
  } catch (error) {
    return failureOf(error) === ask.was;
  }
}

/** What one build of an answer of run `runId` was made from. */
class Recorder {
  readonly #asks = new Map<string, Ask>();
  readonly #pending = new Set<Promise<void>>();
  /** Each read's bytes by its key, counted on past a limit, so a log line says how far past it a build went. */
  readonly #sizes = new Map<string, number>();
  #bytes = 0;
  #spoiled: Unkept | undefined;

  /** `agentId`: the run's agent. */
  constructor(private readonly runId: string, private readonly agentId: string | undefined, private readonly origin: Store) {}

  /** This build's answer is not kept, and the first reason why. */
  spoil(why: Unkept): void {
    this.#spoiled ??= why;
    this.#asks.clear();
  }

  get spoiled(): Unkept | undefined {
    return this.#spoiled;
  }

  /** How many reads the build made, and their bytes. */
  get size(): { readonly reads: number; readonly bytes: number } {
    return { reads: this.#sizes.size, bytes: [...this.#sizes.values()].reduce((sum, one) => sum + one, 0) };
  }

  /** What the build was made from, once every read it made has answered; undefined when its answer is not to be kept. */
  async asks(): Promise<readonly Ask[] | undefined> {
    while (this.#pending.size) await Promise.all(this.#pending);
    return this.#spoiled ? undefined : [...this.#asks.values()];
  }

  /** What the build's reads answered, as one digest: two builds with the same one were made from the same. */
  reads(): string {
    return digestOf(serialize([...this.#asks].map(([key, { was }]) => [key, was]).sort(([a], [b]) => (a! < b! ? -1 : 1))));
  }

  /** `other`'s reads are this build's too: it took what they made. */
  async join(other: Recorder): Promise<void> {
    if (other === this) return;
    while (other.#pending.size) await Promise.all(other.#pending);
    for (const [key, bytes] of other.#sizes) this.#sizes.set(key, bytes);
    if (other.#spoiled) return this.spoil(other.#spoiled);
    for (const [key, ask] of other.#asks) this.#note(key, ask);
  }

  #note(key: string, ask: Ask): void {
    if (this.#spoiled) return;
    const known = this.#asks.get(key);
    if (known && known.was !== ask.was) return this.spoil("moved");
    if (!known && this.#asks.size >= MOST_READS) return this.spoil("reads");
    if (!known) this.#asks.set(key, ask);
  }

  /** `answer`, noted as what `again` answered. The very value comes back, read here before its reader can change it. */
  #heard<T>(key: string, again: () => unknown, answer: T): T {
    const note = (value: unknown) => {
      try {
        const bytes = serialize(value);
        this.#sizes.set(key, bytes.length);
        if (!this.#asks.has(key) && (this.#bytes += bytes.length) > MOST_READ_BYTES) return this.spoil("read_bytes");
        this.#note(key, { again, was: digestOf(bytes) });
      } catch {
        this.spoil("unnoted");
      }
    };
    if (!isPromise(answer)) return note(answer), answer;
    const heard: Promise<void> = answer.then(note, (error: unknown) => this.#note(key, { again, was: failureOf(error) })).finally(() => this.#pending.delete(heard));
    this.#pending.add(heard);
    return answer;
  }

  /** `read`, a value the answer takes from outside the store, noted at each call by `name` and its arguments. */
  outside<A extends unknown[], T>(name: string, read: (...args: A) => T): (...args: A) => T {
    return (...args) => this.#heard(`${name} ${JSON.stringify(args)}`, () => read(...args), read(...args));
  }

  /** `read`, an environment, noted with the properties a plain copy leaves out (secrets.ts withSecrets: each key). */
  environment(name: string, read: () => NodeJS.ProcessEnv): () => NodeJS.ProcessEnv {
    const all = () => {
      const env = read() as Record<string | symbol, unknown>;
      return { env, held: Reflect.ownKeys(env).map((key) => [String(key), env[key]]) };
    };
    return () => {
      const { env, held } = all();
      this.#heard(name, () => all().held, held);
      return env as NodeJS.ProcessEnv;
    };
  }

  /** `store` (the server's, or a snapshot of it) with every call noted. A call is asked again of the server's store. */
  store(store: Store): Store {
    const wrap = <T extends object>(target: T, path: readonly string[]): T => {
      const members = new Map<string, object>();
      return new Proxy(target, {
        get: (of, prop) => {
          const value = Reflect.get(of, prop, of) as unknown;
          if (typeof prop === "symbol" || (path.length === 0 && prop === "origin")) return value;
          if (typeof value === "function") return (...args: unknown[]) => this.#call([...path, prop], args, () => (value as (...a: unknown[]) => unknown).apply(of, args), of);
          if (value === null || typeof value !== "object") return value;
          let member = members.get(prop);
          if (!member) members.set(prop, (member = wrap(value, [...path, prop])));
          return member;
        },
      });
    };
    return wrap(store, []);
  }

  #call(path: readonly string[], args: unknown[], call: () => unknown, of: object): unknown {
    const name = path.join(".");
    if (name === "snapshot") return (of as Store).snapshot((snapshot) => (args[0] as (store: Store) => Promise<unknown>)(this.store(snapshot)));
    // The two never asked again (the header): the run's journal, and its agent's revisions.
    if ((name === "readJournal" && args[0] === this.runId) || (name === "agents.revisions" && args[0] === this.agentId)) return call();
    if (!ASKED_AGAIN.has(name)) {
      this.spoil("unlisted");
      return call();
    }
    const again = () => {
      const member = path.slice(0, -1).reduce<unknown>((at, part) => (at as Record<string, unknown>)[part], this.origin) as Record<string, (...a: unknown[]) => unknown>;
      return member[path.at(-1)!]!(...args);
    };
    return this.#heard(`${name} ${JSON.stringify(args)}`, again, call());
  }
}

const recorders = new WeakMap<Store, Recorder>();

/** What was built over `builder` was taken by the build over `taker` (a timeline's rows, which its readers share): the
 *  taker's answer stands on the builder's reads too, and is not kept when they were not recorded. */
export async function tookBuild(taker: Store, builder: Store): Promise<void> {
  const recorder = recorders.get(taker);
  if (!recorder || taker === builder) return;
  const other = recorders.get(builder);
  if (other) await recorder.join(other);
  else recorder.spoil("unnoted");
}

/** What an ended run's answer is built with: the store, and each value taken from outside it. `madeAt`: when a short-lived
 *  one of the secrets was made (token-made.ts); without it every change of them builds again. */
export type Sources = { readonly store: Store; readonly serverSecrets: () => string[]; readonly madeAt?: MadeAt };

/** What one build made: the answer asked for, whether it is `final` (nothing of it moves with the clock), and `ahead`, the
 *  further answers of the same run made from the very same reads, each under the key its own request asks by. */
export type Built = { readonly body: unknown; readonly final: boolean; readonly ahead?: readonly { readonly key: string; readonly body: unknown }[] };

/** `reads`: what its reads answered (Recorder.reads), and `readAt`: when a build that heard just that was first done.
 *  `cut`: something in it may have been cut of a secret. */
type Kept = { readonly body: Buffer; readonly asks: readonly Ask[]; readonly held: Held; readonly reads: string; readonly readAt: number; readonly cut: boolean; readonly cost: number };

/** A run that ended less than this ago is built without waiting for a place (ended-builds.ts): whoever started it reads its
 *  end and its cost then. */
const JUST_ENDED_MS = 10 * 60_000;

/** One request for an answer. `allowed`: throws when it may no longer read the run, asked again after any wait. */
export type Asker = Waiter & { readonly allowed?: () => Promise<void> };

/** A build's failure, or the refusal of its requester when that may no longer read the run: what a new request is told. */
const refusedFirst = (allowed: Asker["allowed"]) => async (error: unknown): Promise<never> => {
  await allowed?.();
  throw error;
};

/** The kept answers of one server, over its store and its secrets. */
export class KeptAnswers<S extends Sources> {
  /** By run, the runs read least lately first; each run's answers by their key, the same way. */
  readonly #runs = new Map<string, { readonly answers: Map<string, Kept>; bytes: number }>();
  #bytes = 0;
  readonly #builds: EndedBuilds;
  /** Names each build of `placed`, which shares none. */
  #placed = 0;

  /** `record` gives `sources` with each of its values but the store and the secrets noted through the recorder. */
  constructor(private readonly sources: S, private readonly record: (sources: S, recorder: Recorder) => S, private readonly log: (line: string) => void = () => {}) {
    keptByStore.set(sources.store.origin, this as unknown as KeptAnswers<Sources>);
    this.#builds = new EndedBuilds(log);
  }

  get bytes(): number {
    return this.#bytes;
  }

  /** Run `runId`'s answer `key` as its JSON's bytes: the kept one while it stands, else the one `build` makes, kept when
   *  `build` says it is final, and the ones it made ahead with it. The caller has checked that the request may read the
   *  run, and that its row is in a final state. A kept one is answered at once; a build may wait for its place. */
  async read(runId: string, key: string, build: (sources: S) => Promise<Built>, { allowed, ...waiter }: Asker = {}): Promise<Buffer> {
    const asked = this.#builds.ask();
    for (let waited = false; ; ) {
      const kept = this.#runs.get(runId)?.answers.get(key);
      let body: Buffer | undefined;
      if (kept) {
        if (await this.#stands(runId, key, kept)) body = kept.body;
        else this.#say(runId, key, "changed", { reads: kept.asks.length, bytes: undefined }, kept.body.length);
      }
      if (!body) {
        const got = await this.#builds.join(`${runId} ${key}`, asked, await this.#placeOf(runId), () => this.#build(runId, key, kept, build), waiter).catch(refusedFirst(allowed));
        waited ||= got.waited;
        if ("again" in got) continue;
        body = got.made;
      }
      if (waited) await allowed?.();
      return body;
    }
  }

  /** What `build` makes of ended run `runId`, in a place of its own: never kept, and shared with no other request. */
  async placed<T>(runId: string, build: () => Promise<T>, { allowed, ...waiter }: Asker = {}): Promise<T> {
    const got = await this.#builds.join(`placed ${++this.#placed}`, this.#builds.ask(), await this.#placeOf(runId), build, waiter).catch(refusedFirst(allowed));
    if (got.waited) await allowed?.();
    return (got as { readonly made: T }).made;
  }

  /** What `build` makes for one request that reads many runs (run-rest.ts), holding one of `workspace`'s places all along,
   *  however lately its runs ended: never kept, and shared with no other request. */
  async inPlace<T>(workspace: string, build: () => Promise<T>, { allowed, ...waiter }: Asker = {}): Promise<T> {
    const got = await this.#builds.join(`placed ${++this.#placed}`, this.#builds.ask(), workspace, build, waiter).catch(refusedFirst(allowed));
    if (got.waited) await allowed?.();
    return (got as { readonly made: T }).made;
  }

  /** The workspace whose place a build of run `runId` takes ("" for none), or undefined when it takes no place. */
  async #placeOf(runId: string): Promise<string | undefined> {
    const { runs } = this.sources.store;
    const endedAt = (await runs.get(runId))?.endedAt;
    if (endedAt == null || Date.now() - endedAt < JUST_ENDED_MS) return undefined;
    return (await runs.workspace(runId)) ?? "";
  }

  /** `kept`: the answer there was, which stands no more. */
  async #build(runId: string, key: string, kept: Kept | undefined, build: (sources: S) => Promise<Built>): Promise<Buffer> {
    const { store } = this.sources;
    const since = servedSince(store);
    const held = this.#held();
    const agentId = (await store.runs.get(runId))?.agentId;
    const recorder = new Recorder(runId, agentId, store);
    const recorded = recorder.store(store);
    recorders.set(recorded, recorder);
    // The journal's next_seq before any of the journal is read, so a commit that lands during the build is a change after
    // it. And the agent's purge, from its start on.
    await recorded.runs.timelineActivity(runId);
    if (agentId !== undefined) await recorded.settings.get(purgingKey(agentId));
    const { body, final, ahead = [] } = await build(this.record({ ...this.sources, store: recorded }, recorder));
    // Built while the secrets moved: which of them cut what is not known.
    if (this.#held().digest !== held.digest) recorder.spoil("moved");
    const bytes = Buffer.from(JSON.stringify(body));
    const asks = final ? await recorder.asks() : undefined;
    // Built again from what the one before heard, it was read when that one was: tokens made one after another would else
    // each find every answer just read.
    const reads = asks ? recorder.reads() : "";
    const readAt = kept?.reads === reads ? kept.readAt : Date.now();
    const answer = (of: string, made: Buffer): Kept => ({
      body: made, asks: asks!, held, reads, readAt, cut: made.includes("[redacted]"),
      cost: ANSWER_COST + 2 * of.length + made.length + READ_COST * asks!.length + TOKEN_COST * held.tokens.size,
    });
    // A run forgotten since the build began (a purge) is never put back.
    const forgotten = () => servedSince(store) !== since;
    const why = !final ? "not_final" : !asks ? recorder.spoiled! : forgotten() ? "purged" : this.#keep(runId, key, answer(key, bytes)) ? undefined : "too_large";
    if (why) this.#say(runId, key, why, recorder.size, bytes.length);
    let left = AHEAD_BYTES;
    for (const next of why ? [] : ahead) {
      // One turned into bytes a turn of the loop, so no other request waits for all of them.
      await nextTurn();
      const made = answer(next.key, Buffer.from(JSON.stringify(next.body)));
      if (forgotten() || (left -= made.cost) < 0 || !this.#fits(runId, next.key, made)) break;
      this.#keep(runId, next.key, made);
    }
    return bytes;
  }

  /** The minute the lines below are of, and what they said of which run in it: each once. */
  #minute = 0;
  readonly #said = new Set<string>();

  /** One line on why run `runId`'s answer was not kept or did not stand: a fixed word and numbers, once a run, an answer,
   *  a word and a minute. */
  #say(runId: string, key: string, why: Unkept, size: { readonly reads: number; readonly bytes: number | undefined }, body: number): void {
    const answer = key.split(" ", 1)[0]!;
    if (!this.#once(`${runId} ${answer} ${why}`)) return;
    this.log(logLine("answer_not_kept", { run: runId, answer, why, reads: size.reads, ...(size.bytes === undefined ? {} : { read_bytes: size.bytes }), body_bytes: body }));
  }

  #once(what: string): boolean {
    const minute = Math.floor(Date.now() / 60_000);
    if (minute !== this.#minute) this.#said.clear();
    this.#minute = minute;
    return !this.#said.has(what) && Boolean(this.#said.add(what));
  }

  #held(): Held {
    const values = this.sources.serverSecrets();
    return { digest: digestOf(serialize(values)), window: redactionWindow(values), ...heldApart(values, this.sources.madeAt) };
  }

  /** Whether `kept` is what a build under the secrets held now would cut it to (the header). Where the longest secret is
   *  of another length, a long text's preview may read further than it did. */
  #sameCut(kept: Kept): boolean {
    const now = this.#held();
    const was = kept.held;
    if (now.digest === was.digest) return true;
    if (now.lasting !== was.lasting || now.window !== was.window) return false;
    for (const [token, madeAt] of now.tokens) if (!was.tokens.has(token) && madeAt <= kept.readAt) return false;
    return !kept.cut || [...was.tokens.keys()].every((token) => now.tokens.has(token));
  }

  /** Whether `kept` is what a build would make now. The secrets last, with nothing awaited between them and the answer. */
  async #stands(runId: string, key: string, kept: Kept): Promise<boolean> {
    for (let at = 0; at < kept.asks.length; at += AT_ONCE) {
      if (!(await Promise.all(kept.asks.slice(at, at + AT_ONCE).map(asked))).every(Boolean)) return false;
    }
    const run = this.#runs.get(runId);
    // Dropped while it was checked (a purge), or replaced by a later build.
    if (run?.answers.get(key) !== kept || !this.#sameCut(kept)) return false;
    run.answers.delete(key);
    run.answers.set(key, kept);
    this.#runs.delete(runId);
    this.#runs.set(runId, run);
    return true;
  }

  /** Whether `kept` has room beside what is there, the answer under its own key left out: nothing goes for it. */
  #fits(runId: string, key: string, kept: Kept): boolean {
    const run = this.#runs.get(runId);
    const more = kept.cost - (run?.answers.get(key)?.cost ?? 0);
    return (run?.bytes ?? 0) + more <= keptBudget.bytes / RUN_SHARE && this.#bytes + more <= keptBudget.bytes;
  }

  /** `kept` put in, and what it leaves no room for dropped; false when it is itself over a run's share. */
  #keep(runId: string, key: string, kept: Kept): boolean {
    this.#drop(runId, key);
    const most = keptBudget.bytes / RUN_SHARE;
    if (kept.cost > most) return false;
    const run = this.#runs.get(runId) ?? { answers: new Map<string, Kept>(), bytes: 0 };
    this.#runs.delete(runId);
    this.#runs.set(runId, run);
    run.answers.set(key, kept);
    run.bytes += kept.cost;
    this.#bytes += kept.cost;
    for (const old of run.answers.keys()) {
      if (run.bytes <= most) break;
      this.#drop(runId, old);
    }
    const before = { runs: this.#runs.size, bytes: this.#bytes };
    for (const oldest of this.#runs.keys()) {
      if (this.#bytes <= keptBudget.bytes) break;
      this.forget(oldest);
    }
    if (this.#runs.size < before.runs && this.#once("dropped")) this.log(logLine("answers_dropped", { runs: before.runs - this.#runs.size, bytes: before.bytes - this.#bytes }));
    return true;
  }

  #drop(runId: string, key: string): void {
    const run = this.#runs.get(runId);
    const kept = run?.answers.get(key);
    if (!run || !kept) return;
    run.answers.delete(key);
    run.bytes -= kept.cost;
    this.#bytes -= kept.cost;
    if (!run.answers.size) this.#runs.delete(runId);
  }

  /** Run `runId`'s answers dropped; whether any was kept. */
  forget(runId: string): boolean {
    const run = this.#runs.get(runId);
    if (!run) return false;
    this.#runs.delete(runId);
    this.#bytes -= run.bytes;
    return true;
  }
}

const keptByStore = new WeakMap<Store, KeptAnswers<Sources>>();
/** Run `runId`'s kept answers dropped from what the server over `store` keeps (store-view.ts forgetServed). */
export const forgetKeptAnswers = (store: Store, runId: string): boolean => keptByStore.get(store.origin)?.forget(runId) ?? false;
/** For tests: the bytes the server over `store` counts for its kept answers. */
export const keptAnswersOf = (store: Store): number => keptByStore.get(store.origin)?.bytes ?? 0;
