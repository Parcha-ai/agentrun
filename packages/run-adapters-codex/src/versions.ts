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
  "@openai/codex": "sha512-lPOTUPn9688OtXstkfYbllzTrvOjdQQO5n6Z9k6+H6R4G8Yn6ZIJULBlDoDCEmZkQkRhJB0eohT2i7PjjYjxTQ==",
  "@openai/codex-linux-x64": "sha512-QLkH+KleMFfkEZpVojdhbJkjSKpVi01CHu43KM8aeQ/prbp+6q1184cs061kFRdpSVI94xnKG85+iVfXAj0L8Q==",
  "@openai/codex-linux-arm64": "sha512-CtIXduWiXm0+Nx1W2KAb0dtgs7WFm5acm8Je/eVqLbVqLIqmRCGZh9kMlGo66Uq+55SudhPpwjSTIeFBe/cmzw==",
  "@openai/codex-darwin-x64": "sha512-1LyS4j3cZMJ3Hcad2z9nYWw+c/NXBQTlTfbKJJEXtK4scp3ukqBmo8Zy34GGNgm6k83HF9LYBmSxgt+nom6O5g==",
  "@openai/codex-darwin-arm64": "sha512-ie0JZzv1LN9jfbD8qNHYFSFNKdcaupfzHyxlXEyIpmyImAOq3Hf5Gj0FvQybgPIj7whAbypDM7Ym8ykf2AVANA==",
  "@openai/codex-win32-x64": "sha512-mtEih+wFTZwiWqY+zpuf7PIknEDUUAob5s3Cr5uRu4YeNYUZr9kJrNEZGLmYLs23gUj4Xu4kja1MpKiEr7DlEQ==",
  "@openai/codex-win32-arm64": "sha512-m5z48pFiVAJVyi2ThBVr8r//uzGWCpa2zEFkFQH16Cw3dYhNySjQddfaVpp/3Qfslrc1o+52eSiN/eLppsVjEw==",
});

/** The sha256 of the pinned native binary (`vendor/<target>/bin/codex` in the platform package), per target, read from
 *  the published packages those integrities name. A binary for a target listed here runs only if it matches. */
export const CODEX_BINARY_SHA256: Readonly<Record<string, string>> = Object.freeze({
  "x86_64-unknown-linux-musl": "3ad531ae35b6619a9a6545d8d337aefb6efe9a63c7595da813a2c1e837944c1f",
  "aarch64-unknown-linux-musl": "33a9518a5c8a23bb9e6706f57dae81db0dd48c2f7defd024edb3e060411806f7",
  "x86_64-apple-darwin": "eb2f2f803a94c7e2299f79c4fbd08c465bba0c09c6ab9e084f88e43cb4e054a8",
  "aarch64-apple-darwin": "5a636cfee64f3f39399a37ba9808fdeb737c6d90c5534dfa90deab7b8b9126c7",
});

/** The sha256 of the pinned code-mode host (`vendor/<target>/bin/codex-code-mode-host` in the platform package), per
 *  target, read from the same published packages: the binary Codex runs a code-mode model's `exec` in (config.ts
 *  code_mode_host). It runs only if it matches, wherever Codex finds it (verify.ts codeModeHostOf). */
export const CODE_MODE_HOST_SHA256: Readonly<Record<string, string>> = Object.freeze({
  "x86_64-unknown-linux-musl": "97fccc459ee93f9592217edeb50b203165f7a30792d817afbe5759ce159c02b1",
  "aarch64-unknown-linux-musl": "a3b6ddf0fd15f6d67ece389ff59d3f68813f7bb6d699c76c99cf9e297d6f7f03",
  "x86_64-apple-darwin": "2c06bbe14cb8839d53cf60295eb6494d6996d794f3503a9ed806baf1c7e79b80",
  "aarch64-apple-darwin": "24a9270b23b65f641f97a07ff2c33eee455b9a3be4e5891a716f04414129c3e2",
});

/** The sha256 of the code-mode host's wrapper (host-jail.ts CODE_MODE_HOST_WRAPPER), a pin of the adapter's own: a file
 *  where Codex looks for its host first (codex-resources/) runs only if it is the pinned host or this wrapper, byte for
 *  byte, and the wrapper only with the pinned host beside it in bin/ (verify.ts). */
export const CODE_MODE_HOST_WRAPPER_SHA256 = "8c5f0991ec6c333a3c927fd0ec5a6f090d5a00049df64821f60a1767e5548fbb";

/** The pinned Codex's bundled model catalog (`codex debug models --bundled`): each model id, and whether its `tool_mode` is
 *  `code_mode_only`, a model Codex runs its own code mode for (catalog.ts codexRunsCodeMode). test/own-codemode.test.mjs
 *  reads it from the pinned binary, so a pin bump that changes the catalog fails there until this is its copy. */
export const CODE_MODE_CATALOG: Readonly<Record<string, boolean>> = Object.freeze({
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
