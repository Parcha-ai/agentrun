import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { mock } from "node:test";
import { pathToFileURL } from "node:url";
import { fixtureTime, seedStore } from "./seed-release-store.mjs";

const packageName = "@parcha/agentrun-serve";
export const fixtureVersions = ["0.1.0-beta.230", "0.1.0-beta.363"];

// Follow the named imports in the published bundle, whose chunk names include hashes.
async function importedFrom(file, name) {
  const source = await readFile(file, "utf8");
  for (const [, bindings, specifier] of source.matchAll(/import\s*\{([^{}]*)\}\s*from\s*"([.][^"]+[.]js)";/g)) {
    if (bindings.split(",").some((binding) => binding.trim().split(/\s+as\s+/).at(-1) === name)) {
      return resolve(dirname(file), specifier);
    }
  }
  throw new Error(`The installed bundle's ${file} does not import ${name}`);
}

export async function withSeededRelease(version, postgres, visit) {
  const work = await mkdtemp(join(tmpdir(), "agentrun-release-store-"));
  try {
    const install = join(work, "install");
    const dataDir = join(work, "data");
    await Promise.all([mkdir(install), mkdir(dataDir)]);
    execFileSync("npm", ["install", "--prefix", install, "--ignore-scripts", "--no-audit", "--no-fund", `${packageName}@${version}`], { stdio: "inherit" });
    const dependenciesPath = join(install, "seed-dependencies.mjs");
    await writeFile(dependenciesPath, [
      'export { commitWrites } from "@earendil-works/pi-durable/testing";',
      'export { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";',
    ].join("\n"));
    const dependencies = await import(pathToFileURL(dependenciesPath));
    const packageDir = join(install, "node_modules", packageName);
    const server = await importedFrom(join(packageDir, "dist/index.js"), "startServe");
    const store = await importedFrom(server, "openStore");
    mock.timers.enable({ apis: ["Date"], now: fixtureTime });
    try {
      const { openStore, openPostgresStore } = await import(pathToFileURL(store));
      const now = () => fixtureTime;
      // Postgres claims and hand-backs use the database clock. The release's test clock drives those writes too.
      const writer = postgres
        ? await openPostgresStore({ ...postgres, role: "server", testClock: now })
        : await openStore({ dataDir, role: "server", now, url: "", env: {} });
      try {
        await seedStore(writer, dependencies);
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
