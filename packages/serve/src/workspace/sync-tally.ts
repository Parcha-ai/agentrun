// What a sync of a run's folder tells its own step line (synced-folder.ts syncOf) of the calls and checks made for it:
// numbers, codes and kinds from the fixed list below, never an error's words, a path, an address or a key.
import { AsyncLocalStorage } from "node:async_hooks";
import { type ComputerClient, readFromCopy } from "@parcha/agentrun-computer";
import { type StepFields, stepNow } from "../step-marks.js";

/** How a try broke off, by the first of these its error's words match, at most five causes deep; else `other`. */
const KINDS: readonly (readonly [string, RegExp])[] = [
  ["goaway", /GOAWAY/],
  ["ping", /"PING" errored|connection unresponsive/],
  ["frame", /"frameError" received/],
  ["idle", /idle timeout/],
  ["closed", /[Ss]tream (?:half-)?closed|other side closed/],
];
/** The most broken tries told one by one; those past it are only counted. */
const BREAKS_MAX = 20;
/** How long a sync runs before its computer is asked one ping, and how long that ping may take. */
export const PING_AFTER_MS = 3_000;
export const PING_MS = 5_000;
const seconds = (ms: number): number => Math.round(ms / 1000);

function causes(error: unknown): { readonly code?: unknown; readonly message?: unknown }[] {
  const all: { code?: unknown; message?: unknown; cause?: unknown }[] = [];
  for (let at = error; all.length < 5 && at !== null && typeof at === "object"; at = (at as { cause?: unknown }).cause) all.push(at);
  return all;
}
/** The network code at the end of `error`'s causes. */
const codeOf = (error: unknown): string => (causes(error).findLast(({ code }) => typeof code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(code))?.code as string | undefined) ?? "no_code";
function kindOf(error: unknown): string {
  const words = causes(error).map(({ message }) => (typeof message === "string" ? message : ""));
  return KINDS.find(([, like]) => words.some((said) => like.test(said)))?.[0] ?? "other";
}

export class SyncTally {
  /** `cut`: ends every store call of the sync, the one out and each try after it (HeldFolder.cut). */
  constructor(readonly cut?: AbortSignal) {}
  readonly #begunAt = stepNow();
  /** When a store call was last answered; the sync's start before any was. */
  #answeredAt = this.#begunAt;
  /** The tries made of each call not answered yet. */
  readonly #tries = new Map<string, number>();
  readonly #why = new Map<string, number>();
  readonly #breaks: string[] = [];
  /** The store calls answered when each of those broke off. */
  readonly #after: number[] = [];
  /** The store calls answered, the time at least one try of one was out, how many are, and since when. */
  readonly #store = { answered: 0, ms: 0, out: 0, since: 0 };
  readonly #checks = { files: 0, bytes: 0, waitMs: 0, ms: 0 };
  /** The bytes read out of the computer, the time at least one such read was out, how many are, and since when. */
  readonly #fetched = { bytes: 0, ms: 0, out: 0, since: 0 };
  /** How long the sync took to its first whole listing of the computer's folder. */
  #listMs: number | undefined;
  /** The files read whole out of the computer, told by the sync (FolderSync.sync's `fetched`). */
  files = 0;
  /** The requests answered, the slowest of them, and since when each one still out is. */
  readonly #requests = { answered: 0, slowestMs: 0, out: new Set<{ readonly at: number }>() };
  /** The pulls a downloaded copy answers: all but the first read of one is answered here, with nothing asked. */
  readonly #copies = new Set<string>();
  /** How bytes came: tars from a downloaded copy or over the daemon's line, and a file of one chunk, always the line's. */
  readonly #came = { copy: false, line: false, chunk: false };
  #client: ComputerClient | undefined;
  readonly #over = new AbortController();
  #pingMs: number | "none" | "refused" | undefined;

