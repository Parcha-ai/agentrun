// What a run on a machine somebody else made can't have (workspace/existing-for-claim.ts): the one list its start is
// refused by, and its claim after it, since a launch outlives the server that wrote it. The agent works on that
// machine's own disk (workspace/machine-disk.ts), through this server's own loop, so what reads or writes the run's
// files from here, what makes, holds or shows a computer of the run's own, and what puts a credential of this server's
// on a computer is not offered.
import { type Definition, settingOfDefinition } from "./computer-setting.js";
import { DEFAULT_HARNESS, harnessOfBody } from "./harness.js";
import { builtinHarness } from "./harness-table.js";
import { RUN_EGRESS_NONE } from "./run-egress.js";
import type { RunLaunch } from "./run-launch.js";
import { refusedOnMachine } from "./tool-list.js";
import { isObject } from "./validate.js";

/** One thing such a run can't have: the field that asks for it, and why not. */
export type ExistingComputerIssue = { readonly field: string; readonly message: string };

type Asked = Partial<Pick<RunLaunch, "egress" | "harness" | "repo" | "github" | "hold" | "pane" | "replay" | "audit" | "sourceProject" | "native" | "sdk" | "cli_learning">>;

/** What `launch` and its `revision`, as its run runs it (default-tools.ts runRevision), ask for that a run on a machine
 *  somebody else made can't have. Empty where it can run. */
export function existingComputerIssues(revision: { readonly kind: string; readonly body?: unknown }, launch: Asked): ExistingComputerIssue[] {
  if (revision.kind !== "agentic") return [{ field: "computer", message: "a workflow runs on this server, never on a computer that exists already: use an agent" }];
  const body = (isObject(revision.body) ? revision.body : {}) as Definition & { harness?: string; tools?: readonly string[]; checkout?: unknown; repo?: unknown; sourceSync?: unknown; native?: unknown; sdk?: unknown; cli_learning?: unknown };
  const issues: ExistingComputerIssue[] = [];
  const no = (field: string, message: string): void => void issues.push({ field, message });
  const harness = launch.harness ?? harnessOfBody(body);
  if (!builtinHarness(harness)?.worksOnExisting || [launch, body].some((one) => one.native !== undefined || one.sdk !== undefined || one.cli_learning !== undefined)) {
    no("harness", `only a run on the ${DEFAULT_HARNESS} harness works on a computer that exists already`);
  }
  const own = settingOfDefinition(body)?.computer.kind ?? "none";
  if (own !== "none" && own !== "sandbox") no("computer", `this agent's own computer is a ${own}, and a computer that exists already is a sandbox: use an agent with a sandbox or with no computer`);
  const tools = refusedOnMachine(body.tools ?? []);
  if (tools.length) no("tools", `a run on a computer that exists already can't have ${tools.join(", ")}: ${tools.length === 1 ? "it works" : "they work"} on files this server holds, and that computer's stay there. Leave ${tools.length === 1 ? "it" : "them"} out of the agent's tools`);
  if (launch.repo !== undefined || body.repo !== undefined || body.checkout !== undefined) no("repo", "this server checks nothing out on a computer that exists already: put the repository there first");
  if (launch.sourceProject !== undefined || body.sourceSync !== undefined) no("computer", "an agent's project moved here is not put on a computer that exists already");
  if (launch.github !== undefined) no("github", "no GitHub token of this server's host goes on a computer that exists already");
  if (launch.egress === RUN_EGRESS_NONE) no("egress", `this run asks for no network (egress "${RUN_EGRESS_NONE}"), and a computer that exists already was not made for it`);
  if (launch.hold !== undefined) no("hold", "a computer that exists already is its owner's to hold and to let go");
  if (launch.pane !== undefined) no("pane", "a pane's session runs on a computer of its own");
  if (launch.replay !== undefined || launch.audit !== undefined) no("computer", "a run this server starts to check what an agent learned gets a computer of its own");
  return issues;
}
