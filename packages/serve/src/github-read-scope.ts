// The runner can restrict its GitHub App MCP credentials to one immutable repository revision.
// A scope travels with the credential, including across refresh. Never derive it from tool arguments.
export type GithubReadScope = { owner: string; repo: string; sha: string };

export function githubReadScope(setting: string, repository: string): GithubReadScope | undefined {
  const match = /^([a-z0-9-]+)\/([a-z0-9_.-]+)@([0-9a-f]{40})$/i.exec(setting);
  if (!match || match[2] === "." || match[2] === "..") return;
  const [, owner = "", repo = "", sha = ""] = match;
  if (`${owner}/${repo}`.toLowerCase() !== repository.toLowerCase()) return;
  return { owner, repo, sha };
}

export function allowsGithubRead(scope: GithubReadScope, name: string, args: Record<string, unknown>): boolean {
  const { owner, repo, sha, path } = args;
  return name === "get_file_contents" && Object.keys(args).length === 4 &&
    ["owner", "repo", "sha", "path"].every(key => Object.hasOwn(args, key)) &&
    owner === scope.owner && repo === scope.repo && sha === scope.sha &&
    typeof path === "string" && !/[\\%?#\x00-\x1f\x7f]/.test(path) &&
    path.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

// Check the actual RPC after the SDK has encoded it, immediately before adding live headers.
// Only the protocol handshake and the read are needed. Batch and resource requests stay closed.
export function githubReadRequest(scope: GithubReadScope, url: string, init: RequestInit): boolean {
  if (init.method !== "POST" || typeof init.body !== "string") return false;
  const endpoint = URL.parse(url);
  if (!endpoint || endpoint.search || endpoint.hash || !/^\/mcp\/?$/.test(endpoint.pathname)) return false;
  try {
    const rpc = JSON.parse(init.body);
    return rpc.method === "server/discover" || rpc.method === "initialize" || rpc.method === "notifications/initialized" ||
      (rpc.method === "tools/call" && allowsGithubRead(scope, rpc.params.name, rpc.params.arguments));
  } catch {
    return false;
  }
}
