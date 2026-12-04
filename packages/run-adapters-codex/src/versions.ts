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
  "@openai/codex": "sha512-TWj7UGyPRe3Pj/A3ddNAxs1te3a/W/xAd+J0LHrrFTmsSfahGMOLF/vn88D3QCIgAT3B1rm1y/Z3NYE0rx6cZQ==",
  "@openai/codex-linux-x64": "sha512-XLAoaWsGOT2khzl+P4FYDPTkzAr9W0VFXFaVkqlFdkM0soa1gH/4S0wSD57Ek3HHwkirAEGz2/Mwehseh+l5Mg==",
  "@openai/codex-linux-arm64": "sha512-LL5iTQjyDL4YRX44EWqhIfEQ5uGnmgxkQBJSxjZSeJ8L1Og83pdlzUJW/PRJ76oaVwOVgh6HXwuPEiBNEHU4lg==",
  "@openai/codex-darwin-x64": "sha512-lIe+udnguPGzBezkgbkj2Eaz0YqOhNXT7jja136Fj0sXfI+UKNS2icmaK14GcoRAgeVEpDTtC1ftamWBPmD1zg==",
  "@openai/codex-darwin-arm64": "sha512-pDizgOUAtq3/k3AbUFHbaU19WpYKCja+oFpNSTLKrDQj4lTUNSDuTPJip4uQVn2/1EipQdpQrGMOQBVuI1znAA==",
  "@openai/codex-win32-x64": "sha512-urWPhwh9YavuoAPIkmVYKBTtd5OtGVL4Ki0Fb28dhK/Mz6Pt4LSy+gbRrZFz5+RXrw9ubvXuXDCcd8beYcWhDg==",
  "@openai/codex-win32-arm64": "sha512-Zkzt8HNmB/vOnlDo5D7IOlrt5rHaxYQB7iGbNP7bHcXZtrk6gaD7UriwaieGYJpcf8DqAT/0tqzY4xbs8ZwbmQ==",
});

/** The sha256 of the pinned native binary (`vendor/<target>/bin/codex` in the platform package), per target, read from
 *  the published packages those integrities name. A binary for a target listed here runs only if it matches. */
export const CODEX_BINARY_SHA256: Readonly<Record<string, string>> = Object.freeze({
  "x86_64-unknown-linux-musl": "b93f6811d3f653f0fb83be4050d857fb9abbb111dfa2ce160563327daff7f306",
  "aarch64-unknown-linux-musl": "8813c8d8a4cea2eeba271b72ab22f49628b184b24ab18dbef06b4ce41e9a8d39",
  "x86_64-apple-darwin": "d7e19691e0c1945612475ee8ab32e59ead55472e976b5cea1682d827d34dbba1",
  "aarch64-apple-darwin": "d8990e3ee7acfbc26f91265b12a1a83f0fee40d0e0f8f1f40a37d4ec21f499cf",
});

/** The sha256 of the pinned code-mode host (`vendor/<target>/bin/codex-code-mode-host` in the platform package), per
 *  target, read from the same published packages: the binary Codex runs a code-mode model's `exec` in (config.ts
 *  code_mode_host). It runs only if it matches, wherever Codex finds it (verify.ts codeModeHostOf). */
export const CODE_MODE_HOST_SHA256: Readonly<Record<string, string>> = Object.freeze({
  "x86_64-unknown-linux-musl": "8ee4f472e92ac226a189e98998633b2d07f989f208515750764db660369f2926",
  "aarch64-unknown-linux-musl": "7d28b996b825b13ea058af67655b619a26a125d61d4fb2985694a9c4e77d2e21",
  "x86_64-apple-darwin": "067f9c14f67b02bdb984d4fc4740da14cd397da7ee60b4506eb378921afe3e7d",
  "aarch64-apple-darwin": "416721e33af8822041dc650793512b3e58d43e0be4f3a5c6187eb4dfaad3148a",
});

/** The pinned Codex's bundled model catalog (`codex debug models --bundled`): each model id, and whether its `tool_mode` is
 *  `code_mode_only`, a model Codex runs its own code mode for (catalog.ts codexRunsCodeMode). test/own-codemode.test.mjs
 *  reads it from the pinned binary, so a pin bump that changes the catalog fails there until this is its copy. */
export const CODE_MODE_CATALOG: Readonly<Record<string, boolean>> = Object.freeze({
  "gpt-6-astra": true,
  "gpt-6.1-sol": true,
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

/** No Codex binary to run: the host has not installed `@openai/codex` (or this platform's package), or the binary named
 *  could not be run. */
export class CodexNotInstalled extends Error {
  readonly code = "CODEX_NOT_INSTALLED";
  constructor(readonly detail?: string) {
    super(`agentrun-harness-codex: Codex ${CODEX_VERSION} is not installed${detail ? ` (${detail})` : ""}; ${CODEX_INSTALL}`);
    this.name = "CodexNotInstalled";
  }
}
