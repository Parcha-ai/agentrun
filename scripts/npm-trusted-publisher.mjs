// Asks npm whether a package's trusted publisher accepts this workflow, before the release uploads anything. The release's
// publish step runs it for each package it would upload:
//
//   node scripts/npm-trusted-publisher.mjs --package <directory>
//
// It does what `npm publish` does first in GitHub Actions: it asks GitHub for the job's OIDC token (audience
// npm:registry.npmjs.org) and trades it at npm's exchange for the package (POST /-/npm/v1/oidc/token/exchange/package/<name>).
// npm answers with a short-lived publish token only when the package's trusted publisher names this repository, workflow and
// environment. The token is never printed or kept. Without this check, a package whose publisher is missing reaches `npm publish`,
// which falls back to no credentials and fails with ENEEDAUTH after the packages before it went out: beta.589 to beta.600 published
// every package but @parcha/agentrun-workflow-ui, so no release tagged its server image.
//
// Each exit prints one line on stdout. Exit 0: npm accepts this workflow for the package. Exit 1: npm refused the exchange (a 4xx
// answer), and the line names the package, npm's message and the setting an npm owner adds. Exit 2: it could not ask (no OIDC
// token in the job, GitHub or npm unreachable or answering 5xx after TRUST_ATTEMPTS tries, its arguments, or the manifest). The
// step stops the release on any exit but 0.
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './is-main.mjs';

export const REGISTRY = 'https://registry.npmjs.org/';
export const TRUST_ATTEMPTS = 3;
export const TRUST_RETRY_MS = [2_000, 4_000];
export const TRUST_TIMEOUT_MS = 15_000;
// What the trusted publisher must name: docs/releasing.md, "Prepare publication".
export const PUBLISHER = 'GitHub Actions, repository Parcha-ai/agentrun, workflow release.yml, environment npm-release';
const USAGE = 'Usage: node scripts/npm-trusted-publisher.mjs --package <directory>';
const sleep = ms => new Promise(done => setTimeout(done, ms));

/** npm's path segment for a package name, as npm-package-arg's escapedName: a scoped name keeps its @ and escapes its slash. */
export const escapedName = name => name.replace('/', '%2f');

// A JSON Web Token (an OIDC token is one): three base64url parts, the first a JSON header.
const JWT = /eyJ[\w-]*\.[\w-]*\.[\w-]*/g;
/** A short, single-line excerpt of an answer's message, for the line, which goes to a public log: any token the job holds
 *  (`secrets`) and anything shaped like a JWT is masked first, in case an error body ever echoes the bearer it was sent. */
const said = (text, secrets = []) => secrets.filter(Boolean).reduce((out, secret) => out.split(secret).join('***'), String(text ?? '')).replace(JWT, '***').replace(/\s+/g, ' ').trim().slice(0, 300);
/** Throttled or timed out: npm or GitHub asking to be asked again later, not an answer about the publisher. */
const busy = status => status === 408 || status === 429;
export const TRUST_RETRY_AFTER_MAX_MS = 30_000;

/** One request, bounded by `timeoutMs`: `{ status, body }` (body parsed as JSON when it is), or `{ why }` when no answer came. */
async function ask(url, init, fetchImpl, timeoutMs) {
  try {
    const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    const text = await response.text();
    let body;
    try { body = JSON.parse(text); } catch { body = { message: text }; }
    const retryAfter = Number(response.headers?.get?.('retry-after'));
    return { status: response.status, body, ...(Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterMs: retryAfter * 1000 } : {}) };
  } catch (error) {
    return { why: error instanceof Error ? error.message : String(error) };
  }
}

/** Retries an answer that is not authoritative (no answer, 5xx, 408 or 429) up to `attempts` times in all, waiting at least
 *  a numeric Retry-After (capped at TRUST_RETRY_AFTER_MAX_MS). */
async function askWithRetries(url, init, { fetchImpl, wait, attempts, timeoutMs }) {
  let answer;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    answer = await ask(url, init, fetchImpl, timeoutMs);
    if (answer.status !== undefined && answer.status < 500 && !busy(answer.status)) return answer;
    if (attempt < attempts) await wait(Math.max(TRUST_RETRY_MS[attempt - 1] ?? TRUST_RETRY_MS.at(-1), Math.min(answer.retryAfterMs ?? 0, TRUST_RETRY_AFTER_MAX_MS)));
  }
  return answer;
}

