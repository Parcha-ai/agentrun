// What the adapter's tests share: the fake ACP agent as a recipe, a session on an in-memory store, and readers of what
// the fake said it did. No binary, no model, no network beyond loopback.
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { foldSession } from '@parcha/agentrun-kernel/kernel';
import { journalRecords, readJournal, transcriptOf } from '@parcha/agentrun-kernel/process';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import assert from 'node:assert/strict';
import { ACP_CODES, acpAdapter, CURSOR_PIN, cursorRelease } from '@parcha/agentrun-harness-acp';

/** Whether Cursor has a release pinned for this host (cursorRelease, the adapter's own test). CURSOR_PIN pins
 *  linux-x86_64 alone: on any other host (a Mac) Cursor's adapter is refused ACP_BINARY_UNPINNED before it reads a file. */
export const CURSOR_PINNED = cursorRelease() !== undefined;
/** Why a test on the real Cursor cannot run on this host, or false. */
export const CURSOR_UNPINNED_WHY = !CURSOR_PINNED && `Cursor ${CURSOR_PIN.version} is pinned for ${Object.keys(CURSOR_PIN.archives).join(', ')} alone; here its adapter is refused ${ACP_CODES.binaryUnpinned}`;

/** Where Cursor is pinned for this host, `pinned()`, the checks that need its pin; where it is not, that `make()` (a
 *  Cursor adapter made) is refused ACP_BINARY_UNPINNED, by its code. */
export function onCursorPin(pinned, make) {
  if (CURSOR_PINNED) return pinned();
  assert.throws(make, (error) => error.code === ACP_CODES.binaryUnpinned, 'refused ACP_BINARY_UNPINNED where no release is pinned');
}

/** `run()` in this process with `process.arch` said to be `arch` (acpPlatform reads it at each call), put back after. */
export function onArch(arch, run) {
  const own = Object.getOwnPropertyDescriptor(process, 'arch');
  Object.defineProperty(process, 'arch', { value: arch, configurable: true, enumerable: true });
  try {
    return run();
  } finally {
    if (own) Object.defineProperty(process, 'arch', own);
    else delete process.arch;
  }
}

export const FAKE = fileURLToPath(new URL('../testing/fake-acp-agent.mjs', import.meta.url));
const ROOT = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'agentrun-acp-test-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;
/** A fresh directory under the tests' own. */
export const scratch = () => mkdtempSync(join(ROOT, `t${n++}-`));

/** What each style's shipped recipe says about our tools' permission requests: Cursor's declares the title tie
 *  (quirks.permissionTie), Goose's writes its permission file (allowFile), so Goose asks nothing for our tools. A test
 *  that wants neither passes `{ quirks: undefined }` or `{ allowFile: undefined }`. Each names its calls by the field its
 *  shipped recipe declares (announces). */
export const GOOSE_ALLOW_FILE = Object.freeze({ path: '.config/goose/permission.yaml', form: 'goose-permission' });
export const GOOSE_ANNOUNCES = Object.freeze({ tool: '_meta.goose.toolCall.toolName' });
export const CURSOR_ANNOUNCES = Object.freeze({ tool: 'rawInput.toolName', server: 'rawInput.providerIdentifier', args: 'rawInput.args' });
export const AGY_ANNOUNCES = Object.freeze({ tool: 'name', prefix: 'mcp_agentrun_', extras: Object.freeze(['toolSummary']) });
export const MUSE_ANNOUNCES = Object.freeze({ tool: 'name', prefix: 'mcp__agentrun__' });
const shipped = (style) => (style === 'cursor' ? { announces: CURSOR_ANNOUNCES, quirks: { permissionTie: 'title' } } : style === 'antigravity' ? { announces: AGY_ANNOUNCES, quirks: { permissionTie: 'title' } } : style === 'muse' ? { announces: MUSE_ANNOUNCES, quirks: { permissionTie: 'toolCallId' } } : { announces: GOOSE_ANNOUNCES, allowFile: GOOSE_ALLOW_FILE });

/** The fake agent as a recipe: its config written to `dir`. `fake`: the fake's config (fake-acp-agent.mjs). */
export function fakeRecipe(dir, fake, recipe = {}) {
  const file = join(dir, `fake-${n++}.json`);
  const countFile = fake.countFile ?? join(dir, 'events.jsonl');
  writeFileSync(file, JSON.stringify({ countFile, ...fake }));
  return {
    id: 'acp-fake',
    label: 'the fake ACP agent',
    command: process.execPath,
    args: [FAKE, file],
    state: ['.fake-acp'],
    declares: { load: fake.load ?? true, mcp: (fake.http ?? true) ? 'http' : 'stdio' },
    billing: { kind: 'plan', maxTurns: 50, maxToolCalls: 50 },
    ...shipped(fake.style ?? 'goose'),
    ...recipe,
    countFile,
  };
}

