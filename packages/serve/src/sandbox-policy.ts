// Reports are evidence for the timeline only. Nothing that admits work reads a report.
import type { ShellPlace } from "./workspace/resolve-computer.js";

export const POLICY_VERSION = "sandbox/1";

type Network = "none" | "allow" | "open" | "unknown";
export type ComputerPolicy = {
  surface: "computer";
  phase: "claim" | "attach";
  provider: string;
  requested: Network;
  selected: Network;
  enforced: Network;
  managed_by: "server" | "vendor" | "unknown";
  layer: "computer";
  evidence: "spec" | "provider_readback";
  expires_at: string | null;
};

type RunnerPolicy = {
  surface: "runner";
  phase: "claim";
  layer: "runner";
  managed_by: "server";
  evidence: "launch";
  process: "child" | "unknown";
  user: "separate" | "shared" | "unknown";
  filesystem: "run_folder";
  shell: ShellPlace;
  bash_policy: "read-only" | "unset" | "unknown";
  command_credentials: "configured" | "withheld" | "unset";
  serverless_network: "deny_requested" | "unknown";
};

type Observation = {
  surface: "computer";
  phase: "response";
  operation_id: string;
  layer: "computer";
  managed_by: "unknown";
  evidence: "observation";
  reason: "reported_denial" | "outcome_unknown";
  dispatch: "unknown";
  next: "reconcile";
};

type Refusal = {
  surface: "tool" | "computer";
  phase: "before_dispatch" | "replay";
  operation_id: string;
  layer: "tool_gate" | "computer";
  managed_by: "server";
  evidence: "decision";
  reason: "gate_denied" | "approval_denied" | "network_required" | "computer_denied" | "network_disabled";
  dispatch: "not_sent" | "unknown";
  next: "request_scoped_access" | "reconcile";
};

type Report = ComputerPolicy | RunnerPolicy | Refusal | Observation;
export type SandboxEvent = Report & { policy_version: typeof POLICY_VERSION };
export type SandboxReport = (event: Report) => void;

export function runnerPolicy(isolation: "uid" | "process" | undefined, shell: ShellPlace, policy: string | undefined, commandEnv: boolean): RunnerPolicy {
  return {
    surface: "runner", phase: "claim", layer: "runner", managed_by: "server", evidence: "launch",
    process: isolation ? "child" : "unknown", user: isolation === "uid" ? "separate" : isolation === "process" ? "shared" : "unknown",
    filesystem: "run_folder", shell, bash_policy: policy === undefined ? "unset" : policy === "read-only" ? policy : "unknown",
    command_credentials: !commandEnv ? "unset" : policy !== undefined || shell === "none" ? "withheld" : "configured",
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

/** A protocol error, even "denied", cannot prove that none of the operation ran. */
export function computerObservation(code: string | undefined): Observation | undefined {
  const refused = code === "denied" || code === "refused";
  if (!refused && code !== "timeout" && code !== "unreachable" && code !== "gone" && code !== "unfinished") return;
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

// Shared by the served schema and the reader. Reject unrecognized fields, including in
// old or imported journal data, before projecting a phase onto a public timeline.
const modes = ["none", "allow", "open", "unknown"];
const values: Record<string, readonly string[]> = {
  policy_version: [POLICY_VERSION], surface: ["runner", "computer", "tool"],
  phase: ["claim", "attach", "before_dispatch", "replay", "response"],
  layer: ["runner", "computer", "tool_gate"], managed_by: ["server", "vendor", "unknown"],
  evidence: ["spec", "provider_readback", "launch", "decision", "observation"],
  requested: modes, selected: modes, enforced: modes,
  process: ["child", "unknown"], user: ["separate", "shared", "unknown"], filesystem: ["run_folder"],
  shell: ["none", "computer", "local"], bash_policy: ["read-only", "unset", "unknown"],
  command_credentials: ["configured", "withheld", "unset"], serverless_network: ["deny_requested", "unknown"],
  reason: ["gate_denied", "approval_denied", "network_required", "computer_denied", "network_disabled", "reported_denial", "outcome_unknown"],
  dispatch: ["not_sent", "unknown"], next: ["request_scoped_access", "reconcile"],
};
const providerId = /^[a-z0-9-]{1,40}$/;
const operationId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const base = ["policy_version", "surface", "phase", "layer", "managed_by", "evidence"];
export const sandboxSchema = {
  type: "object", additionalProperties: false, required: base,
  properties: {
    ...Object.fromEntries(Object.entries(values).map(([key, options]) => [key, { enum: options }])),
    provider: { type: "string", pattern: providerId.source },
    operation_id: { type: "string", pattern: operationId.source },
    expires_at: { type: ["string", "null"], format: "date-time" },
  },
};

function validField(key: string, value: unknown): boolean {
  if (key === "expires_at" && value === null) return true;
  if (typeof value !== "string" || value.length > 40) return false;
  switch (key) {
    case "provider": return providerId.test(value);
    case "operation_id": return operationId.test(value);
    case "expires_at": return Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
    default: return Object.hasOwn(values, key) && values[key]!.includes(value);
  }
}

const fields = {
  runner: [...base, "process", "user", "filesystem", "shell", "bash_policy", "command_credentials", "serverless_network"],
  network: [...base, "provider", "requested", "selected", "enforced", "expires_at"],
  incident: [...base, "operation_id", "reason", "dispatch", "next"],
};

export function sandboxEvent(raw: unknown): SandboxEvent | undefined {
  if (!raw || typeof raw !== "object" || !("evidence" in raw)) return;
  const keys = raw.evidence === "launch" ? fields.runner :
    raw.evidence === "spec" || raw.evidence === "provider_readback" ? fields.network : fields.incident;
  if (Object.keys(raw).length !== keys.length) return;
  const row = raw as Record<string, unknown>;
  if (keys.every(key => Object.hasOwn(row, key) && validField(key, row[key]))) return raw as SandboxEvent;
}
