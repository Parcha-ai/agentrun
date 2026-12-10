// The pinned Codex as an image lays it out for the code-mode host's jail: in its package's layout, the wrapper where
// Codex looks for its host first, and Codex, the wrapper, the real host and the jail each beyond the run user's reach
// (src/host-jail.ts replaceableBy), or the adapter refuses a code-mode session under `required`. CI's runas job lays
// one out as root under /agentrun-codex and names it (CODEX_BIN, AGENTRUN_SCRIPT_JAIL_PATH). A checkout's own Codex is the run
// user's, so the tests that need this one skip there, or fail with AGENTRUN_CODEX_REQUIRE_JAIL=1.
import { realpathSync } from 'node:fs';
import { hostWrapperOf, isHostWrapper, replaceableBy } from '../dist/host-jail.js';

/** Codex at `codexPath` with the jail at `jail`, laid out so: its real path, its real host's and its wrapper's; or why not. */
export function trustedCodex(codexPath, jail) {
  let codex;
  try {
    codex = realpathSync(codexPath);
  } catch (error) {
    return { why: `no Codex at ${codexPath}: ${error.code}` };
  }
  const at = hostWrapperOf(codex);
  if (!at) return { why: `Codex at ${codex} is in no package's layout` };
  if (!isHostWrapper(at.wrapper)) return { why: `no wrapper at ${at.wrapper}` };
  for (const [what, path] of [['Codex', codexPath], ['the wrapper', at.wrapper], ['the real host', at.host], ['the jail', jail]]) {
    const reach = replaceableBy(path);
    if (reach) return { why: `the run user could change ${what}: ${reach} (CI lays out one it can't, as root, under /agentrun-codex)` };
  }
  return { codex, real: at.host, wrapper: at.wrapper };
}
