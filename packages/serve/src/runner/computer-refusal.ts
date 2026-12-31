import { HOST_PHASE } from "../timeline/index.js";

/** What `entry` says of a computer of the run's own refused at its start for its provider's moment, before anything of the
 *  run was sent to it: why, and the tool calls that waited for it (`refused` on the phase row that says so). */
export const refusalOf = ({ kind, data }: { readonly kind: string; readonly data?: unknown }): { readonly reason: string; readonly calls?: readonly string[] } | undefined =>
  kind === HOST_PHASE ? (data as { refused?: { reason: string; calls?: string[] } } | undefined)?.refused : undefined;
