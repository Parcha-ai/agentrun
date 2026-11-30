// `agentrun-serve scrub RUN` (scrub-command.ts): what a share of one run would cut, counted from the local store, by rule
// and by kind, with how many cuts the person could restore. Counts only: a planted secret's characters never reach stdout
// or stderr, as a table or as JSON. An unknown run exits 2; a withheld run (its cut unreadable here) exits 1 and counts
// nothing. Every run here is synthetic, its secrets made fresh for each case.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID, UserEntry } from "@earendil-works/pi-durable";
import { commitWrites } from "@earendil-works/pi-durable/testing";

const { openSqliteStore } = await import("../dist/store/index.js");
const scrubCommand = await import("../dist/scrub-command.js");
const { countExport, countTable, couldNotCount, shareCount } = scrubCommand;
const { exportBundle } = await import("../dist/run-export.js");
const { callContexts } = await import("../dist/share-context.js");
const { runFolder } = await import("../dist/workspace/index.js");
const { sealRunLaunch } = await import("../dist/store/seal.js");
const { runCutValues } = await import("../dist/run-cut.js");
const CLI = new URL("../dist/cli.js", import.meta.url).pathname;

/** Fresh synthetic secrets: an sk- key (a known format), a PGPASSWORD= value (a label), an email (personal) and a value
 *  the server holds (an environment variable named as a secret, so hostSecrets lists it). */
function planted() {
  return {
    sk: `sk-${randomBytes(24).toString("hex")}`,
    pg: `Pw${randomBytes(9).toString("hex")}`,
    email: `qa.${randomBytes(4).toString("hex")}@mailbox-synthetic.zz`,
    held: `held${randomBytes(16).toString("hex")}`,
  };
}

/** A temp data directory with a store and agent a1, closed; removed at the case's end. */
async function dataDir(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-scrub-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = await openSqliteStore({ dataDir: dir, role: "server" });
  await store.agents.create({ id: "a1", name: "Synthetic agent" }, { id: "r1", kind: "agentic", body: { instructions: "Answer." } });
  return { dir, store };
}

/** An imported session, ended, its words holding every planted secret. */
async function importedRun(store, s, id = "imp-1") {
  const at = Date.now();
  await store.importRun({
    id,
    agentId: "a1",
    revisionId: "r1",
    importedFrom: { source: "claude-code", session: "synthetic-session" },
    launch: { body: { input: { content: `Connect with PGPASSWORD=${s.pg} psql -h db` }, title: `Notes for ${s.email}`, place: { mode: "runner" } } },
    state: "ended",
    summary: "Connected.",
    startedAt: at,
    endedAt: at,
    transcript: [[
      { type: "conversation", value: { id: ROOT_CONVERSATION_ID } },
      { type: "entry", value: { id: Number(ROOT_CONVERSATION_ID) + 1, conversationId: ROOT_CONVERSATION_ID, kind: UserEntry.kind, model: [{ role: "user", content: [{ type: "text", text: `Connect with PGPASSWORD=${s.pg} psql -h db, then mail ${s.email}` }], timestamp: at }] } },
      { type: "entry", value: { id: Number(ROOT_CONVERSATION_ID) + 2, conversationId: ROOT_CONVERSATION_ID, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: `Set OPENAI_API_KEY=${s.sk} and the token ${s.held}. Connected.` }], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }, timestamp: at }] } },
    ]],
  });
  return id;
}

/** A run this server ran (claimed, its journal written, ended), its input holding the sk- key; `handed`: its row marked
 *  handed a browser sign-in pointer, which no seal key here opens, so it is withheld. */
async function servedRun(store, s, { id = "run-1", handed = false } = {}) {
  await store.runs.create({ id, agentId: "a1", revisionId: "r1" }, { body: { input: { content: `Use ${s.sk} for the call.` }, title: "Call the API", place: { mode: "runner" }, ...(handed ? { plane: { browser: "browserbase" } } : {}) } });
  const claim = await store.claim(id, "runner-a", { leaseMs: 60_000 });
  if (handed) await store.runs.update(claim, { signInHanded: [createHash("sha256").update(`bb-ctx-${randomBytes(10).toString("hex")}`).digest("hex")] });
  const journal = store.journal(claim);
  const answer = { id: await journal.mintId(), conversationId: 1, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: `Called it with ${s.sk}.` }], usage: { cost: { total: 0 } }, timestamp: 0 }] };
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, { type: "entry", value: answer }], BACKGROUND_CONTEXT);
  await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "Called it.", costUsd: 0, endedAt: Date.now() });
  return id;
}

