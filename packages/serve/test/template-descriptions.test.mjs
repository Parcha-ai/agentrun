// A template's description is the prose its card shows, on this server's console and on a hosted one: it says what the
// agent does. The keys a template needs are its `secrets`, which apply checks and the plan shows by name, and a decision
// provider's key is the server's own check: the prose never names a key or where a server saves one, which a hosted
// console's person never does.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { manifestOf } from "../dist/manifest.js";

const TEMPLATES = fileURLToPath(new URL("../templates/", import.meta.url));

/** Each template's name and its description as the server reads its agent.md manifest (manifestOf), a folded or
 *  quoted value whole. */
const descriptions = () =>
  readdirSync(TEMPLATES, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(TEMPLATES, entry.name, "agent.md")))
    .map((entry) => ({ name: entry.name, description: manifestOf(readFileSync(join(TEMPLATES, entry.name, "agent.md"), "utf8"))?.description }));

// A variable a server or a run sets for a vendor's key or token: TYPESAFE_API_KEY, OPENROUTER_API_KEY, FAL_KEY.
const KEY_VARIABLE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:KEY|TOKEN)\b/;
// Where a self-hosted server's person saves a key or sets a tool's engine.
const OPERATOR_WORDS = /this server's Settings|Settings → API Keys|where the server starts|server holds a \w+ key/;

test("no template's description names a key or where a server saves one", () => {
  const all = descriptions();
  assert.ok(all.length > 10, "the templates were read");
  assert.deepEqual(all.filter(({ description }) => typeof description !== "string" || !description.trim()).map(({ name }) => name), [], "each template has a description");
  const naming = all.filter(({ description }) => KEY_VARIABLE.test(description) || OPERATOR_WORDS.test(description));
  assert.deepEqual(
    naming.map(({ name, description }) => `${name}: ${(description.match(KEY_VARIABLE) ?? description.match(OPERATOR_WORDS))[0]}`),
    [],
  );
});
