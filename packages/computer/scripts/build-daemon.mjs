// `npm run build:daemon`: the daemon as static binaries for Linux, dist/computerd-linux-amd64 and dist/computerd-linux-arm64,
// stamped with the daemon's own version (src/daemon-version.ts), and dist/computerd.json, the source they came from. With
// Go on PATH it builds them, and says when they are not the source or the bytes that file records. Without Go it takes them
// from npm: from the package released as the daemon's version, else from this package's own version, when it holds this
// checkout's daemon (daemon-source.mjs), and says what to do when neither does.
import { execFileSync } from "node:child_process";
import { accessSync, chmodSync, constants, mkdirSync, readFileSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DAEMON_SHA256, DAEMON_SOURCE, DAEMON_VERSION as version } from "../src/daemon-version.ts";
import { ARCHES, adoptPublished, fetchPublished, PACKAGE, sha256Of, sourceDigest, writeRecord } from "./daemon-source.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const dist = join(root, "dist");
const source = sourceDigest(join(root, "daemon"));

function findOnPath(name) {
	for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
		const candidate = join(dir, name);
		try {
			if (statSync(candidate).isFile()) {
				accessSync(candidate, constants.X_OK);
				return candidate;
			}
		} catch {
			// Not in this directory.
		}
	}
	return undefined;
}

function goModVersion() {
	const match = /^go\s+(\S+)/m.exec(readFileSync(join(root, "daemon", "go.mod"), "utf8"));
	return match?.[1];
}

const go = findOnPath("go");
if (go === undefined) {
	const own = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
	const failed = [];
	for (const published of new Set([version, own])) {
		console.log(`build:daemon: go was not found on PATH; taking the daemon from ${PACKAGE}@${published} on npm`);
		let fetched;
		try {
			fetched = fetchPublished(published);
			adoptPublished({ packageDir: fetched.packageDir, published, version, source, sha256: DAEMON_SHA256, dist });
			for (const arch of ARCHES) console.log(`build:daemon: ${join(dist, `computerd-linux-${arch}`)} (${version}, from npm, ${source})`);
			failed.length = 0;
			break;
		} catch (error) {
			failed.push(error);
		} finally {
			fetched?.cleanup();
		}
	}
	for (const error of failed) console.error(`build:daemon: ${error.message}`);
	if (failed.length > 0) {
		const required = goModVersion();
		const goRequirement = required ? `Go ${required} or newer` : "Go";
		console.error(`build:daemon: this build needs ${goRequirement} on PATH (https://go.dev/dl/); install it and run \`pnpm --filter ${PACKAGE} run build:daemon\` again`);
	}
	process.exit(failed.length > 0 ? 1 : 0);
}
mkdirSync(dist, { recursive: true });
for (const arch of ARCHES) {
	const out = join(dist, `computerd-linux-${arch}`);
	// No commit stamped in: the bytes are the source's, the version's and Go's alone.
	execFileSync(go, ["build", "-trimpath", "-buildvcs=false", "-ldflags", `-s -w -X main.version=${version}`, "-o", out, "./cmd/computerd"], {
		cwd: join(root, "daemon"),
		env: { ...process.env, CGO_ENABLED: "0", GOOS: "linux", GOARCH: arch },
		stdio: "inherit",
	});
	// Every computer drops every capability, so its root runs the mounted binary only if everyone may.
	chmodSync(out, 0o755);
	console.log(`build:daemon: ${out} (${statSync(out).size} bytes, ${version})`);
}
writeRecord(dist, version, source);
const built = Object.fromEntries(ARCHES.map((arch) => [arch, sha256Of(join(dist, `computerd-linux-${arch}`))]));
if (source !== DAEMON_SOURCE || ARCHES.some((arch) => built[arch] !== DAEMON_SHA256[arch])) {
	console.warn(`build:daemon: this is not the daemon src/daemon-version.ts records for ${version}. A change to the daemon, its Go version or its build raises DAEMON_VERSION there and, built again, records\n  source ${source}\n${ARCHES.map((arch) => `  ${arch} ${built[arch]}`).join("\n")}`);
}
