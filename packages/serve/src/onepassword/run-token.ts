// A run's own 1Password service account token (`onepassword_token` on a run's start or a message, runonepassword/1), for
// a host that keeps one service account per workspace and starts each run with its workspace's token. The token is
// taken off the body before anything reads it (routes/run-launch-secrets.ts), sealed with the run's launch
// (store/seal.ts), and erased with the rest of the launch's secrets when the run ends. Like every launch secret it is
// never in the run's saved body, its timeline, its view, a log or an Idempotency-Key's fingerprint.
//
// Its claim opens it (runner/claim-secrets.ts claimOnePasswordToken) and carries it into the run's redactor before any
// command runs. Each shell command of the run then gets it as OP_SERVICE_ACCOUNT_TOKEN in that command's own environment
// (withRunToken), the way a run's operator GitHub token is handed (runner/operator-github.ts): bash, a background
// process, a computer's shell op, a pane's commands. The 1Password CLI reads it from there, so `op read` and `op run`
// sign in as the workspace's service account. Nothing writes it to a file, argv, the image, $HOME or the run's folder.
// A shell under a bash policy gets none, as with GitHub's token (workspace/run-tools.ts). Nor does a command that runs at
// the disk (Mode 2 with no computer that mounts the folder): the token goes to a computer's commands alone
// (withoutRunToken), and the agent is told so (DISK_TOKEN_NOTE).
//
// The claim's 1Password lease (lease.ts) reads with it too: a run that carries a token reads every reference with that
// token, never the runner's own OP_SERVICE_ACCOUNT_TOKEN or the one saved in Settings.
import type { InputIssue } from "../errors.js";
import { handedSecretOf } from "../handed-secret.js";
import type { CommandEnv } from "../runner/operator-github.js";
import { openRunLaunch } from "../store/seal.js";
import { StoreLaunchMissing } from "../store/store.js";
import { TOKEN_ENV } from "./vault.js";

/** The field a run's start and a message take the token in. */
export const RUN_TOKEN_FIELD = "onepassword_token";

/** The longest token taken. 1Password's service account tokens are about 850 characters. */
export const RUN_TOKEN_MAX = 4096;

/** `value` as a body gives it, checked as every handed secret is (handed-secret.ts): MIN_SECRET to RUN_TOKEN_MAX
 *  characters of visible ASCII. Empty text is taken as no token: on a message it leaves the run with none, on a start
 *  it is as absent. A problem goes to `issues` at the field, never with the value. */
export function runTokenOf(value: unknown, issues: InputIssue[]): string | undefined {
  if (typeof value !== "string") {
    issues.push({ field: RUN_TOKEN_FIELD, reason: "wrong_type", message: `${RUN_TOKEN_FIELD} is a 1Password service account token, as text.` });
    return undefined;
  }
  if (value === "") return value;
  const wrong = handedSecretOf(value, RUN_TOKEN_FIELD, RUN_TOKEN_MAX);
  if (wrong) {
    issues.push(wrong);
    return undefined;
  }
  return value;
}

/** Each command's environment with the run's token: `inner`'s (the run's GitHub token, when it has one) with
 *  OP_SERVICE_ACCOUNT_TOKEN set to `token` last, so nothing else the command was given names another. `inner` as it is
 *  when the run carries no token. */
export function withRunToken(inner: CommandEnv | undefined, token: string | undefined): CommandEnv | undefined {
  if (token === undefined) return inner;
  return async (env) => ({ ...(inner ? await inner(env) : env), [TOKEN_ENV]: token });
}

/** `inner` without the run's token: the environment of a command that runs at the disk. What else it adds (the run's
 *  GitHub token) stays. */
export function withoutRunToken(inner: CommandEnv | undefined): CommandEnv | undefined {
  if (inner === undefined) return undefined;
  return async (env) => {
    const { [TOKEN_ENV]: _token, ...rest } = await inner(env);
    return rest;
  };
}

/** What a run whose commands get its token is told of it, once, after its instructions. A value the 1Password CLI fetches
 *  is never the runner's to know, so its redactor cannot cut one a command prints: `op run` hands it to the program. */
export const RUN_TOKEN_NOTE = "When you use 1Password, prefer `op run` to `op read`, and never print, save or repeat a secret value.";

/** `instructions` with RUN_TOKEN_NOTE after them; as they are for a run whose commands get no `token`. */
export function withRunTokenNote(instructions: string, token: string | undefined): string {
  if (token === undefined) return instructions;
  return instructions ? `${instructions}\n\n${RUN_TOKEN_NOTE}` : RUN_TOKEN_NOTE;
}

/** What a run that holds a token and whose bash runs at the disk is told, once, after its instructions: a failed `op`
 *  there is no fault to work around. */
export const DISK_TOKEN_NOTE = "1Password needs a computer: this run's bash commands get no 1Password key, so `op` cannot sign in there.";

/** `instructions` with DISK_TOKEN_NOTE after them; as they are for a run with no `token` withheld from its bash. */
export function withDiskTokenNote(instructions: string, token: string | undefined): string {
  if (token === undefined) return instructions;
  return instructions ? `${instructions}\n\n${DISK_TOKEN_NOTE}` : DISK_TOKEN_NOTE;
}

/** What reads a run's launch sealed column. */
export type RunLaunchReader = { launch(runId: string): Promise<{ readonly sealed: Uint8Array | null }> };

/** Run `runId`'s own token as its launch's sealed column holds it, opened under `deps.sealKey`: none for a launch that
 *  holds none (or no launch row). Throws, in words, where the launch does not open. `launch`: that launch as a read
 *  already asked for it (a runner's claim read), in place of a read of its own. */
export async function openRunOnePassword(deps: { readonly runs: RunLaunchReader; readonly sealKey: Buffer }, runId: string, launch: Promise<{ readonly sealed: Uint8Array | null }> = deps.runs.launch(runId)): Promise<string | undefined> {
  const sealed = await launch.then((read) => read.sealed, (error: unknown) => {
    if (error instanceof StoreLaunchMissing) return null;
    throw error;
  });
  if (sealed === null) return undefined;
  const opened = openRunLaunch(deps.sealKey, runId, sealed);
  if (!opened) throw new Error("This run's launch secrets do not open with this runner's seal key: its 1Password token is not handed.");
  return opened.onepassword;
}
