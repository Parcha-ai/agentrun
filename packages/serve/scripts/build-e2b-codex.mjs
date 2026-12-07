// EXPERIMENTAL (runner/codex-attach.ts): build an E2B template for `agentrun codex` sessions, with the host's own e2b
// SDK (the root devDependency the lock pins) and its key in E2B_API_KEY, and print its name. Name it in
// AGENTRUN_E2B_TEMPLATE and every E2B computer starts from it in place of the box template.
//
//   E2B_API_KEY=... node packages/serve/scripts/build-e2b-codex.mjs      # after npm run build
//
// It is the box template (the computer package's boxE2bTemplate: Archil's client, the desktop) with three additions:
// - This build's computerd as BAKED_DAEMON_DIR/computerd-<sha256>, root's, which create stages in place of uploading it
//   (the hosted provider's bakedDaemon). Install holds it to the same sha256 as an upload; another build uploads its own.
// - The pinned Codex (ATTACH_CODEX_VERSION, its linux-x64 package held to ATTACH_CODEX_INTEGRITY) unpacked under
//   BAKED_CODEX/<version>/package, which a session's box script runs in place of fetching it (boxCodexScript).
// - A service that reads what the box runs first, once in each box resumed from the template. E2B resumes a box from the
//   template's memory snapshot with its page cache dropped, and loads the template's disk lazily, so the first exec of a
//   big binary pages it in then: Archil's 52 MB client cost the mount's preflight about a second, and the 321 MB Codex
//   would cost the session's first request seconds. The service waits until envd writes a new sandbox id (a resumed box,
//   never the build itself), then reads Archil's client, its helper, the baked computerd and the Codex binary, each as
//   eight reads at once: in a new box one `cat` of Codex took about 4.2 s, eight reads of it beside Archil's about 0.7 s.
// The name is agentrun-codex-<version>-<the box recipe's hash>-<the daemon's sha256, 12 hex>-<this script's additions'
// hash, 8 hex>: a new Codex pin, box recipe, daemon or service is a new template.
// A repository script: both packages built (npm run build), each read from its own dist.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { boxE2bTemplate, boxRecipeHash } from "../../computer/dist/box-image.js";
import { hostedDaemonPath } from "../../computer/dist/hosted/provider.js";
import { BAKED_DAEMON_DIR } from "../../computer/dist/hosted/scripts.js";
import { ARCHIL_HELPER } from "../../computer/dist/mount-archil.js";
import { ATTACH_CODEX_INTEGRITY, ATTACH_CODEX_VERSION, BAKED_CODEX } from "../dist/runner/codex-attach.js";

if (!process.env.E2B_API_KEY) {
	console.error("build-e2b-codex: set E2B_API_KEY to the key of the E2B team the template is built in");
	process.exit(2);
}
/** The host's own SDK, as the E2B provider takes it: by a name that is not a literal, never this package's dependency. */
const E2B_PACKAGE = "e2b";
const { Template } = await import(E2B_PACKAGE).catch(() => {
	console.error(`build-e2b-codex: the ${E2B_PACKAGE} package is not installed: run npm ci at the repository root (it is a root devDependency there)`);
	process.exit(2);
});

const version = ATTACH_CODEX_VERSION;
const pin = ATTACH_CODEX_INTEGRITY["@openai/codex-linux-x64"];
const folder = `${BAKED_CODEX}/${version}`;
const binary = `${folder}/package/vendor/x86_64-unknown-linux-musl/bin/codex`;
const daemonPath = hostedDaemonPath("amd64");
const daemonSha = createHash("sha256").update(readFileSync(daemonPath)).digest("hex");
const baked = `${BAKED_DAEMON_DIR}/computerd-${daemonSha}`;

// The package by its pinned integrity, or no template: npm pack's own record of what it fetched is checked first.
const unpack = [
	"set -eu",
	`mkdir -p ${folder} && cd ${folder}`,
	`npm pack --silent --json @openai/codex@${version}-linux-x64 > pack.json`,
	`got=$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync("pack.json","utf8"))[0].integrity)')`,
	`[ "$got" = "${pin}" ] || { echo "not the pinned package: $got" >&2; exit 4; }`,
	"tar -xzf ./*.tgz && rm -f ./*.tgz pack.json",
	`chmod -R a+rX ${BAKED_CODEX}`,
	`${binary} --version`,
].join("\n");
const warm = `#!/bin/sh
f=/run/e2b/.E2B_SANDBOX_ID
first=$(cat "$f" 2>/dev/null)
while :; do now=$(cat "$f" 2>/dev/null); [ -n "$now" ] && [ "$now" != "$first" ] && break; sleep 0.2; done
# Each file as 8 reads at once: one reader of the lazily loaded disk gets about 90 MB/s, eight several times that.
warm() { s=$(stat -c %s "$1") || return; c=$((s / 8 / 1048576 + 1)); for i in 0 1 2 3 4 5 6 7; do dd if="$1" of=/dev/null bs=1M skip=$((i * c)) count=$c status=none & done; }
warm /usr/bin/archil; warm ${ARCHIL_HELPER}; warm ${baked}; warm ${binary}
wait
`;
const unit = `[Unit]
Description=Read Archil's client, computerd and the baked Codex once in each resumed box, so their first execs find them in the page cache
[Service]
Type=simple
ExecStart=/usr/local/bin/agentrun-codex-warm
[Install]
WantedBy=multi-user.target
`;
const b64 = (text) => Buffer.from(text).toString("base64");
const service = [
	`echo ${b64(warm)} | base64 -d > /usr/local/bin/agentrun-codex-warm && chmod 755 /usr/local/bin/agentrun-codex-warm`,
	`echo ${b64(unit)} | base64 -d > /etc/systemd/system/agentrun-codex-warm.service`,
	"mkdir -p /etc/systemd/system/multi-user.target.wants",
	"ln -sf /etc/systemd/system/agentrun-codex-warm.service /etc/systemd/system/multi-user.target.wants/agentrun-codex-warm.service",
].join(" && ");

// What this script adds past the Codex pin and the daemon (the unpack, the service), 8 hex: a changed one is a new name.
const own = createHash("sha256").update([unpack, warm, unit].join("\0")).digest("hex").slice(0, 8);
const name = `agentrun-codex-${version.replace(/\./g, "-")}-${boxRecipeHash()}-${daemonSha.slice(0, 12)}-${own}`;
const base = boxE2bTemplate();
console.error(`build-e2b-codex: template ${name} from ${base}`);
// The daemon root's alone, its folder too, and read back as the sha256 it was named by.
const daemon = `chown -R 0:0 ${BAKED_DAEMON_DIR} && chmod 0755 ${BAKED_DAEMON_DIR} ${baked} && [ "$(sha256sum ${baked} | cut -c1-64)" = ${daemonSha} ]`;
const template = Template({ fileContextPath: dirname(daemonPath) })
	.fromTemplate(base)
	.setUser("root")
	.copy(basename(daemonPath), baked, { mode: 0o755 })
	.runCmd(daemon)
	.runCmd(`bash -c '${unpack.replace(/'/g, `'\\''`)}'`)
	.runCmd(service);
await Template.build(template, name, { cpuCount: 2, memoryMB: 4096, onBuildLogs: (entry) => console.error(String(entry?.message ?? entry)) });
console.log(`template=${name}`);
