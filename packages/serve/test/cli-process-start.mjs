import assert from "node:assert/strict";
import { readFile, readlink } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { keyShaped } from "../dist/secret-name.js";
import { isMain } from "../../../scripts/is-main.mjs";

const pair = (entry) => {
  const at = entry.indexOf("=");
  return at < 0 ? [entry, ""] : [entry.slice(0, at), entry.slice(at + 1)];
};

export function cliArgumentsOf(content) {
  const entries = content.split("\0");
  if (entries.at(-1) === "") entries.pop();
  return entries;
}

/** The kernel-observed start of a CLI process. Secret-shaped environment entries are omitted by name before the
 *  capture leaves this helper; callers compare only ordinary names and values. */
export async function cliProcessStart(pid) {
  const argv = cliArgumentsOf(await readFile(`/proc/${pid}/cmdline`, "utf8"));
  const environment = (await readFile(`/proc/${pid}/environ`, "utf8"))
    .split("\0")
    .filter(Boolean)
    .map(pair)
    .filter(([name]) => !keyShaped(name) && name !== "AGENTRUN_CLI_STARTS_FILE")
    .sort(([a], [b]) => a.localeCompare(b));
  return { argv, cwd: await readlink(`/proc/${pid}/cwd`), environment };
}

/** Replace fixture-owned, variable strings before two process starts are compared byte for byte. */
export function canonicalCliProcessStart(start, replacements) {
  const replace = (value) => replacements.filter(([from]) => from !== "")
    .reduce((out, [from, to]) => out.split(from).join(to), value)
    .replaceAll(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replaceAll(/<data>\/scratch\/[^/]+\/<uuid>/g, "<scratch>")
    .replaceAll(/<data>\/scratch\/[^/:]+/g, "<scratch-root>")
    .replaceAll(/opencode-cwd-[A-Za-z0-9]+/g, "opencode-cwd-<id>")
    .replaceAll(/dh-claude-[A-Za-z0-9]+/g, "dh-claude-<id>")
    .replaceAll(/art-[A-Za-z0-9]+/g, "art-<id>")
    .replaceAll(/agentrun-serve-[A-Za-z0-9]+/g, "agentrun-serve-<id>")
    .replaceAll(/http:\/\/127\.0\.0\.1:\d+/g, "<loopback>");
  return {
    argv: start.argv.map(replace),
    cwd: replace(start.cwd),
    environment: start.environment.map(([name, value]) => [name, replace(value)]),
  };
}

/** The capture is complete for ordinary process inputs, stable in its ordering, and holds no secret-shaped entry or
 *  fixture-owned secret value. */
export function assertCliProcessStart(start, secrets = []) {
  assert.ok(start.argv.length > 0, "the CLI has an argv");
  assert.ok(start.cwd.startsWith("/") || start.cwd.startsWith("<"), "the CLI has an absolute or canonical cwd");
  assert.deepEqual(start.environment, [...start.environment].sort(([a], [b]) => a.localeCompare(b)), "environment names are sorted");
  assert.ok(start.environment.every(([name, value]) => typeof name === "string" && typeof value === "string" && !keyShaped(name)), "secret-shaped environment entries are absent from the capture");
  const fields = [
    ...start.argv.map((value) => ["argv", value]),
    ["cwd", start.cwd],
    ...start.environment.map(([, value]) => ["environment value", value]),
  ];
  for (const secret of secrets.filter((value) => typeof value === "string" && value.length > 0)) {
    for (const [field, value] of fields) assert.ok(!value.includes(secret), `fixture secret is absent from ${field}`);
  }
}

export const CLI_PROCESS_START_ROWS = Object.freeze([
  "opencode/resume",
  "opencode/gateway-forwarded-fetch",
  "opencode/local-route-limits",
  "opencode/confinement-skills",
  "codex/native-search",
  "claude-agent/login-clock-zone",
  "codex/state-seed-path",
]);

/** Compare process-start rows without putting their argv, cwd or environment values in an assertion error. */
export function assertCliProcessStartParity(expected, actual) {
  if (expected.length !== actual.length) throw new Error("process-start matrix: row count differs");
  if (!isDeepStrictEqual(expected.map(({ row }) => row), CLI_PROCESS_START_ROWS) || !isDeepStrictEqual(actual.map(({ row }) => row), CLI_PROCESS_START_ROWS)) throw new Error("process-start matrix: rows differ");
  for (let index = 0; index < expected.length; index += 1) {
    const left = expected[index];
    const right = actual[index];
    if (left.row !== right.row) throw new Error(`process-start row ${index}: name differs`);
    for (const field of ["argv", "cwd", "environment"]) {
      if (!isDeepStrictEqual(left.start[field], right.start[field])) throw new Error(`${left.row}: ${field} differs`);
    }
  }
}

export async function readCliProcessStarts(path) {
  return (await readFile(path, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

/** Append a capture for the main-versus-head oracle when its private output file is named. */
export async function recordCliProcessStart(row, start) {
  const path = process.env.AGENTRUN_CLI_STARTS_FILE;
  if (!path) return;
  const { appendFile } = await import("node:fs/promises");
  await appendFile(path, `${JSON.stringify({ row, start })}\n`, { mode: 0o600 });
}

if (isMain(import.meta)) {
  const [expected, actual] = process.argv.slice(2);
  if (!expected || !actual) throw new Error("usage: node test/cli-process-start.mjs <expected.jsonl> <actual.jsonl>");
  assertCliProcessStartParity(await readCliProcessStarts(expected), await readCliProcessStarts(actual));
}
