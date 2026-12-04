// The bytes of file data a synced folder holds in memory at once, across every sync in the process: a semaphore on
// bytes, not on files. A sync that moves a 2 GiB folder of large files holds at most SYNC_WINDOW_BYTES of any one of
// them, and every sync and push in the process together hold at most what the budget gives out (syncBudget,
// SYNC_BUDGET_BYTES by default), so many runs syncing large files at once wait their turn instead of filling the
// process's memory.
//
// A grant is asked for once per piece of work and held until that work let its bytes go; work that holds a grant never
// asks for another before it lets the first go. Grants are given in the order they were asked for, so a large one is
// never passed over by a stream of small ones, and since no holder waits on a second grant, every grant is given in
// time. A grant larger than the budget is cut to the whole budget: it waits until nothing else is held, then runs alone.

/** The most bytes of file data the syncs of one process hold at once, by default (syncBudget). */
export const SYNC_BUDGET_BYTES = 256 * 1024 * 1024;

/**
 * The most bytes of one file a sync holds at once. A file up to it moves whole; a larger one moves in pieces, and a sink
 * that takes a file in pieces (SyncSink.putStream) holds at most this much of it at a time.
 */
export const SYNC_WINDOW_BYTES = 16 * 1024 * 1024;

/** Lets a grant's bytes go. A second call does nothing. */
export type Release = () => void;

/** Bytes given out in grants, at most `capacity` at once, first asked first given. */
export class ByteBudget {
	readonly capacity: number;
	#held = 0;
	#peak = 0;
	#waiting: { bytes: number; give: () => void }[] = [];

	constructor(capacity: number) {
		if (!(Number.isSafeInteger(capacity) && capacity > 0)) throw new RangeError(`a byte budget is a whole number of bytes above 0, not ${capacity}`);
		this.capacity = capacity;
	}

	/** The bytes held now. */
	get held(): number {
		return this.#held;
	}

	/** The most bytes held at once since the budget was made. */
	get peak(): number {
		return this.#peak;
	}

	/**
	 * A grant of `bytes` (cut to the capacity), once the bytes are free and every grant asked for before it was given. A
	 * signal that aborts while it waits rejects it, and nothing is held for it.
	 */
	acquire(bytes: number, signal?: AbortSignal): Promise<Release> {
		const want = Math.min(Math.max(0, Math.ceil(bytes)), this.capacity);
		if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
		if (this.#waiting.length === 0 && this.#held + want <= this.capacity) return Promise.resolve(this.#give(want));
		return new Promise<Release>((resolve, reject) => {
			const waiter = {
				bytes: want,
				give: () => {
					signal?.removeEventListener("abort", onAbort);
					resolve(this.#give(want));
				},
			};
			const onAbort = () => {
				const at = this.#waiting.indexOf(waiter);
				if (at < 0) return;
				this.#waiting.splice(at, 1);
				reject(signal?.reason ?? new Error("aborted"));
				// The one behind it may fit now.
				this.#wake();
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			this.#waiting.push(waiter);
		});
	}

	#give(bytes: number): Release {
		this.#held += bytes;
		this.#peak = Math.max(this.#peak, this.#held);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.#held -= bytes;
			this.#wake();
		};
	}

	#wake(): void {
		for (let first = this.#waiting[0]; first !== undefined && this.#held + first.bytes <= this.capacity; first = this.#waiting[0]) {
			this.#waiting.shift();
			first.give();
		}
	}
}

/** The budget every sync and push in this process shares, unless it is given its own. */
export const syncBudget = new ByteBudget(SYNC_BUDGET_BYTES);