/** The scrub command on `dir`, the held value in the environment as a secret-named variable, no store URL or seal key
 *  inherited. */
function scrubCli(dir, s, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !["AGENTRUN_STORE_URL", "AGENTRUN_SEAL_KEY"].includes(name)));
  return spawnSync(process.execPath, [CLI, "scrub", "--data", dir, ...args], { env: { ...env, SCRUBTEST_SECRET: s.held, AGENTRUN_TELEMETRY: "0" }, encoding: "utf8", timeout: 120_000 });
}

/** No 8-character piece of any planted secret, and no shape (its ellipsis), in `text`. */
function assertNoValue(text, s, where) {
  for (const [name, value] of Object.entries(s)) {
    for (let i = 0; i + 8 <= value.length; i++) assert.ok(!text.includes(value.slice(i, i + 8)), `${where}: no piece of the ${name} value (at ${i})`);
  }
  assert.ok(!text.includes("…"), `${where}: no shape`);
}

/** The table's lines `rule kind restorable count`, as rows. */
const tableRows = (stdout) =>
  stdout.split("\n").map((line) => line.trim().split(/\s{2,}/)).filter((cells) => cells.length === 4 && /^\d+$/.test(cells[3]) && (cells[2] === "yes" || cells[2] === "no"));

test("an imported session: the table counts its cuts by rule and kind, says what a share would cut and restore, and prints no piece of any secret", async (t) => {
  const s = planted();
  const { dir, store } = await dataDir(t);
  const id = await importedRun(store, s);
  await store.close();
  const ran = scrubCli(dir, s, id);
  assert.equal(ran.status, 0, ran.stderr);
  assertNoValue(ran.stdout + ran.stderr, s, "table");
  const rows = tableRows(ran.stdout);
  const byKind = (kind) => rows.filter((row) => row[1] === kind).reduce((n, row) => n + Number(row[3]), 0);
  // The PGPASSWORD= value is the person's (the run's input): held for the run's reads (person-text.ts), so it is cut
  // "[redacted]" where the server serves the run, before the count, and is no label cut a share could restore.
  assert.equal(byKind("label"), 0, `the person's PGPASSWORD= value is no label cut:\n${ran.stdout}`);
  assert.ok(byKind("personal") >= 1, `the email is a personal cut:\n${ran.stdout}`);
  for (const row of rows) assert.equal(row[2], ["label", "personal", "jev"].includes(row[1]) ? "yes" : "no", `restorable by kind: ${row.join(" ")}`);
  const total = rows.reduce((n, row) => n + Number(row[3]), 0);
  const restorable = rows.filter((row) => row[2] === "yes").reduce((n, row) => n + Number(row[3]), 0);
  assert.match(ran.stdout, new RegExp(`^A share would make ${total} cuts?; you could restore ${restorable} of them\\.$`, "m"));
  assert.doesNotMatch(ran.stdout, /^label +\d+$/m, "no label total: the person's value is held, no label cut");
  assert.match(ran.stdout, /^personal +\d+$/m, "the totals by kind");
  // The sk- key (a known shape), the held value and the person's PGPASSWORD= value are cut where the server serves the
  // run ([redacted]), before the scrubber reads it: said, as a count, at least once each.
  const already = Number(/^Already cut before this count: (\d+) /m.exec(ran.stdout)?.[1]);
  assert.ok(already >= 3, ran.stdout);
});

