// The OpenCode build this adapter is pinned to and checked against, and the typed errors a host maps to a run's failure
// line when the installed build is not it. Written for AgentRun.
//
// The pin is exact: the adapter mirrors OpenCode's own per-session event log into the session's records and gives it
// back to a new process (`/sync/replay`), and that log's shape is OpenCode's internal one, which any release may change.

import { OPENCODE_VERSION } from "./binary.js";

/** The OpenCode CLI release this adapter is built and tested with (`opencode --version` prints it). */
export { OPENCODE_VERSION };

/** The install line for the pinned release (npm installs this platform's binary package with it). */
export const OPENCODE_INSTALL = `npm install --save-exact opencode-ai@${OPENCODE_VERSION}`;

/** The input tokens the pinned OpenCode (1.19.6) sends in its first model request before the agent's own prompt: the
 *  model and environment lines it writes around that prompt (its working directory's path, which is also its project
 *  root's, left out), with no tool of its
 *  own (the policy offers only the host's). Counted with o200k_base on the first request the pinned binary sent to a
 *  scripted provider, 87 tokens, stated at 80 so its date line never puts it over (test/opencode-real.test.mjs keeps it
 *  at or under that count). The facts' `baseInputTokens`: a save under a cap prices a least step on it. */
export const OPENCODE_BASE_INPUT_TOKENS = 80;

/**
 * npm's integrity of the pinned launcher and of each platform package, as the registry publishes them. npm checks a
 * download against the lockfile's copy of these; packages/serve/test/opencode-pins.test.mjs keeps the repository's lockfile equal to them.
 */
export const OPENCODE_NPM_INTEGRITY: Readonly<Record<string, string>> = Object.freeze({
  "opencode-ai": "sha512-x0yTvlq3Cyhp3z1IhsNlktLa9M/FSbpMWiDlcGljKMTlBKdHM/um/03JedJa71N2yNlHkOvOPI0H4tbyXuuGwA==",
  "opencode-linux-x64": "sha512-SUQS023u46+2+wMUej1Cm8VSFpHUd2c6cO4m2r7suRaCgrdIjR1iXr7ebl31xb/gHzaYS65xnj1fxRqHpzhU1A==",
  "opencode-linux-x64-baseline": "sha512-514i1cj8ZGcgQKXg3EqAe2YVV5ID7EK3u6LuIqsSPhpVnWDwWjiJejYzhOWHbRMYpfbVbt6DHabs9BUbwHn7zg==",
  "opencode-linux-x64-musl": "sha512-8hpOy4jogGewFDKDIyh4sLiDKsMKYmP0s6Y5xh2EgVgAkIjvj9sftxw2s9u6Ah4xKoUZ9nbu1Zbf4K03jL4qmg==",
  "opencode-linux-x64-baseline-musl": "sha512-qCdyZ7YMqwQ2KD7o9usUqA1B8B7pp4w/JozlN7NvVKHBIKE4t/hSYzVsovnsJK1zHkPY+yYa4qK5YQH333/+Yw==",
  "opencode-linux-arm64": "sha512-WnlZe6BgxKMeauniWrfiKNSq2tkz4FGwAdsBMeN5WPwsxURVu6Qm2eQuv1SvmJYGEmNKxyVfX3m1worvcP+c9Q==",
  "opencode-linux-arm64-musl": "sha512-mEKapEaz3mYXj27b2qXQT0da7whVAMr0hojM1EO7O4wo63XiJnTUVnMj6C3B6vh8yo5Y7ONFwpFq/264+4FCyQ==",
  "opencode-darwin-x64": "sha512-70AIcsjh9ywsh+cuRmSkMziKm/doJ0u9J/5BvU/ZCBpRYPWlKupGNWFRNua3xfjMqSjGuAmbQI2HjFpN+1OPyg==",
  "opencode-darwin-x64-baseline": "sha512-UkAI+p9HgDEnAlCOBLTAIqN4gW2+7yBEJxlNeioI1393n9RuMpJlHcOscvJG6yZn+wRRaFlSN2ct4sSLHGMhBQ==",
  "opencode-darwin-arm64": "sha512-GZjEsOTlr/e8fUF+lsFtTJGNIyHfUZcN9+iN6uXAbsH6t1PJABZrWE+5Lu2raX7g/EUXXCCB9NJ9L0AyMcWkKA==",
  "opencode-windows-x64": "sha512-qCh34hNhX4yaNmOfXZXjxbai5Y/HXgTgWKaTk/5TfDEAs+0QWr9OFiebJU/J3tvZnCLktjsEMAXJsoYwKI2mxg==",
  "opencode-windows-x64-baseline": "sha512-oUE9xI2iSucbdg4agPyQZeEpR3Ma06I2cchvWi6tUujSFAiLj4WjkYfMSxNRjIwOkVhDQ3Sh840bweMzRTExNg==",
  "opencode-windows-arm64": "sha512-vs0YKh09rQyDcr5bro3WL3MewGVT5EuPr990RtJFMk7o1fmUeGHAMlpMn42m50GsQpBEjRhG6JWbP5QEp7Mpvw==",
});

/** The sha256 of the pinned native binary (`bin/opencode` in the platform package), per platform package, read from the
 *  packages those integrities name as npm installed them on Linux x64 (the two builds ship the same file). A binary from
 *  a package listed here runs only if it matches; one from a package not listed is checked by its package's version and
 *  the version it reports, and npm checked its package against the integrity above when it installed it. */
export const OPENCODE_BINARY_SHA256: Readonly<Record<string, string>> = Object.freeze({
  "opencode-linux-x64": "aab0a58cd7fc5a1f17495b76c08e79989d331653d8b63156aca2f6e9e36d1173",
  "opencode-linux-x64-baseline": "aab0a58cd7fc5a1f17495b76c08e79989d331653d8b63156aca2f6e9e36d1173",
});

/** Which pin a mismatch is about: the binary's sha256, the version it reports, or the platform package's version. */
export type OpenCodePin = "binary_sha256" | "version" | "package_version";

/** The installed OpenCode is not the build this adapter is pinned to and checked with: nothing runs. */
export class OpenCodePinMismatch extends Error {
  readonly code = "OPENCODE_PIN_MISMATCH";
  constructor(readonly pin: OpenCodePin, readonly expected: string, readonly found: string, readonly path?: string) {
    super(`opencode: the OpenCode ${pin === "package_version" ? "platform package" : "binary"}${path ? ` at ${path}` : ""} is not the pinned build: its ${pin.replace("_", " ")} is ${found}, not ${expected}`);
    this.name = "OpenCodePinMismatch";
  }
}

/** No OpenCode binary to run: the host has not installed `opencode-ai` (or this platform's package), or the binary
 *  named could not be run. */
export class OpenCodeNotInstalled extends Error {
  readonly code = "OPENCODE_NOT_INSTALLED";
  constructor(readonly detail?: string) {
    super(`opencode: OpenCode ${OPENCODE_VERSION} is not installed${detail ? ` (${detail})` : ""}; ${OPENCODE_INSTALL}`);
    this.name = "OpenCodeNotInstalled";
  }
}
