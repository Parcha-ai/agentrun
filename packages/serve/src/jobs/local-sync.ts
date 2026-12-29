import type { LocalSources } from "../source-sync/local.js";

export function startLocalSync(
  localSourcePublisher: ReturnType<LocalSources["publisher"]>, signal: AbortSignal, shareHost: boolean | undefined,
) {
  let localSourceSweep: Promise<void> = Promise.resolve(), localSourceBusy = false;
  const sweepLocalSources = () => {
    if (localSourceBusy || signal.aborted) return localSourceSweep;
    localSourceBusy = true;
    localSourceSweep = localSourcePublisher.tick(signal).then(() => undefined).catch(() => {
      if (!signal.aborted) process.stderr.write("agentrun-serve: source setup sync could not finish; the last complete snapshot is retained. Check the source status and connection.\n");
    }).finally(() => { localSourceBusy = false; });
    return localSourceSweep;
  };
  // A share host publishes no agent's sources: a reused folder's agent with source sync on would get new revisions there,
  // and the host answers none of the routes that show or stop that sync.
  const localSourceTimer = shareHost ? undefined : setInterval(() => void sweepLocalSources(), 30_000);
  localSourceTimer?.unref();
  return {
    sweepLocalSources,
    cancel: () => clearInterval(localSourceTimer),
    get current() { return localSourceSweep; },
  };
}
