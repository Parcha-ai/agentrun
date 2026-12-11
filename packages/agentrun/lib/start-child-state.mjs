/** @typedef {{ kind: "spawn_failed", error: Error } | { kind: "exited", code: number | null, signal: string | null }} ChildEnd */
/** @typedef {{ kind: "waiting" } | { kind: "listening", address: string } | { kind: "ready" } | { kind: "announced" }} Announcement */
/** @typedef {{
 *   result: { kind: "pending" } | ChildEnd,
 *   announcement: Announcement,
 *   pipes: "reading" | "closed",
 *   sent: readonly string[],
 * }} StartChildState */
/** @typedef {ChildEnd | Exclude<Announcement, { kind: "waiting" }> | { kind: "closed" } | { kind: "forward", signal: string }} ChildEvent */

/** @returns {StartChildState} */
export const startChildState = () => ({ result: { kind: "pending" }, announcement: { kind: "waiting" }, pipes: "reading", sent: [] });

/** The process can exit while its pipes still carry an address or a diagnostic. Keep each observation independently.
 * @param {StartChildState} state
 * @param {ChildEvent} event
 * @returns {StartChildState}
 */
export function moveStartChild(state, event) {
  switch (event.kind) {
    case "spawn_failed":
    case "exited":
      return state.result.kind === "pending" ? { ...state, result: event } : state;
    case "closed":
      return state.pipes === "reading" ? { ...state, pipes: "closed" } : state;
    case "forward":
      return { ...state, sent: [...state.sent, event.signal] };
    case "listening":
      return state.announcement.kind === "waiting" ? { ...state, announcement: event } : state;
    case "ready":
      return state.announcement.kind === "waiting" || state.announcement.kind === "listening" ? { ...state, announcement: event } : state;
    case "announced":
      return state.announcement.kind === "ready" ? { ...state, announcement: event } : state;
  }
}
