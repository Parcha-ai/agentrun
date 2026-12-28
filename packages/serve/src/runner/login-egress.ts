// The network of a run's Claude CLI on a model login its host supplies (model-access.ts): AGENTRUN_LOGIN_EGRESS, off (the
// default: the runner's network) or required. Required, the CLI starts in the network-only jail (agentrun-jail pane
// --network-only) and reaches Anthropic alone, through a forwarder in the run's own process
// (run-adapters-claude-agent/src/host/egress.ts), or it does not start: a runner whose jail can't hold a network refuses
// each such run at its claim, and says so where the server reads it (presence.ts), whose features.model_login is then
// false. A value that is neither refuses too. No run is ever put on the forwarder alone, which a CLI could go around.
//
// A ChatGPT login's run has no such jail yet: its token never leaves the run's own process, but Codex's app-server can open
// any connection the runner can. Where the setting asks for a held network, such a run is refused, never run unheld.
import type { HostLoginProvider, ModelAccess } from "../model-access.js";
import { PANE_JAIL, paneNetwork } from "./pane-jail.js";

export const LOGIN_EGRESS_ENV = "AGENTRUN_LOGIN_EGRESS";

export type LoginEgressSetting = { readonly mode: "off" } | { readonly mode: "required"; readonly jail: string } | { readonly mode: "misset"; readonly value: string };

/** What the setting says; the jail is the one scripts run in (AGENTRUN_SCRIPT_JAIL_PATH, else the image's). `asked` is the
 *  run's own (its launch's `modelAccess.egress`): a run whose server held it is held where the setting here is off. */
export function loginEgressOf(env: NodeJS.ProcessEnv, asked?: "required"): LoginEgressSetting {
  const value = env[LOGIN_EGRESS_ENV]?.trim() ?? "";
  const off = value === "" || value === "off";
  if (off && asked === undefined) return { mode: "off" };
  if (off || value === "required") return { mode: "required", jail: env.AGENTRUN_SCRIPT_JAIL_PATH?.trim() || PANE_JAIL };
  return { mode: "misset", value };
}

/** `access` as a server on `env` writes it on a run, at its start or its move to a newer sign-in: held where it is set so. */
export const heldAccess = (access: ModelAccess, env: NodeJS.ProcessEnv): ModelAccess => (loginEgressOf(env).mode === "required" ? { ...access, egress: "required" } : access);

export const missetEgress = (value: string): string => `${LOGIN_EGRESS_ENV} is ${JSON.stringify(value.slice(0, 80))}, which is neither off nor required`;

/** Why a run on a ChatGPT login is refused wherever its network must be held. */
export const CODEX_UNHELD = "no runner can hold the network of a run's Codex yet";

/** The jails that held a network once in this process: the kernel and the binary that made it so stay. */
const held = new Set<string>();

/** Why this runner can't hold the CLI of `provider`'s login to its provider as the setting or the run asks, or undefined
 *  where it can, or where neither does. Asked of the jail itself, on a program that opens no connection. */
export async function loginEgressProblem(env: NodeJS.ProcessEnv, asked?: "required", provider: HostLoginProvider = "claude"): Promise<string | undefined> {
  const setting = loginEgressOf(env, asked);
  if (setting.mode === "off") return undefined;
  if (setting.mode === "misset") return missetEgress(setting.value);
  if (provider === "chatgpt") return CODEX_UNHELD;
  if (held.has(setting.jail)) return undefined;
  const network = await paneNetwork(setting.jail, { program: "/bin/sh", args: ["-c", "exit 0"], cwd: "/", read: [] })
    .catch((error: unknown) => ({ held: false as const, why: error instanceof Error ? error.message : String(error) }));
  if (!network.held) return `this runner's jail can't hold its network (${network.why.slice(0, 400)})`;
  held.add(setting.jail);
  return undefined;
}
