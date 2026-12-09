// A run's computer as the run read shows it: `computer: {kind, provider, image?, gpu?, state, why?}`. The run's own state says where
// its computer is (not started yet: starting; going: ready; waiting on its person with its computer let go: released;
// over: ended), and a run whose computer could not be had
// fails with the code computer_unavailable and the server's words, which the field carries as why. Whether the owner
// has taken it over comes through the port ComputerStateOf, passed in where the run read is answered (server.ts, from
// the store-backed take-over's computerHoldOf).
import type { CallerImage } from "@parcha/agentrun-computer";
import { type ComputerKind, type ComputerSetting, gpuOf } from "./computer-setting.js";
import { COMPUTER_UNAVAILABLE } from "./computers.js";
import { COMPUTER_TERMINAL } from "./run-status.js";

/** What a computer is doing, as a run reads it. */
export type ComputerState = "starting" | "ready" | "taken_over" | "released" | "ended" | "failed";
/** The states of a computer its run still has. */
export const COMPUTER_UP: ReadonlySet<ComputerState> = new Set(["starting", "ready", "taken_over"]);

/** The port the run read's computer field reads: run `runId`'s computer state with the owner's hold, "taken_over" while
 *  the owner holds it, else `state` as given. */
export type ComputerStateOf = (runId: string, state: ComputerState) => ComputerState;

/** A run, as much of it as its computer's field reads. `released`: the run waits on its person (parked) and its claim let
 *  its computer go, none kept for its resume (workspace/computer-kept.ts). */
export type RunStateRead = { id: string; status: string; error?: { code: string; message: string }; released?: boolean };

export type RunComputerField = { kind: ComputerKind; provider: string; image?: CallerImage; gpu?: { type: string; count: number }; cpus?: number; memory_mb?: number; volumes?: Record<string, string>; state: ComputerState; why?: string };

/** The run's `computer` field: absent for a run with none; failed with why when its computer could not be had; ended
 *  once the run is over; released while it waits with its computer let go; else starting (queued) or ready (going),
 *  taken_over while the owner holds it (`stateOf`). With the setting's image and a sandbox's GPUs where it names them:
 *  a computer that comes up has exactly those (the claim selects the image's configuration, and the provider's checks
 *  hold it to the GPUs), so a client sees what it pinned; and a sandbox's or a desktop's CPUs and memory where it asks
 *  for them (its provider's size that holds them, which a start refuses where it has none); a sandbox's named volumes,
 *  by mount path, where it names them. */
export function runComputerField(setting: ComputerSetting, run: RunStateRead, stateOf?: ComputerStateOf): RunComputerField | undefined {
  if (setting.kind === "none") return undefined;
  const gpu = gpuOf(setting);
  const sized = setting.kind === "sandbox" || setting.kind === "desktop" ? { ...(setting.cpus === undefined ? {} : { cpus: setting.cpus }), ...(setting.memory_mb === undefined ? {} : { memory_mb: setting.memory_mb }) } : {};
  const volumes = setting.kind === "sandbox" ? setting.volumes : undefined;
  const base = { kind: setting.kind, provider: setting.provider, ...(setting.image === undefined ? {} : { image: setting.image }), ...(gpu === undefined ? {} : { gpu: { type: gpu.type, count: gpu.count } }), ...sized, ...(volumes === undefined ? {} : { volumes: { ...volumes } }) };
  if (run.error?.code === COMPUTER_UNAVAILABLE) return { ...base, state: "failed", why: run.error.message };
  if (COMPUTER_TERMINAL.has(run.status)) return { ...base, state: "ended" };
  if (run.released) return { ...base, state: "released" };
  const state: ComputerState = run.status === "queued" ? "starting" : "ready";
  return { ...base, state: stateOf ? stateOf(run.id, state) : state };
}
