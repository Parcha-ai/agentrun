// The package is published, and its repository is public: its source, README and docs state the facts a number stands
// on (a model version, a provider's limit), never the name of an internal study, run or machine it was read in.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

/** Each rule: what it catches, and the pattern. */
const RULES = [
  ["a study arm's or run's id", /\b(?:B0|C1|C2|D1[0-9][a-z]?)\b/],
  ["a study's words", /\b(?:arms?|hand-?off|holdout|preregist\w*)\b/i],
  ["a lab", /\blab(?:'s|s)?\b(?!el)/i],
  ["a benchmark's name", /\bSeal-?0\b|\bSealQA\b/i],
];

/** Every file of the package's published text that is here: src (the dist is built from it), the README and docs. */
function files() {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else out.push(path);
    }
  };
  for (const part of ["src", "docs"]) if (existsSync(join(root, part))) walk(join(root, part));
  if (existsSync(join(root, "README.md"))) out.push(join(root, "README.md"));
  return out;
}

test("the source, README and docs name no internal study, run or benchmark arm", () => {
  const found = [];
  for (const file of files()) {
    for (const [i, line] of readFileSync(file, "utf8").split("\n").entries()) {
      for (const [what, rule] of RULES) if (rule.test(line)) found.push(`${file.slice(root.length)}:${i + 1}: ${what}: ${line.trim().slice(0, 120)}`);
    }
  }
  assert.ok(files().some((file) => file.endsWith(".ts")), "the source was read");
  assert.deepEqual(found, []);
});