test("--json says the same as JSON: counts by rule and kind, the cuts a share would make and how many could be restored, and no piece of any secret", async (t) => {
  const s = planted();
  const { dir, store } = await dataDir(t);
  const id = await importedRun(store, s);
  await store.close();
  const ran = scrubCli(dir, s, id, "--json");
  assert.equal(ran.status, 0, ran.stderr);
  assertNoValue(ran.stdout + ran.stderr, s, "json");
  const count = JSON.parse(ran.stdout);
  assert.equal(count.run_id, id);
  assert.ok(count.strings > 0);
  for (const rule of count.rules) assert.deepEqual(Object.keys(rule).sort(), ["count", "kind", "restorable", "rule"], "a rule's line holds its id, kind, restorability and count, nothing of a value");
  // The person's PGPASSWORD= value is held, cut before the count: no label cut.
  assert.ok(count.by_kind.label === 0 && count.by_kind.personal >= 1, JSON.stringify(count));
  assert.equal(count.cuts, count.rules.reduce((n, rule) => n + rule.count, 0));
  assert.equal(count.restorable, count.by_kind.label + count.by_kind.personal + count.by_kind.jev);
  assert.ok(count.already_redacted >= 3, "the sk- key, the held value and the person's PGPASSWORD= value, cut where the server serves the run");
});

test("a run this server ran is counted the same way, from its launch and journal: its sk- key is cut where it is served, so a share makes no cut of it", async (t) => {
  const s = planted();
  const { dir, store } = await dataDir(t);
  const id = await servedRun(store, s);
  await store.close();
  const ran = scrubCli(dir, s, id, "--json");
  assert.equal(ran.status, 0, ran.stderr);
  assertNoValue(ran.stdout + ran.stderr, s, "served json");
  const count = JSON.parse(ran.stdout);
  assert.ok(count.strings > 0);
  assert.equal(count.cuts, 0, JSON.stringify(count));
  assert.ok(count.already_redacted >= 2, "the key in its input and in its answer, each [redacted] as served");
});

test("an unknown run exits 2 in plain words, on a store and on a data directory with none", async (t) => {
  const s = planted();
  const { dir, store } = await dataDir(t);
  await store.close();
  const ran = scrubCli(dir, s, "no-such-run");
  assert.equal(ran.status, 2, ran.stderr);
  assert.match(ran.stderr, /there is no run no-such-run in /);
  assert.equal(ran.stdout, "");
  const empty = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-scrub-empty-"));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const none = scrubCli(empty, s, "no-such-run", "--json");
  assert.equal(none.status, 2, none.stderr);
  assert.match(none.stderr, /there is no run no-such-run in /);
  assert.equal(none.stdout, "");
});

test("a withheld run (a sign-in it was handed that nothing here opens) exits 1, says so, and counts nothing", async (t) => {
  const s = planted();
  const { dir, store } = await dataDir(t);
  const id = await servedRun(store, s, { handed: true });
  await store.close();
  for (const args of [[id], [id, "--json"]]) {
    const ran = scrubCli(dir, s, ...args);
    assert.equal(ran.status, 1, ran.stderr);
    assert.match(ran.stderr, /is withheld/);
    assert.match(ran.stderr, /nothing was counted/);
    assert.equal(ran.stdout, "", "no count, not even one made without the held values");
    assertNoValue(ran.stderr, s, "withheld");
  }
});

test("no run id, or two, exits 2 with the command's usage", async (t) => {
  const s = planted();
  const { dir, store } = await dataDir(t);
  await store.close();
  for (const args of [[], ["a", "b"]]) {
    const ran = scrubCli(dir, s, ...args);
    assert.equal(ran.status, 2, ran.stderr);
    assert.match(ran.stderr, /usage: agentrun-serve scrub RUN/);
  }
});

/** The count of the bundle exportBundle makes of these parts (a synthetic agentic run unless `view` says otherwise). */
const bundleCount = (parts, held = []) =>
  countExport("r", String(parts.view?.kind ?? "agentic"), () => exportBundle({ runId: "r", agent: { name: "Synthetic agent" }, view: { kind: "agentic", status: "completed", title: "Look" }, rows: [], graph: null, files: [], filesTruncated: false, held, restore: [], version: "0.0.0-count", ...parts }));

test("P2 14 (ruling F): an object key holding a value fails a share closed, and the count says the share is blocked", async () => {
  const s = planted();
  const count = await bundleCount({ rows: [{ id: "row_1", kind: "text_block", text: "Sent.", by: { [s.email]: "sent" } }] });
  assert.equal(count.blocked, true, JSON.stringify(count));
  assertNoValue(countTable(count) + JSON.stringify(count), s, "keyed count");
  const plain = await bundleCount({ rows: [{ id: "row_1", kind: "text_block", text: `Connect with PGPASSWORD=${s.pg} psql`, by: { team: "sent" } }] });
  assert.equal(plain.blocked, false);
  assert.equal(plain.rules.find((rule) => rule.rule === "secret-assign")?.count, 1, JSON.stringify(plain));
});

