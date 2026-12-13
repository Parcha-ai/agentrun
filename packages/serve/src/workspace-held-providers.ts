// Operator accounts for computers held through a workspace token. An adapter becoming available in the general
// computer registry (including a local daemon or a paired machine) never grants tenants access to it by itself.
// Require a reviewed *kind* too. Readiness, the requested size and all other capabilities still come from the regular
// registry, and the site that fronts a workspace token can impose narrower limits.
const CLOUD: Readonly<Record<string, readonly string[]>> = {
  sandbox: [
    "modal", "groundbox", "render", "agent37", "daytona",
    "fly", "e2b", "morph", "boxd", "vercel", "freestyle", "smolcloud", "sprites", "instabox",
    "maritime", "northflank", "cloudflare", "archil",
  ],
  desktop: ["agent37", "daytona", "groundbox", "modal", "orgo", "fly", "e2b", "boxd", "cloudflare"],
};

export const workspaceHeldProvider = (kind: string, provider: string): boolean =>
  Object.hasOwn(CLOUD, kind) && CLOUD[kind]!.includes(provider);

export const unavailableHere = (kind: string): string =>
  `This provider is unavailable for a ${kind} computer in this workspace. Choose an available provider from GET /v2/computers/providers.`;
