import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import * as authority from "../dist/source-sync/store.js";
import { storeOn } from "./store-helpers.mjs";

const agent = "source.agent";
const digest = "a".repeat(64);
const source = { runtime: "codex", machine_id: "source-machine", project: "/fixture/project", selector: { kind: "project" } };
// Row fields come from the beta.53 writers at 9d682206a1. The beta.576 store extraction kept the same fields.
const grant = { version: 1, id: digest, agent_id: agent, source, capture_revision: "capture", generation: "generation", enabled: true, sequence: -1 };
const connected = { ...grant, connection: { connector_id: "connector", target_id: "target" } };
const complete = { ...connected, sequence: 0, snapshot: digest, attempt: { digest, blockers: [] } };
const partial = { digest, blockers: [{ code: "missing", message: "A source file is missing.", path: "file" }, { code: "denied", message: "The source is incomplete." }] };
const local = { version: 1, agent_id: agent, active: true, generation: "local-generation", scope: digest, source, capture_revision: "capture" };
const cliLocal = { ...local, cli: { connection_id: "cli", generation: "cli-generation" } };
const tool = { requirement: digest, server: "tools", stamp: { url: "https://example.test/mcp", auth: "none", credential: null, sealedHash: null, tools: digest } };
const sealed = { ...tool, stamp: { ...tool.stamp, auth: "oauth", credential: 1, sealedHash: digest } };
const runId = "previous-run";
const conflict = { run_id: runId, entry_id: 2, status: "conflict", reason: "project_changed" };
const uncertain = { run_id: runId, entry_id: null, attempt_epoch: 3, status: "uncertain", reason: "project_not_settled" };

const matrix = [
  {
    family: "registry", key: authority.sourceKey(agent), read: settings => authority.readSource(settings, agent),
    historical: [grant, connected, complete, { ...complete, enabled: false, sequence: -1 }, { ...complete, generation: "new", sequence: -1 },
      { ...grant, sequence: 0, attempt: partial }, { ...complete, sequence: 1, attempt: partial },
      { ...complete, sequence: 1, attempt: { digest, code: "source_changed", blockers: [{ code: "source_changed", message: "The source changed while it was being read. Sync will retry a complete version." }] } },
      { ...grant, source: { ...source, runtime: "claude-code", selector: { kind: "agent", name: "fixture" } } },
      { ...grant, source: { ...source, selector: { kind: "profile", name: "fixture" } } }],
    invalid: { "wrong embedded agent": { ...grant, agent_id: "another-agent" }, "partial connector": { ...grant, connection: { connector_id: "connector" } },
      "invalid selector": { ...grant, source: { ...source, selector: { kind: "wrong" } } }, "invalid blocker": { ...complete, attempt: { digest, blockers: [{ code: "missing" }] } },
      "wrong sequence type": { ...grant, sequence: "0" }, "wrong version": { ...grant, version: 0 }, "stored null": null },
  },
  {
    family: "local consent", key: authority.sourceLocalKey(agent), read: settings => authority.readLocal(settings, agent),
    historical: [local, cliLocal, { ...cliLocal, generation: "re-authorized" }, { ...local, active: false }, { ...cliLocal, active: false }],
    invalid: { "wrong embedded agent": { ...local, agent_id: "source" }, "wrong scope type": { ...local, scope: false },
      "partial CLI grant": { ...local, cli: { connection_id: "cli" } }, "stored null": null },
  },
  {
    family: "tool binding", key: `source-sync.tool.${agent}.${authority.toolDigest("fixture")}`, read: settings => authority.readToolBinding(settings, agent, "fixture"),
    historical: [tool, sealed, { ...sealed, stamp: { ...sealed.stamp, credential: null } }],
    invalid: { "missing stamp": { ...tool, stamp: undefined }, "wrong credential marker": { ...tool, stamp: { ...tool.stamp, credential: "time" } },
      "wrong server type": { ...tool, server: 4 }, "stored null": null },
  },
  {
    family: "checkpoint acknowledgement", key: authority.checkpointAckPrefix(agent) + createHash("sha256").update(runId).digest("hex"),
    read: settings => authority.readCheckpointAck(settings, agent, runId), historical: [conflict, uncertain, { ...conflict, reason: undefined }],
    invalid: { "wrong embedded run": { ...conflict, run_id: "another-run" }, "pending issue": { ...conflict, status: "pending" },
      "missing attempt epoch": { ...uncertain, attempt_epoch: undefined }, "wrong receipt discriminator": { ...conflict, attempt_epoch: 3 }, "stored null": null },
  },
];

for (const { family, key, read, historical, invalid } of matrix) {
  test(`${family} decodes absent and historical rows with their original JSON`, async t => {
    const { store: { settings } } = await storeOn(t);
    assert.deepEqual(await read(settings), { status: "absent" });
    for (const row of historical) {
      await settings.put(key, row);
      const raw = await settings.get(key);
      const decoded = await read(settings);
      assert.equal(decoded.status, "valid", JSON.stringify(raw));
      assert.equal(decoded.row, decoded.raw);
      assert.equal(JSON.stringify(decoded.raw), JSON.stringify(raw));
    }
  });
  for (const [name, row] of Object.entries(invalid)) test(`${family} decodes ${name} as invalid`, async t => {
    const { store: { settings } } = await storeOn(t);
    await settings.put(key, row);
    const raw = await settings.get(key), decoded = await read(settings);
    assert.equal(decoded?.status, "invalid", name);
    assert.equal(JSON.stringify(decoded.raw), JSON.stringify(raw));
    assert.equal(JSON.stringify(await settings.get(key)), JSON.stringify(raw));
  });
}

test("the authority state uses observations the caller already read", () => {
  const absent = { status: "absent" }, valid = row => ({ status: "valid", row, raw: row });
  const invalid = { status: "invalid", raw: null, reason: "shape" };
  for (const [registry, consent, expected] of [
    [absent, absent, "absent"], [absent, valid({ ...local, active: false }), "absent"], [absent, valid(local), "local_pending"],
    [valid({ ...grant, enabled: false }), absent, "local"], [valid(connected), valid(local), "connector"],
    [invalid, valid(local), "invalid"], [absent, invalid, "invalid"],
  ]) assert.equal(authority.sourceAuthorityState(registry, consent).kind, expected);
});

test("a consent scan checks the full agent suffix and retains the bad row", async t => {
  const { store: { settings } } = await storeOn(t);
  const valid = authority.sourceLocalKey(agent), wrong = authority.sourceLocalKey(`${agent}.sibling`);
  await settings.put(valid, local);
  await settings.put(wrong, local);
  const rows = new Map((await authority.readLocalRows(settings)).map(({ key, value }) => [key, value]));
  assert.equal(rows.get(valid).status, "valid");
  assert.equal(rows.get(wrong).status, "invalid");
  assert.deepEqual(rows.get(wrong).raw, local);
  assert.deepEqual(await settings.get(wrong), local);
});
