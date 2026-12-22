// The Codex build this adapter is pinned to and checked against, and the typed errors a host maps to a run's failure
// line when the installed build is not it. Written for AgentRun.

import { CODEX_VERSION } from "./binary.js";

/** The Codex CLI release this adapter is built and tested with (`codex --version` prints `codex-cli <it>`); binary.ts,
 *  a copy of upstream's, holds it. */
export { CODEX_VERSION };

/** The install line for the pinned release (npm installs this platform's binary package with it). */
export const CODEX_INSTALL = `npm install --save-exact @openai/codex@${CODEX_VERSION}`;

/** The input tokens the pinned Codex (0.164.0) sends in its first model request before the agent's own prompt: its own
 *  instructions and tool definitions. Measured from billing, not counted: a Codex run on gpt-6.1-sol wrote 12,198 tokens
 *  to the provider's cache on its first request, so about 12,200. The facts' `baseInputTokens`: a save under a cap
 *  prices a least step on it. Re-measure on a Codex bump. */
export const CODEX_BASE_INPUT_TOKENS = 12_200;

/**
 * npm's integrity of the pinned launcher and of each platform package (an npm alias of
 * `@openai/codex@<version>-<platform>`), as the registry publishes them. npm checks a download against the lockfile's
 * copy of these; test/pins.test.mjs keeps the repository's lockfile equal to them.
 */
export const CODEX_NPM_INTEGRITY: Readonly<Record<string, string>> = Object.freeze({
  "@openai/codex": "sha512-lLH1ba5CW1xIqlyMLUttVB/zL+TZ+z+2BpBIJ0aczOooIhiNA+XgDpPiG9PMh4XwKAxFBwl5bPeyoiICYVRtgA==",
  "@openai/codex-linux-x64": "sha512-4+3scHuHLyLkwveuIEifTvBeNJq+P66Y1S/e/b6DhJ07egobs0yjfLqDt4eLgrKHqGjjZOZGPC7D6ExlGWBMqA==",
  "@openai/codex-linux-arm64": "sha512-lC8ru79BqsM45MgS5GD7oRYKucRp7KrKrSPkk9WMecOZPJ2M9HQc/RAHn7kujvevS5UDQG1d+eBAExAvL9jTzg==",
  "@openai/codex-darwin-x64": "sha512-k0UcN5+YNcOD7MsRSP8mhhKRid82/rRrsIRgEmxRv2rm6pek7rOQVFe7uwWyCLpQPQt+H2xpKC+u1oYSHaNSkQ==",
  "@openai/codex-darwin-arm64": "sha512-JOzMa/uSwC1HH4qnyNtWF9Mr5cwjF1ZEyC+JlahIja13aBw8K1rEKdSJhYSUddG2aprUwlaIPHAtjs8QSQjnMg==",
  "@openai/codex-win32-x64": "sha512-+5PWoSzczP4pq5IiBTSSyQme0kbpYBRYqKbpZ8lxkH3InEa93WlHhYEAJ/yWem1zE2/YboHeF4hgoSC8Aj+mdg==",
  "@openai/codex-win32-arm64": "sha512-qD1noukqopmXQG7PXztLkEGFQGVZGck+AsR5wOgyzHL3nmSHzTkD58IEh1eFwHCOuj4fYcTdLDno6lqc1d51hQ==",
});

/** The sha256 of the pinned native binary (`vendor/<target>/bin/codex` in the platform package), per target, read from
 *  the published packages those integrities name. A binary for a target listed here runs only if it matches. */
export const CODEX_BINARY_SHA256: Readonly<Record<string, string>> = Object.freeze({
  "x86_64-unknown-linux-musl": "edfc602904a8b44824d8741ee1c38574ba880734157e17181de72aa56deac316",
  "aarch64-unknown-linux-musl": "ee3d5dc0b4aa3dd3ad758d580b91dac0e88a464d24e49c4e506d965969bbf6ac",
  "x86_64-apple-darwin": "0dc1100426aba1eaa168a979a71940ee48cdae25e7faa22d1ab2513b70eefc7b",
  "aarch64-apple-darwin": "dff4bebb18d09865a49a8175b4872cbeebeef752e60cdce0d061fa94ad5ab7bf",
});

/** The sha256 of the pinned code-mode host (`vendor/<target>/bin/codex-code-mode-host` in the platform package), per
 *  target, read from the same published packages: the binary Codex runs a code-mode model's `exec` in (config.ts
 *  code_mode_host). It runs only if it matches, wherever Codex finds it (verify.ts codeModeHostOf). */
