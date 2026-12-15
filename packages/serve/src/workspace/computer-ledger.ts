// The ledger a provider takes when its sessions carry no labels of their own (its descriptor's `ledger`: the option its
// create() takes it as): each session's whole entry, kept by its id in the store's computer ledger, under the provider's
// id, so the provider's list, an attach by labels and the janitor outlive a restart of the server. The labels go in their
// own column; the rest of the entry (a phone's image and deadline) is kept as the provider gave it. Every read is a fresh
// copy, as a provider's own in-memory ledger gives. Which provider takes one is its descriptor's to say, never serve's.
import type { ComputerLedger, ComputerLedgerRow } from "../store/store.js";

/** A session's entry as a provider keeps it: its id, our labels, and the provider's own fields. */
export interface LedgerEntry {
  id: string;
  labels: Record<string, string>;
}

/** One provider's ledger, in the shape a descriptor's `ledger` option takes: put, claim, get, list, remove and swap of its entries. */
export interface ProviderLedger<E extends LedgerEntry = LedgerEntry> {
  put(entry: E): Promise<void>;
  /** entry put only while none is kept under its id, in one statement: whether it was put. */
  claim(entry: E): Promise<boolean>;
  get(id: string): Promise<E | undefined>;
  list(): Promise<E[]>;
  remove(id: string): Promise<void>;
  /** entry put in place of `was` only while the kept entry is still `was` as read, in one statement: whether it was put. */
  swap(was: E, entry: E): Promise<boolean>;
  /** Consumes the exact row and optionally claims another ID in the same transaction. */
  consume(was: E, into?: E): Promise<boolean>;
}

const entryOf = <E extends LedgerEntry>({ sessionId, labels, detail }: ComputerLedgerRow): E => ({ ...detail, id: sessionId, labels: { ...labels } }) as unknown as E;

const stored = ({ id, labels, ...detail }: LedgerEntry) => ({ sessionId: id, labels, detail });

/** `provider`'s ledger over the store's computer ledger. */
export function storeLedger<E extends LedgerEntry = LedgerEntry>(ledger: ComputerLedger, provider: string): ProviderLedger<E> {
  return {
    put: async (entry) => {
      const { id, labels, ...detail } = entry;
      await ledger.put(provider, id, labels, detail);
    },
    claim: (entry) => {
      const { id, labels, ...detail } = entry;
      return ledger.claim(provider, id, labels, detail);
    },
    get: async (id) => {
      const row = await ledger.get(provider, id);
      return row === undefined ? undefined : entryOf<E>(row);
    },
    list: async () => (await ledger.list(provider)).map((row) => entryOf<E>(row)),
    remove: (id) => ledger.remove(provider, id),
    consume: (was, into) => ledger.consume(provider, stored(was), into && stored(into)),
    swap: async (was, entry) => {
      const { id: _wasId, labels: wasLabels, ...wasDetail } = was;
      const { id, labels, ...detail } = entry;
      if (was.id !== id) return false;
      return ledger.swap(provider, id, { labels: wasLabels, detail: wasDetail }, labels, detail);
    },
  };
}
