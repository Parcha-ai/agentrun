// Which server holds a paired computer's socket, where several serve one store (shared-store.ts). A box's driver dials
// one address and lands on one of them; the others must know it is attached: to list it online, to start a run on it, and
// so their route tick (computer-attach.ts) does not call a routed box "not attached" while it is another's, or between two.
//
// One server setting per box says so (`paired_at:<computer id>`): the server, whether it only relays the box to a runner,
// and until when the row counts. The server holding the socket renews it (PRESENCE_RENEW_MS) by compare-and-set, so a row
// a newer socket on another server wrote stands and the older socket is told to go. A server that dies leaves its row
// good for PRESENCE_MS at most. `moving` is a box whose socket was closed for its next dial to land elsewhere: not online,
// and not yet missing. The times are the servers' own clocks, read against a bound of seconds.
import type { Settings } from "../store/index.js";

/** The settings key prefix, one row per paired computer a server holds. */
export const PRESENCE_PREFIX = "paired_at:";
/** How long a row counts past its last renewal. */
export const PRESENCE_MS = 15_000;
/** How often a held box's row is renewed. */
export const PRESENCE_RENEW_MS = 5_000;

/** A box's row: `state` attached (its socket is on `server`, in its hub or `relayed` to a runner) or moving. */
export type Presence = { readonly server: string; readonly state: "attached" | "moving"; readonly relayed: boolean; readonly until: number };
type PresenceSettings = Pick<Settings, "get" | "put" | "replaceIf" | "removeIf" | "all">;

function presenceOf(value: unknown): Presence | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { server, state, relayed, until } = value as Record<string, unknown>;
  if (typeof server !== "string" || (state !== "attached" && state !== "moving") || typeof until !== "number") return undefined;
  return { server, state, relayed: relayed === true, until };
}

/** One server's side of the rows: what it holds, and what the others do. */
export class PairedPresence {
  /** The rows this server wrote last, by box. */
  readonly #mine = new Map<string, Presence>();
  /** Each box's writes, one after another: a close's never lands before the attach it follows. */
  readonly #writes = new Map<string, Promise<unknown>>();
  readonly #settings: PresenceSettings;
  readonly #server: string;
  readonly #now: () => number;

  constructor(settings: PresenceSettings, server: string, now: () => number = Date.now) {
    this.#settings = settings;
    this.#server = server;
    this.#now = now;
  }

  #queue<T>(id: string, write: () => Promise<T>): Promise<T> {
    const next = (this.#writes.get(id) ?? Promise.resolve()).then(write, write);
    this.#writes.set(id, next);
    const done = () => { if (this.#writes.get(id) === next) this.#writes.delete(id); };
    next.then(done, done);
    return next;
  }

  async #put(id: string, state: Presence["state"], relayed: boolean, ms: number): Promise<void> {
    const row: Presence = { server: this.#server, state, relayed, until: this.#now() + ms };
    // Kept first, so the next renewal writes a row whose write failed.
    this.#mine.set(id, row);
    await this.#settings.put(PRESENCE_PREFIX + id, row);
  }

  /** This server has box `id`'s socket now: the newest socket's server is the box's, whatever the row said. `still`: read
   *  as the write's turn comes, so a socket closed meanwhile writes nothing. */
  attached(id: string, relayed: boolean, still: () => boolean): Promise<void> {
    return this.#queue(id, async () => { if (still()) await this.#put(id, "attached", relayed, PRESENCE_MS); });
  }

  /** Box `id` is between two sockets for up to `ms`: closed here to dial again, or its dial being relayed. */
  moving(id: string, ms: number): Promise<void> {
    return this.#queue(id, async () => {
      const was = this.#mine.get(id);
      if (was === undefined) return void (await this.#put(id, "moving", false, ms));
      // Only over this server's own row: the box may be on another server already.
      const row: Presence = { server: this.#server, state: "moving", relayed: false, until: this.#now() + ms };
      if (await this.#settings.replaceIf(PRESENCE_PREFIX + id, was, row)) this.#mine.set(id, row);
      else this.#mine.delete(id);
    });
  }

  /** Box `id`'s socket here closed: its row goes, where it is still this server's. One that says it is moving stays until
   *  its end: that close was the move's. */
  gone(id: string): Promise<void> {
    return this.#queue(id, async () => {
      const was = this.#mine.get(id);
      this.#mine.delete(id);
      if (was?.state === "attached") await this.#settings.removeIf(PRESENCE_PREFIX + id, was);
    });
  }

  /** Renews the row of each box this server holds that is due; answers those whose row another server wrote since: the
   *  box dialed there, and its socket here is an old one. */
  async renew(): Promise<string[]> {
    const lost: string[] = [];
    for (const id of [...this.#mine.keys()]) {
      await this.#queue(id, async () => {
        const was = this.#mine.get(id);
        if (was?.state !== "attached" || was.until - this.#now() > PRESENCE_MS - PRESENCE_RENEW_MS) return;
        const row: Presence = { ...was, until: this.#now() + PRESENCE_MS };
        if (await this.#settings.replaceIf(PRESENCE_PREFIX + id, was, row)) return void this.#mine.set(id, row);
        const at = presenceOf(await this.#settings.get(PRESENCE_PREFIX + id));
        // No row, an expired one another server swept, or this server's own from before a write that failed: written again,
        // as the socket is still here.
        if (at === undefined || at.until <= this.#now() || at.server === this.#server) return void (await this.#put(id, "attached", was.relayed, PRESENCE_MS));
        this.#mine.delete(id);
        lost.push(id);
      });
    }
    return lost;
  }

  /** Where box `id` is on another server, or undefined. */
  async elsewhere(id: string): Promise<Presence | undefined> {
    return this.#others(presenceOf(await this.#settings.get(PRESENCE_PREFIX + id)));
  }

  /** Every box another server holds or is moving, by its id; rows past their end are removed. */
  async allElsewhere(): Promise<Map<string, Presence>> {
    const found = new Map<string, Presence>();
    for (const row of await this.#settings.all({ prefix: PRESENCE_PREFIX })) {
      const at = presenceOf(row.value);
      const id = row.key.slice(PRESENCE_PREFIX.length);
      const theirs = this.#others(at);
      if (theirs) found.set(id, theirs);
      else if (this.#mine.get(id)?.state !== "attached" && (at === undefined || at.until <= this.#now())) await this.#settings.removeIf(row.key, row.value);
    }
    return found;
  }

  #others(at: Presence | undefined): Presence | undefined {
    return at !== undefined && at.server !== this.#server && at.until > this.#now() ? at : undefined;
  }

  /** Resolves once every write asked for has landed or failed (before the store closes). */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.#writes.values()]);
  }
}
