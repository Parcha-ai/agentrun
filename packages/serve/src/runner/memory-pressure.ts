// What a runner's container holds of its memory limit, and the claim gate that keeps a claim from taking it to its OOM
// kill. A runner budgets its claims by what each run's harness reserves (memory-claim.ts), but runs grow past that, and the
// container's OOM kill ends every run on it at once. So the runner reads what its container holds, as the kernel reads it
// for the OOM kill: its cgroup's usage less the page cache it can drop (inactive files), of its cgroup's limit. That is on
// its gauge line (runner-metrics.ts gaugeLine: mem_mib, mem_limit_mib, mem_pct), and from MEMORY_REFUSE_PCT of the limit
// the runner claims nothing until it is below MEMORY_RECLAIM_PCT: the runs it holds keep running, and the runs waiting go
// to a runner with room.
import { readFileSync } from "node:fs";

/** A container's memory as its OOM kill reads it: what it holds (usage less inactive page cache) and its limit, bytes. */
export interface ContainerMemory {
  readonly usedBytes: number;
  readonly limitBytes: number;
}

/** Where a container's cgroup is mounted (its own, under a cgroup namespace). */
export const CGROUP_ROOT = "/sys/fs/cgroup";

/** A cgroup v1 limit at or past this is no limit: the kernel's "unlimited" is the largest page-aligned 64-bit value. */
const V1_UNLIMITED = 2 ** 60;

/** From this share of its limit, in percent, a runner claims nothing (memoryGate). */
export const MEMORY_REFUSE_PCT = 85;

/** A runner that stopped claiming at MEMORY_REFUSE_PCT claims again only below this share of its limit, in percent: a
 *  runner near the line says one change, not one each poll. */
export const MEMORY_RECLAIM_PCT = 80;

/** A runner's words while its memory gate refuses (memoryGate). The same words for as long as it refuses, so the runner
 *  says the change once (runner.ts gateOpen): the figures are on its gauge line. */
export const MEMORY_HIGH = `this runner's container holds ${MEMORY_REFUSE_PCT}% or more of its memory limit, so it claims no run until it holds less than ${MEMORY_RECLAIM_PCT}%: a run claimed now could take the container to its OOM kill, and every run on it with it. The runs it holds keep running; the runs waiting go to a runner with room.`;

const bytesOf = (text: string): number | undefined => {
  const value = text.trim();
  return /^\d+$/.test(value) ? Number(value) : undefined;
};

/** `key`'s figure in a cgroup memory.stat, or 0 when it has none. */
const statOf = (stat: string, key: string): number => {
  const line = stat.split("\n").find((row) => row.startsWith(`${key} `));
  return (line && bytesOf(line.slice(key.length + 1))) || 0;
};

const held = (usage: number, inactive: number, limit: number): ContainerMemory => ({ usedBytes: Math.max(0, usage - inactive), limitBytes: limit });

/** The container's memory under cgroup `root` (cgroup v2, else v1), or undefined when it has no limit or none can be read.
 *  v2: memory.current less memory.stat's inactive_file, of memory.max ("max": none). v1: memory/memory.usage_in_bytes less
 *  memory.stat's total_inactive_file, of memory/memory.limit_in_bytes. */
export function containerMemory(root: string = CGROUP_ROOT, read: (path: string) => string = (path) => readFileSync(path, "utf8")): ContainerMemory | undefined {
  const of = (name: string): string | undefined => {
    try {
      return read(`${root}/${name}`);
    } catch {
      return undefined;
    }
  };
  const max = of("memory.max");
  if (max !== undefined) {
    const limit = bytesOf(max);
    const usage = bytesOf(of("memory.current") ?? "");
    if (limit === undefined || limit <= 0 || usage === undefined) return undefined;
    return held(usage, statOf(of("memory.stat") ?? "", "inactive_file"), limit);
  }
  const limit = bytesOf(of("memory/memory.limit_in_bytes") ?? "");
  const usage = bytesOf(of("memory/memory.usage_in_bytes") ?? "");
  if (limit === undefined || limit <= 0 || limit >= V1_UNLIMITED || usage === undefined) return undefined;
  return held(usage, statOf(of("memory/memory.stat") ?? "", "total_inactive_file"), limit);
}

/** What `memory` holds of its limit, in percent. */
export const memoryPct = (memory: ContainerMemory): number => (100 * memory.usedBytes) / memory.limitBytes;

/** The runner's memory gate (runner.ts claimGate): MEMORY_HIGH from MEMORY_REFUSE_PCT of the container's limit until it is
 *  below MEMORY_RECLAIM_PCT, read at each poll (three small files). A container whose memory cannot be read is never refused
 *  here. */
export function memoryGate(read: () => ContainerMemory | undefined = containerMemory): (fresh: boolean) => Promise<string | undefined> {
  let refusing = false;
  return async () => {
    let memory: ContainerMemory | undefined;
    try {
      memory = read();
    } catch {
      memory = undefined;
    }
    if (memory === undefined) {
      refusing = false;
      return undefined;
    }
    const pct = memoryPct(memory);
    refusing = refusing ? pct >= MEMORY_RECLAIM_PCT : pct >= MEMORY_REFUSE_PCT;
    return refusing ? MEMORY_HIGH : undefined;
  };
}

/** One claim gate of `gates`: the first one's refusal, each asked in turn with the poll's freshness until one refuses. */
export function firstRefusal(...gates: ReadonlyArray<(fresh: boolean) => Promise<string | undefined>>): (fresh: boolean) => Promise<string | undefined> {
  return async (fresh) => {
    for (const gate of gates) {
      const words = await gate(fresh);
      if (words !== undefined) return words;
    }
    return undefined;
  };
}
