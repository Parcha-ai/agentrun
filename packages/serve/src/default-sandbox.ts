// The sandbox provider a host names for the agent a template's apply makes (POST /templates/{template}/apply
// `default_sandbox`, a server token's alone): what the agent gets where its package asks for a shell or a sandbox, since a
// package names no provider of its own. The apply and its plan take it through the package's computer list
// (templates.ts pickComputer), in place of the shell this server picks itself (server.ts shellHere), and the apply writes
// it as the agent's computer, so each run reads it off the revision. One that can't be had here refuses both, in words:
// no other provider is taken for it, nor the list's next choice. A computer the agent's owner set by an edit stays where
// the package names none.
import { settingOfDefinition } from "./computer-setting.js";
import { ApiError, type InputIssue } from "./errors.js";
import { asksForShell, type RunnerShell } from "./place.js";
import { NOT_SET_UP } from "./runnable.js";
import type { RevisionRow } from "./store/index.js";
import type { Package, PickedSetting, ShellHere } from "./templates.js";
import { toolOf } from "./tools.js";
import { isObject, stable } from "./validate.js";

const FIELD = "default_sandbox";

/** Refuses an apply's body, or its plan's, that names a default sandbox when no server token sent it, before the body is
 *  read any further: the refusal is the same whatever it names and whatever this server has. */
export function refuseDefaultSandbox(body: unknown, byServerToken: boolean): void {
  if (!isObject(body) || body[FIELD] === undefined || byServerToken) return;
  throw new ApiError("forbidden", `Only a server token can set ${FIELD}.`, { details: { reason: "server_token_only", field: FIELD } });
}

/** Whether a package asks for a shell or a sandbox, and so for a provider: its computer list holds `shell`, or it has no
 *  list and names a tool that needs one, or names no tools where a new agent is given them (place.ts asksForShell). A
 *  workflow runs on the runner. */
export const wantsSandbox = (pkg: Pick<Package, "workflow" | "computer" | "tools">, runnerShell: RunnerShell): boolean =>
  !pkg.workflow && (pkg.computer ? pkg.computer.includes("shell") : asksForShell(pkg.tools, toolOf, runnerShell));

/** Whether the computer (or place) of `revision` was set by an edit, not by an apply: read off the first revision of its
 *  line, back through each one's parent, that has the setting it has. */
export function setByAnEdit(revision: RevisionRow | null | undefined, revisions: readonly RevisionRow[]): boolean {
  const settingOf = (row: RevisionRow) => settingOfDefinition(row.body as object)?.computer;
  if (!revision || !settingOf(revision)) return false;
  const setting = stable(settingOf(revision));
  const byId = new Map(revisions.map((one) => [one.id, one]));
  let first = revision;
  for (let steps = 0; steps < revisions.length; steps++) {
    const before = first.parent === null ? undefined : byId.get(first.parent);
    if (!before || stable(settingOf(before) ?? null) !== setting) break;
    first = before;
  }
  return !first.package;
}

/** The refusal of an apply, and of its plan, whose named provider can't be had here, and why. */
export const defaultSandboxRefused = (pkg: Pick<Package, "name">, provider: string, here: { none: string; offered: boolean }): ApiError => {
  const message = `The ${pkg.name} template's agent would get the sandbox provider ${JSON.stringify(provider)}, which ${FIELD} names, and this server can't give it: ${here.none.replace(/[.\s]+$/, "")}. No other provider is taken in its place, and nothing was written.`;
  return new ApiError("agent_not_runnable", message, { fields: [{ field: FIELD, reason: here.offered ? NOT_SET_UP : "not_an_option", message, fix: `Set the provider up on this server, or name one that is ready in ${FIELD}.` }] });
};

const inWords = (setting: PickedSetting | undefined): string => (setting?.provider ? `the ${setting.provider} ${setting.kind}` : "no computer");

/** What an update says of the agent's computer: that it moves to the named one (`to`) from the one it has, or keeps the one
 *  its owner set (`to` absent). Nothing where it has the named one already. */
export function computerMoved(revision: RevisionRow | null | undefined, to?: PickedSetting): InputIssue[] {
  const had = revision ? (settingOfDefinition(revision.body as object)?.computer as PickedSetting | undefined) : undefined;
  if (!to) return [{ field: "computer", reason: "not_an_option", message: `The agent's own definition sets its computer (${inWords(had)}), so it keeps it: ${FIELD} is not used.` }];
  if (had?.kind === to.kind && had.provider === to.provider) return [];
  return [{ field: "computer", reason: "not_an_option", message: `This apply gives the agent ${inWords(to)}, which ${FIELD} names, in place of ${inWords(had)}.` }];
}

/** The shell the provider `provider` gives an agent here (templates.ts ShellHere), or why it gives none: `offered`, whether
 *  it is one of this server's sandbox providers. */
export async function namedShell(provider: string, here: {
  providers: readonly { readonly id: string; readonly kinds: readonly string[] }[];
  ready(computer: { kind: "sandbox"; provider: string }): Promise<{ ok: true } | { refused: string }>;
  givesShell(computer: { kind: "sandbox"; provider: string }): Promise<boolean>;
  tools: readonly string[];
}): Promise<ShellHere & { offered: boolean }> {
  if (!here.providers.some((one) => one.id === provider && one.kinds.includes("sandbox"))) return { none: "it is not a sandbox provider this server offers", offered: false };
  const computer = { kind: "sandbox" as const, provider };
  const ready = await here.ready(computer);
  if ("refused" in ready) return { none: ready.refused, offered: true };
  if (!(await here.givesShell(computer))) return { none: "its sandbox gives a run no shell here", offered: true };
  return { computer, tools: [...here.tools], words: `the ${provider} sandbox`, offered: true };
}
