// The scripts this server runs at once, wherever each was asked for: the MCP endpoint's computers_code (mcp-code.ts) and
// a backend's POST /v2/scripts (remote-script.ts). Each is a VM of up to 256 MB (meta-tools.ts CODEMODE_MEMORY_BYTES), so
// the two share one count.

/** The most scripts this server runs at once. */
export const MAX_SCRIPTS = 8;
let running = 0;

/** A place for one script, or false when MAX_SCRIPTS run already. A place taken is given back with freeScriptPlace. */
export function takeScriptPlace(): boolean {
  if (running >= MAX_SCRIPTS) return false;
  running += 1;
  return true;
}

export function freeScriptPlace(): void {
  running = Math.max(0, running - 1);
}
