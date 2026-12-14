// Where a harness's lines go (adapters.ts harnessLog). In a run's own process, its runner's log: that process runs as a
// user of its own, and no log collects its stderr, so its model proxy's lines (a stop's count, a refusal) were lost.
// Elsewhere, unset: the process's stderr. Its own module, so a run's process sets it without loading the adapters.

let sink: ((line: string) => void) | undefined;

/** Sends every harness's lines in this process to `to` (each line without its line feed), or back to stderr (undefined). */
export function harnessLogTo(to: ((line: string) => void) | undefined): void {
  sink = to;
}

/** Writes one harness line (ending in its line feed) where harnessLogTo sends them. */
export function writeHarnessLine(line: string): void {
  if (sink) sink(line.replace(/\n$/, ""));
  else process.stderr.write(line);
}