test("ruling F: count mode reports blocked when a share would fail closed, and the table says the share would be refused", async () => {
  const s = planted();
  // One character mid-value percent-encoded: no held form (nor its hex run) stands in place, the final check's decoded
  // view sees it.
  const split = `token ${s.held.slice(0, 20)}%${s.held.charCodeAt(20).toString(16).toUpperCase()}${s.held.slice(21)}`;
  const count = await bundleCount({ rows: [{ id: "row_1", kind: "text_block", text: "fine" }, { id: "row_2", kind: "text_block", text: split }] }, [s.held]);
  assert.equal(count.blocked, true);
  assert.match(countTable(count), /a share of this run would be refused/i);
  assertNoValue(countTable(count) + JSON.stringify(count), s, "blocked count");
  const fine = await bundleCount({ rows: [{ id: "row_1", kind: "text_block", text: "fine" }] }, [s.held]);
  assert.equal(fine.blocked, false);
  assert.doesNotMatch(countTable(fine), /refused/);
});

test("P2 13 (ruling H): the error path cuts the run's held values out of the error's words too", async () => {
  const s = planted();
  const line = await couldNotCount("r", new Error(`read failed near ${s.held} in row 3`), [s.held]);
  assert.match(line, /could not be counted/);
  assertNoValue(line, s, "error line");
});

test("P3 (11-25 read): the error path's held values are the run's cut read before the count, so an error naming a key the run was handed is cut", async (t) => {
  const s = planted();
  const { store } = await dataDir(t);
  t.after(() => store.close());
  const key = randomBytes(32);
  const handed = `hk${randomBytes(16).toString("hex")}`;
  const id = "sealed-err";
  await store.runs.create({ id, agentId: "a1", revisionId: "r1" }, { body: { input: { content: "Call it." }, title: "Call", place: { mode: "runner" } }, sealed: sealRunLaunch(key, id, { keys: { CALL_API_KEY: handed } }) });
  const held = await scrubCommand.errorHeld(store, id, { serverSecrets: () => [s.held], sealKey: key });
  assert.ok(held.includes(handed) && held.includes(s.held), "the run's handed key and the server's secrets");
  assertNoValue(await couldNotCount(id, new Error(`workspace read failed near ${handed}`), held), { ...s, handed }, "error line");
  // A cut that can't be read here leaves the server's secrets.
  assert.deepEqual(await scrubCommand.errorHeld(store, id, { serverSecrets: () => [s.held], sealKey: undefined }), [s.held]);
});

/** An imported session whose one tool call (`name` with `input`) printed `output`, that output alone in its result. */
async function oneCallRun(store, id, name, input, output) {
  const at = Date.now();
  const C = ROOT_CONVERSATION_ID;
  const n = Number(C);
  await store.importRun({
    id, agentId: "a1", revisionId: "r1", importedFrom: { source: "claude-code", session: `synthetic-${id}` },
    launch: { body: { input: { content: "Look at it." }, title: "Look", place: { mode: "runner" } } }, state: "ended", summary: "Looked.", startedAt: at, endedAt: at,
    transcript: [[
      { type: "conversation", value: { id: C } },
      { type: "entry", value: { id: n + 1, conversationId: C, kind: UserEntry.kind, model: [{ role: "user", content: [{ type: "text", text: "Look at it." }], timestamp: at }] } },
      { type: "entry", value: { id: n + 2, conversationId: C, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "toolu_01", name, arguments: input }], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }, timestamp: at }] } },
      { type: "entry", value: { id: n + 3, conversationId: C, kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "toolu_01", toolName: name, content: [{ type: "text", text: output }], isError: false, timestamp: at }] } },
    ]],
  });
  return id;
}

