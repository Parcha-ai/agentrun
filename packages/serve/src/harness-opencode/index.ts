export { openCodeAdapter } from "./adapter.js";
/** The check the adapter runs on the host's skills when it is made: @parcha/agentrun-kernel's own, as the other adapters'. */
export { skillProblems } from "@parcha/agentrun-kernel";
export type { HostSkill } from "@parcha/agentrun-kernel";
export type { OpenCodeAdapterOptions, OpenCodeProvider } from "./adapter.js";
export type { ChildCommand, ConfineChild } from "./host/server.js";
export type { OpenCodeEgress } from "./host/egress.js";
export { OPENCODE_VERSION, findOpenCode, type FoundOpenCode, openCodeBinary } from "./binary.js";
export type { OpenCodeCheck } from "./verify.js";
export { verifyOpenCode, verifyOpenCodeAsync, verifyOpenCodeBinary, verifyOpenCodeBinaryAsync } from "./verify.js";
export { OPENCODE_BASE_INPUT_TOKENS, OPENCODE_BINARY_SHA256, OPENCODE_INSTALL, OPENCODE_NPM_INTEGRITY, OpenCodeNotInstalled, OpenCodePinMismatch } from "./versions.js";