  /** A try of the store call `call` begins. */
  asked(call: string): void {
    this.#tries.set(call, (this.#tries.get(call) ?? 0) + 1);
    if (this.#store.out++ === 0) this.#store.since = stepNow();
  }
  /** A try of a store call is no longer out. */
  #tried(): void {
    const store = this.#store;
    if (--store.out === 0) store.ms += stepNow() - store.since;
  }
  answered(call: string): void {
    this.#answeredAt = stepNow();
    this.#tries.delete(call);
    this.#store.answered += 1;
    this.#tried();
  }
  /** A try of `call` broke off on `failed`: an error, or a status the store asks to be tried again on. */
  broke(call: string, failed: { readonly error: unknown } | { readonly status: number }): void {
    this.#tried();
    const why = "status" in failed ? `http_${failed.status}` : codeOf(failed.error);
    this.#why.set(why, (this.#why.get(why) ?? 0) + 1);
    const now = stepNow();
    const answeredAt = this.#answeredAt;
    // Such a status is an answer too: the store is not silent.
    if ("status" in failed) this.#answeredAt = now;
    if (this.#breaks.length >= BREAKS_MAX) return;
    this.#after.push(this.#store.answered);
    const kind = "status" in failed ? "other" : kindOf(failed.error);
    this.#breaks.push(`${seconds(now - this.#begunAt)}s/${seconds(now - answeredAt)}s/${this.#tries.get(call) ?? 1}/${kind}`);
  }
  /** A check of a large file, of `bytes`, waited `waitMs` for its turn and for room, and ran `ms`: undefined where it
   *  never started, and then only its wait is told. */
  checked(bytes: number, waitMs: number, ms: number | undefined): void {
    this.#checks.waitMs += waitMs;
    if (ms === undefined) return;
    this.#checks.files += 1;
    this.#checks.bytes += bytes;
    this.#checks.ms += ms;
  }

  /** A read of files' bytes out of the computer is sent; what it answers is called once with the bytes it brought. */
  fetching(): (bytes: number) => void {
    const fetched = this.#fetched;
    if (fetched.out++ === 0) fetched.since = stepNow();
    return (bytes) => {
      fetched.bytes += bytes;
      if (--fetched.out === 0) fetched.ms += stepNow() - fetched.since;
    };
  }

  /** A request to the computer is sent through `client`; what it answers is called once, with the pull it read where a
   *  downloaded copy answered it. */
  asking(client: ComputerClient): (copy?: string) => void {
    this.#client = client;
    const requests = this.#requests;
    const one = { at: stepNow() };
    requests.out.add(one);
    return (copy) => {
      requests.out.delete(one);
      requests.slowestMs = Math.max(requests.slowestMs, stepNow() - one.at);
      if (copy !== undefined && this.#copies.has(copy)) return;
      if (copy !== undefined) this.#copies.add(copy);
      requests.answered += 1;
    };
  }
  /** The computer's folder is listed whole. */
  listed(): void {
    this.#listMs ??= stepNow() - this.#begunAt;
  }

  /** Bytes of files came: a `chunk` that is a whole file, or a tar's, from a downloaded copy or over the line. */
  came(how: "copy" | "line" | "chunk"): void {
    this.#came[how] = true;
  }
  /** Asks the sync's computer one ping, beside the sync and never waited for: past PING_MS, or once the sync is over
   *  (end), it is given up. Nothing it answers changes the sync, and it is no part of the tool call the sync is made in:
   *  nobody reads its answer, so a computer it finds lost is told to the call that finds it next. `outside`: what runs it
   *  so (paid-calls.ts outsideCall), handed in, since this module loads before the server's address is up. */
  ping(outside: <T>(work: () => T) => T): void {
    const client = this.#client;
    if (client === undefined || this.#pingMs !== undefined || this.#over.signal.aborted) return;
    this.#pingMs = "none";
    const at = stepNow();
    const signal = AbortSignal.any([this.#over.signal, AbortSignal.timeout(PING_MS)]);
    const heard = (ok: boolean): void => {
      if (!signal.aborted) this.#pingMs = ok ? Math.round(stepNow() - at) : "refused";
    };
    void outside(async () => client.call("ping", {}, { signal })).then(
      (answer) => heard(answer.ok),
      () => heard(false),
    );
  }
  /** The sync is over: a ping still out is given up, so none outlives it. */
  end(): void {
    this.#over.abort();
  }

  /** `list_ms`, how long the sync took until the computer's folder was listed whole, where it was.
   *  `fetch_bytes`, what the computer's answers brought of its files (as a tar, or a file on its own), and `fetch_ms`, the
   *  time at least one of those reads was waited for: several at once count once, and one still out counts up to now. None
   *  where none was sent. With them `files`, how many files came whole, and `way`: `copy` where the tars came from a copy
   *  downloaded in one go, `line` where they came over the daemon's own line, `both` where some did each; files of one chunk
   *  come over the line and are told only where no tar did.
   *  `requests`, how many the computer was sent, a downloaded copy as one, and `slowest_ms`, the longest one was waited
   *  for, where files were read or a ping was sent. `ping_ms`, where the sync ran past PING_AFTER_MS: how long one ping
   *  took then, `refused` where it was answered with an error, or `none` where it had no answer.
   *  `broke`, `broke_why` (their codes) and `broke_at` (each as seconds into the sync / seconds since a store call was
   *  last answered / which try / its kind) where a try broke off, with `broke_after`, the store calls answered before each.
   *  `store_calls`, the store calls answered, and `store_ms`, the time at least one try of one was out, where any was sent. Where large files were to be checked (checks-apart.ts): `checks`, how many files
   *  or pieces of one a check started on, `check_bytes`, `check_ms`, and `check_wait_ms`, the sum of what each waited, several at once. */
  fields(): StepFields {
    const { files, bytes, waitMs, ms } = this.#checks;
    const fetched = this.#fetched;
    const now = stepNow();
    const fetchMs = fetched.ms + (fetched.out > 0 ? now - fetched.since : 0);
    const read = fetched.bytes !== 0 || fetchMs !== 0;
    const { copy, line, chunk } = this.#came;
    const way = copy && line ? "both" : copy ? "copy" : line || chunk ? "line" : undefined;
    const store = this.#store;
    const storeMs = store.ms + (store.out > 0 ? now - store.since : 0);
    const requests = this.#requests;
    const slowestMs = Math.max(requests.slowestMs, ...[...requests.out].map(({ at }) => now - at));
    return {
      ...(this.#listMs === undefined ? {} : { list_ms: Math.round(this.#listMs) }),
      ...(read ? { fetch_bytes: fetched.bytes, fetch_ms: Math.round(fetchMs), files: this.files, ...(way === undefined ? {} : { way }) } : {}),
      ...(read || this.#pingMs !== undefined ? { requests: requests.answered + requests.out.size, slowest_ms: Math.round(slowestMs) } : {}),
      ...(this.#pingMs === undefined ? {} : { ping_ms: this.#pingMs }),
      ...(this.#why.size === 0 ? {} : { broke: [...this.#why.values()].reduce((sum, tries) => sum + tries, 0), broke_why: [...this.#why.keys()].join(","), broke_at: this.#breaks.join(","), broke_after: this.#after.join(",") }),
      ...(store.answered === 0 && storeMs === 0 ? {} : { store_calls: store.answered, store_ms: Math.round(storeMs) }),
      ...(files === 0 && waitMs === 0 ? {} : { checks: files, check_bytes: bytes, check_ms: Math.round(ms), check_wait_ms: Math.round(waitMs) }),
    };
  }
}

/** The tally of the sync a call or a check is made for, where one is. */
export const syncTally = new AsyncLocalStorage<SyncTally>();

/** `client`, its requests, and what its reads of files' bytes brought, told to the tally of the sync that makes them. */
export function fetchTallied(client: ComputerClient): ComputerClient {
  return {
    async call(method, params, options) {
      const tally = syncTally.getStore();
      if (tally === undefined) return client.call(method, params, options);
      const pull = method === "tar.pull.read";
      const ended = pull || method === "files.read" ? tally.fetching() : undefined;
      const answered = tally.asking(client);
      let bytes = 0;
      let copy: string | undefined;
      try {
        const answer = await client.call(method, params, options);
        const data = ended !== undefined && answer.ok ? (answer.value as { readonly data?: unknown }).data : undefined;
        if (answer.ok && typeof data === "string") {
          bytes = Buffer.byteLength(data, "base64");
          if (pull && readFromCopy(answer)) copy = (params as { readonly id: string }).id;
          tally.came(!pull ? "chunk" : copy === undefined ? "line" : "copy");
        }
        return answer;
      } finally {
        ended?.(bytes);
        answered(copy);
      }
    },
    close: () => client.close(),
    brought: () => client.brought?.(),
  };
}