test("LVI: a tool's output is scrubbed with its call's context, so a read of a credential file or a dump command is a dump cut", async (t) => {
  const { dir, store } = await dataDir(t);
  const pw = `Cu${randomBytes(9).toString("hex")}`;
  const pgpass = `db:5432:app:svc:${pw}`;
  const deps = { serverSecrets: () => [], keyEnv: () => ({}) };
  const counted = (id) => shareCount(store, id, deps);
  // Each output stands alone in its result field: only the call that printed it says what it is.
  const cases = [
    ["read-pgpass", "Read", { file_path: "~/.pgpass" }, pgpass, "credential-file"],
    ["read-netrc", "Read", { file_path: "~/.netrc" }, `machine api.sample-host.zz login svc password ${pw}`, "credential-file"],
    ["read-env", "Read", { file_path: ".env" }, `APP_REGION=north\nAPP_SEED=${pw}`, "env-file"],
    ["read-ssh", "Read", { file_path: "~/.ssh/id_ed25519" }, `Host build\n  HostName 10.0.0.1\n  User svc\n  # seed ${pw}`, "ssh-file"],
    ["shell-pgpass", "Bash", { command: "cat ~/.pgpass", description: "Show the pgpass file" }, pgpass, "credential-file"],
    ["shell-env", "Bash", { command: "env | sort", description: "List the environment" }, `APP_REGION=north\nAPP_SEED=${pw}`, "env-dump"],
  ];
  for (const [id, name, input, output, rule] of cases) {
    await oneCallRun(store, id, name, input, output);
    const count = await counted(id);
    assert.equal(count.by_kind.dump, 1, `${id}: ${JSON.stringify(count.rules)}`);
    assert.equal(count.rules.find((line) => line.kind === "dump")?.rule, rule, id);
  }
  // The same outputs read from an unrelated file, or printed by a command that is no read or dump, are not cut.
  for (const [id, name, input, output] of [["read-notes", "Read", { file_path: "notes.txt" }, pgpass], ["shell-notes", "Bash", { command: "cat notes.txt" }, pgpass], ["shell-echo", "Bash", { command: "echo ok" }, `APP_REGION=north\nAPP_SEED=${pw}`], ["read-notes-env", "Read", { file_path: "notes.txt" }, `APP_REGION=north\nAPP_SEED=${pw}`]]) {
    await oneCallRun(store, id, name, input, output);
    const count = await counted(id);
    assert.equal(count.cuts, 0, `${id}: ${JSON.stringify(count.rules)}`);
  }
  // The CLI counts it the same way, and prints no piece of the value.
  await store.close();
  const ran = scrubCli(dir, { held: `held${randomBytes(16).toString("hex")}` }, "shell-pgpass", "--json");
  assert.equal(ran.status, 0, ran.stderr);
  assertNoValue(ran.stdout + ran.stderr, { pw }, "json");
  assert.equal(JSON.parse(ran.stdout).by_kind.dump, 1, ran.stdout);
});

test("LXIV: Gemini CLI's read_file (`absolute_path` in v0.1.18, `file_path` now) and Cursor's (`target_file`) are reads: a ~/.pgpass read is one dump", async (t) => {
  // target_file is in no published Cursor schema found; Cursor CLI's published `args.path` is already read (pi's form).
  const { store } = await dataDir(t);
  const pw = `Cu${randomBytes(9).toString("hex")}`;
  const deps = { serverSecrets: () => [], keyEnv: () => ({}) };
  for (const [id, input] of [["gemini-read", { absolute_path: "~/.pgpass" }], ["gemini-read-now", { file_path: "~/.pgpass" }], ["cursor-read", { target_file: "~/.pgpass" }]]) {
    await oneCallRun(store, id, "read_file", input, `db:5432:app:svc:${pw}`);
    const count = await shareCount(store, id, deps);
    assert.equal(count.by_kind.dump, 1, `${id}: ${JSON.stringify(count.rules)}`);
    assert.equal(count.rules.find((line) => line.kind === "dump")?.rule, "credential-file", id);
  }
  // The same read of an unrelated file: no cut.
  await oneCallRun(store, "cursor-notes", "read_file", { target_file: "notes.txt" }, `db:5432:app:svc:${pw}`);
  assert.equal((await shareCount(store, "cursor-notes", deps)).cuts, 0);
});

