// Which secrets a run is handed: every secret but the server's own and the decision keys (RUN_SECRETS), less each tool key
// that unlocks none of the tools its revision binds and each model key its model does not need (keysFor over needsOf).
// The runner's claim reads them (runner/claim-secrets.ts).
import type { Revision } from "./agent-rows.js";
import { harnessModelKeys } from "./adapters.js";
import { COMPOSIO_KEY_ENVS } from "./composio-made.js";
import { COMPUTER_KEY_NAMES } from "./computer-keys.js";
import { providersNamed } from "./decisions.js";
import { harnessOfBody } from "./harness.js";
import { BUILTIN_OWN_KEYS, builtinOwns, harnessOf } from "./harness-table.js";
import { RELAY_SIGNING_KEY_ENV } from "./live-reach.js";
import { GATEWAY_KEY_ENV, llmTiers, modelKeys, nodeTiers, PROVIDER_KEYS, type Tier, workflowNodes } from "./model.js";
import { DECISION_KEYS, SECRET_NAMES } from "./secrets.js";
import { TOOL_KEYS, unlocksTool } from "./tool-keys.js";
import { workflowTools } from "./tools.js";
import { LAUNCH_HOOK_SECRET_ENV } from "./trigger-launch-hook.js";
import { EMAIL_HOOK_SECRET_ENV } from "./email-hook.js";
import { SECRET_HOOK_SECRET_ENV } from "./secret-hook.js";
import { WEBHOOK_SECRET_ENV } from "./webhooks.js";
import { ARCHIL_API_KEY_ENV } from "./workspace/archil-key.js";
import { TOKEN_ENV as ONEPASSWORD_TOKEN_ENV } from "./onepassword/vault.js";

/** The browser vendors' fields (Browserbase's key and project, Kernel's key: the `tool` rows that unlock `browser`). A run
 *  is handed none of them: its runner holds them and opens the vendor's browser for it (runner/plane-browser.ts), as it
 *  opens an agent's browser computer. */
export const BROWSER_FIELDS: readonly string[] = TOOL_KEYS.filter((row) => row.kind === "tool" && (row.unlocks as readonly string[]).includes("browser")).flatMap((row) => row.fields);
/** The server's own secrets, which a run never gets: the API token, by name or by value, the seal key the tool keys are
 *  kept under (tool-keys.ts), the store's URL (it may hold the database's password), every computer provider's account
 *  key (computer-keys.ts COMPUTER_KEY_NAMES), a vendor's box's and a browser vendor's among them, which only the server's
 *  and the runner's computer providers use, the browser vendors' fields (BROWSER_FIELDS), the Archil account keys
 *  (archil-key.ts), from which the claim mints each run's own mount credential, the launch hook's signing secret
 *  (trigger-launch-hook.ts), and the Composio account key a Composio MCP server saved with api_key_env reads
 *  (composio-made.ts), which reaches a run only as the MCP header of a Composio server its revision is granted, sent by
 *  the runner, and the key the server signs its proofs to its runners with (live-reach.ts RELAY_SIGNING_KEY_ENV), and the
 *  1Password service account's token (onepassword/vault.ts), which the runner reads with: a run gets granted values, never it.
 *  And the secret hook's secret (secret-hook.ts), which signs the runner's asks to its host for a run's values. */
const SERVER_ONLY: ReadonlySet<string> = new Set(["AGENTRUN_TOKEN", "AGENTRUN_TOKENS", "AGENTRUN_API_KEY", "AGENTRUN_SEAL_KEY", "AGENTRUN_STORE_URL", ...COMPUTER_KEY_NAMES, ...BROWSER_FIELDS, ARCHIL_API_KEY_ENV, ...SECRET_NAMES.filter((name) => name.startsWith(`${ARCHIL_API_KEY_ENV}_`)), LAUNCH_HOOK_SECRET_ENV, EMAIL_HOOK_SECRET_ENV, SECRET_HOOK_SECRET_ENV, WEBHOOK_SECRET_ENV, ...COMPOSIO_KEY_ENVS, RELAY_SIGNING_KEY_ENV, ONEPASSWORD_TOKEN_ENV]);
/** The secrets a run may be handed: every one but the server's own and the decision keys, which go apart. */
export const RUN_SECRETS = SECRET_NAMES.filter((name) => !SERVER_ONLY.has(name) && !DECISION_KEYS.includes(name));
type KeyRow = { kind: string; fields: readonly string[]; unlocks: readonly string[] };
/** The fields a run gets only when its revision names what they unlock: a `tool` key's. Any other kind's (a model key's)
 *  is the model's to need, as every model key is. */
