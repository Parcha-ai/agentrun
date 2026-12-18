// The filed Workspace is a fresh wrapper for each claim. Only a voice-capable board registers
// one, and only fal's gateway submit and fresh save can put bytes in it. No media path is read.
import { createHash } from "node:crypto";
import type { Workspace } from "./workspace.js";

const claims = new WeakMap<Workspace, FalVoices>();
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const LIMIT = 8;

class FalVoices {
  private readonly jobs = new Map<string, string>();
  private readonly clips = new Map<string, { bytes: Uint8Array; sha256: string }>();

  submitted(model: string, id: string) {
    this.jobs.set(id, model);
    if (this.jobs.size > LIMIT) this.jobs.delete(this.jobs.keys().next().value!);
  }

  saved(model: string, id: string, name: string, bytes: Uint8Array) {
    if (this.jobs.get(id) !== model || bytes.length > 66_000 || this.clips.has(name)) return;
    this.clips.set(name, { sha256: digest(bytes), bytes: Uint8Array.from(bytes) });
    if (this.clips.size > LIMIT) this.clips.delete(this.clips.keys().next().value!);
  }

  read(name: string) {
    const clip = this.clips.get(name);
    if (!clip) return;
    if (digest(clip.bytes) !== clip.sha256) throw new Error("Voice receipt mismatch");
    return clip.bytes.slice();
  }
}

export function enableFalVoices(work: Workspace) {
  const voices = new FalVoices();
  claims.set(work, voices);
  return voices;
}

export function falVoicesFor(work: Workspace) {
  return claims.get(work);
}

/** The tools are the ones actually bound to this session. A direct fal key cannot supply a voice. */
export function withFalVoice(instructions: string, work: Workspace, tools: readonly { name: string }[], gatewayAllowed: boolean): string {
  if (!gatewayAllowed || !claims.has(work) || !tools.some(({ name }) => name === "fal")) return instructions;
  return instructions + `\n\nFor an explicitly requested same-run fal WAV, use a fresh, compatible audio or audio_file result
of the authorized gateway job. In Code Mode pass the matching job.files[i].path.split("/").pop()
as voice_file. Never pass a URL or path. Kept files and previous claims do not qualify.
If unavailable, request a compatible upload. Do not submit another job automatically.`;
}
