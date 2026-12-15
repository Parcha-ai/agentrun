import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { test } from "node:test";

test("Serve builds the shared redactor only beside the matcher", () => {
  const paths = ["learn", "redact"].flatMap((dir) =>
    readdirSync(new URL(`../dist/${dir}/`, import.meta.url))
      .filter((name) => name === "secrets.js" || name === "secrets.d.ts")
      .map((name) => `${dir}/${name}`),
  );
  assert.deepEqual(paths.sort(), ["redact/secrets.d.ts", "redact/secrets.js"]);
});
