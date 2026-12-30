// What a sync of a run's folder tells its own step line (synced-folder.ts syncOf) of the calls and checks made for it:
// numbers, codes and kinds from the fixed list below, never an error's words, a path, an address or a key.
import { AsyncLocalStorage } from "node:async_hooks";
import type { ComputerClient } from "@parcha/agentrun-computer";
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
  readonly #checks = { files: 0, bytes: 0, waitMs: 0, ms: 0 };
  /** The bytes read out of the computer, the time at least one such read was out, how many are, and since when. */
  readonly #fetched = { bytes: 0, ms: 0, out: 0, since: 0 };

  /** A try of the store call `call` begins. */
  asked(call: string): void {
    this.#tries.set(call, (this.#tries.get(call) ?? 0) + 1);
  }
  answered(call: string): void {
    this.#answeredAt = stepNow();
    this.#tries.delete(call);
  }
  /** A try of `call` broke off on `failed`: an error, or a status the store asks to be tried again on. */
  broke(call: string, failed: { readonly error: unknown } | { readonly status: number }): void {
    const why = "status" in failed ? `http_${failed.status}` : codeOf(failed.error);
    this.#why.set(why, (this.#why.get(why) ?? 0) + 1);
    const now = stepNow();
    const answeredAt = this.#answeredAt;
    // Such a status is an answer too: the store is not silent.
    if ("status" in failed) this.#answeredAt = now;
    if (this.#breaks.length >= BREAKS_MAX) return;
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

  /** `fetch_bytes`, what the computer's answers brought of its files (as a tar, or a file on its own), and `fetch_ms`, the
   *  time at least one of those reads was waited for: several at once count once, and one still out counts up to now. None
   *  where none was sent.
   *  `broke`, `broke_why` (their codes) and `broke_at` (each as seconds into the sync / seconds since a store call was
   *  last answered / which try / its kind) where a try broke off. Where large files were to be checked (checks-apart.ts): `checks`, how many files
   *  or pieces of one a check started on, `check_bytes`, `check_ms`, and `check_wait_ms`, the sum of what each waited, several at once. */
  fields(): StepFields {
    const { files, bytes, waitMs, ms } = this.#checks;
    const fetched = this.#fetched;
    const fetchMs = fetched.ms + (fetched.out > 0 ? stepNow() - fetched.since : 0);
    return {
      ...(fetched.bytes === 0 && fetchMs === 0 ? {} : { fetch_bytes: fetched.bytes, fetch_ms: Math.round(fetchMs) }),
      ...(this.#why.size === 0 ? {} : { broke: [...this.#why.values()].reduce((sum, tries) => sum + tries, 0), broke_why: [...this.#why.keys()].join(","), broke_at: this.#breaks.join(",") }),
      ...(files === 0 && waitMs === 0 ? {} : { checks: files, check_bytes: bytes, check_ms: Math.round(ms), check_wait_ms: Math.round(waitMs) }),
    };
  }
}

/** The tally of the sync a call or a check is made for, where one is. */
export const syncTally = new AsyncLocalStorage<SyncTally>();

/** `client`, its reads of files' bytes told to the tally of the sync that makes them. */
export function fetchTallied(client: ComputerClient): ComputerClient {
  return {
    async call(method, params, options) {
      const ended = method === "tar.pull.read" || method === "files.read" ? syncTally.getStore()?.fetching() : undefined;
      if (ended === undefined) return client.call(method, params, options);
      let bytes = 0;
      try {
        const answer = await client.call(method, params, options);
        const data = answer.ok ? (answer.value as { readonly data?: unknown }).data : undefined;
        if (typeof data === "string") bytes = Buffer.byteLength(data, "base64");
        return answer;
      } finally {
        ended(bytes);
      }
    },
    close: () => client.close(),
    brought: () => client.brought?.(),
  };
}
