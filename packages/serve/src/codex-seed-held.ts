// The seeds of Codex's state databases the runners in this process hold in memory (adapters.ts startCodexStateSeed, for
// runs of the runner's own user): kept apart from adapters.ts so a runner's claim side reads one without loading the
// adapters.
import { resolve } from "node:path";
import type { HeldStateSeed } from "@parcha/agentrun-harness-codex";
import { facts as codexFacts } from "@parcha/agentrun-harness-codex/facts";

/** Each runner's seed, by its data folder: the bytes of the five databases, which no run's process can write. Set when a
 *  make ends, gone at the runner's stop. */
const held = new Map<string, HeldStateSeed>();

export function holdCodexStateSeed(data: string, seed: HeldStateSeed): void {
  held.set(resolve(data), seed);
}

export function dropHeldCodexStateSeed(data: string): void {
  held.delete(resolve(data));
}

/** The seed a runner on `data` holds, for a claim of `harness`: the claim's run's process asks for it (held.ts
 *  codexStateSeed). None for a run of another harness, and none while there is none. */
export function heldCodexStateSeed(data: string, harness: string | undefined): HeldStateSeed | undefined {
  return harness === codexFacts.id ? held.get(resolve(data)) : undefined;
}
