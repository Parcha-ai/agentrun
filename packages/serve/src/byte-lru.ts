/** A map bounded in bytes, the least recently used entry going first: each entry costs `costOf(key, value)`, and once the
 *  entries cost more than `budget()` the oldest read or written go until they fit. An entry that alone costs more than
 *  the budget is not kept. The budget is read at each write, so a smaller one takes effect at the next write. */
export class ByteLru<V> {
  readonly #entries = new Map<string, { readonly value: V; readonly cost: number }>();
  #bytes = 0;

  constructor(private readonly budget: () => number, private readonly costOf: (key: string, value: V) => number) {}

  /** The bytes the entries cost now, as counted. */
  get bytes(): number {
    return this.#bytes;
  }

  get size(): number {
    return this.#entries.size;
  }

  /** The value kept for `key`, now the most recently used; undefined when none is kept. */
  get(key: string): V | undefined {
    const entry = this.#entries.get(key);
    if (entry === undefined) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  /** `value` kept for `key` as the most recently used, the oldest entries dropped until all fit the budget. */
  set(key: string, value: V): void {
    this.delete(key);
    const cost = this.costOf(key, value);
    const budget = this.budget();
    if (cost > budget) return;
    this.#entries.set(key, { value, cost });
    this.#bytes += cost;
    for (const [oldest, entry] of this.#entries) {
      if (this.#bytes <= budget) break;
      this.#entries.delete(oldest);
      this.#bytes -= entry.cost;
    }
  }

  has(key: string): boolean {
    return this.#entries.has(key);
  }

  delete(key: string): boolean {
    const entry = this.#entries.get(key);
    if (entry === undefined) return false;
    this.#entries.delete(key);
    this.#bytes -= entry.cost;
    return true;
  }

  keys(): IterableIterator<string> {
    return this.#entries.keys();
  }
}
