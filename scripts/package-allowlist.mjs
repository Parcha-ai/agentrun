import { readdirSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectorFiles } from '../packages/agentrun/scripts/pack-stage.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Every file of the template packages the server ships: the server checks each package whole at its start
// (src/templates.ts readPackage), so what ships under templates/ is what the repository holds there.
function templateFiles() {
  const root = new URL('../packages/serve/templates/', import.meta.url);
  return readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => `package/templates/${relative(fileURLToPath(root), join(entry.parentPath, entry.name)).split(sep).join('/')}`).sort();
}

// Files beyond the common allowlist, by package. The browser package ships the provenance files of what it vendors (the Stagehand facade, and
// Browser Use Pi's snapshot and actions behind the raw-CDP driver) beside the compiled copies, so a reader of the tarball can check what was
// copied; no other package may carry them.
// An npm copy of the shared worker is reviewed under its canonical source path.
export const observerSources = new Map((await connectorFiles(join(root, 'packages/agentrun')))
  .map(([name, source]) => [`package/connector/${name}`, relative(root, source)]));
export const observerFiles = ['package/lib/connect.mjs', 'package/lib/connect-bootstrap.py', ...observerSources.keys()];
export const allowedExtraFiles = {
  'pi-browser': ['package/src/vendor/stagehand-facade/UPSTREAM.json', 'package/src/vendor/browser-use-pi/UPSTREAM.json'],
  // The harness seam ships the provenance of the code it copies from vercel-labs/durable-harness (upstream-attribution.mjs),
  // and OpenAI's o200k_base vocabulary, unchanged, with its licenses (src/host/o200k.ts reads it to count input tokens).
  'run-adapters': ['package/vendor/durable-harness/UPSTREAM.json', 'package/vendor/o200k/o200k_base.tiktoken', 'package/vendor/o200k/LICENSE'],
  'run-adapters-claude-agent': ['package/vendor/durable-harness/UPSTREAM.json'],
  'run-adapters-codex': ['package/vendor/durable-harness/UPSTREAM.json'],
  // The ACP adapter reads Goose's and Cursor's recipes from its own folder (src/goose.ts recipeFile) and starts its stdio MCP
  // bridge by path (src/harness.ts STDIO_BRIDGE). Its ./testing export starts the fake ACP agent by path (src/testing.ts
  // FAKE_ACP_AGENT). The recipes it ships by name are files too (src/bundled.ts bundledRecipePath).
  'run-adapters-acp': ['package/recipes/goose.json', 'package/recipes/cursor.json', 'package/recipes/agy.json', 'package/recipes/muse.json', 'package/recipes/grok.json', 'package/recipes/bundled/antigravity.json', 'package/dist/host/mcp-stdio.js', 'package/dist/facts.js', 'package/testing/fake-acp-agent.mjs'],
  // The server's bin is its launcher, which hands the server its secrets over a pipe (launcher/agentrun-serve).
  // And the locks the CLI harnesses' first use installs by (src/harness-install.ts): each the package.json it locks and
  // npm's lock, metadata naming the package at its pin and every package of its tree by sha512, never the CLI itself.
  // And the template packages it ships, which it reads at its start (src/templates.ts), with their format (templates/README.md).
  // And the two subpaths a harness's author imports (HARNESS.md): the module's types and the conformance suite; and the
  // front-matter reader `agentrun deploy` imports to find what of a folder its package holds, and the GitHub package reader
  // `agentrun template install` imports for a server that takes uploads only.
  serve: ['package/launcher/agentrun-serve', 'package/dist/harness-module.js', 'package/dist/harness-module.d.ts', 'package/dist/conformance.js', 'package/dist/conformance.d.ts', 'package/dist/manifest.js', 'package/dist/manifest.d.ts', 'package/dist/template-source.js', 'package/dist/template-source.d.ts','package/harnesses/claude-agent/package.json', 'package/harnesses/claude-agent/package-lock.json', 'package/harnesses/codex/package.json', 'package/harnesses/codex/package-lock.json', 'package/harnesses/opencode/package.json', 'package/harnesses/opencode/package-lock.json', ...templateFiles()],
  // `npx @parcha/agentrun` is a command, not a library: its bin and the module the bin loads (with the server package's name, serve-package.mjs), plain JavaScript with no build,
  // and the API's CLI with its command table generated from the server's OpenAPI document (scripts/generate-clients.mjs),
  // the list of its hand-written commands (local.mjs), its wait-and-follow module (follow.mjs), the commands that read a secret from stdin (login.mjs), its skill's
  // installer (skill.mjs), its template package check (template.mjs), its user service (service.mjs), its --public-url check (public-url.mjs) and its tailnet
  // step (tailscale.mjs), its launcher for the Slack bridge (slack.mjs), and the installer that brings its own Node (install.sh), which `agentrun service upgrade` runs.
  // The computer package ships its image recipe for remote computers with an Archil mount: the root helper, whose sha256
  // the provider reads at run time to check an image (src/mount-archil.ts), its Dockerfile and install.sh (the build's
  // steps, which a vendor that builds in its own account runs), and the scripts that build it
  // as a Daytona snapshot, a Modal image or an E2B template, and the recipe's hash with its types (dist/box-image.js names
  // the published image by it, which Agent37 registers as a template). And the media image's recipe (media/Dockerfile),
  // which an operator builds for a Docker box that renders video, and the documents image's (documents/Dockerfile and its
  // layer documents.sh, which build-daytona.py --documents runs on the box image too), for one that writes Office files.
  // And the dev box image's recipe (box/dev), whose hash names the dev image an Archil sandbox with image "dev" starts from.
  // And the listed browser's image recipe (browser/) with its hash's types, whose programs are the package's own
  // dist/listed-browser (dist/browser-image.js names the published image by that hash).
  computer: ['package/media/Dockerfile', 'package/documents/Dockerfile', 'package/documents/documents.sh', 'package/browser/Dockerfile', 'package/browser/install.sh', 'package/browser/recipe.mjs', 'package/browser/recipe.d.mts', 'package/browser/licenses.json', 'package/box/agentrun-archil', 'package/box/Dockerfile', 'package/box/install.sh', 'package/box/build-daytona.py', 'package/box/build-modal.py', 'package/box/build-e2b.mjs', 'package/box/recipe.mjs', 'package/box/recipe.d.mts', 'package/box/README.md', 'package/box/dev/Dockerfile', 'package/box/dev/install-dev.sh', 'package/box/dev/agentrun-dev-services', 'package/box/dev/licenses.json', 'package/box/op'],
  agentrun: [...observerFiles, 'package/bin/agentrun.mjs', 'package/lib/start.mjs', 'package/lib/serve-package.mjs', 'package/lib/cli.mjs', 'package/lib/local.mjs', 'package/lib/follow.mjs', 'package/lib/commands.generated.mjs', 'package/lib/login.mjs', 'package/lib/https-proxy.mjs', 'package/lib/device.mjs', 'package/lib/skill.mjs', 'package/lib/template.mjs', 'package/lib/export.mjs', 'package/lib/share.mjs', 'package/lib/service.mjs', 'package/lib/tailscale.mjs', 'package/lib/harness.mjs', 'package/lib/public-url.mjs', 'package/lib/doctor.mjs', 'package/lib/deploy.mjs', 'package/lib/target.mjs', 'package/lib/tools.mjs', 'package/lib/own.mjs', 'package/lib/race.mjs', 'package/lib/team.mjs', 'package/lib/codex.mjs', 'package/lib/codex-gap.mjs', 'package/lib/codex-pin.mjs', 'package/lib/pin.mjs', 'package/lib/claude.mjs', 'package/lib/claude-shim.mjs', 'package/lib/pane.mjs', 'package/lib/pi-tui.mjs', 'package/lib/pi.mjs', 'package/lib/grok.mjs', 'package/lib/grok-leader.mjs', 'package/lib/muse.mjs', 'package/lib/muse-host.mjs', 'package/lib/tui-guard.mjs', 'package/lib/run-line.mjs', 'package/lib/run-tui.mjs', 'package/lib/slack.mjs', 'package/lib/pty-pane.mjs', 'package/lib/panes.mjs', 'package/install.sh'],
};
