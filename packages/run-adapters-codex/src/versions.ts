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
  "@openai/codex": "sha512-zzTQhaseqFwVMeOSQmZEsNfdB/WfNwntpu2AQ9LBpolgdCPJswsdPSbjqT4e4jzrUjM/bcNyCtzoVEfk3UUNXA==",
  "@openai/codex-linux-x64": "sha512-J4NDVus5omTCK+onN+a8KFUcXmP2ddc3FB/FPikrGQfIU5eJyMZ/5gu5bvp49+9pbbvx2YwO6VDMqmT+arcyQg==",
  "@openai/codex-linux-arm64": "sha512-8biBqj5XLrjfB1PKB5/WlZjKUGhQ8koRBVi5CIRwg97ZXlcd039vizJ3gOfr/3z/0sUaI+9Rx8GVEtS+fsQ5sA==",
  "@openai/codex-darwin-x64": "sha512-ActayWiZ1sOVQCZkZEMFzRB5eEYi8Baiesav+QLZSkwjH8ZTPMRVVM/9mRkHRXv0LYdsjYrEr8okKSPNiqmHCA==",
  "@openai/codex-darwin-arm64": "sha512-19IG8fNGmwNPqdkP9EusfDJKCP1iexr+WqpgUMSBD5fSstK25p4G+g4w43G1Mlu286PI+nFEDWyA1bjVSTxAJA==",
  "@openai/codex-win32-x64": "sha512-d2lvL89PG2IqUOoF66EeGOUP9swhXcXDrjcEUqf0oEwa6jUWbGGpi6pnZWugr4UsqsHNcPgMlA5JnHINRH6g0Q==",
  "@openai/codex-win32-arm64": "sha512-Xgm/yL/aXoyP3AGMPKCGf7n0MK6svAjEr9KZCjodbGnhESTLEpxgw13Qotc4swycbqmRVLOTMvArq/jrVOFbcw==",
});

/** The sha256 of the pinned native binary (`vendor/<target>/bin/codex` in the platform package), per target, read from
 *  the published packages those integrities name. A binary for a target listed here runs only if it matches. */
export const CODEX_BINARY_SHA256: Readonly<Record<string, string>> = Object.freeze({
  "x86_64-unknown-linux-musl": "046cfe6da4cb02263537141873d63f8a7b457062aabc4a47d99a08c37ccec51b",
  "aarch64-unknown-linux-musl": "d18547f82cd1c96d6610efd397cf313a64da3803bc2ee037fe20002ff65d624e",
  "x86_64-apple-darwin": "7ce6b3eb5897d4606b5640a6ebafd35ff8dc991108843feff05ce29abb081eaa",
  "aarch64-apple-darwin": "80203a1d83c9e8ec14ae4089f33adc3cd0d9df1007498cb129f14b2fe811316c",
});

/** The sha256 of the pinned code-mode host (`vendor/<target>/bin/codex-code-mode-host` in the platform package), per
 *  target, read from the same published packages: the binary Codex runs a code-mode model's `exec` in (config.ts
 *  code_mode_host). It runs only if it matches, wherever Codex finds it (verify.ts codeModeHostOf). */
export const CODE_MODE_HOST_SHA256: Readonly<Record<string, string>> = Object.freeze({
  "x86_64-unknown-linux-musl": "9bfdaf2e6b076332cef23bc463e7546688400a5cb2ea9ccce45d31c0be907012",
  "aarch64-unknown-linux-musl": "5b04ca9d454276596cfe9eae0b86122f6ce48cf999162dd72de374df59745773",
  "x86_64-apple-darwin": "bb3f80ed65793296411add88f6a63786db9e0f8032cf254c5351b68b69edbeac",
  "aarch64-apple-darwin": "00038cc642d3e9ffe1d0418f984aa3c2947639db734116958d767293149fecad",
});

/** The sha256 of the code-mode host's wrapper (host-jail.ts CODE_MODE_HOST_WRAPPER), a pin of the adapter's own: a file
 *  where Codex looks for its host first (codex-resources/) runs only if it is the pinned host or this wrapper, byte for
 *  byte, and the wrapper only with the pinned host beside it in bin/ (verify.ts). */
export const CODE_MODE_HOST_WRAPPER_SHA256 = "84f9345b0216d780f13707a161de4de071ae22fd4a8f369ec562e10b484381e3";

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
