// The console builds the timeline in isolation, before the Serve workspace is available.
export const POLICY_VERSION = "sandbox/1";

const shellPlaces = ["none", "computer", "local"] as const;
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

export type RunnerPolicy = {
  surface: "runner";
  phase: "claim";
  layer: "runner";
  managed_by: "server";
  evidence: "launch";
  process: "child" | "unknown";
  user: "separate" | "shared" | "unknown";
  filesystem: "run_folder" | "run_folder_and_computer_images";
  shell: (typeof shellPlaces)[number];
  bash_policy: "read-only" | "unset" | "unknown";
  command_credentials: "configured" | "withheld" | "unset";
  serverless_network: "deny_requested" | "unknown";
};

export type Observation = {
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

export type Refusal = {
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

// Shared by the served schema and the reader. Reject unrecognized fields, including in
// old or imported journal data, before projecting a phase onto a public timeline.
const modes = ["none", "allow", "open", "unknown"];
const values: Record<string, readonly string[]> = {
  policy_version: [POLICY_VERSION], surface: ["runner", "computer", "tool"],
  phase: ["claim", "attach", "before_dispatch", "replay", "response"],
  layer: ["runner", "computer", "tool_gate"], managed_by: ["server", "vendor", "unknown"],
  evidence: ["spec", "provider_readback", "launch", "decision", "observation"],
  requested: modes, selected: modes, enforced: modes,
  process: ["child", "unknown"], user: ["separate", "shared", "unknown"], filesystem: ["run_folder", "run_folder_and_computer_images"],
  shell: shellPlaces, bash_policy: ["read-only", "unset", "unknown"],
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
  if (!keys.every(key => Object.hasOwn(row, key) && validField(key, row[key]))) return;
  // An enum value can be valid on its own but contradict the evidence that produced it.
  switch (row.evidence) {
    case "launch":
      if (row.surface !== "runner" || row.layer !== "runner" || row.phase !== "claim" || row.managed_by !== "server") return;
      break;
    case "spec":
    case "provider_readback":
      if (row.surface !== "computer" || row.layer !== "computer") return;
      if (row.evidence === "spec" ? row.phase !== "claim" || row.enforced !== "unknown" || row.expires_at !== null : row.phase !== "attach") return;
      break;
    case "observation":
      if (row.surface !== "computer" || row.layer !== "computer" || row.phase !== "response" || row.managed_by !== "unknown") return;
      if (row.reason !== "reported_denial" && row.reason !== "outcome_unknown") return;
      if (row.dispatch !== "unknown" || row.next !== "reconcile") return;
      break;
    case "decision": {
      if (row.managed_by !== "server" || (row.phase !== "before_dispatch" && row.phase !== "replay")) return;
      if (row.reason === "reported_denial" || row.reason === "outcome_unknown") return;
      const tool = row.reason === "gate_denied" || row.reason === "approval_denied";
      if (row.surface !== (tool ? "tool" : "computer") || row.layer !== (tool ? "tool_gate" : "computer")) return;
      const replay = row.phase === "replay";
      if (row.dispatch !== (replay ? "unknown" : "not_sent") || row.next !== (replay ? "reconcile" : "request_scoped_access")) return;
      break;
    }
    default: return;
  }
  return raw as SandboxEvent;
}
