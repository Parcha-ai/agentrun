import assert from "node:assert/strict";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { mock } from "node:test";
import { fileURLToPath } from "node:url";
import { isMainThread, Worker, workerData } from "node:worker_threads";
import { withChanges } from "../fixtures/timeline-changes.mjs";
import { fixtureTime } from "./seed-release-store.mjs";

const fixtures = dirname(fileURLToPath(import.meta.url));
const versions = ["0.1.0-beta.230", "0.1.0-beta.363"];

async function get(server, path) {
  const response = await fetch(server.baseUrl + path, {
    headers: { authorization: `Bearer ${server.token}`, "x-request-id": "release-answer-fixture" },
  });
  return { status: response.status, body: await response.text() };
}

async function record(version, data, backup) {
  const { raw } = await import("../store-target.mjs");
  const file = join(data, "store.sqlite");
  if (backup) await copyFile(backup, file);
  const db = await raw(file);
  let rows;
  try {
    if (!backup) await db.exec(await readFile(join(fixtures, `store-v${version}.sql`), "utf8"));
    rows = await db.all("SELECT runs.id, runs.purged_at, agents.name AS agent_name FROM runs LEFT JOIN agents ON agents.id = runs.agent_id ORDER BY runs.id");
  } finally {
    await db.close();
  }
  assert.ok(rows.length > 0, `${version}: seeded runs`);

  const { startServe } = await import("../../dist/index.js");
  // Fix the server clock and its public links at the source. Keep the response text as served,
  // but for a timeline's cursor: it carries a mark each server draws, so it is kept as the change it names.
  const server = await startServe({ data, port: 0, host: "127.0.0.1", publicUrl: "https://runs.example.test",
    accounts: false, runnerApart: true, learning: "off", probeContainer: { where: "host" } });
  try {
    const list = await get(server, "/runs?limit=100");
    assert.equal(list.status, 200, list.body);
    const page = JSON.parse(list.body);
    // A row names its agent (agent_name) since these answers were recorded. That one field is held to the agent's name here
    // and left out, so every other byte is still compared with what the release answered.
    const names = new Map(rows.map((row) => [row.id, row.agent_name]));
    const items = new Map(page.runs.map(({ agent_name: name, ...row }) => {
      assert.equal(name, names.get(row.run_id), `${version}: ${row.run_id} names its agent`);
      return [row.run_id, JSON.stringify(row)];
    }));
    assert.ok(items.size > 0, `${version}: listed runs`);
    const answers = [];
    for (const { id, purged_at: purgedAt } of rows) {
      const path = `/runs/${encodeURIComponent(id)}`;
      const run = await get(server, path);
      const graph = await get(server, `${path}/graph`);
      const timeline = await get(server, `${path}/timeline`);
      assert.equal(run.status, purgedAt === null ? 200 : 410, `${path}: ${run.body}`);
      // These stores predate loss records. Require the exact new field on
      // every readable run, then compare all the original bytes as before.
      if (run.status === 200) {
        assert.deepEqual(JSON.parse(run.body).lost_turns, [], path);
        const added = '"lost_turns":[],"refused_messages":';
        assert.ok(run.body.includes(added), path);
        run.body = run.body.replace(added, '"refused_messages":');
      }
      assert.equal(timeline.status, run.status, `${path}/timeline: ${timeline.body}`);
      assert.ok((purgedAt === null ? [200, 404] : [410]).includes(graph.status), `${path}/graph: ${graph.body}`);
      answers.push({ id, run, listItem: items.get(id) ?? null, graph, timeline: { ...timeline, body: withChanges(timeline.body, Number(fixtureTime)) } });
    }
    return `[\n${answers.map((row) => JSON.stringify(row)).join(",\n")}\n]\n`;
  } finally {
    await server.close();
  }
}

if (isMainThread) {
  const output = resolve(process.argv[2] ?? fixtures);
  const [version, file] = process.argv.slice(3);
  assert.ok(version === undefined ? file === undefined : versions.includes(version) && file, "restore needs a fixture version and backup file");
  const restore = file ? { version, file: resolve(file) } : undefined;
  const work = await mkdtemp(join(tmpdir(), "agentrun-release-answers-"));
  try {
    // The recorder owns its store and home, even when invoked from a configured server or a Postgres test shell.
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { work, output, restore },
      env: { PATH: process.env.PATH ?? "", HOME: work, TMPDIR: work, AGENTRUN_TELEMETRY: "0", AGENTRUN_BOXES: "none" },
    });
    const [status] = await once(worker, "exit");
    assert.equal(status, 0, "the API recorder exited before finishing");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
} else {
  const { work, output, restore } = workerData;
  await mkdir(output, { recursive: true });
  mock.timers.enable({ apis: ["Date"], now: fixtureTime });
  try {
    for (const version of restore ? [restore.version] : versions) {
      const data = join(work, `store-v${version}`);
      await mkdir(data);
      const answers = await record(version, data, restore?.file);
      await writeFile(join(output, `answers-v${version}.json`), answers);
    }
  } finally {
    mock.timers.reset();
  }
}
