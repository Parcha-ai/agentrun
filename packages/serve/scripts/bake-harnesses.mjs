// Lays the CLI harnesses an image runs into the image itself, at its build (the Dockerfile's AGENTRUN_BAKE_HARNESSES):
// each by the same `npm ci` a first use runs (src/harness-install.ts npmInstall), from the lock serve ships, at the pin
// its adapter names, into <root>/<harness>@<version>-<platform>. The build then writes <root> into
// /etc/agentrun/baked-harnesses, root's and read-only (packages/serve/docker/Dockerfile does): the server loads each verified
// install directly, with no link from its data or fetch at run time. Each install is sealed (sealBake) once laid, its
// programs left exec-only, and a server's user checks them by their seal, unread, only under the root that file names.
// AGENTRUN_BAKED_HARNESSES=<root> alone serves an image built before that file, whose programs are readable.
// OpenCode is laid and sealed the same way, from its own lock, and by an image's build alone: no server installs it. Its
// two x64 packages hold one binary, which the install keeps once (about 205 MiB). An API-only server runs OpenCode only
// from here, and only where AGENTRUN_SERVE_HARNESSES names it.
// agy, Muse and Grok Build, each a pinned native release its owner installs (harness-owned.ts), are laid by that same
// checked download (and agy's unpack) into <root>/<id>@<version>-<platform> and sealed with its binary exec-only
// (sealArchiveBake); a server uses that install in place of its data's. Grok's binary is run once to unpack its runtime
// beside it, and its two programs are left readable; only where its pin holds that runtime for the build's platform, and
// the build says so and goes on where it does not. Baked is not served: AGENTRUN_SERVE_HARNESSES still decides whether a
// server runs it.
//   node scripts/bake-harnesses.mjs <root> <harness>[,<harness>...]     claude-agent, codex, opencode, agy, muse, grok
import { HARNESS_INSTALLS, IMAGE_INSTALLS, bakedDirOf, npmInstall, sealBake } from "../dist/harness-install.js";
import { claudePins, codexPins, openCodeInstallPins } from "../dist/adapters.js";
import { AGY } from "../dist/harness-agy.js";
import { GROK } from "../dist/harness-grok.js";
import { MUSE } from "../dist/harness-muse.js";

const PINS = { "claude-agent": claudePins, codex: codexPins, opencode: openCodeInstallPins };
/** The harnesses laid by npm from a lock serve ships, by id. */
const LOCKED = { ...HARNESS_INSTALLS, ...IMAGE_INSTALLS };
/** The harnesses laid from a pinned archive, by id. */
const OWNED = { [AGY.id]: AGY, [MUSE.id]: MUSE, [GROK.id]: GROK };

const [root, list] = process.argv.slice(2);
if (!root || !list) {
  console.error("usage: node scripts/bake-harnesses.mjs <root> <harness>[,<harness>...]");
  process.exit(2);
}
// The build lays its own install regardless of the server's runtime settings.
const env = { ...process.env };
delete env.AGENTRUN_BAKED_HARNESSES;
delete env.AGENTRUN_API_ONLY;
for (const id of list.split(",").map((each) => each.trim()).filter(Boolean)) {
  if (Object.hasOwn(OWNED, id)) {
    // One whose pin holds no release for the build's platform (Grok's, where it pins no runtime) says so and is not laid.
    const why = OWNED[id].unbaked();
    if (why) {
      console.log(`bake-harnesses: ${OWNED[id].label} is not baked: ${why}`);
      continue;
    }
    const { version, platform, at } = await OWNED[id].bake(root, { env });
    console.log(`bake-harnesses: ${OWNED[id].label} ${version} for ${platform} in ${at}`);
    continue;
  }
  const entry = LOCKED[id];
  if (!entry || !PINS[id]) {
    console.error(`bake-harnesses: no harness ${id}; one of ${[...Object.keys(LOCKED), ...Object.keys(OWNED)].join(", ")}`);
    process.exit(1);
  }
  const pins = await PINS[id]();
  const dir = bakedDirOf(root, id, pins);
  // fromImage: false: the build lays the install, so it never looks for one (the image's root file may already name this
  // root, and an install already here is laid again).
  await npmInstall(entry, dir, pins, { env, fromImage: false });
  // Each claim checks the tree and lock digests against this seal before loading from the image.
  await sealBake(entry, dir, pins);
  console.log(`bake-harnesses: ${entry.package}@${pins.version} for ${pins.platform} in ${dir}`);
}
