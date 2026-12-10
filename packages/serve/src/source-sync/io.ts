/** Private durable I/O ownership, not a lease. Deletion first marks the agent archived/purging, then checks these
 * receipts before removing any folders/disks. Writers insert first, then check that mark, then touch the filesystem.
 * Those opposite orders prevent either process from overlooking an already admitted writer. Never use a read-only
 * store snapshot here: each read must see the preceding committed insertion/mark from the other process.
 *
 * A returned/aborted remote request need not mean its remote writes stopped. Unknown outcomes remain recorded,
 * regardless of age. Recovery needs independent proof that the old writer AND any remote operations have settled;
 * this module deliberately offers no timeout takeover or bulk clear. */
import { createHash, randomUUID } from "node:crypto";
import { purgingKey } from "../agent-delete.js";
import { ApiError } from "../errors.js";
import { canonical } from "../store/agent-body.js";
import type { Store } from "../store/store.js";

type IOStore = Pick<Store, "agents" | "settings">;
type IOKind = "snapshot" | "placement";
type SourceIORow = { version: 1; token: string; instance: string; kind: IOKind; startedAt: number };
export type SourceIOState =
  | { kind: "settled" }
  | { kind: "reserved" }
  /** Owner unknown. The owner may still be running elsewhere. */
  | { kind: "unresolved" };

export const SOURCE_IO_LIMIT = 32;
export const sourceIOPrefix = (agentId: string): string => `source-sync.io.${createHash("sha256").update(agentId).digest("hex")}.`;
const instance = randomUUID();
const operationHash = (operation: string): string => createHash("sha256").update(operation).digest("hex");
const busy = (): ApiError => new ApiError("agent_not_runnable", "A source operation is still writing or has an unresolved outcome. Confirm that its owning writer and remote operations have stopped before deleting this agent or recovering its source write receipt.");
export interface SourceIOReceipt {
  /** Call only after every owned write/exec and resource cleanup settled. For placement, this includes confirmed
   * admission (the live run now protects the files) or confirmed rollback. Never call after an uncertain failure. */
  settled(): Promise<void>;
}
function presentState(value: unknown, held?: SourceIORow): SourceIOState {
  return { kind: held && canonical(held) === canonical(value) ? "reserved" : "unresolved" };
}

async function requireIdle(settings: IOStore["settings"], agentId: string, held?: ReadonlyMap<string, WeakRef<SourceIORow>>): Promise<void> {
  const rows = await settings.all({ prefix: sourceIOPrefix(agentId) });
  if (rows.some(({ key, value }) => presentState(value, held?.get(key)?.deref()).kind !== "settled")) throw busy();
}

class SourceIORepository {
  // A caller can drop an unsettled handle. Keep its durable row and let the in-memory reference expire.
  readonly #held = new Map<string, WeakRef<SourceIORow>>();
  readonly #released = new FinalizationRegistry<string>(key => {
    if (!this.#held.get(key)?.deref()) this.#held.delete(key);
  });

  constructor(private readonly store: IOStore, private readonly instanceId: string) {}

  state(agentId: string, operation: string): Promise<SourceIOState> {
    return this.stateByKey(sourceIOPrefix(agentId) + operationHash(operation));
  }

  async stateByKey(key: string): Promise<SourceIOState> {
    const value = await this.store.settings.get(key);
    return value === undefined ? { kind: "settled" } : presentState(value, this.#held.get(key)?.deref());
  }

  async reserve(agentId: string, kind: IOKind, operation?: string): Promise<SourceIOReceipt> {
    return (await this.#hold(agentId, kind, operation)).receipt;
  }

  async with<T>(agentId: string, kind: IOKind, work: () => Promise<T>): Promise<T> {
    const { receipt, forget } = await this.#hold(agentId, kind);
    try {
      const result = await work();
      await receipt.settled();
      return result;
    } finally {
      // An uncertain outcome leaves the row blocking deletion, even after this call returns.
      forget();
    }
  }

  requireIdle(agentId: string): Promise<void> {
    return requireIdle(this.store.settings, agentId, this.#held);
  }

  async #hold(agentId: string, kind: IOKind, operation?: string) {
    // An auxiliary run's stable key prevents two runners from preparing the same run.
    const { settings, agents } = this.store;
    const prefix = sourceIOPrefix(agentId), token = randomUUID();
    const key = prefix + (operation === undefined ? token : operationHash(operation));
    const value: SourceIORow = { version: 1, token, instance: this.instanceId, kind, startedAt: Date.now() };
    const saved = await settings.putIfAbsent(key, value, { prefix, limit: SOURCE_IO_LIMIT });
    if (canonical(saved ?? null) !== canonical(value)) throw busy();

    const ref = new WeakRef(value);
    this.#held.set(key, ref);
    this.#released.register(value, key, ref);
    const forget = () => {
      if (this.#held.get(key) === ref) this.#held.delete(key);
      this.#released.unregister(ref);
    };
    const receipt: SourceIOReceipt = { async settled() {
      try {
        if (!await settings.removeIf(key, value) && await settings.get(key) !== undefined)
          throw new ApiError("precondition_failed", "The source write receipt changed; its new owner must resolve it.");
      } finally {
        forget();
      }
    } };

    try {
      const agent = await agents.get(agentId);
      if (!agent || agent.archivedAt !== null || agent.purgedAt !== null || await settings.get(purgingKey(agentId)) !== undefined)
        throw new ApiError("agent_not_runnable", "Source writes require an active agent that is not being deleted.");
    } catch (error) {
      // The write has yet to start, so its exact receipt is safe to release after a failed read.
      await receipt.settled().catch(() => undefined);
      throw error;
    }
    return { receipt, forget };
  }
}

export function sourceIORepository(store: IOStore, { instanceId = instance }: { instanceId?: string } = {}): SourceIORepository {
  return new SourceIORepository(store, instanceId);
}

const repositories = new WeakMap<IOStore["settings"], SourceIORepository>();
function repositoryFor(store: IOStore): SourceIORepository {
  let repository = repositories.get(store.settings);
  if (!repository) {
    repository = sourceIORepository(store);
    repositories.set(store.settings, repository);
  }
  return repository;
}

export async function beginSourceIO(store: IOStore, agentId: string, kind: IOKind, operation?: string): Promise<SourceIOReceipt> {
  return repositoryFor(store).reserve(agentId, kind, operation);
}

export async function withSourceIO<T>(store: IOStore, agentId: string, kind: IOKind, work: () => Promise<T>): Promise<T> {
  return repositoryFor(store).with(agentId, kind, work);
}

/** Call only AFTER deletion's durable archive/purging mark and BEFORE any folder/disk removal. The caller must keep
 * that mark through failure/retry. Reading this alone does not reserve deletion or authorize an unmarked purge. */
export async function requireSourceIOIdle(store: Pick<Store, "settings">, agentId: string): Promise<void> {
  return repositories.get(store.settings)?.requireIdle(agentId) ?? requireIdle(store.settings, agentId);
}