export const CODE_MODE_HOST_SHA256: Readonly<Record<string, string>> = Object.freeze({
  "x86_64-unknown-linux-musl": "f7d8d2508f4c757b712ba736579b95d3249b602245136760cd95770cd21d9fec",
  "aarch64-unknown-linux-musl": "daaa67b565c1e8480b94f6f23565c1d7e4cb349f11cb8f63fff37f8cee8e6e84",
  "x86_64-apple-darwin": "f8f8c538e8313af9db7c3957c24e0944ba393f961e011e61db2f7f8338d9bf0e",
  "aarch64-apple-darwin": "688664cd7a94fd10e14f5620356fef2114141ddd419e0da50c7d6aacffd332cf",
});

/** The sha256 of the code-mode host's wrapper (host-jail.ts CODE_MODE_HOST_WRAPPER), a pin of the adapter's own: a file
 *  where Codex looks for its host first (codex-resources/) runs only if it is the pinned host or this wrapper, byte for
 *  byte, and the wrapper only with the pinned host beside it in bin/ (verify.ts). */
export const CODE_MODE_HOST_WRAPPER_SHA256 = "8c5f0991ec6c333a3c927fd0ec5a6f090d5a00049df64821f60a1767e5548fbb";

/** The pinned Codex's bundled model catalog (`codex debug models --bundled`): each model id, and whether its `tool_mode` is
 *  `code_mode_only`, a model Codex runs its own code mode for (catalog.ts codexRunsCodeMode). test/own-codemode.test.mjs
 *  reads it from the pinned binary, so a pin bump that changes the catalog fails there until this is its copy. */
export const CODE_MODE_CATALOG: Readonly<Record<string, boolean>> = Object.freeze({
  "gpt-6.3-astra": true,
  "gpt-6.2-sol": true,
  "gpt-6.2-astra": true,
  "gpt-6-astra": true,
  "gpt-6.1-sol": true,
  "gpt-6.1-terra": true,
  "gpt-6-sol": true,
  "gpt-6-luna": true,
  "gpt-5.6-sol": true,
  "gpt-5.6-terra": true,
  "gpt-5.6-luna": true,
  "gpt-daybreak-blue-latest": true,
  "gpt-daybreak-red-latest": true,
  "gpt-5.5": false,
  "codex-auto-review": true,
});

/** Which pin a mismatch is about: the binary's sha256, the version it reports, the platform package's version, or the
 *  code-mode host's sha256. */
export type CodexPin = "binary_sha256" | "version" | "package_version" | "code_mode_host_sha256";

/** The installed Codex is not the build this adapter is pinned to and checked with: nothing runs. */
export class CodexPinMismatch extends Error {
  readonly code = "CODEX_PIN_MISMATCH";
  constructor(readonly pin: CodexPin, readonly expected: string, readonly found: string, readonly path?: string) {
    const what = pin === "package_version" ? "platform package" : pin === "code_mode_host_sha256" ? "code-mode host" : "binary";
    super(`agentrun-harness-codex: the Codex ${what}${path ? ` at ${path}` : ""} is not the pinned build: its ${pin === "code_mode_host_sha256" ? "sha256" : pin.replace("_", " ")} is ${found}, not ${expected}`);
    this.name = "CodexPinMismatch";
  }
}

/** A code-mode model's session refused before anything ran, because this runner can't jail the code-mode host: no
 *  jail or wrapper, AGENTRUN_SCRIPT_JAIL misset, or a Codex the run user could change. Its words say which. The code
 *  ends in _NOT_INSTALLED, like CodexNotInstalled's, because the fix is the runner's install, not the run. */
export class CodexHostJailNotInstalled extends Error {
  readonly code = "CODEX_HOST_JAIL_NOT_INSTALLED";
  constructor(readonly why: string) {
    super(`agentrun-harness-codex: ${why}`);
    this.name = "CodexHostJailNotInstalled";
  }
}

/** No Codex binary to run: the host has not installed `@openai/codex` (or this platform's package), or the binary named
 *  could not be run. */
export class CodexNotInstalled extends Error {
  readonly code = "CODEX_NOT_INSTALLED";
  constructor(readonly detail?: string) {
    super(`agentrun-harness-codex: Codex ${CODEX_VERSION} is not installed${detail ? ` (${detail})` : ""}; ${CODEX_INSTALL}`);
    this.name = "CodexNotInstalled";
  }
}
