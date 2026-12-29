export type SettingsPage = "keys" | "harness-keys" | "api-keys" | "tools" | "mcp" | "github" | "email" | "computers" | "workspace" | "webhook" | "slack" | "demo";
export const SETTINGS_PAGES: { id: SettingsPage; label: string }[] = [{ id: "keys", label: "API Keys" }, { id: "harness-keys", label: "Harness keys" }, { id: "api-keys", label: "AgentRun API keys" }, { id: "tools", label: "Tools" }, { id: "mcp", label: "MCP servers" }, { id: "github", label: "GitHub" }, { id: "email", label: "Email" }, { id: "computers", label: "Computers" }, { id: "workspace", label: "Workspace" }, { id: "webhook", label: "Webhook" }, { id: "slack", label: "Slack" }, { id: "demo", label: "Demo" }];

/** The keys page's groups, in order: the model providers' keys, then the tools'. `label` is the heading here, and how
 *  words elsewhere name the group ("Settings → Model keys"). */
export const KEY_GROUPS = [{ kind: "model", label: "Model keys" }, { kind: "tool", label: "Tool keys" }, { kind: "vault", label: "Vaults" }] as const;
