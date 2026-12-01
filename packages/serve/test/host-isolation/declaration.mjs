// Each harness's declaration: what it may start on the runner and with which environment, kept as data beside the
// harness's pin (a `host-isolation.json` in the folder of the file that pins it), so a pin bump and its declaration change
// in the same place. One file may declare several harnesses (the ACP recipes), keyed by id:
//   { "<harness id>": { "pin": { "<file>#<name>": "<version>" }, "exec": [...], "env": [...], "why": "..." } }
// `pin` names each pin the harness was checked at, by where it is in the code: `<file>#<CONST>` for a constant in a
// TypeScript file (`export const CODEX_VERSION = "0.164.0"`), `<file>#<CONST>.<key>` for a key of an object constant
// (`GOOSE_PIN.version`), `<file>#/<json pointer>` for a value in a JSON file.
// registry.test.mjs holds each equal to the code's value, so a bump without a new check fails.
// `exec`: the binaries it may start, by name ("claude"), or by name and exact arguments ("opencode --version").
// `env`: the variable names any of them may be given (a name ending in `*` admits the prefix).
// `tools`: the tool names its model may be offered (a name ending in `*` admits the prefix): the run's own tools as the
// harness names them, and any the harness adds itself. A tool the harness turns on by its own default is a finding.
// The id "runner" declares what serve's runner itself starts whatever the harness (its probes of each pinned binary).
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
export const DECLARATION_GLOB = "packages/*/src/**/host-isolation.json";
export const RUNNER = "runner";

/** Every declaration in the repository: `{ id, file, pin, exec, env, why }`. */
export function declarations() {
  return globSync(DECLARATION_GLOB, { cwd: REPO }).sort().flatMap((file) => {
    const parsed = JSON.parse(readFileSync(join(REPO, file), "utf8"));
    return Object.entries(parsed).map(([id, decl]) => ({ id, file, ...decl }));
  });
}

/** Harness `id`'s declaration; throws when none, or more than one, declares it. */
export function declarationOf(id) {
  const found = declarations().filter((d) => d.id === id);
  if (found.length !== 1) throw new Error(`${found.length ? "more than one" : "no"} host-isolation declaration for ${id} (${DECLARATION_GLOB})`);
  return found[0];
}

/** What the runner itself starts. */
export const runnerDeclaration = () => declarationOf(RUNNER);

/** The value pin pointer `pointer` names in the code (see above), or undefined where it names nothing. */
export function pinValue(pointer) {
  const at = pointer.indexOf("#");
  const file = pointer.slice(0, at);
  const name = pointer.slice(at + 1);
  let text;
  try { text = readFileSync(join(REPO, file), "utf8"); } catch { return undefined; }
  if (name.startsWith("/")) {
    let value = JSON.parse(text);
    for (const key of name.slice(1).split("/").map((k) => k.replace(/~1/g, "/").replace(/~0/g, "~"))) value = value?.[key];
    return typeof value === "string" ? value : undefined;
  }
  // `NAME` is a constant's string value; `NAME.key` the first `key: "..."` in the object constant NAME (GOOSE_PIN.version).
  const [constant, key] = name.split(".");
  const start = new RegExp(`\\b(?:const|let|var)\\s+${constant}\\b`).exec(text);
  if (!start) return undefined;
  const rest = text.slice(start.index);
  const match = key ? new RegExp(`\\b${key}\\s*:\\s*(['"\`])([^'"\`]+)\\1`).exec(rest) : /^[^=]*=\s*(['"`])([^'"`]+)\1/.exec(rest);
  return match?.[2];
}
