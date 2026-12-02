// Each endpoint monid lists, its input read as a save pins it (POST /v1/inspect, serve's monidInputSchema), held to what
// each harness refuses in a tool's schema: Codex's before and after its adapter lowers the shapes whose drop only widens
// the copy (lowerForCodex, codexSchemaProblems), the Claude Agent CLI's, and the check every adapter makes when a run
// opens it (the kernel's toolSchemaProblems). It says which grants a save would refuse on which harness, before an
// agent is saved.
//
//   MONID_API_KEY=... node scripts/monid-schema-audit.mjs [--providers exa,apollo] [--grants <file>] [--json]
//
// --providers reads only those providers' endpoints from the listing. --grants reads only the grants a file names, one a
// line (`monid:<provider>/<endpoint>` or `monid:<provider>/*`; a blank line or one starting # is skipped) or a JSON
// array of them. --json prints one JSON object per endpoint and one for the totals. The key is read from MONID_API_KEY
// and never printed. Without it this exits 2 with one line; a read monid refused or never answered makes it exit 1, after
// the rest. It reads the listing and inspects; it runs nothing, so it charges nothing. Reads the built packages (their
// dist): run after the build.
import { readFile } from 'node:fs/promises';
import { isMain } from './is-main.mjs';

const ROOT = new URL('../packages/', import.meta.url);
/** Inspects sent at once. */
const AT_ONCE = 8;

let loaded;
/** The built checks this reads: the kernel's, Codex's, the Claude Agent CLI's, and serve's monid client. */
async function checks() {
  loaded ??= Promise.all([
    import(new URL('run-adapters/dist/index.js', ROOT).href),
    import(new URL('run-adapters-codex/dist/index.js', ROOT).href),
    import(new URL('run-adapters-claude-agent/dist/facts.js', ROOT).href),
    import(new URL('serve/dist/monid.js', ROOT).href),
  ]).then(([kernel, codex, claude, monid]) => ({ toolSchemaProblems: kernel.toolSchemaProblems, lowerForCodex: codex.lowerForCodex, codexSchemaProblems: codex.codexSchemaProblems, claudeProblems: claude.facts.schemaProblems, monid }));
  return loaded;
}

/** What each harness says of one tool's input schema, as a save reads it (each harness's facts' schemaProblems), and
 *  `shared`, what every adapter refuses when a run opens it (the kernel's toolSchemaProblems: the root, JSON Schema
 *  2020-12, a remote $ref). Codex's `before` is whether its save refused the schema before the adapter lowered anything
 *  (a keyword lowered or an enum typed: the shapes the old check refused); `refused` is what its save refuses
 *  now, and `lowered` the words the lowered copy's description carries. */
export async function auditSchema(tool, schema) {
  const { toolSchemaProblems, lowerForCodex, codexSchemaProblems, claudeProblems } = await checks();
  const { schema: copy, lines, relaxed } = lowerForCodex(schema);
  const refused = codexSchemaProblems(tool, schema);
  const changed = JSON.stringify(copy) !== JSON.stringify(schema);
  return {
    tool,
    shared: toolSchemaProblems(tool, schema),
    // Refused before: refused now, or a keyword lowered or an enum typed (each a shape the old check refused). A oneOf
    // offered as anyOf alone (its branches only bounded) was taken before.
    codex: { before: relaxed.length > 0 || refused.length > 0 ? 'refused' : 'ok', after: refused.length ? 'refused' : changed ? 'lowered' : 'ok', refused, lowered: changed ? lines : [] },
    claudeAgent: claudeProblems(tool, schema),
  };
}

/** The grants a --grants file names. */
export function grantsOf(text) {
  const trimmed = text.trim();
  const list = trimmed.startsWith('[') ? JSON.parse(trimmed) : trimmed.split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
  return list.map((grant) => {
    const at = /^monid:([^/\s]+)\/(.+)$/.exec(String(grant));
    if (!at) throw new Error(`${JSON.stringify(grant)} is not a monid grant: monid:<provider>/<endpoint> or monid:<provider>/*`);
    return { provider: at[1], endpoint: at[2] === '*' ? '*' : at[2].startsWith('/') ? at[2] : `/${at[2]}` };
  });
}

/** Every endpoint of the listing (paged), as `{provider, endpoint}`, kept to `providers` when given; and the read that
 *  failed, if one did. */
async function listed(client, providers) {
  const out = [];
  for (let cursor; ;) {
    const page = await client.endpoints(cursor);
    if (page.error) return { endpoints: out, error: `the listing: ${page.error}` };
    for (const item of Array.isArray(page.items) ? page.items : []) {
      if (typeof item?.provider !== 'string' || typeof item?.endpoint !== 'string') continue;
      if (!providers || providers.has(item.provider)) out.push({ provider: item.provider, endpoint: item.endpoint });
    }
    if (typeof page.cursor !== 'string' || !page.cursor) return { endpoints: out };
    cursor = page.cursor;
  }
}

