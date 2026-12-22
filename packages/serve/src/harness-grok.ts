// Grok Build on this server: installed by its owner (`agentrun harness install grok`, into `<data>/harnesses/grok`: its
// pinned binary, and beside it the runtime the binary unpacks when run once, installGrok), held to its pin before each
// run (harness-owned.ts). Only a platform whose release the pin holds whole (the binary and that runtime's digest) is
// installed or baked; elsewhere it is not installed, and says where it runs. Its model is any one serve's model gateway
// lists, on Anthropic's Messages API, grok-4.7 by default: no list of its own.
import { join } from "node:path";
import { type AcpPackage, type AcpPin, type GrokPin, type GrokRelease, acpPackage } from "./acp-package.js";
import { type OwnedLaying, type OwnerInstalled, ownerInstalled } from "./harness-owned.js";
import { MODEL_PROVIDER } from "./model.js";
import type { ModelChoice } from "./provider.js";

export const GROK_ID = "grok";

/** Why Grok does not run on a host with no gateway. */
export const GROK_NO_GATEWAY = "Grok Build runs the models of AgentRun's model gateway (AGENT_MODEL_BASE_URL), which this host does not set.";

/** `pin` as an owner-installed harness reads one: for each platform whose release is whole, the binary is the download
 *  (pinned by its sha256) and the digest of the runtime it lays is the tree's. A release with no runtime pinned is left
 *  out, so its platform has no release: not installed, not baked. */
export function grokArchives(pin: GrokPin): AcpPin {
  const whole = Object.entries(pin.releases).flatMap(([platform, release]) => (release?.runtime ? [[platform, { url: release.url, format: "binary", sha256: release.sha256, cmd: "./grok", binarySha256: release.sha256, treeSha256: release.runtime.treeSha256 }] as const] : []));
  return { id: pin.id, version: pin.version, archives: Object.fromEntries(whole) };
}

/** How `release` is laid: installGrok runs its binary once to unpack the runtime, slims and checks it; checked again
 *  at each run as the adapter checks it. Its two programs stay readable: the process watch and the proxy's admission
 *  read the runtime's Node by /proc/<pid>/exe, and its agent host opens Grok's own. */
function grokLaying(acp: AcpPackage, release: GrokRelease | undefined): OwnedLaying | undefined {
  const runtime = release?.runtime;
  if (!release || !runtime) return undefined;
  const at = (root: string) => join(root, "runtime", runtime.hash);
  return {
    lay: async (download, into) => void (await acp.installGrok!({ binary: download, release, into })),
    // An install in place is asked as a run asks: one whose file times moved is laid again, never "already" there.
    tree: async (root) => (await acp.checkGrokRuntime!(at(root), release), runtime.treeSha256),
    check: (root) => acp.checkGrokRuntime!(at(root), release),
    programs: ["grok", `runtime/${runtime.hash}/node/bin/node`],
  };
}

/** Grok Build as an owner-installed harness of `pinOf`'s pin (the package's GROK_PIN; a test's own). */
export const grokOwned = (pinOf: (acp: AcpPackage) => GrokPin): OwnerInstalled =>
  ownerInstalled({ id: GROK_ID, label: "Grok Build", pin: (acp) => grokArchives(pinOf(acp)), installLine: (acp) => acp.GROK_INSTALL!, notInstalled: (acp) => acp.GROK_NOT_INSTALLED!, laid: (acp, platform) => grokLaying(acp, pinOf(acp).releases[platform]) });

export const GROK = grokOwned((acp) => acp.GROK_PIN!);

export const { hidden: grokHidden, missing: grokMissing, ownedLook: grokOwnedLook } = GROK;

/** The model Grok runs when a run names none (its package's GROK_DEFAULT_MODEL). */
export const grokDefault = (): string => acpPackage()?.GROK_DEFAULT_MODEL ?? "";

/** The gateway's id a run's model names: `agent-model/<id>`, or an id with no provider; undefined for another provider's
 *  model (`anthropic/...`), which goes on that provider's key, never Grok's. */
export function grokGatewayId(ref: string): string | undefined {
  if (ref.startsWith(`${MODEL_PROVIDER}/`)) return ref.slice(MODEL_PROVIDER.length + 1) || undefined;
  return ref && !ref.includes("/") ? ref : undefined;
}

/** Grok's model for `ref` (none: grokDefault), or why there is none: a model of serve's gateway, one it lists at GET
 *  <base>/v1/models (model-gateway.ts gatewayLacks, read once and kept, read again on a miss). A list that can't be read
 *  now refuses none, as Muse's (harness-muse.ts museServed). */
export async function grokModel(env: NodeJS.ProcessEnv, ref: string | undefined): Promise<ModelChoice> {
  if (!env.AGENT_MODEL_BASE_URL) return { why: GROK_NO_GATEWAY, host: true };
  const named = ref ?? `${MODEL_PROVIDER}/${grokDefault()}`;
  const id = grokGatewayId(named);
  if (!id) return { why: `Grok Build runs a model of AgentRun's model gateway (${MODEL_PROVIDER}/<id>); ${named} is not one.`, host: false, needs: "model" };
  // Read when called: model-gateway's imports reach the harness table, which imports this module.
  const lacks = await (await import("./model-gateway.js")).gatewayLacks(env, id);
  if (lacks !== undefined) return { why: `Grok Build runs the models AgentRun's model gateway lists, and ${MODEL_PROVIDER}/${id} is not one: ${lacks}.`, host: false, needs: "model" };
  return { model: { provider: MODEL_PROVIDER, modelId: id } };
}

/** The models a person may pick for Grok: its default, then the host's own models as the gateway's (`agent-model/<id>`,
 *  the one form grokModel takes). Each is offered only where grokModel takes it: the gateway lists it. */
export const grokOffers = (env: NodeJS.ProcessEnv): string[] =>
  [...new Set([grokDefault(), env.AGENT_MODEL, env.AGENT_MODEL_FAST, env.AGENT_MODEL_STRONG].filter((id): id is string => Boolean(id)).map((id) => (id.startsWith(`${MODEL_PROVIDER}/`) ? id : `${MODEL_PROVIDER}/${id}`)))];

/** What its owner reads before running it (capabilities' card). */
export function grokCard(): string {
  return [
    `Grok Build: runs xAI's Grok Build CLI (${acpPackage()?.GROK_PIN?.version ?? "pinned"}) under xAI's terms, on a model of AgentRun's model gateway, each request through AgentRun's proxy and on this server's spend cap.`,
    "Only AgentRun's tools run: Grok's own tools are refused, its workflows are off, and a work folder's .grok settings are never loaded.",
  ].join(" ");
}