/** What the fake said it did, in order (its countFile). Only lines ended by a newline are read: a last line still being
 *  written is left for the next read. */
export function fakeEvents(recipe) {
  if (!existsSync(recipe.countFile)) return [];
  const text = readFileSync(recipe.countFile, 'utf8');
  return text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/** A host tool for the tests: `run` is what it does. */
export function tool(name, run, replay = 'never') {
  return { name, description: `The test's ${name} tool.`, inputSchema: { type: 'object', properties: {} }, replay, call: async (args, context) => ({ text: String(await run(args, context)) }) };
}

/** A session of `recipe` on `store` (default a new in-memory one) under key s1, its events collected. `adapter`: one
 *  already made (Cursor's own, on its real binary), in place of an ACP adapter of `recipe`. `cwd`: the
 *  session's work directory (the drive's), in place of one in its own folder. `models`: the session's booking (a
 *  kernel model port, its run's cap), in place of one that admits every request; `writer`: the session's writer on
 *  `store`, which that booking books on, in place of a new one. `io`: more of what its host gives it. `spec`: more of the session's spec (its `withdrawable`). */
export async function openSession(t, recipe, { store = memorySessionStore(), tools = [], gate, sessionsDir, system = [], spec = {}, options = {}, signal, adapter: made, cwd, models, writer, io: more = {} } = {}) {
  const { countFile: _, ...plain } = recipe ?? {};
  const adapter = made ?? acpAdapter({ recipe: plain, sessionsDir: sessionsDir ?? join(scratch(), 'sessions'), ...options });
  const events = [];
  const controller = new AbortController();
  const io = {
    writer: writer ?? (await store.open('s1')),
    models: models ?? { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} },
    signal: signal ?? controller.signal,
    onEvent: (event) => events.push(event),
    ...(gate ? { gate } : {}),
    ...(cwd ? { cwd } : {}),
    ...more,
  };
  const session = await adapter.open({ key: 's1', label: 'root', system, tools, context: 'fresh', ...spec }, io);
  t.after(() => session.close());
  return { session, events, store, adapter, io, stop: (reason) => controller.abort(reason) };
}

/** Waits until `check()` is truthy, at most `ms`. */
export async function until(check, what, ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** The session's state, folded by the kernel's one reader. */
export async function stateOf(store, key = 's1') {
  return foldSession(key, await store.read(key));
}

/** What stream `name` of the session's journal holds, in order. A record offloaded to the blob stream reads undefined
 *  here: resolvedRecords reads it back. */
export async function streamRecords(store, name, key = 's1') {
  return journalRecords(await stateOf(store, key), name).map((record) => record.data);
}

/** What stream `name` holds as the adapter reads it at a resume: each offloaded record read back from the blob stream. */
export async function resolvedRecords(store, name, key = 's1') {
  const state = await stateOf(store, key);
  return (await readJournal({ world: { store: { read: () => store.read(key) } }, runId: key, state: () => state }, name)).map((record) => record.data);
}

/** The bytes the whole session's records hold, as JSON: what a resume reads back. */
export async function sessionBytes(store, key = 's1') {
  return (await store.read(key)).reduce((sum, record) => sum + Buffer.byteLength(JSON.stringify(record)), 0);
}

/** The session's transcript entries (messages and turn ends), in order. */
export async function transcript(store, key = 's1') {
  return transcriptOf(await stateOf(store, key)).map((record) => record.data);
}

/** The intents of tool `name`'s calls among the session's effects. */
export async function toolEffects(store, name, key = 's1') {
  const state = await stateOf(store, key);
  return state.effectOrder.filter((effect) => effect.name === `tool.${name}`);
}

/** Replace `name` on node:fs (its named exports too) for the length of `t`. */
export function patchFs(t, name, wrap) {
  const original = fs[name];
  fs[name] = wrap(original);
  syncBuiltinESMExports();
  const restore = () => {
    fs[name] = original;
    syncBuiltinESMExports();
  };
  t.after(restore);
  return restore;
}

/** `inner` as an engine leaves it that gave the session's state up at 8 MiB: that word last in its last batch, nothing of
 *  the run's ceiling in it. What is written after it is kept as it is. */
export async function givenUp(inner) {
  const of = (record) => record.data?.input?.streams?.['acp.state'];
  const last = (await inner.read('s1')).filter(of).at(-1).data.key;
  const read = async (...asked) => (await inner.read(...asked)).map((record) => {
    if (!of(record) || record.data.key !== last) return record;
    const given = structuredClone(record);
    of(given).entries.push({ data: { dropped: true, bytes: 8_400_000, limit: 8 * 1024 * 1024 } });
    return given;
  });
  return { ...inner, read, open: async (...asked) => {
    const opened = await inner.open(...asked);
    return { ...opened, read: () => read(asked[0]), append: (records) => opened.append(records) };
  } };
}
