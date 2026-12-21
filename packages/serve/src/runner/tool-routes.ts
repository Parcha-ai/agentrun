import type { RunLaunch } from "../run-launch.js";
import { RUNNER_STALE_MS, type Runners } from "../store/store.js";
import { parseToolName } from "../tool-names.js";
import type { Tooling } from "../tool-plane.js";
import { RUNNER_VERSION } from "./presence.js";

type Carrier = "fal" | "mcp" | "monid" | "web";

// Read the effective grants (including defaults and workflow nodes), never
// the model's choice of wire name. No catch-all route may claim v1 support.
export function requiredCarriers(launch: RunLaunch, tooling: Tooling): Carrier[] {
  if (!launch.features?.tool_admission_v1) return [];
  const unsupported = () => new Error("Unsupported protected tool route.");
  if (!launch.hostScope || launch.native || launch.sdk || launch.cli_learning || launch.pane) {
    throw unsupported();
  }
  // A media program runs only on the media loop. Extra agent grants are
  // unreachable there and must not strand an accepted job on reclaim.
  if (launch.mediaProgram) {
    if (tooling.workflow || !tooling.tools.includes("fal")) throw unsupported();
    return ["fal"];
  }
  if (tooling.browserComputer) throw unsupported();
  const required = new Set<Carrier>();
  for (const name of tooling.tools) {
    // Native search runs inside a CLI or a model request, outside the direct web sender.
    if (name === "web_search" && launch.plane?.web_search === "native") throw unsupported();
    const tool = parseToolName(name);
    if (name === "web_search" || name === "web_fetch") required.add("web");
    else if (!tooling.workflow && (tool?.kind === "mcp" || tool?.kind === "mcp-server")) required.add("mcp");
    else if (!tooling.workflow && (tool?.kind === "monid" || tool?.kind === "monid-provider")) required.add("monid");
    else throw unsupported();
  }
  return [...required];
}

// Input to runFeatures for new launches only. Readiness belongs to a live
// incarnation, not a reusable runner name. A draining version still counts
// for compatibility, and cannot by itself make a pool available.
export async function toolAdmissionReady(runners: Pick<Runners, "live">, required: readonly Carrier[],
  installed: ReadonlyMap<string, ReadonlySet<Carrier>>, build = RUNNER_VERSION) {
  const live = await runners.live(RUNNER_STALE_MS);
  return required.length > 0 && live.some(row => row.refused === null) && live.every(row =>
    row.version === build && (row.refused !== null || required.every(c => installed.get(row.incarnation)?.has(c))));
}
