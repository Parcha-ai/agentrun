// The nightly runs the published tag's test:pg from its packages/serve. Prepare a current schema for the
// shared store, journal and runner fixtures before the old build opens it. Tests which call store-target
// directly (including upgrades from specific historical ledgers) still make their own starting schema.
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { migrate, validateChecks } from "../dist/store/postgres/migrate.js";

const fixture = (name) => pathToFileURL(resolve("test", name)).href;
const target = await import(fixture("store-target.mjs"));
export const { atTestEnd, dropSchema, onPostgres, PG_URL, schemaOf } = target;
const helpers = new Set(["store-helpers.mjs", "store-support.mjs", "runner-support.mjs"].map(fixture));

// node --test starts a process per file. The release asserts equality with its saved catalog in one
// suite and with its full table list in the other. Run both unchanged against the release's own schema.
const exact = ["store-schema-snapshot.test.mjs", "store-schema.test.mjs"].map(fixture);
if (!exact.includes(pathToFileURL(process.argv[1] ?? "").href)) registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "./store-target.mjs" && helpers.has(context.parentURL)) {
      return { url: import.meta.url, shortCircuit: true };
    }
    return next(specifier, context);
  },
});

let reported = false;
export async function freshSchema() {
  const schema = await target.freshSchema();
  const client = await target.client();
  try {
    const version = await migrate(client, schema, Date.now());
    const left = await validateChecks(client, schema);
    if (left.length) throw new Error(left.join("\n"));
    if (!reported) console.log(`Previous release fixture migrated to ${version}`);
    reported = true;
    return schema;
  } finally {
    await client.end();
  }
}
