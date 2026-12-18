// Vitest and the changes job run these same checks. Node can read the sources before any dependencies are installed.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const consoleSources = "apps/console/src/**/*.{ts,tsx,mjs}";
const sources = (patterns: string[], exclude: string[] = []) =>
  globSync(patterns, { cwd: root, exclude: ["**/node_modules/**", ...exclude] }).map((file) => file.split(sep).join("/"));
const read = (file: string) => readFileSync(resolve(root, file), "utf8");

// A server's address has one name in an environment, AGENTRUN_BASE_URL: the one AgentRun's client and CLI read. Every
// file the server writes into someone's repository reads that name, and every page and guide that tells a person what
// to set says it. Two places still say the older AGENTRUN_URL, and neither tells anyone to set it: the native CLI reads
// it after AGENTRUN_BASE_URL, and `pnpm run dev` here (lib/devProxy.ts) refuses it by name, pointing at the new one.
// Those two, by how many of their lines say the older name: one more line there is a new use, and fails. The dev
// proxy's tests say it as often as they need, and so does the address test.
const OLDER_NAME_LINES: Record<string, number> = { "/packages/serve/src/native/cli.ts": 1, "/devProxy.ts": 4 };
const OLDER_NAME_TESTS = ["/devProxy.test.ts", "/devProxy.http.test.ts", "/addressVariable.test.ts"];

export function checkClientAddress() {
  assert.ok(read("packages/client/src/client.ts").includes('"AGENTRUN_BASE_URL"'), "the client reads AGENTRUN_BASE_URL");
}

export function checkAddressVariable() {
  const files = new Set([
    ...sources([
      "packages/serve/{src,skills,templates}/**/*.{ts,mts,mjs,txt,md}",
      "README.md", "python/README.md", "{docs,examples,deploy}/**/*.{md,mjs,ts,yaml,yml}",
      "packages/agentrun/lib/**/*.mjs", consoleSources, "apps/console/e2e/**/*.mjs",
    ]),
    ...sources(["packages/**/*.md"], ["**/CHANGELOG.md", "**/dist/**"]),
  ]);
  for (const part of ["packages/serve/src/suggestions.ts", "packages/serve/README.md", "packages/serve/skills/", "packages/serve/templates/", "packages/client/README.md", "packages/computer-bench/suites/", "packages/agentrun/lib/cli.mjs", "python/README.md", "docs/", "examples/", "deploy/", "apps/console/src/components/ApiKeysPage.tsx", "apps/console/e2e/flows/"]) {
    assert.ok([...files].some((file) => file.startsWith(part)), part);
  }
  assert.ok(files.has("README.md"), "the repository's README");
  const said: string[] = [];
  const older: Record<string, number> = {};
  for (const file of files) {
    if (OLDER_NAME_TESTS.some((end) => file.endsWith(end))) continue;
    const reader = Object.keys(OLDER_NAME_LINES).find((end) => ("/" + file).endsWith(end));
    read(file).split("\n").forEach((line, i) => {
      if (!/(?<![A-Z0-9_])AGENTRUN_URL(?![A-Z0-9_])/.test(line)) return;
      if (reader) older[reader] = (older[reader] ?? 0) + 1;
      else said.push(`${file}:${i + 1}`);
    });
  }
  assert.deepEqual(said, []);
  assert.deepEqual(older, OLDER_NAME_LINES);
}

// Every "Settings → X" the server and the console say, in their words and their comments, names a place a person can
// open: a Settings tab (SETTINGS_PAGES) or a group on the keys page (KEY_GROUPS). A phrase naming a page the console
// doesn't have sends a person looking for it.
export function checkSettingsWords(places: { label: string }[]) {
  const files = sources(["packages/serve/src/**/*.{ts,mts,mjs}", consoleSources]);
  assert.ok(files.some((file) => file.startsWith("packages/serve/src/")));
  const said: { at: string; place: string }[] = [];
  for (const file of files) {
    if (file.endsWith("/SettingsWords.test.ts")) continue;
    read(file).split("\n").forEach((line, i) => {
      for (const m of line.matchAll(/Settings → (.{0,40})/g)) said.push({ at: `${file}:${i + 1}`, place: m[1]! });
    });
  }
  assert.ok(said.length > 10, "expected Settings references in the server and console");
  // A phrase names a place when it starts with the place's name, ending at a word's end.
  const unknown = said.filter(({ place }) => !places.some(({ label }) => place.startsWith(label) && !/^[\p{L}\p{N}]/u.test(place.slice(label.length))));
  assert.deepEqual(unknown.map(({ at, place }) => `${at}: Settings → ${place}`), []);
}
