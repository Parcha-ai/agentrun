import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqliteStore } from "../dist/store/index.js";
import { raw } from "./store-target.mjs";
import { normalizeCatalog } from "./store-schema-normalizer.mjs";
import { readCatalog } from "./store-schema-catalog.mjs";

export const snapshotFile = new URL("./store-schema.snapshot.json", import.meta.url);
export const loadSnapshot = async () => JSON.parse(await readFile(snapshotFile, "utf8"));

export async function catalogAt(place) {
  const db = await raw(place, { readOnly: true });
  try {
    return normalizeCatalog(await readCatalog(db), db.kind);
  } finally {
    await db.close();
  }
}

export async function withFreshSqlite(visit) {
  const dir = await mkdtemp(join(tmpdir(), "store-schema-snapshot-"));
  const file = join(dir, "store.sqlite");
  try {
    await (await openSqliteStore({ file, role: "server" })).close();
    return await visit(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
