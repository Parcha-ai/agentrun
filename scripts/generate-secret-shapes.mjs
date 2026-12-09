#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { isMain } from "./is-main.mjs";

const outputs = [
  new URL("../packages/serve/src/redact/shapes.json", import.meta.url),
  new URL("../connector/src/agentrun_connector/secret_shapes.json", import.meta.url),
];

const portableBoundary = (boundary) => boundary === "format"
  ? { format: true }
  : boundary instanceof RegExp
    ? { pattern: boundary.source, flags: boundary.flags }
    : boundary;
const portableRelease = (release = {}) => Object.fromEntries(
  ["source", "archive", "console"].map((boundary) => [boundary, portableBoundary(release[boundary] ?? "format")]),
);
const common = ({ id, name, prefixes, scan, release }) => ({ id, name, prefixes, scan, release: portableRelease(release) });

export function portableSecretShapes(rows) {
  const formats = [];
  for (const row of rows) {
    if (row.kind === "release") {
      formats.push({
        id: row.id,
        name: row.name,
        scan: row.scan,
        pattern: row.pattern.source,
        flags: row.pattern.flags,
        release: portableRelease(row.release),
      });
    } else if (row.kind !== "format" || !["run", "fixed", "named", "credential"].includes(row.scan)) {
      continue;
    } else if (row.scan === "run") {
      formats.push({ ...common(row), chars: row.chars, min: row.min, ...(row.nonAlnumStart ? { nonAlnumStart: true } : {}), ...(row.ci ? { ci: true } : {}) });
    } else if (row.scan === "fixed") {
      formats.push({ ...common(row), chars: row.chars, count: row.count });
    } else if (row.scan === "named") {
      formats.push({ ...common(row), ...(row.cut ? { cut: row.cut } : {}), ...(row.ci ? { ci: true } : {}) });
    } else {
      formats.push({
        ...common(row),
        tail: row.tail.source,
        look: row.look,
        ...(row.body ? { body: row.body } : {}),
        ...(row.extend ? { extend: row.extend } : {}),
      });
    }
  }
  return { version: 1, formats };
}

export const secretShapesBytes = (rows) => JSON.stringify(portableSecretShapes(rows)) + "\n";

async function main() {
  const { SHAPE_ROWS } = await import("../packages/serve/dist/redact/shapes.js");
  const bytes = secretShapesBytes(SHAPE_ROWS);
  for (const output of outputs) {
    if (process.argv.includes("--check")) {
      assert.equal(await readFile(output, "utf8").catch(() => ""), bytes, `${output.pathname} is stale; run pnpm run build && node scripts/generate-secret-shapes.mjs`);
    } else {
      await writeFile(output, bytes);
    }
  }
}

if (isMain(import.meta)) await main();
