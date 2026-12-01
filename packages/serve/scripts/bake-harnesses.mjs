// Lays the CLI harnesses an image runs into the image itself, at its build (the Dockerfile's AGENTRUN_BAKE_HARNESSES):
// each by the same `npm ci` a first use runs (src/harness-install.ts npmInstall), from the lock serve ships, at the pin
// its adapter names, into <root>/<harness>@<version>-<platform>. A server given AGENTRUN_BAKED_HARNESSES=<root> links its
// data's harness folder to that install and fetches nothing at run time.
//   node scripts/bake-harnesses.mjs <root> <harness>[,<harness>...]     claude-agent, codex
import { HARNESS_INSTALLS, bakedDirOf, npmInstall } from "../dist/harness-install.js";
import { claudePins, codexPins } from "../dist/adapters.js";

const PINS = { "claude-agent": claudePins, codex: codexPins };

const [root, list] = process.argv.slice(2);
if (!root || !list) {
  console.error("usage: node scripts/bake-harnesses.mjs <root> <harness>[,<harness>...]");
  process.exit(2);
}
// The build's own environment, without what would turn the install into a link or a refusal.
const env = { ...process.env };
delete env.AGENTRUN_BAKED_HARNESSES;
delete env.AGENTRUN_API_ONLY;
for (const id of list.split(",").map((each) => each.trim()).filter(Boolean)) {
  const entry = HARNESS_INSTALLS[id];
  if (!entry || !PINS[id]) {
    console.error(`bake-harnesses: no harness ${id}; one of ${Object.keys(HARNESS_INSTALLS).join(", ")}`);
    process.exit(1);
  }
  const pins = await PINS[id]();
  const dir = bakedDirOf(root, id, pins);
  await npmInstall(entry, dir, pins, { env });
  console.log(`bake-harnesses: ${entry.package}@${pins.version} for ${pins.platform} in ${dir}`);
}
