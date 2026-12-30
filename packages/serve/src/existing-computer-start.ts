// A run's start on a computer that exists already (RunCreate `computer`, existingcomputer/1): a sandbox its caller made,
// keeps and pays for. Whoever names one has this server reach it with the server's own key at its provider, so only a
// server token its operator lists may (EXISTING_COMPUTER_TOKENS_ENV); the list is empty until then, and no one can. The
// server never wakes the machine: a launch hook must be here, whose host is asked for it (learning-judge.ts, kind
// computer_needed). What such a run can't have is existing-computer-rules.ts, its claim's rules too.
import { EXISTING_COMPUTER_TOKENS_ENV } from "./env-switch.js";
import { ApiError, type InputIssue, invalid } from "./errors.js";
import { existingComputerIssues } from "./existing-computer-rules.js";
import type { RunLaunch } from "./run-launch.js";
import { NOT_SET_UP } from "./runnable.js";
import { isObject, type Json } from "./validate.js";
import { workspaceTokenIds } from "./workspace-scope.js";
import { type ExistingMachine, machineFilesOf } from "./workspace/existing-for-claim.js";
import { checkMachineFolders } from "./workspace/machine-disk.js";
import { isWorkspaceError } from "./workspace/workspace.js";

/** The refusal's `details.reason` for a start that names one under any other credential. */
export const EXISTING_COMPUTER_LISTED_ONLY = "listed_token_only";
/** The providers a run can work on an existing sandbox of. */
export const EXISTING_PROVIDERS = ["archil"] as const;
/** A sandbox's id at its provider. */
export const EXISTING_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const EXISTING_FOLDER_MAX = 1024;

/** The ids EXISTING_COMPUTER_TOKENS_ENV lists, each one of `known` (the tokens this server takes): none when unset. Throws,
 *  naming the variable, on an id no token has. */
export function existingComputerTokensFrom(text: string | undefined, known: readonly string[]): string[] {
  const ids = workspaceTokenIds(text);
  const unknown = ids.filter((id) => !known.includes(id));
  if (unknown.length) throw new Error(`${EXISTING_COMPUTER_TOKENS_ENV} names ${unknown.join(", ")}, which no token in AGENTRUN_TOKENS is`);
  return ids;
}

/** The refusal of a start that names a computer that exists already under a credential the operator did not list. */
export const notListed = (): ApiError =>
  new ApiError("forbidden", `Only a server token this server's operator lists in ${EXISTING_COMPUTER_TOKENS_ENV} can start a run on a computer that exists already.`, { details: { reason: EXISTING_COMPUTER_LISTED_ONLY, field: "computer" } });

/** A run's own 1Password token beside such a computer, at its start or with a message. */
export const noRunToken = (): InputIssue => ({ field: "onepassword_token", reason: "not_allowed", message: "onepassword_token does not go with a computer that exists already: no secret of the run's is put there.", fix: "Remove onepassword_token." });

/** A start's refusal where this server can't open such a computer: its log says why, to its operator alone. */
export const notOpenedHere = (): ApiError => {
  const message = "This server can't open a computer that exists already now: its operator has to finish setting it up.";
  return new ApiError("agent_not_runnable", message, { fields: [{ field: "computer", reason: NOT_SET_UP, message }] });
};

const FIELDS = ["kind", "provider", "existing", "folder"] as const;
/** The start's fields that say something of a computer the server makes, or of learning, with why none goes with one. */
const NOT_BESIDE: Readonly<Record<string, string>> = {
  egress: "the network of a computer that exists already is its owner's to set",
  learning: "a run on a computer that exists already neither reads nor adds to what its agent learned",
  media_program: "a media program runs on this server",
};

