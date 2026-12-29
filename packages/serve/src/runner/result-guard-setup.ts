// A claim's result check as each call of it sets it up, MCP and monid alike (mcp-run.ts resultGuardForClaim).
import type { McpGatewayOptions } from "../mcp-gateway.js";
import { errLine } from "../line-out.js";
import { logLine } from "../print.js";
import type { ResultGuardMode } from "../result-guard.js";
import { Fenced } from "../store/index.js";

/** `unkept`: it serves the call it was set up for and no later one. */
export type SetUpGuard = NonNullable<McpGatewayOptions["resultGuard"]> & { readonly unkept?: true };
type Guard = SetUpGuard | undefined;

/** `make`'s check, set up before the call it is for and kept once made; a failed one (a store read) is forgotten, so the
 *  next call tries again. In gate the failure throws, so nothing is sent or charged. Shadow never holds a call: it goes
 *  unchecked with one log line, unless the claim is lost. */
export function guardBeforeCall(mode: ResultGuardMode, make: () => Promise<Guard>, runId: string | undefined): (server: string, tool: string) => Promise<Guard> {
  let made: Promise<Guard> | undefined;
  return async (server, tool) => {
    const making = (made ??= make());
    making.catch(() => { if (made === making) made = undefined; });
    try {
      const guard = await making;
      if (guard?.unkept && made === making) made = undefined;
      return guard;
    } catch (error) {
      if (mode !== "shadow" || error instanceof Fenced) throw error;
      errLine(logLine("result_guard_unavailable", { mode, surface: "agentrun_mcp", server, tool, ...(runId ? { run_id: runId } : {}), action: "deliver" }), "info", runId);
      return undefined;
    }
  };
}
