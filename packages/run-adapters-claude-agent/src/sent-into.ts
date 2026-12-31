/** The messages sent into a running turn (steers), until the host has heard that the model gets each. The CLI hands one to
 *  the model with the turn's next request, and its line of it reaches the log only after that request has reached the
 *  session's model proxy. So a request waits for the messages it holds: it leaves once the log has them and the host was
 *  told, and a stop before that finds them not given. */
export class SentInto {
  private readonly untold = new Set<{ readonly text: string; readonly told: Promise<void> }>();
  /** Those whose line the log has, being written. */
  private readonly writing = new Set<Promise<void>>();
  /** How often the last request held each text: what it holds more of is new. */
  private held: ReadonlyMap<string, number> | undefined;

  /** A message goes to the CLI, its words as it hands them on. `told`: the log has it, and the host was told. */
  sent(text: string, told: Promise<void>): void {
    const one = { text, told };
    this.untold.add(one);
    told.then(() => this.untold.delete(one), () => undefined);
  }

  /** The log has a message's line, which is being written. One that cannot be written stays: no request leaves with it. */
  writes(told: Promise<void>): void {
    this.writing.add(told);
    told.then(() => this.writing.delete(told), () => undefined);
  }

  /** What was sent before belongs to a drive that is over. */
  clear(): void {
    this.untold.clear();
    this.writing.clear();
  }

  /** Until each message a request holds is told. `texts`: those it says were sent into its turn; undefined: it says none. */
  async before(texts: readonly string[] | undefined): Promise<void> {
    const waits = new Set(this.writing);
    if (texts) {
      const now = new Map<string, number>();
      for (const text of texts) now.set(text, (now.get(text) ?? 0) + 1);
      // A session's first request may hold some of an earlier runner's: it tells none apart.
      const was = this.held ?? now;
      for (const [text, count] of now) {
        for (const one of [...this.untold].filter((sent) => sent.text === text).slice(0, Math.max(0, count - (was.get(text) ?? 0)))) waits.add(one.told);
      }
      this.held = now;
    }
    await Promise.all(waits);
  }
}