const unreached = (answer, secrets) => (answer.why ? `no answer: ${said(answer.why, secrets)}` : `HTTP ${answer.status}${said(answer.body?.message, secrets) ? `: ${said(answer.body.message, secrets)}` : ''}`);

/** Whether npm's trusted publisher for `name` accepts this job: `{ code, line }` as the command's exit and line. */
export async function checkTrustedPublisher(name, { env = process.env, fetchImpl = fetch, wait = sleep, attempts = TRUST_ATTEMPTS, timeoutMs = TRUST_TIMEOUT_MS, registry = REGISTRY } = {}) {
  const { ACTIONS_ID_TOKEN_REQUEST_URL: requestUrl, ACTIONS_ID_TOKEN_REQUEST_TOKEN: requestToken } = env;
  if (!requestUrl || !requestToken) return { code: 2, line: `${name}: npm's trusted publisher could not be checked: this job has no OIDC token (it needs id-token: write, in GitHub Actions).` };
  let tokenUrl;
  try { tokenUrl = new URL(requestUrl); } catch { return { code: 2, line: `${name}: npm's trusted publisher could not be checked: this job's OIDC token request URL is not a URL.` }; }
  tokenUrl.searchParams.append('audience', `npm:${new URL(registry).hostname}`);
  const issued = await askWithRetries(tokenUrl.href, { headers: { accept: 'application/json', authorization: `Bearer ${requestToken}` } }, { fetchImpl, wait, attempts, timeoutMs });
  if (issued.status !== 200 || typeof issued.body?.value !== 'string' || !issued.body.value) {
    return { code: 2, line: `${name}: npm's trusted publisher could not be checked: GitHub issued no OIDC token (${issued.status === 200 ? 'its answer had no token' : unreached(issued, [requestToken])}).` };
  }
  const exchange = new URL(`-/npm/v1/oidc/token/exchange/package/${escapedName(name)}`, registry).href;
  const traded = await askWithRetries(exchange, { method: 'POST', headers: { accept: 'application/json', authorization: `Bearer ${issued.body.value}` } }, { fetchImpl, wait, attempts, timeoutMs });
  if (traded.status !== undefined && traded.status >= 200 && traded.status < 300 && typeof traded.body?.token === 'string' && traded.body.token) {
    return { code: 0, line: `npm's trusted publisher for ${name} accepts this workflow.` };
  }
  const secrets = [requestToken, issued.body.value];
  if (traded.status !== undefined && traded.status >= 400 && traded.status < 500 && !busy(traded.status)) {
    const message = said(traded.body?.message, secrets);
    return { code: 1, line: `npm refused this workflow's OIDC token for ${name} (HTTP ${traded.status}${message ? `: ${message}` : ''}): its trusted publisher is missing or names another workflow, or npm rejected the token, so its publish would fail with ENEEDAUTH. An npm owner of ${name} checks its trusted publisher (${PUBLISHER}; docs/releasing.md), or the package is held with "private": true until then.` };
  }
  return { code: 2, line: `${name}: npm's trusted publisher could not be checked: the exchange gave ${traded.status !== undefined && traded.status < 300 ? `HTTP ${traded.status} with no token` : unreached(traded, secrets)}.` };
}

/** The command (`argv` as process.argv) with packages/ under `root`: `{ code, line }`, the line for stdout. */
export async function main(argv, { root, ...options } = {}) {
  const [flag, directory, ...rest] = argv.slice(2);
  if (flag !== '--package' || !directory || rest.length) return { code: 2, line: USAGE };
  let name;
  try {
    ({ name } = JSON.parse(await readFile(join(root, 'packages', directory, 'package.json'), 'utf8')));
    if (typeof name !== 'string' || !name) throw new Error('its manifest names no package');
  } catch (error) {
    return { code: 2, line: `${directory}: npm's trusted publisher could not be checked (${error instanceof Error ? error.message : String(error)}).` };
  }
  return checkTrustedPublisher(name, options);
}

if (isMain(import.meta)) {
  const { code, line } = await main(process.argv, { root: resolve(dirname(fileURLToPath(import.meta.url)), '..') });
  console.log(line);
  process.exitCode = code;
}
