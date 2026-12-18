// One decision, one credential context. Never cache across callers or mistake
// an account limit or a published machine shape for capacity.
import type { AvailabilityContext, AvailabilityRow, CapacityChoice, ComputerProvider, ProviderEntry } from "@parcha/agentrun-computer";
import type { Needs } from "./computers-held.js";
import type { Settings } from "./store/index.js";

export type CapacityProvider = (id: string) => Promise<Pick<ComputerProvider, "available">>;
export interface Availability {
  source: "vendor" | "declared";
  evidence: "capacity" | "catalog" | "quota" | "unknown";
  read_at: string;
  rows: AvailabilityRow[];
  error?: string;
}

const timedOut = "Capacity check timed out. Availability unknown.";
const failed = "Capacity check failed. Availability unknown.";
const unknown = (error: string): Availability => ({ source: "vendor", evidence: "unknown", read_at: new Date().toISOString(), rows: [], error });

function declared(entry: ProviderEntry): Availability {
  const evidence = entry.availability === "catalog" || entry.availability === "quota" ? entry.availability : "unknown";
  const types = new Set(entry.capabilities.flatMap((cap) => cap.gpu?.types ?? []));
  const rows = [...types].map((type) => ({ type, regions_with_capacity: null }));
  return { source: "declared", evidence, read_at: new Date().toISOString(), rows };
}

async function read(provider: CapacityProvider, id: string, needs: Needs, end: number): Promise<Availability> {
  const now = Date.now();
  const deadline = Math.min(now + 2500, end);
  if (deadline <= now) return unknown(timedOut);
  const controller = new AbortController();
  const { signal } = controller;
  const context: AvailabilityContext = {
    deadline, signal,
    ...(needs.cpus === undefined ? {} : { cpus: needs.cpus }),
    ...(needs.memoryGb === undefined ? {} : { memoryGb: needs.memoryGb }),
    ...(needs.size === undefined ? {} : { size: needs.size }),
  };
  // Bound even an adapter that ignores cancellation, including loading its credentials.
  let timer: ReturnType<typeof setTimeout>;
  const cutoff = new Promise<Availability>((resolve) => {
    timer = setTimeout(() => {
      resolve(unknown(timedOut));
      controller.abort();
    }, deadline - now);
  });
  const query = async (): Promise<Availability> => {
    try {
      const adapter = await provider(id);
      if (signal.aborted || Date.now() >= deadline) return unknown(timedOut);
      if (!adapter.available) return unknown(failed);
      const rows = await adapter.available(context);
      if (Date.now() >= deadline) return unknown(timedOut);
      return { source: "vendor", evidence: "capacity", read_at: new Date().toISOString(), rows };
    } catch {
      return unknown(signal.aborted || Date.now() >= deadline ? timedOut : failed);
    }
  };
  try {
    return await Promise.race([cutoff, query()]);
  } finally {
    clearTimeout(timer!);
  }
}

export function capacityResolver(provider: CapacityProvider | undefined, needs: Needs, callerDeadline = Infinity) {
  // Readiness and declared offers do not spend the shared three seconds of vendor I/O.
  // The caller's absolute deadline always applies, including during setup.
  let end: number | undefined;
  const pending = new Map<string, Promise<Availability>>();
  return (entry: ProviderEntry, ask = needs): Promise<Availability> => {
    const key = entry.availability === "machine" ? JSON.stringify([entry.id, ask.size, ask.cpus, ask.memoryGb]) : entry.id;
    const had = pending.get(key);
    if (had) return had;
    const reading = provider && (entry.availability === "gpu" || entry.availability === "machine")
      ? read(provider, entry.id, ask, end ??= Math.min(Date.now() + 3000, callerDeadline))
      : Promise.resolve(declared(entry));
    pending.set(key, reading);
    return reading;
  };
}

/** Keep the ordinary descriptor fit and ranking. A GPU read says nothing about
 *  CPU-only machines. The cheapest matching SKU supplies the observed price. */
export function capacityFit(entry: ProviderEntry, result: Availability | undefined, needs: Needs): { reason?: string; row?: AvailabilityRow } {
  if (!result || result.source === "declared" || (entry.availability === "gpu" && !needs.gpu)) return {};
  if (result.error) return { reason: result.error };
  const { gpu } = needs;
  const offered = result.rows.filter((row) => row.startable !== false && row.regions_with_capacity?.length);
  const fits = offered.filter((row) =>
    (!gpu || (row.gpu?.count === gpu.count && (row.gpu.type === gpu.type || row.aliases?.includes(gpu.type)))) &&
    (row.cpus === undefined || row.cpus >= (needs.cpus ?? 0)) &&
    (row.memory_gb === undefined || row.memory_gb >= (needs.memoryGb ?? 0)));
  const row = fits.sort((a, b) => (a.usd_per_hour ?? Infinity) - (b.usd_per_hour ?? Infinity))[0];
  if (row) return { row };
  const alternatives = offered.map((r) => `${r.gpu ? `${r.gpu.count}x ${r.gpu.type}` : r.type} in ${r.regions_with_capacity!.join(", ")}`);
  return { reason: `No matching capacity. Capacity: ${alternatives.join(", ") || "none"}.` };
}

const prefix = "computer.capacity.";
const keepMs = 5000;
// A server-minted run id is the only handle. No labels, run bodies or caller keys.
export async function saveChoice(settings: Pick<Settings, "putIfAbsent">, run: string, provider: string, row: AvailabilityRow, readAt: string) {
  const expires = Date.parse(readAt) + keepMs;
  if (expires > Date.now()) await settings.putIfAbsent(prefix + run, { provider, row, expires });
}

export async function takeChoice(settings: Pick<Settings, "get" | "removeIf">, run: string, provider: string): Promise<CapacityChoice | undefined> {
  const key = prefix + run;
  const had = await settings.get(key) as (CapacityChoice & { provider: string }) | undefined;
  if (!had || had.provider !== provider || !await settings.removeIf(key, had) || had.expires <= Date.now()) return;
  return { row: had.row, expires: had.expires };
}

export async function sweepChoices(settings: Pick<Settings, "all" | "removeIf">, now: number) {
  for (const row of await settings.all({ prefix })) {
    if (now - row.updatedAt >= keepMs) await settings.removeIf(row.key, row.value);
  }
}