const scopedOf = (rows: readonly KeyRow[]): readonly string[] => rows.filter((row) => row.kind === "tool").flatMap((row) => row.fields);
/** Each field of a `tool` row of `rows` that unlocks one of `tools`: the tool keys a run of them reads. */
export const unlockedFields = (tools: readonly string[], rows: readonly KeyRow[] = TOOL_KEYS): string[] =>
  [...new Set(rows.filter((row) => row.kind === "tool" && row.unlocks.some((unlock) => tools.some((name) => unlocksTool(unlock, name)))).flatMap((row) => row.fields))];
/** The model keys: every key of pi-ai's providers (model.ts' PROVIDER_KEYS) and the gateway's. A run gets those its model
 *  needs and no other (keysFor). A workflow's decision keys, OpenRouter's among them, go apart (decisions.ts), whatever
 *  its model. */
const MODEL_KEYS: readonly string[] = [...new Set([...Object.values(PROVIDER_KEYS).flat(), GATEWAY_KEY_ENV])];

/** What of a revision decides the secrets its runs are handed, none of it a key, read once per revision (a revision
 *  never changes): its harness, the model it names, the tools it binds (an agentic revision's `tools`, a workflow's on
 *  its model nodes and its `call` nodes), a workflow's tiers (those its model nodes and `llm` calls run on), and its
 *  decision providers (decisions.ts' decisionKeysFor: a workflow's decision nodes', providersNamed, Jev for a node that
 *  names none; an agentic revision's, none). Names only: no instruction and no skill. */
export type RunNeeds = { harness: string; model?: string; tools: readonly string[]; tiers?: readonly Tier[]; decisionProviders: readonly string[] };

/** `revision`'s RunNeeds. */
export async function needsOf(revision: Revision): Promise<RunNeeds> {
  const workflow = revision.kind === "workflow" ? revision.body.workflow : undefined;
  const nodes = workflow ? workflowNodes(workflow, (await import("@parcha/agentrun-dsl")).inspectWorkflow(workflow)) : undefined;
  const bound = nodes && workflowTools(nodes);
  return {
    harness: harnessOfBody(revision.body),
    ...(revision.kind === "agentic" && revision.body.model ? { model: revision.body.model } : {}),
    tools: bound ? [...bound.nodes, ...bound.calls] : [...(revision.body.tools ?? [])],
    ...(nodes ? { tiers: llmTiers(nodes, nodeTiers(nodes)) } : {}),
    decisionProviders: nodes ? providersNamed(nodes) : [],
  };
}

/** The secrets a run of `needs` is handed, by the keys `env` holds now: RUN_SECRETS but each field of a `tool` row of
 *  `rows` (TOOL_KEYS) that unlocks none of the tools the run binds; and but each model key its model does not need, from
 *  the host's model settings and the keys in `env`: a pi run's, its models' providers' keys or the gateway's (model.ts'
 *  modelKeys: its own model, or the host's of each tier it runs); a run on an adapter's, the one key its wire's route
 *  sends for the revision's model (adapters.ts' harnessModelKeys); and but each built-in harness's own key
 *  (HarnessEntry.ownKeys: Cursor's CURSOR_API_KEY) on a run of any other harness. Read at each claim, so a key saved with no restart counts at
 *  the next. */
export function keysFor(needs: RunNeeds, env: NodeJS.ProcessEnv, rows: readonly KeyRow[] = TOOL_KEYS): string[] {
  const unlocked = new Set(unlockedFields(needs.tools, rows));
  const scoped = scopedOf(rows);
  const entry = harnessOf(env, needs.harness);
  const model = new Set(!entry || entry.facts ? harnessModelKeys(needs.harness, env, needs.model) : needs.tiers ? modelKeys(env, undefined, needs.tiers) : modelKeys(env, needs.model, ["default"], {}, harnessOfBody(needs)));
  // A built-in's own key (BUILTIN_OWN_KEYS) goes to the built-in that owns it alone, by the pair (builtinOwns): an entry of
  // any other id that names it in ownKeys (a module's, a test's) is never handed it, nor moves any key.
  return RUN_SECRETS.filter((name) => (!scoped.includes(name) || unlocked.has(name)) && (!MODEL_KEYS.includes(name) || model.has(name)) && (!BUILTIN_OWN_KEYS.includes(name) || builtinOwns(needs.harness, name)));
}

/** The secrets a run of `revision` is handed with the keys `env` holds (needsOf, then keysFor). */
export async function secretsFor(revision: Revision, rows: readonly KeyRow[] = TOOL_KEYS, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  return keysFor(await needsOf(revision), env, rows);
}
