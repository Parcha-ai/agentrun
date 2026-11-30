import { isAbsolute, resolve } from "node:path";
/** Codex config projections verified against rust-v0.171.0/rust-v0.172.0 config/src/{config_toml,types}.rs.
 * Presentation state changes no model input, tool authority or execution policy. Unknown fields still need a mapping. */
export const SOURCE_CODEX_THINKING = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;
type Projection = { kind: "thinking"; thinking: string } | { kind: "display" } | { kind: "excluded" }
  | { kind: "blocked"; code: string; message: string };
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const boolean = (value: unknown): boolean => typeof value === "boolean";
const uint = (value: unknown): boolean => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 0xffff_ffff;
const tui: Record<string, (value: unknown) => boolean> = {
  screen_reader_detection_done: boolean,
  model_availability_nux: value => record(value) && Object.values(value).every(uint),
  animations: boolean,
  show_tooltips: boolean,
  show_server_version_notice: boolean,
  raw_output_mode: boolean,
  fullscreen_transcript: boolean,
  collapse_turn_details: boolean,
  status_line_use_colors: boolean,
};

export function sourceCodexSetting(key: string, value: unknown, excludeNative: readonly string[] = []): Projection | undefined {
  const category = key === "marketplaces" ? "plugins" : key;
  if (["apps", "plugins", "goals"].includes(category) && excludeNative.includes(category) && record(value)) return { kind: "excluded" };
  if (key === "model_reasoning_effort") {
    if (typeof value === "string" && (SOURCE_CODEX_THINKING as readonly string[]).includes(value)) return { kind: "thinking", thinking: value };
    return { kind: "blocked", code: "reasoning_mapping", message: "The source reasoning effort needs an exact supported destination equivalent; it was not lowered or omitted." };
  }
  if (key === "tui") {
    if (record(value) && Object.entries(value).every(([name, setting]) => Object.hasOwn(tui, name) && tui[name]!(setting))) return { kind: "display" };
    return { kind: "blocked", code: "unsupported_setting", message: "A terminal setting affects behavior or has no verified display-only interpretation." };
  }
  if (["hide_agent_reasoning", "show_raw_agent_reasoning", "suppress_unstable_features_warning"].includes(key) && boolean(value)) return { kind: "display" };
  return undefined;
}

/** An explicitly reviewed import selection changes only the named capability. The original source config stays intact;
 * the caller records every omission in the immutable snapshot rather than dismissing arbitrary blockers. */
export function sourceCodexNativeProjection(configuration: Record<string, unknown>, permissions: Record<string, unknown>, excludeNative: readonly string[] = []) {
  const features = { ...(record(configuration.features) ? configuration.features : {}) };
  for (const name of ["apps", "plugins", "image_generation", "goals"]) if (excludeNative.includes(name)) features[name] = false;
  const cloud = record(configuration.cloud) ? configuration.cloud : {};
  return {
    configuration: { ...configuration, features, ...(excludeNative.includes("subagents")
      ? { agents: { ...(record(configuration.agents) ? configuration.agents : {}), enabled: false } } : {}), ...(excludeNative.includes("cloud_skills")
      ? { cloud: { ...cloud, skills: { ...(record(cloud.skills) ? cloud.skills : {}), enabled: false } } } : {}) },
    permissions: { ...permissions, ...(excludeNative.includes("web_search") ? { web_search: "disabled" } : {}) },
  };
}

/** Codex hooks/src/{lib,engine/discovery}.rs keys trust by the exact discovered source path,
 * event and handler indexes. Trust entries for other project hook files cannot create hooks.
 * Active-source trust, plugin IDs, inline handlers and unknown state remain behavioral settings. */
export function sourceCodexInactiveHookState(value: unknown, hookSources: readonly string[]): boolean {
  if (!record(value) || Object.keys(value).length !== 1 || !record(value.state)) return false;
  const sources = new Set(hookSources.map(path => resolve(path)));
  const events = new Set(["pre_tool_use", "permission_request", "post_tool_use", "pre_compact", "post_compact", "pre_model_request", "post_model_request", "session_start", "session_end", "user_prompt_submit", "subagent_start", "subagent_stop", "stop", "interrupt"]);
  return Object.entries(value.state).every(([key, state]) => {
    const match = key.match(/^(.*\/\.codex\/hooks\.json):([a-z_]+):(0|[1-9][0-9]*):(0|[1-9][0-9]*)$/);
    return match !== null && isAbsolute(match[1]!) && resolve(match[1]!) === match[1] && !sources.has(match[1]!) && events.has(match[2]!)
      && record(state) && Object.keys(state).length === 1 && typeof state.trusted_hash === "string" && /^sha256:[a-f0-9]{64}$/.test(state.trusted_hash);
  });
}
