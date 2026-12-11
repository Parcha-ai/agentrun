// The server image against npm's @parcha/agentrun-serve, for release.yml's image-release job:
//
//   node scripts/image-serve.mjs published --tag <release tag>
//   node scripts/image-serve.mjs pullable --tag <release tag>
//
// `published` exits 0 when npm lists serve at the release's version, so the job may tag the image for it: an install of that serve
// (the launcher's `--vps`, Docker) pulls ghcr.io/parcha-ai/agentrun-server:v<version>. It exits 1 when npm doesn't list it, or
// can't be read: nothing is tagged for a serve npm does not have. The job asked for a passed fresh installation alone until
// beta.602, so a release whose publish failed on another package (workflow-ui, refused by npm from beta.581 for want of a
// trusted publisher) tagged nothing, though npm served its serve, and `npx @parcha/agentrun --vps` failed with "manifest unknown".
// `pullable` exits 1 when npm's latest serve is this release's version or older and its image tag can't be pulled from ghcr.io,
// read as `docker pull` reads it, with no credentials; a latest newer than this release is that release's run to check.
// Each prints one line saying what it found.
import { readDistTags, REGISTRY } from './publish-dist-tag.mjs';
import { compareVersions, NPM_PACKAGE, parseVersion } from './release-version.mjs';
import { isMain } from './is-main.mjs';

export const IMAGE = 'ghcr.io/parcha-ai/agentrun-server';
export const ATTEMPTS = 4;
export const RETRY_MS = [2_000, 4_000, 8_000];
export const TIMEOUT_MS = 10_000;
// What `docker pull` accepts for a tag: the multi-architecture index the job creates, or a single manifest.
export const MANIFEST_ACCEPT = ['application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json', 'application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json'].join(', ');
const USAGE = 'Usage: node scripts/image-serve.mjs published|pullable --tag <release tag>';
const sleep = ms => new Promise(done => setTimeout(done, ms));

/** `{ status }` of one GET or HEAD, or `{ why }` it got no answer. */
async function ask(fetchImpl, url, init) {
  try {
    const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const body = init.method === 'HEAD' ? '' : await response.text();
    return { status: response.status, body };
  } catch (error) {
    return { why: error?.name === 'TimeoutError' ? `no answer in ${TIMEOUT_MS / 1000} s` : `the request failed: ${error?.cause?.code ?? error?.message ?? String(error)}` };
  }
}

/** Retries `once` (which returns `{ found: boolean }` or `{ why }`) on an answer that is neither: `{ found }` or `{ why }` after every try. */
async function tries(once, wait) {
  let read;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    read = await once();
    if (read.found !== undefined) return read;
    if (attempt < ATTEMPTS) await wait(RETRY_MS[Math.min(attempt, RETRY_MS.length) - 1]);
  }
  return { why: `${read.why}, after ${ATTEMPTS} tries` };
}

/** Whether npm lists `version` of serve: its version document answers 200 naming it, or 404. */
export function servePublished(version, { registry = REGISTRY, fetchImpl = fetch, wait = sleep } = {}) {
  const url = `${registry}${NPM_PACKAGE.replace('/', '%2f')}/${version}`;
  return tries(async () => {
    const got = await ask(fetchImpl, url, { headers: { accept: 'application/json' } });
    if (got.why) return got;
    if (got.status === 404) return { found: false };
    if (got.status !== 200) return { why: `HTTP ${got.status}` };
    try { return JSON.parse(got.body)?.version === version ? { found: true } : { why: `its document names ${JSON.stringify(JSON.parse(got.body)?.version)}` }; } catch { return { why: 'the answer is not JSON' }; }
  }, wait);
}

/** Whether ghcr.io serves `tag` of the image to anyone: an anonymous pull token, then the manifest, as `docker pull` asks. */
export function imagePullable(tag, { image = IMAGE, fetchImpl = fetch, wait = sleep } = {}) {
  const [host, ...path] = image.split('/');
  const repository = path.join('/');
  return tries(async () => {
    const token = await ask(fetchImpl, `https://${host}/token?scope=repository:${repository}:pull&service=${host}`, { headers: { accept: 'application/json' } });
    if (token.why) return token;
    if (token.status !== 200) return { why: `the pull token answered HTTP ${token.status}` };
    let bearer;
    try { bearer = JSON.parse(token.body)?.token; } catch { bearer = undefined; }
    if (typeof bearer !== 'string' || !bearer) return { why: 'the pull token answer names no token' };
    const got = await ask(fetchImpl, `https://${host}/v2/${repository}/manifests/${tag}`, { method: 'HEAD', headers: { accept: MANIFEST_ACCEPT, authorization: `Bearer ${bearer}` } });
    if (got.why) return got;
    if (got.status === 200) return { found: true };
    if (got.status === 404) return { found: false };
    return { why: `the manifest answered HTTP ${got.status}` };
  }, wait);
}

/** `{ code, line }` for `argv` as process.argv. */
export async function main(argv, { registry = REGISTRY, image = IMAGE, fetchImpl = fetch, wait = sleep } = {}) {
  const [command, flag, own, ...rest] = argv.slice(2);
  if (!['published', 'pullable'].includes(command) || flag !== '--tag' || !own || rest.length || !/^v/.test(own) || !parseVersion(own)) return { code: 2, line: USAGE };
  const version = own.slice(1);
  if (command === 'published') {
    const read = await servePublished(version, { registry, fetchImpl, wait });
    if (read.why) return { code: 1, line: `npm's ${NPM_PACKAGE}@${version} could not be read (${read.why}): the image is not tagged.` };
    return read.found
      ? { code: 0, line: `npm lists ${NPM_PACKAGE}@${version}: ${image}:${own} is tagged for it.` }
      : { code: 1, line: `npm does not list ${NPM_PACKAGE}@${version}: the image is not tagged, as nothing installs it.` };
  }
  const tags = await readDistTags(NPM_PACKAGE, 'latest', { registry, fetchImpl, wait });
  if (!tags.tags) return { code: 1, line: `npm's dist-tags for ${NPM_PACKAGE} could not be read (${tags.why}): whether its image pulls is unknown.` };
  const latest = tags.tags.latest;
  if (latest === undefined) return { code: 0, line: `npm has no latest ${NPM_PACKAGE}: no image to check.` };
  if (compareVersions(latest, version) > 0) return { code: 0, line: `npm's latest ${NPM_PACKAGE} is ${latest}, newer than ${version}: its own release checks its image.` };
  const pulled = await imagePullable(`v${latest}`, { image, fetchImpl, wait });
  if (pulled.why) return { code: 1, line: `${image}:v${latest}, the image of npm's latest ${NPM_PACKAGE}, could not be read (${pulled.why}).` };
  return pulled.found
    ? { code: 0, line: `${image}:v${latest}, the image of npm's latest ${NPM_PACKAGE}, pulls.` }
    : { code: 1, line: `${image}:v${latest} does not exist, and npm's latest ${NPM_PACKAGE} is ${latest}: an install of it (the launcher's --vps, Docker) fails with "manifest unknown" until that tag is created from its release's two digests.` };
}

if (isMain(import.meta)) {
  const { code, line } = await main(process.argv);
  (code === 0 ? console.log : console.error)(line);
  process.exitCode = code;
}
