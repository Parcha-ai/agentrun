// `owed` (kernel/cap port.ts) is a refusal bypass by design: a paid step marked owed is booked and held without the cap's
// rule. So it is set only in the OWED tables of browser-cost.ts (five steps) and compute-cost.ts (two), each step by its
// name and each name used once, all for money its provider is already owed outside any call. Everywhere else it is only
// passed on as given (`...(x.owed ? { owed: true as const } : {})`) or read. A new setter anywhere in the repo's sources
// fails here, until it is reviewed and named in this pin.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

const PACKAGES = new URL("../../", import.meta.url).pathname;
/** Every TypeScript source file under each package's src. */
function sources() {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.(ts|tsx|mts)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) files.push(path);
    }
  };
  for (const pkg of readdirSync(PACKAGES, { withFileTypes: true })) {
    if (!pkg.isDirectory()) continue;
    try {
      walk(join(PACKAGES, pkg.name, "src"));
    } catch {
      // A package with no src.
    }
  }
  return files;
}

/** The owed steps, by the name each file gives them in its own OWED table (`name: { owed: true },`), the one place it
 *  sets owed, each with the words of the one step that uses it: a name moved onto another step fails here.
 *  browser-cost.ts: the charge under no call (a release, its top-up), the reserve held from a reopen, that reserve held
 *  again at one stretch, a delayed release, a person's carried time. compute-cost.ts (#3338), money its provider is owed
 *  once the computer is made: the time it ran, booked each stretch and at its settle, and the first stretch of a computer
 *  already made. A computer not yet made is never held owed: the hold before its create is the cap's to refuse. */
const OWED_STEPS = {
  "serve/src/browser-cost.ts": {
    charge: /name: "this browser session's time"/,
    reopenReserve: /held from the reopen/,
    reserveAgain: /held again once its charge booked the time before it/,
    delayedRelease: /this browser session's delayed release/,
    personTime: /a person's time in the browser/,
  },
  "serve/src/compute-cost.ts": {
    bookedTime: /name: `\$\{provider\}'s computer time \(\$\{tag\}\)`/,
    madeFirstStretch: /holdOf\(provider, stretchUsd\(priced\), basisOf\(provider, priced\), OWED\.madeFirstStretch\)/,
  },
};
/** A source line with its comments' lines left out (a comment may name OWED and sets nothing). */
const code = (line) => !/^\s*(\/\/|\*|\/\*)/.test(line);

test("owed is set only in the OWED tables of browser-cost.ts and compute-cost.ts, each named step used once and on its own step, for money already owed outside a call; elsewhere only passed on", () => {
  const setters = [];
  const passes = [];
  const texts = new Map();
  for (const file of sources()) {
    const where = relative(PACKAGES, file);
    const lines = readFileSync(file, "utf8").split("\n");
    texts.set(where, lines.filter(code));
    lines.forEach((line, i) => {
      if (!code(line)) return;
      for (const match of line.matchAll(/owed:\s*true(\s+as const)?/g)) {
        if (match[1]) passes.push({ where: `${where}:${i + 1}`, passedOn: /\.owed \? \{ owed: true as const \} : \{\}/.test(line) });
        else setters.push({ file: where, where: `${where}:${i + 1}`, line });
      }
    });
  }
  // Every setter is an entry of its file's OWED table, by its name.
  const strays = setters.filter(({ file, line }) => !(file in OWED_STEPS) || !/^\s*\w+: \{ owed: true \},?\s*$/.test(line));
  assert.deepEqual(strays.map(({ where }) => where), [], "owed is set only as an entry of an OWED table, in browser-cost.ts or compute-cost.ts");
  for (const [file, steps] of Object.entries(OWED_STEPS)) {
    const named = setters.filter((setter) => setter.file === file).map(({ line }) => /^\s*(\w+):/.exec(line)[1]);
    assert.deepEqual(named, Object.keys(steps), `${file}'s OWED table names exactly these owed steps`);
    for (const [name, words] of Object.entries(steps)) {
      const uses = texts.get(file).filter((line) => new RegExp(`\\bOWED\\.${name}\\b`).test(line));
      assert.equal(uses.length, 1, `${file}: OWED.${name} marks one step: ${JSON.stringify(uses)}`);
      assert.match(uses[0], words, `${file}: OWED.${name} marks its own step, the one in these words`);
    }
  }
  assert.deepEqual(passes.filter(({ passedOn }) => !passedOn), [], "every other `owed: true as const` only passes on the owed it was given");
});

// A lost claim gives back a hold-only step. These reservations cover the browser's ledger and call holds,
// a computer's next stretch of time and the temporary reservation that sizes a fal batch. The batch returns
// that reservation before it admits individual jobs, whose pending steps can incur charges.
// Other ledger sites only pass on the flag. The recorder's credential hold and requests to create a held
// computer use the same word outside the ledger. Ignore occurrences inside string literals.
const STRINGS = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g;
test("hold is set only for two browser reservations, one compute reservation and the fal batch sizing step", () => {
  const setters = [];
  const passes = [];
  for (const file of sources()) {
    const where = relative(PACKAGES, file);
    if (where === "pi-browser/src/recorder/credential.ts" || where.startsWith("computer-bench/")) continue;
    readFileSync(file, "utf8").split("\n").forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      for (const match of line.replace(STRINGS, '""').matchAll(/\bhold:\s*true(\s+as const)?/g)) {
        if (match[1]) passes.push({ where: `${where}:${i + 1}`, passedOn: /\.hold \? \{ hold: true as const \} : \{\}/.test(line) });
        else setters.push({ where: `${where}:${i + 1}`, line });
      }
    });
  }
  const createBody = setters.filter(({ where }) => where.startsWith("serve/src/computers-held.ts:"));
  assert.equal(createBody.length, 1, `exactly one create body in computers-held.ts asks for a held computer: ${JSON.stringify(createBody.map(({ where }) => where))}`);
  setters.splice(setters.indexOf(createBody[0]), 1);
  const browser = setters.filter(({ where }) => where.startsWith("serve/src/browser-cost.ts:"));
  const compute = setters.filter(({ where }) => where.startsWith("serve/src/compute-cost.ts:"));
  const batch = setters.filter(({ where }) => where.startsWith("serve/src/fal-batch.ts:"));
  assert.equal(browser.length + compute.length + batch.length, setters.length, `unexpected hold setter among ${JSON.stringify(setters.map(({ where }) => where))}`);
  assert.equal(batch.length, 1, "exactly one hold-only step in fal-batch.ts");
  assert.match(batch[0].line, /const fit = await paidStep\(paid, call, \{ \.\.\.fee, name, by, hold: true, least:/, "only the sizing step can be given back on a lost claim");
  assert.equal(browser.length, 2, `exactly two setters in browser-cost.ts: ${JSON.stringify(browser.map(({ where }) => where))}`);
  assert.equal(browser.filter(({ line }) => /booking\.admit\(\{ id, name, holdUsd: usd/.test(line)).length, 1, "one in holdOf, the ledger's holds");
  assert.equal(browser.filter(({ line }) => /name: "this browser call"/.test(line)).length, 1, "one on a browser call's hold");
  assert.equal(compute.length, 1, `exactly one setter in compute-cost.ts: ${JSON.stringify(compute.map(({ where }) => where))}`);
  assert.equal(compute.filter(({ line }) => /tool: COMPUTE_TOOL, hold: true,/.test(line)).length, 1, "one in its holdOf, a computer's stretch ahead");
  assert.deepEqual(passes.filter(({ passedOn }) => !passedOn), [], "every other `hold: true as const` only passes on the hold it was given");
});