test("LXXVII: a shell call naming a credential file through quotes, $PGPASSFILE or a newly listed file (~/.aws/credentials) is one dump", async (t) => {
  const { store } = await dataDir(t);
  const pw = `Cu${randomBytes(9).toString("hex")}`;
  const pgpass = `db:5432:app:svc:${pw}`;
  const deps = { serverSecrets: () => [], keyEnv: () => ({}) };
  const counted = (id) => shareCount(store, id, deps);
  for (const [id, command, output] of [["quoted-pgpass", "cat ~/'.pgpass'", pgpass], ["pgpassfile", "cat $PGPASSFILE", pgpass], ["aws-credentials", "cat ~/.aws/credentials", `[default]\naws_secret_access_key = ${pw}`]]) {
    await oneCallRun(store, id, "Bash", { command }, output);
    const count = await counted(id);
    assert.equal(count.by_kind.dump, 1, `${id}: ${JSON.stringify(count.rules)}`);
    assert.equal(count.rules.find((line) => line.kind === "dump")?.rule, "credential-file", id);
  }
  // A path that only holds pgpass in a longer name: no cut.
  await oneCallRun(store, "pgpass-notes", "Bash", { command: "cat docs/pgpass-setup.md" }, pgpass);
  assert.equal((await counted("pgpass-notes")).cuts, 0);
});

test("LVI: the count gives an approval outcome's text and a workflow call's output their call's context, as the export does: each is one dump", async () => {
  // The export's reads as plain data: the count is the bundle's (countExport over exportBundle).
  const pw = `Cu${randomBytes(9).toString("hex")}`;
  const pgpass = `db:5432:app:svc:${pw}`;
  const counted = (read) => bundleCount({ view: read.view, agent: { name: read.agentName }, rows: read.rows, contexts: callContexts(read.calls), graph: read.graph });
  // A .pgpass read a person allowed: its result's preview is out of the served rows here, so only its outcome row's text
  // (run-view.ts withApprovalRows, the call's output shown again under the outcome's head line) holds the output.
  for (const outcome of ["approval:toolu_01:after:outcome", "approval:toolu_01:outcome"]) {
    const call = { id: "toolu_01:call", kind: "tool_use", tool_name: "Read", tool_use_id: "toolu_01", summary: "Read ~/.pgpass", text: "", tool_input_preview: "{\"file_path\":\"~/.pgpass\"}", tool_result_preview: null };
    const told = { id: outcome, kind: "phase", tool_name: null, tool_use_id: null, summary: "AgentRun: Read ran once you allowed it; its result went to the agent", text: `Read ran once you allowed it. Its result:\n${pgpass}`, tool_input_preview: null, tool_result_preview: null };
    const count = await counted({ view: { kind: "agentic", status: "completed", title: "Look" }, agentName: "Synthetic agent", rows: [call, told], calls: [{ ...call, tool_input: { file_path: "~/.pgpass" } }], graph: null });
    assert.equal(count.by_kind.dump, 1, `${outcome}: ${JSON.stringify(count.rules)}`);
    assert.equal(count.rules.find((line) => line.kind === "dump")?.rule, "credential-file", outcome);
  }
  // A workflow's calls: each output with its own tool's and input's context; an unrelated read's prose is no cut.
  const effect = (tool, input, output) => ({ node: "n1", executionPath: "0", item: null, tool, status: "done", input, output, error: null, startedAt: "2026-11-23T10:00:00.000Z", endedAt: "2026-11-23T10:00:01.000Z" });
  const graph = {
    run: { status: "completed", paused: false },
    nodes: [{ id: "n1", label: "Look" }],
    effects: [effect("read", { file_path: "~/.pgpass" }, pgpass), effect("shell", { command: "env" }, `APP_REGION=north\nAPP_SEED=${pw}`), effect("read", { file_path: "notes.txt" }, "The notes say: meet at noon.")],
  };
  const count = await counted({ view: { kind: "workflow", status: "completed", title: "Look" }, agentName: "Synthetic agent", rows: [], calls: [], graph });
  assert.equal(count.by_kind.dump, 2, JSON.stringify(count.rules));
  assert.deepEqual(count.rules.filter((line) => line.kind === "dump").map((line) => [line.rule, line.count]), [["credential-file", 1], ["env-dump", 1]]);
  assert.equal(count.cuts, 2, JSON.stringify(count.rules));
  assertNoValue(countTable(count) + JSON.stringify(count), { pw }, "count");
});