/** The audit of each endpoint monid lists (or that `grants` names, a wildcard as its provider's every endpoint), read
 *  on `key` through `fetch`: `rows`, one per endpoint read, and `failed`, each read monid refused or never answered. */
export async function audit({ key, fetch, providers, grants }) {
  const { monid } = await checks();
  // A save's reads stop at its own budget; the audit's run until each is answered.
  const client = monid.monidClient({ key, ...(fetch ? { fetch } : {}), readsEnd: Number.POSITIVE_INFINITY });
  const failed = [];
  let endpoints;
  const wild = grants ? new Set(grants.filter((g) => g.endpoint === '*').map((g) => g.provider)) : undefined;
  const wanted = providers ?? (grants ? wild : undefined);
  if (!grants || wild.size) {
    const read = await listed(client, wanted);
    if (read.error) failed.push(read.error);
    endpoints = read.endpoints;
  } else endpoints = [];
  if (grants) {
    const named = grants.filter((g) => g.endpoint !== '*' && (!providers || providers.has(g.provider)));
    endpoints = [...endpoints.filter((e) => wild.has(e.provider)), ...named];
  }
  const seen = new Set();
  endpoints = endpoints.filter((e) => !seen.has(`${e.provider}${e.endpoint}`) && seen.add(`${e.provider}${e.endpoint}`));
  const rows = new Array(endpoints.length);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < endpoints.length; i = next++) {
      const { provider, endpoint } = endpoints[i];
      const tool = `monid:${provider}${endpoint}`;
      const shown = await client.inspect({ provider, endpoint });
      if (shown.error) {
        failed.push(`${tool}: ${shown.error}`);
        continue;
      }
      rows[i] = await auditSchema(tool, monid.monidInputSchema(shown.input));
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, endpoints.length) }, worker));
  return { rows: rows.filter(Boolean), failed };
}

/** The totals of `rows`. */
export function totals(rows, failed) {
  const count = (test) => rows.filter(test).length;
  return {
    endpoints: rows.length,
    sharedRefused: count((row) => row.shared.length > 0),
    codexRefusedBefore: count((row) => row.codex.before === 'refused'),
    codexRefusedAfter: count((row) => row.codex.after === 'refused'),
    codexLowered: count((row) => row.codex.after === 'lowered'),
    claudeAgentRefused: count((row) => row.claudeAgent.length > 0),
    unread: failed.length,
  };
}

/** One endpoint's row, as a person reads it. */
function said(row) {
  const head = `${row.tool}  shared: ${row.shared.length ? 'refused' : 'ok'}  codex: ${row.codex.before} -> ${row.codex.after}  claude-agent: ${row.claudeAgent.length ? 'refused' : 'ok'}`;
  const why = [
    ...row.shared.map((line) => `  shared: ${line}`),
    ...row.codex.refused.map((line) => `  codex: ${line}`),
    ...row.codex.lowered.map((line) => `  codex lowered: ${line}`),
    ...row.claudeAgent.map((line) => `  claude-agent: ${line}`),
  ];
  return [head, ...why].join('\n');
}

async function main(argv = process.argv.slice(2)) {
  const key = process.env.MONID_API_KEY?.trim();
  if (!key) {
    console.error('monid-schema-audit: set MONID_API_KEY to the monid key to read the listing with (it is never printed).');
    process.exitCode = 2;
    return;
  }
  let providers;
  let grants;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') json = true;
    else if (arg === '--providers' && argv[i + 1]) providers = new Set(argv[++i].split(',').map((one) => one.trim()).filter(Boolean));
    else if (arg === '--grants' && argv[i + 1]) grants = grantsOf(await readFile(argv[++i], 'utf8'));
    else {
      console.error(`monid-schema-audit: ${JSON.stringify(arg)} is not an option: --providers <a,b>, --grants <file>, --json`);
      process.exitCode = 2;
      return;
    }
  }
  const { rows, failed } = await audit({ key, providers, grants });
  const sum = totals(rows, failed);
  if (json) {
    for (const row of rows) console.log(JSON.stringify(row));
    console.log(JSON.stringify({ totals: sum, unread: failed }));
  } else {
    for (const row of rows) console.log(said(row));
    for (const line of failed) console.log(`unread: ${line}`);
    console.log(`\n${sum.endpoints} endpoints read, ${sum.unread} unread. Refused by every harness: ${sum.sharedRefused}. Codex: ${sum.codexRefusedBefore} refused before lowering, ${sum.codexRefusedAfter} after (${sum.codexLowered} lowered). Claude Agent: ${sum.claudeAgentRefused} refused.`);
  }
  if (failed.length) process.exitCode = 1;
}

if (isMain(import.meta)) main().catch((error) => { console.error(`monid-schema-audit: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; });
