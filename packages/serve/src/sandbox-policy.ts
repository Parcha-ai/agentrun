// Reports are evidence for the timeline only. Nothing that admits work reads a report.
import type { ScriptComputer } from "./workspace/run-tools.js";
import { POLICY_VERSION, sandboxEvent, type Observation, type Refusal, type RunnerPolicy, type SandboxEvent, type SandboxReport } from "./timeline/sandbox.js";
export type { ComputerPolicy, SandboxEvent, SandboxReport } from "./timeline/sandbox.js";

/** Whether `computer`, one that does not mount the run's folder, runs commands of its own. */
export const computerRuns = (computer: ScriptComputer | undefined): boolean =>
  computer !== undefined && computer.exec !== false && computer.card.groups.some(group => group === "exec" || group === "processes");

export function runnerPolicy(isolation: "uid" | "process" | undefined, shell: RunnerPolicy["shell"], policy: string | undefined, commandEnv: boolean,
  { granted, computer, computerImages }: { granted: boolean; computerImages?: boolean; computer?: ScriptComputer | undefined } = { granted: commandEnv }): RunnerPolicy {
  const canRun = shell !== "none" || computerRuns(computer);
  return {
    surface: "runner", phase: "claim", layer: "runner", managed_by: "server", evidence: "launch",
    process: isolation ? "child" : "unknown", user: isolation === "uid" ? "separate" : isolation === "process" ? "shared" : "unknown",
    filesystem: computerImages ? "run_folder_and_computer_images" : "run_folder", shell, bash_policy: policy === undefined ? "unset" : policy === "read-only" ? policy : "unknown",
    // runHands can pass the grant to computer commands even without a run-folder shell.
    command_credentials: !granted ? "unset" : commandEnv && canRun && policy === undefined ? "configured" : "withheld",
    serverless_network: shell === "local" && policy !== undefined ? "deny_requested" : "unknown",
  };
}

export function denial(reason: Refusal["reason"], replayed = false): Refusal {
  const tool = reason === "gate_denied" || reason === "approval_denied";
  return {
    operation_id: crypto.randomUUID(), layer: tool ? "tool_gate" : "computer", surface: tool ? "tool" : "computer",
    managed_by: "server", evidence: "decision", reason,
    phase: replayed ? "replay" : "before_dispatch", dispatch: replayed ? "unknown" : "not_sent",
    next: replayed ? "reconcile" : "request_scoped_access",
  };
}

/** Computer protocol methods that only read and cannot leave an effect behind. */
const READ_ONLY_METHODS: ReadonlySet<string> = new Set([
  "apps.list",
  "files.list",
  "files.read",
  "files.stat",
  "hello",
  "ping",
  "process.list",
  "process.read",
  "process.wait",
  "screen.read",
  "screen.shot",
  "ui.observe",
]);

/** A protocol error, even "denied", cannot prove that none of the operation ran. An unknown outcome on a read-only
 *  method cannot have changed the computer, so it emits no uncertain-outcome warning. */
export function computerObservation(code: string | undefined, method?: string): Observation | undefined {
  const refused = code === "denied" || code === "refused";
  if (!refused && code !== "timeout" && code !== "unreachable" && code !== "gone" && code !== "unfinished") return;
  if (!refused && method !== undefined && READ_ONLY_METHODS.has(method)) return;
  return {
    operation_id: crypto.randomUUID(), layer: "computer", surface: "computer", phase: "response", managed_by: "unknown",
    evidence: "observation", reason: refused ? "reported_denial" : "outcome_unknown", dispatch: "unknown", next: "reconcile",
  };
}

const reasons: Record<Refusal["reason"], string> = {
  gate_denied: "The runner blocked a tool call.",
  approval_denied: "Approval was denied.",
  network_required: "This computer requires a network.",
  computer_denied: "The run's settings blocked the computer.",
  network_disabled: "A computer without networking cannot open a port.",
};

function words(event: SandboxEvent): string {
  if (event.evidence === "observation") return "Computer call outcome uncertain. Check what took effect before retrying.";
  if ("reason" in event) {
    const next = event.dispatch === "unknown" ? "An earlier attempt may have run. Reconcile its result before retrying." : "Nothing sent. Request only the access this operation needs.";
    return `${reasons[event.reason]} ${next}`;
  }
  if (event.surface === "runner") return `Run isolation — process ${event.process}, user ${event.user}, shell ${event.shell === "local" ? "serverless" : event.shell}, command credentials ${event.command_credentials}.`;
  return `Computer network (${event.provider}) — requested ${event.requested}, selected ${event.selected}, reported ${event.enforced}, managed by ${event.managed_by}.`;
}

/** One budget across a claim's restarts. A flood of first-attempt denials cannot suppress a reconciliation warning. */
export function sandboxReporter(write: (summary: string, event: SandboxEvent) => void, now = Date.now): SandboxReport {
  const last = new Map<string, number>();
  const remaining = { snapshot: 8, not_sent: 12, unknown: 4, observation: 4 };
  return (event) => {
    const incident = "reason" in event;
    const bucket = !incident ? "snapshot" : event.evidence === "observation" ? "observation" : event.dispatch;
    if (!remaining[bucket]) return;
    const key = incident ? event.reason + event.phase : JSON.stringify(event);
    const at = now();
    const previous = last.get(key);
    if (previous !== undefined && (!incident || at - previous < 5000)) return;
    last.set(key, at);
    remaining[bucket]--;
    const row = sandboxEvent({ ...event, policy_version: POLICY_VERSION });
    if (row) write(words(row), row);
  };
}