test("the count reads the run's files as the export carries them: a secret in a file of the run's folder is counted, and the count is the export's", async (t) => {
  const s = planted();
  const { dir, store } = await dataDir(t);
  const id = await importedRun(store, s, "with-files");
  const folder = runFolder(dir, "a1", id);
  mkdirSync(join(folder, "out"), { recursive: true });
  const filePw = `Pw${randomBytes(9).toString("hex")}`;
  writeFileSync(join(folder, "out", "notes.txt"), `The notes: connect with MYSQL_PWD=${s.pg} mysql -h db\nor MYSQL_PWD=${filePw} mysql -h db2\n`);
  writeFileSync(join(folder, "out", "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]));
  await store.close();
  const ran = scrubCli(dir, s, id, "--json");
  assert.equal(ran.status, 0, ran.stderr);
  assertNoValue(ran.stdout + ran.stderr, { ...s, filePw }, "files json");
  const count = JSON.parse(ran.stdout);
  assert.equal(count.files, 1, JSON.stringify(count));
  assert.equal(count.files_omitted, 1, "the binary file is named as left out");
  assert.equal(count.files_read, true);
  // The file's MYSQL_PWD= value no one typed is a label cut. The value the person typed (the input's PGPASSWORD=, again in
  // the file) is held for the run's reads, cut "[redacted]" in the input and the file alike before the count.
  assert.equal(count.rules.find((rule) => rule.rule === "secret-assign")?.count, 1, JSON.stringify(count.rules));
  const table = scrubCli(dir, s, id);
  assert.match(table.stdout, /1 file carried, 1 left out/);
});

test("a run that has not ended exits 1 and counts nothing: a share is made of an ended run", async (t) => {
  const s = planted();
  const { dir, store } = await dataDir(t);
  await store.runs.create({ id: "live-1", agentId: "a1", revisionId: "r1" }, { body: { input: { content: "Wait." }, title: "Wait", place: { mode: "runner" } } });
  await store.close();
  const ran = scrubCli(dir, s, "live-1");
  assert.equal(ran.status, 1, ran.stdout + ran.stderr);
  assert.match(ran.stderr, /has not ended/);
  assert.equal(ran.stdout, "");
});

test("a run whose launch holds keys sealed: the count's cut reads its keys under the store's seal key, and without that key the command refuses", async (t) => {
  const s = planted();
  const { dir, store } = await dataDir(t);
  const key = randomBytes(32);
  const handed = `hk${randomBytes(16).toString("hex")}`;
  const id = "sealed-1";
  // Not ended: its launch still holds the keys sealed (an end erases them).
  await store.runs.create({ id, agentId: "a1", revisionId: "r1" }, { body: { input: { content: `Use ${handed} for the call.` }, title: "Call the API", place: { mode: "runner" } }, sealed: sealRunLaunch(key, id, { keys: { CALL_API_KEY: handed } }) });
  const cut = await runCutValues({ serverSecrets: () => [], sealKey: key }, store, id);
  assert.ok(typeof cut === "object" && cut.values.includes(handed), "the key sealed with its launch is a held value under the seal key");
  assert.equal(await runCutValues({ serverSecrets: () => [], sealKey: undefined }, store, id), "unreadable", "no seal key: what it was handed can't be read");
  assert.equal(await shareCount(store, id, { serverSecrets: () => [], keyEnv: () => ({}), sealKey: key }), "not_ended");
  await store.close();
  // The command boots the store's seal key as the import does: handed here, it gets as far as the run (not ended, exit 1);
  // without it, the store's secrets can't be read and the run is withheld (exit 1), and nothing is counted either way.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !["AGENTRUN_STORE_URL", "AGENTRUN_SEAL_KEY"].includes(name)));
  const ran = spawnSync(process.execPath, [CLI, "scrub", "--data", dir, id, "--json"], { env: { ...env, SCRUBTEST_SECRET: s.held, AGENTRUN_SEAL_KEY: key.toString("base64"), AGENTRUN_TELEMETRY: "0" }, encoding: "utf8", timeout: 120_000 });
  assert.equal(ran.status, 1, ran.stderr);
  assert.match(ran.stderr, /has not ended/);
  assertNoValue(ran.stdout + ran.stderr, { ...s, handed }, "sealed");
});
