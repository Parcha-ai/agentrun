import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock } from "node:test";
import { pathToFileURL } from "node:url";
import { fixtureTime, seedStore } from "./seed-release-store.mjs";

const packageName = "@parcha/agentrun-serve";
export const fixtureVersions = ["0.1.0-beta.230", "0.1.0-beta.363"];

const earlierSeeds = {
  "0.1.0-beta.29": { sqlite: ["legacy"] },
  "0.1.0-beta.37": { sqlite: ["listing", "mcp-pin"] },
  "0.1.0-beta.41": { postgres: ["listing"] },
  "0.1.0-beta.45": { sqlite: ["purge"], postgres: ["relay"] },
  "0.1.0-beta.47": { postgres: ["purge"] },
};

export function selectedFixtures(dialect, versions) {
  return (versions.length ? versions : fixtureVersions).flatMap((version) => {
    const seeds = fixtureVersions.includes(version) ? ["release"] : earlierSeeds[version]?.[dialect];
    if (!seeds) throw new Error(`No ${dialect} fixtures for ${version}`);
    return seeds.map((seed) => ({ version, seed }));
  });
}

export async function loadSqliteFixture(file, name) {
  const sql = await readFile(new URL(name, import.meta.url), "utf8");
  const db = new DatabaseSync(file);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

export async function loadPostgresFixture(client, schema, name) {
  const dump = await readFile(new URL(name, import.meta.url), "utf8");
  await client.query(dump.replaceAll("agentrun_release_fixture", schema));
  await client.query(`SET search_path TO "${schema.replaceAll('"', '""')}"`);
}

// Older entry points re-export startServe. Bundles import it from a chunk whose name includes a hash.
async function importedFrom(file, name) {
  const source = await readFile(file, "utf8");
  for (const [, bindings, specifier] of source.matchAll(/(?:import|export)\s*\{([^{}]*)\}\s*from\s*"([.][^"]+[.]js)";/g)) {
    if (bindings.split(",").some((binding) => binding.trim().split(/\s+as\s+/).at(-1) === name)) {
      return resolve(dirname(file), specifier);
    }
  }
  throw new Error(`The installed entry point ${file} does not link to ${name}`);
}

async function seedEarlier(store, seed, postgres, clock) {
  const year = 365 * 24 * 3_600_000;
  if (seed === "relay") {
    const at = clock.now;
    clock.now = at - 5_000;
    await store.runnerRelays.put({ runner: "runner-live", incarnation: "inc-live", host: "127.0.0.1", port: 40_000 });
    clock.now = at - 60_000;
    await store.runnerRelays.put({ runner: "runner-stale", incarnation: "inc-stale", host: "runner-stale.example", port: 40_001 });
    return;
  }
  if (seed === "purge" && postgres) {
    await store.agents.put({ id: "agent-old", name: "Old", description: "Kept." });
    return;
  }
  const listing = seed === "listing";
  const agentId = listing ? "old" : "agent-old";
  const revisionId = "rev-old";
  await store.agents.create({ id: agentId, name: listing ? "old" : "Old" }, { id: revisionId, kind: "agentic", body: { instructions: "Answer." } });
  const createRun = (id) => store.runs.create({ id, agentId, revisionId }, { body: { input: { content: "What is six times seven?" } } });
  if (listing) {
    for (const [name, patch] of [
      ["ended", { state: "ended", costUsd: 0.25 }],
      ["failed", { state: "failed", costUsd: 0.5 }],
      ["cancelled", { state: "stopped", outcome: "cancelled" }],
      ["stopped", { state: "stopped", outcome: "stopped" }],
      ["working", undefined],
      ["queued", undefined],
    ]) {
      const id = `run-${name}`;
      await createRun(id);
      if (name === "queued") continue;
      const claim = await store.claim(id, "runner-a", { leaseMs: year });
      if (!claim) throw new Error(`The release could not claim ${id}`);
      if (patch) await store.runs.update(claim, patch);
    }
    return;
  }
  await createRun("run-old");
  if (seed === "mcp-pin") {
    const claim = await store.claim("run-old", "runner-a", { leaseMs: year });
    await store.mcp.pinOnce(claim, { fake: { url: "http://127.0.0.1:1/mcp", tools: [{ name: "add" }] } });
  }
}

export async function withSeededRelease(version, postgres, visit, seed = "release") {
  const work = await mkdtemp(join(tmpdir(), "agentrun-release-store-"));
  try {
    const install = join(work, "install");
    const dataDir = join(work, "data");
    await Promise.all([mkdir(install), mkdir(dataDir)]);
    execFileSync("npm", ["install", "--prefix", install, "--ignore-scripts", "--no-audit", "--no-fund", `${packageName}@${version}`], { stdio: "inherit" });
    const packageDir = join(install, "node_modules", packageName);
    if (seed === "legacy") {
      const { Agents } = await import(pathToFileURL(join(packageDir, "dist/agents.js")));
      new Agents(dataDir).close();
      return await visit(dataDir);
    }
    const server = await importedFrom(join(packageDir, "dist/index.js"), "startServe");
    const store = await importedFrom(server, "openStore");
    let dependencies;
    if (seed === "release") {
      const dependenciesPath = join(install, "seed-dependencies.mjs");
      await writeFile(dependenciesPath, [
        'export { commitWrites } from "@earendil-works/pi-durable/testing";',
        'export { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";',
      ].join("\n"));
      dependencies = await import(pathToFileURL(dependenciesPath));
    }
    mock.timers.enable({ apis: ["Date"], now: fixtureTime });
    try {
      const { openStore, openPostgresStore } = await import(pathToFileURL(store));
      const clock = { now: seed === "relay" ? Date.UTC(2026, 10, 18, 9) : seed === "release" ? fixtureTime : Date.UTC(2026, 10, 10, 9) };
      const now = () => clock.now;
      // Postgres claims and hand-backs use the database clock. The release's test clock drives those writes too.
      const writer = postgres
        ? await openPostgresStore({ ...postgres, role: "server", testClock: now })
        : await openStore({ dataDir, role: "server", now, url: "", env: {} });
      try {
        if (dependencies) await seedStore(writer, dependencies);
        else await seedEarlier(writer, seed, postgres, clock);
        await writer.flush();
      } finally {
        await writer.close();
      }
    } finally {
      mock.timers.reset();
    }
    return await visit(dataDir);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
