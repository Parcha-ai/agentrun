import type { ClaimMcp } from "../mcp-run.js";

/** Each pass binds its own MCP tools. A command can make credentials stale
 *  even while no pass is bound, so the refresh belongs to the claim. */
export function claimMcpLifetime() {
  let current: ClaimMcp | undefined;
  let stale = false;

  function release() {
    current?.release();
  }

  return {
    get current() { return current; },
    bind(mcp: ClaimMcp | undefined) {
      current = mcp;
    },
    markStale() {
      stale = true;
    },
    // Consume before the caller awaits fresh(). A command during that
    // await must leave another refresh for the next model request.
    takeRefresh() {
      if (!stale || !current) return;
      stale = false;
      return current;
    },
    // Abort releases at once. Close releases again and drops the binding.
    release,
    close() {
      release();
      current = undefined;
    },
  };
}