/** A start body's `computer` issues, and those of the fields that can't go with it. `hooked`: this server has a launch hook. */
export function existingComputerBodyIssues(body: Json, hooked: boolean): InputIssue[] {
  const given = body.computer;
  if (given === undefined) return [];
  if (!isObject(given)) return [{ field: "computer", reason: "wrong_type", message: 'computer is { kind: "sandbox", provider, existing, folder }: the sandbox the run works on, which its caller made' }];
  const issues: InputIssue[] = [];
  const extra = Object.keys(given).filter((key) => !(FIELDS as readonly string[]).includes(key));
  if (extra.length) issues.push({ field: `computer.${extra[0]}`, reason: "not_allowed", message: "a run's computer names a sandbox that exists already and nothing else: a computer this server makes is the agent's own setting", fix: `Remove ${extra.map((key) => `computer.${key}`).join(" and ")}.` });
  if (given.kind !== "sandbox") issues.push({ field: "computer.kind", reason: given.kind === undefined ? "missing" : "not_an_option", message: 'computer.kind is "sandbox"' });
  if (!(EXISTING_PROVIDERS as readonly unknown[]).includes(given.provider)) issues.push({ field: "computer.provider", reason: given.provider === undefined ? "missing" : "not_an_option", message: `computer.provider is where the sandbox is: ${EXISTING_PROVIDERS.join(", ")}` });
  if (typeof given.existing !== "string" || !EXISTING_ID.test(given.existing)) issues.push({ field: "computer.existing", reason: given.existing === undefined ? "missing" : "wrong_type", message: "computer.existing is the sandbox's id at its provider: 1 to 128 letters, digits, dots, underscores, colons or dashes" });
  const folder = folderIssue(given.folder);
  if (folder) issues.push(folder);
  for (const [field, why] of Object.entries(NOT_BESIDE)) if (body[field] !== undefined) issues.push({ field, reason: "not_allowed", message: `${field} does not go with computer: ${why}.`, fix: `Remove ${field}.` });
  if (!hooked) issues.push({ field: "computer", reason: "not_allowed", message: "A run works on a computer that exists already only where this server has a launch hook (AGENTRUN_LAUNCH_HOOK_URL and AGENTRUN_LAUNCH_HOOK_SECRET): its host is asked for the computer while it does not run." });
  return issues;
}

/** Why the run can't work in `folder`, or undefined. The run's own files go beside it, in a folder named by the run's id. */
function folderIssue(folder: unknown): InputIssue | undefined {
  const field = "computer.folder";
  if (typeof folder !== "string") return { field, reason: folder === undefined ? "missing" : "wrong_type", message: "computer.folder is the folder the run works in on that sandbox, absolute: it is there already" };
  if (folder.length > EXISTING_FOLDER_MAX) return { field, reason: "too_long", message: `computer.folder is at most ${EXISTING_FOLDER_MAX} characters` };
  try {
    checkMachineFolders({ folder, files: machineFilesOf("0") });
    return undefined;
  } catch (error) {
    if (!isWorkspaceError(error)) throw error;
    return { field, reason: "invalid", message: error.message };
  }
}

/** A machine as a start names it: its region is this server's to say (StartDeps.existingMachine). */
export type NamedMachine = Omit<ExistingMachine, "region">;

/** The machine a body that existingComputerBodyIssues passed names, or undefined. */
export function existingMachineOf(value: unknown): NamedMachine | undefined {
  if (!isObject(value)) return undefined;
  const { provider, existing: id, folder } = value as { provider: string; existing: string; folder: string };
  return { provider, id, folder };
}

/** `machine` as a start's `computer` names it. */
export const existingComputerBody = ({ provider, id, folder }: NamedMachine): Json => ({ kind: "sandbox", provider, existing: id, folder });

/** Refuses a start whose run would ask for what it can't have on such a computer (existing-computer-rules.ts, as its claim
 *  does): `launch` as far as it is made. Each issue is on the field of `body` that asks for it, else on `computer`, where
 *  it is the agent's own (its tools, its harness). */
export function refuseForExisting(revision: { readonly kind: string; readonly body?: unknown }, launch: Partial<RunLaunch>, body: Json): void {
  const issues = existingComputerIssues(revision, launch);
  if (issues.length) throw invalid(issues.map(({ field, message }) => ({ field: body[field] === undefined ? "computer" : field, reason: "not_allowed", message: `${message[0]!.toUpperCase()}${message.slice(1)}.` })));
}
