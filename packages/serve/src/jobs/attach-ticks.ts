import type { AttachRoutes } from "../computer-attach.js";
import { PAIRED_ROUTE_MS } from "../workspace/paired-route.js";

export function startAttachTicks(
  attach: Pick<AttachRoutes, "tick">, apiOnly: boolean | undefined,
  attachLog: (event: string, fields: Record<string, string>) => void,
) {
  // A paired computer's socket goes where its route says (workspace/paired-route.ts): the tick moves a socket in the
  // wrong place, every PAIRED_ROUTE_MS. A runner apart takes a route whether this server's own runner runs beside it or
  // not (its runners on other hosts, AGENTRUN_RUNNER_HOSTS), so the tick runs on both. It does nothing while no computer
  // is paired; with a runner beside it, nothing past its one read of the routes while no route row is there and no box
  // is relayed (computer-attach.ts tick).
  // The ticks still running, so a failed start and close() wait them out before the store closes.
  const routeTicks = new Set<Promise<void>>();
  const routeTick = apiOnly !== true
    ? setInterval(() => {
      const ticked: Promise<void> = attach.tick()
        .catch((error: unknown) => attachLog("computer_route_tick_failed", { error: error instanceof Error ? error.message : String(error), level: "error" }))
        .finally(() => void routeTicks.delete(ticked));
      routeTicks.add(ticked);
    }, PAIRED_ROUTE_MS)
    : undefined;
  routeTick?.unref();
  return { cancel: () => clearInterval(routeTick), ticks: routeTicks };
}
