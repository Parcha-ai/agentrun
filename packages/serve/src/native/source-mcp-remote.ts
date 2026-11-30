/** The pinned mcp-remote proxy's plain invocation forwards MCP tools and resources unchanged. Additional flags
 * can change authentication, filtering or transport and require their own verified projection. No command runs
 * here and no local OAuth cache, environment value or credential enters the destination configuration. */
export function portableRemoteMcp(value: Record<string, unknown>): Record<string, unknown> | undefined {
  if (value.command !== "npx" || !Array.isArray(value.args) || value.args.some(arg => typeof arg !== "string")) return;
  const args = [...value.args];
  if (args[0] === "-y" || args[0] === "--yes") args.shift();
  if (args.length !== 2 || args[0] !== "mcp-remote@0.1.38") return;
  // Even a harmless-looking environment override can select another package registry, proxy or token store.
  if (["env", "env_vars", "required_env_vars", "headers", "http_headers", "bearer_token_env_var", "cwd"].some(key => value[key] !== undefined)) return;
  let url: URL;
  try { url = new URL(args[1] as string); } catch { return; }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash
    || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.hostname.endsWith(".localhost")) return;
  const { command: _command, args: _args, ...rest } = value;
  if (rest.url !== undefined || rest.type !== undefined && rest.type !== "stdio") return;
  return { ...rest, type: "http", url: url.toString() };
}
