// CI's check of the Codex it lays out for the jailed suite (.github/workflows/ci.yml, runas): run as the run user, the
// uid the suite runs Codex under, it says that uid, then that Codex, its host's wrapper, its real host and the jail are
// each root's in every folder up to /, along the path as named and along its real path, and that replaceableBy
// (src/host-jail.ts) finds none of them in the run user's reach. Any miss fails it, in words, before the suite runs.
//
//   node test/trusted-layout-check.mjs <codex> <jail> [<root's folder>...]
//
// Each extra folder (the trust rows' /agentrun-trust-rows) is checked root's up to / too.
import { lstatSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, resolve } from 'node:path';
import { hostWrapperOf, replaceableBy } from '../dist/host-jail.js';

const [codex, jail, ...folders] = process.argv.slice(2);
if (!codex || !jail) {
  console.error('usage: node test/trusted-layout-check.mjs <codex> <jail> [<root\'s folder>...]');
  process.exit(2);
}
const uid = process.getuid();
console.log(`the run user: ${userInfo().username} (uid ${uid}, gid ${process.getgid()})`);

/** The path and every folder above it, to /. */
const chain = (path) => {
  const out = [];
  for (let at = resolve(path); ; at = dirname(at)) {
    out.push(at);
    if (at === '/') return out;
  }
};

const misses = [];
const at = hostWrapperOf(realpathSync(codex));
if (!at) misses.push(`${codex} is in no package's layout`);
const files = [['Codex', codex], ...(at ? [['its host\'s wrapper', at.wrapper], ['its real host', at.host]] : []), ['the jail', jail]];
for (const [what, path] of files) {
  const reach = replaceableBy(path, uid);
  if (reach) misses.push(`the run user could change ${what}: ${reach}`);
}
for (const path of [...files.flatMap(([, path]) => [path, realpathSync(path)]), ...folders]) {
  for (const component of chain(path)) {
    const st = lstatSync(component);
    if (st.uid !== 0) misses.push(`${component} is uid ${st.uid}'s, not root's`);
  }
}
for (const [what, path] of files) console.log(`${what}: ${path}${realpathSync(path) === path ? '' : ` (${realpathSync(path)})`}`);
if (misses.length) {
  for (const miss of [...new Set(misses)]) console.error(miss);
  process.exit(1);
}
console.log(`root's up to /, and beyond uid ${uid}'s reach: Codex, its host's wrapper, its real host and the jail${folders.length ? `; root's up to /: ${folders.join(', ')}` : ''}`);
