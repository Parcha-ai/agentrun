// What an API-only server (AGENTRUN_API_ONLY=1) leaves to its launch hook's host (trigger-launch-hook.ts), and so what
// goes undecided by that host when no hook is set. The host is the backend in front: it decides on, starts and bills
// what the hook hands it. Without the hook nothing reaches it, and nothing else says so: the server serves on, and each
// path below quietly skips the host. So an API-only start with no hook says it once, at error level, naming each one,
// and capabilities' `features.launch_hook` says whether the hook is set, for a backend to read before it relies on it.
import { API_ONLY_ENV } from "./env-switch.js";
import { logLine } from "./print.js";
import { LAUNCH_HOOK_SECRET_ENV, LAUNCH_HOOK_URL_ENV } from "./trigger-launch-hook.js";

/** Each thing an API-only server hands its launch hook's host to decide on (`id`), and what becomes of it with no hook
 *  (`without`). A new path that asks the host adds its row here, so the start names it too. */
export const HOOK_DECISIONS: readonly { readonly id: string; readonly without: string }[] = [
  {
    id: "trigger_firings",
    without: "no trigger firing is handed to the host to decide on and start, so a schedule or feed that would start runs can't be made or turned on",
  },
  {
    id: "workspace_scans",
    without: "a workspace's repository scan starts its run on this server, never through the host",
  },
  {
    id: "learning",
    without: "no correction or workflow draft an agent learns is judged by the host, so none of it is kept (learning-judge.ts)",
  },
];

/** The start line's event. */
export const LAUNCH_HOOK_OFF = "launch_hook_off";

/** The start's line for a server with no launch hook: one at error level when it is API-only (`apiOnly`), naming each
 *  decision its host doesn't get and the two settings that give it one; none for a server with the hook (`hooked`) or
 *  one that is not API-only, whose own runs are its own to start. */
export function launchHookOffLine(apiOnly: boolean, hooked: boolean): string | undefined {
  if (!apiOnly || hooked) return undefined;
  const without = HOOK_DECISIONS.map((one) => `${one.id}: ${one.without}`).join("; ");
  return logLine(LAUNCH_HOOK_OFF, {
    level: "error",
    off: HOOK_DECISIONS.map((one) => one.id).join(","),
    line: `this server serves the run API only (${API_ONLY_ENV}=1) and has no launch hook, so its host decides on none of these. ${without}. Set ${LAUNCH_HOOK_URL_ENV} and ${LAUNCH_HOOK_SECRET_ENV} to hand them to the host`,
  });
}
