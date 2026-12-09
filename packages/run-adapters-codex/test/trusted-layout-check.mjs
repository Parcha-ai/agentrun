// CI's check of the Codex it lays out for the jailed suite (.github/workflows/ci.yml, runas): run as the run user, the
// uid the suite runs Codex under, it says that uid, then walks Codex, its host's wrapper, its real host and the jail
// link by link (walkBeyond, src/host-jail.ts, as the adapter walks them): none may be in the run user's reach, and every
// entry on every hop, each folder and each link, must be root's. Any miss fails it, in words, before the suite runs.
//
//   node test/trusted-layout-check.mjs <codex> <jail> [<path>...]
//
// Each extra path (the trust rows' /agentrun-trust-rows, the wrapperless copy, the link chains to the jail) is walked
// and checked root's on every hop too.
import { lstatSync } from 'node:fs';
import { userInfo } from 'node:os';
import { hostWrapperOf, walkBeyond } from '../dist/host-jail.js';

const [codex, jail, ...more] = process.argv.slice(2);
if (!codex || !jail) {
  console.error('usage: node test/trusted-layout-check.mjs <codex> <jail> [<path>...]');
  process.exit(2);
}
const uid = process.getuid();
console.log(`the run user: ${userInfo().username} (uid ${uid}, gid ${process.getgid()})`);

const misses = [];
/** The walk of `path`, its real path, after checking every entry on its way is root's; undefined on a miss. */
const walked = (what, path) => {
  const walk = walkBeyond(path, uid);
  if ('why' in walk) {
    misses.push(`the run user could change ${what}: ${walk.why}`);
    return undefined;
  }
  for (const entry of walk.entries) {
    const owner = lstatSync(entry).uid;
    if (owner !== 0) misses.push(`${entry}, on the way to ${path}, is uid ${owner}'s, not root's`);
  }
  const links = walk.entries.filter((entry) => lstatSync(entry).isSymbolicLink());
  console.log(`${what}: ${path}${walk.real === path ? '' : ` -> ${walk.real}`} (${walk.entries.length} entries${links.length ? `, through ${links.join(', ')}` : ''})`);
  return walk.real;
};

const real = walked('Codex', codex);
const at = real ? hostWrapperOf(real) : undefined;
if (real && !at) misses.push(`${codex} is in no package's layout`);
if (at) {
  walked('its host\'s wrapper', at.wrapper);
  walked('its real host', at.host);
}
walked('the jail', jail);
for (const path of more) walked(path, path);
if (misses.length) {
  for (const miss of [...new Set(misses)]) console.error(miss);
  process.exit(1);
}
console.log(`root's on every hop, and beyond uid ${uid}'s reach: Codex, its host's wrapper, its real host and the jail${more.length ? `; root's on every hop: ${more.join(', ')}` : ''}`);
