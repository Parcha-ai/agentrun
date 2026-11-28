// EXPERIMENTAL (runner/codex-attach.ts): build an E2B template for `agentrun codex` sessions, with the host's own e2b
// SDK (the root devDependency the lock pins) and its key in E2B_API_KEY, and print its name. Name it in
// AGENTRUN_E2B_TEMPLATE and every E2B computer starts from it in place of the box template.
//
//   E2B_API_KEY=... node packages/serve/scripts/build-e2b-codex.mjs      # after npm run build
//
// It is the box template (the computer package's boxE2bTemplate: Archil's client, the desktop) with two additions:
// - The pinned Codex (ATTACH_CODEX_VERSION, its linux-x64 package held to ATTACH_CODEX_INTEGRITY) unpacked under
//   BAKED_CODEX/<version>/package, which a session's box script runs in place of fetching it (boxCodexScript).
// - A service that reads that binary once in each box resumed from the template. E2B resumes a box from the template's
//   memory snapshot with its page cache dropped, and loads the template's disk lazily, so the first exec of the 321 MB
//   binary would page it in during the session's first request (seconds). The service waits until envd writes a new
//   sandbox id (a resumed box, never the build itself), then reads the binary at idle I/O priority while the server sets
//   the box up.
// The name is agentrun-codex-<version>-<the box recipe's hash>: a new Codex pin or box recipe is a new template.
// A repository script: both packages built (npm run build), each read from its own dist.
import { boxE2bTemplate, boxRecipeHash } from "../../computer/dist/box-image.js";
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
const name = `agentrun-codex-${version.replace(/\./g, "-")}-${boxRecipeHash()}`;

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
exec cat ${binary} > /dev/null
`;
const unit = `[Unit]
Description=Read the baked Codex once in each resumed box, so its first exec finds it in the page cache
[Service]
Type=simple
Nice=10
IOSchedulingClass=idle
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

const base = boxE2bTemplate();
console.error(`build-e2b-codex: template ${name} from ${base}`);
const template = Template().fromTemplate(base).setUser("root").runCmd(`bash -c '${unpack.replace(/'/g, `'\\''`)}'`).runCmd(service);
await Template.build(template, name, { cpuCount: 2, memoryMB: 4096, onBuildLogs: (entry) => console.error(String(entry?.message ?? entry)) });
console.log(`template=${name}`);
