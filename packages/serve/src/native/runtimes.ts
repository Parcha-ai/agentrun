/** Installed native CLIs are source-owned execution protocols, separate from the managed harness registry.
 * Their public connection identifiers stay stable; this table owns executable, selector and observation facts. */
type ObservationProtocol = {
  readonly id: string;
  readonly activityEvents: Readonly<Record<string, "working" | "unknown">>;
  readonly usageEvents: readonly string[];
  readonly requireCacheUsage: boolean;
  readonly cumulativeRequestUsage: boolean;
  readonly otlp: boolean;
};

export const NATIVE_RUNTIME_FACTS = Object.freeze({
  "claude-code": Object.freeze({
    binary: "claude", label: "Claude Code CLI", minimumVersion: "2.1.322", namedSelector: "agent",
    captureRuntime: "claude-code-cli",
    protocol: "claude-json", authStatus: Object.freeze(["auth", "status", "--json"]),
    authStatusJson: true, loginCommand: "claude auth login",
    observation: Object.freeze({
      id: "claude",
      activityEvents: Object.freeze({
        user_prompt: "working", api_request: "working", tool_result: "working",
        "claude_code.user_prompt": "working", "claude_code.api_request": "working", "claude_code.tool_result": "working",
      }),
      usageEvents: Object.freeze(["api_request", "claude_code.api_request"]),
      requireCacheUsage: true,
      cumulativeRequestUsage: true,
      otlp: true,
    } as const satisfies ObservationProtocol),
  } as const),
  codex: Object.freeze({
    binary: "codex", label: "Codex CLI", minimumVersion: "0.167.2", namedSelector: "profile",
    captureRuntime: "codex-cli",
    protocol: "codex-json", authStatus: Object.freeze(["login", "status"]),
    authStatusJson: false, loginCommand: "codex login",
    observation: Object.freeze({
      id: "codex",
      activityEvents: Object.freeze({
        "codex.user_prompt": "working", "codex.api_request": "working", "codex.tool_result": "working",
        "codex.response_usage": "working", "codex.conversation_starts": "unknown",
      }),
      usageEvents: Object.freeze(["codex.response_usage"]),
      requireCacheUsage: false,
      cumulativeRequestUsage: false,
      otlp: true,
    } as const satisfies ObservationProtocol),
  } as const),
});

const EMPTY_EVENTS = Object.freeze({}) as Readonly<Record<string, "working" | "unknown">>;
const EMPTY_USAGE_EVENTS = Object.freeze([]) as readonly string[];
const pollingProtocol = <T extends string>(id: T) => Object.freeze({
  id,
  activityEvents: EMPTY_EVENTS,
  usageEvents: EMPTY_USAGE_EVENTS,
  requireCacheUsage: false,
  cumulativeRequestUsage: true,
  otlp: false,
} as const satisfies ObservationProtocol);

const POLLING_OBSERVATION_PROTOCOLS = Object.freeze([
  pollingProtocol("pi"),
  pollingProtocol("opencode"),
  pollingProtocol("goose"),
  pollingProtocol("cursor"),
  pollingProtocol("antigravity"),
  pollingProtocol("copilot"),
] as const);

export type NativeRuntime = keyof typeof NATIVE_RUNTIME_FACTS;
export const NATIVE_CLAUDE_POLICY_UNRESOLVED = "Claude policy sources include settings or agent definitions whose effective selection could not be fully captured. Native tasks remain available; automatic learning is unavailable.";
export const NATIVE_CLAUDE_ADDITIONAL_POLICY_UNRESOLVED = "Claude policy sources may include additional instruction files or selection settings whose effective policy was not captured. Native tasks remain available; automatic learning is unavailable.";
export const NATIVE_RUNTIMES = Object.freeze(Object.keys(NATIVE_RUNTIME_FACTS) as NativeRuntime[]);
export const NATIVE_MINIMUM_VERSION: Readonly<Record<NativeRuntime, string>> = Object.freeze(
  Object.fromEntries(NATIVE_RUNTIMES.map(runtime => [runtime, NATIVE_RUNTIME_FACTS[runtime].minimumVersion])) as Record<NativeRuntime, string>,
);
export const isNativeRuntime = (value: unknown): value is NativeRuntime =>
  typeof value === "string" && Object.hasOwn(NATIVE_RUNTIME_FACTS, value);

/** Native telemetry names are wire identifiers, independent of the managed harness that would execute a run. */
export type NativeObservationHarness =
  | (typeof NATIVE_RUNTIME_FACTS)[NativeRuntime]["observation"]["id"]
  | (typeof POLLING_OBSERVATION_PROTOCOLS)[number]["id"];
const ALL_OBSERVATION_PROTOCOLS: readonly ObservationProtocol[] = Object.freeze([
  ...NATIVE_RUNTIMES.map(runtime => NATIVE_RUNTIME_FACTS[runtime].observation),
  ...POLLING_OBSERVATION_PROTOCOLS,
]);
export const NATIVE_OBSERVATION_HARNESSES = Object.freeze(
  ALL_OBSERVATION_PROTOCOLS.map(protocol => protocol.id as NativeObservationHarness),
);
const OBSERVATION_PROTOCOLS: Readonly<Record<string, ObservationProtocol>> = Object.freeze(
  Object.fromEntries(ALL_OBSERVATION_PROTOCOLS.map(protocol => [protocol.id, protocol])),
);
export const nativeObservationProtocol = (value: unknown): ObservationProtocol | undefined =>
  typeof value === "string" && Object.hasOwn(OBSERVATION_PROTOCOLS, value) ? OBSERVATION_PROTOCOLS[value] : undefined;
