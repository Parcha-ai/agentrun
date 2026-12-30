// What a run's record holds of a message that was handed to its loop mid turn, for a row that must not go on before all of
// it is written. A step or a program's own log counts once its commit has ended.

/** `logged`: the program's own log holds `words`. `steered`: the record holds all it will of the message `id` (`words`)
 *  its loop has answered for: Claude Code's and Codex's loops place it in a step of their own, and Claude Code logs it
 *  too. pi keeps it queued and OpenCode's server holds it, neither on the record. */
export function recordKept(entries) {
  const done = new Set(entries.filter((one) => one.kind === "kernel.end").map((one) => one.data.stepId));
  const logged = (words) => entries.some((one) => one.kind === "kernel.start" && done.has(one.data.stepId) && JSON.stringify(one.data.input?.streams ?? {}).includes(words));
  const steered = (harness, id, words) => !["claude-agent", "codex"].includes(harness) || (done.has(`place:${id}#0`) && (harness !== "claude-agent" || logged(words)));
  return { logged, steered };
}
