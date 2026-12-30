// The network of a run's CLI on a model login its host supplies (model-access.ts): AGENTRUN_LOGIN_EGRESS, off (the
// default: the runner's network) or required. Required, the CLI starts in the network-only jail (agentrun-jail pane
// --network-only) and reaches one port of the run's own process, or it does not start:
//  - a Claude login's CLI, which holds the token, a forwarder that goes to Anthropic alone
//    (run-adapters-claude-agent/src/host/egress.ts). No run is ever put on the forwarder alone, which a CLI could go around;
//  - a ChatGPT login's Codex, which never holds the token, the run's model proxy (run-adapters-codex/src/host/egress.ts);
//  - an OpenCode Go login's OpenCode, which never holds the key, the run's model proxy and tool server, and is reached by
//    that process alone (harness-opencode/host/egress.ts).
// A runner whose jail can't hold a login's CLI refuses each such run at its claim, and says so where the server reads it
// (presence.ts), whose features.model_login (a Claude login's) or features.model_login_providers then leaves it out. A
// value that is neither refuses too.
import { CODEX_PANE_FLAGS } from "@parcha/agentrun-harness-codex/facts";
import { OPENCODE_PANE_FLAGS } from "../harness-opencode/host/egress.js";
import type { HostLoginProvider, ModelAccess } from "../model-access.js";
import { GO_HOST_LOGIN } from "../opencode-go.js";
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

/** Whether a runner may start Codex outside a jail for a run on `access` (its binary's check): not on a ChatGPT login whose
 *  network the setting or the run holds. */
export const codexStartsFree = (env: NodeJS.ProcessEnv, access: ModelAccess | undefined): boolean => access?.provider !== "chatgpt" || loginEgressOf(env, access.egress).mode === "off";

export const missetEgress = (value: string): string => `${LOGIN_EGRESS_ENV} is ${JSON.stringify(value.slice(0, 80))}, which is neither off nor required`;

/** What each login's CLI asks of the jail beside its port: a jail or a machine may hold one and not the other. */
const JAIL_FLAGS: Readonly<Record<HostLoginProvider, readonly string[]>> = { claude: [], chatgpt: CODEX_PANE_FLAGS, [GO_HOST_LOGIN]: OPENCODE_PANE_FLAGS };

/** The jails that held a login's network once in this process, by login: the kernel and the binary that made it so stay. */
const held = new Set<string>();

/** Why this runner can't hold the CLI of `provider`'s login to its provider as the setting or the run asks, or undefined
 *  where it can, or where neither does. Asked of the jail itself, on a program that opens no connection. */
export async function loginEgressProblem(env: NodeJS.ProcessEnv, asked?: "required", provider: HostLoginProvider = "claude"): Promise<string | undefined> {
  const setting = loginEgressOf(env, asked);
  if (setting.mode === "off") return undefined;
  if (setting.mode === "misset") return missetEgress(setting.value);
  const once = `${provider} ${setting.jail}`;
  if (held.has(once)) return undefined;
  const network = await paneNetwork(setting.jail, { program: "/bin/sh", args: ["-c", "exit 0"], cwd: "/", read: [], flags: JAIL_FLAGS[provider], ...(provider === GO_HOST_LOGIN ? { door: true } : {}) })
    .catch((error: unknown) => ({ held: false as const, why: error instanceof Error ? error.message : String(error) }));
  if (!network.held) return `this runner's jail can't hold its network (${network.why.slice(0, 400)})`;
  held.add(once);
  return undefined;
}
