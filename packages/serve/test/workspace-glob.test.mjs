// grep's glob matcher (workspace/glob.ts) against the regex it replaced, written out here as the oracle: `*` is [^/]*,
// `**` is .*, `**/` is (?:.*/)?, `?` is [^/], anything else itself, anchored at both ends. The matcher must answer as
// that regex does on every glob and path, and in one pass where the regex backtracks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { GLOB_MAX, globMatcher } from "../dist/workspace/glob.js";

const oracle = (glob) => {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") { i++; out += "(?:.*/)?"; } else out += ".*";
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
};

test("glob: the matcher answers as the anchored regex on named globs and paths", () => {
  const cases = [
    ["*.md", ["a.md", "x/a.md", ".md", "a.mdx", "a.md\n"]],
    ["**/*.ts", ["a.ts", "src/a.ts", "src/deep/a.ts", "src/a.tsx", "/a.ts", "a\n/b.ts"]],
    ["src/**", ["src/", "src/a", "src/a/b", "src", "srcx/a", "src/a\nb"]],
    ["a**/b", ["ab", "a/b", "ax/y/b", "a/b/c"]],
    ["?.txt", ["a.txt", "/.txt", "ab.txt", "\n.txt"]],
    ["[ab].{c}", ["[ab].{c}", "a.c"]],
    ["", ["", "a"]],
    ["**", ["", "a/b", "\r"]],
    ["**/", ["", "/", "a/", "a/b/", "a"]],
    ["a.b+c$", ["a.b+c$", "aXb+c$", "a.bbc$"]],
  ];
  for (const [glob, paths] of cases) {
    const matches = globMatcher(glob);
    for (const path of paths) assert.equal(matches(path), oracle(glob).test(path), `${JSON.stringify(glob)} on ${JSON.stringify(path)}`);
  }
});

test("glob: the matcher answers as the anchored regex on 20,000 random short globs and paths", () => {
  // A fixed seed: the same sequence every run.
  let seed = 0x2545f491;
  const next = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) / 0x100000000; };
  const pick = (alphabet, max) => Array.from({ length: Math.floor(next() * (max + 1)) }, () => alphabet[Math.floor(next() * alphabet.length)]).join("");
  for (let n = 0; n < 20_000; n++) {
    const glob = pick(["a", "b", "/", "*", "**", "**/", "?", ".", "\n"], 6);
    const path = pick(["a", "b", "/", ".", "\n", " "], 8);
    assert.equal(globMatcher(glob)(path), oracle(glob).test(path), `${JSON.stringify(glob)} on ${JSON.stringify(path)}`);
  }
});

test("glob: many *s against a long name answer in one pass, where the regex backtracks for minutes", () => {
  const name = "a".repeat(200);
  const started = performance.now();
  assert.equal(globMatcher(`${"*a".repeat(60)}*b`)(name), false);
  assert.equal(globMatcher(`${"*a".repeat(60)}*`)(name), true);
  assert.equal(globMatcher(`**/${"**a".repeat(60)}**b`)(`x/${name}`), false);
  const took = performance.now() - started;
  assert.ok(took < 1000, `three tests took ${Math.round(took)} ms`);
  assert.equal(GLOB_MAX, 256);
});
// Played once more on this commit.
