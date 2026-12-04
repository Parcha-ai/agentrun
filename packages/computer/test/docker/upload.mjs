// The daemon as a hosted provider uploads it, for the live-Docker tests that run the install in a container: the shared
// daemon read (daemonAt, as the provider reads it) of this Docker host's architecture, its sha256 (what the install prints
// once it has unpacked it), and the read's own gzip, the bytes the provider uploads, also kept in a file for `docker cp`
// (a vendor's file API). No gzip of its own: the upload is the read's gzip, so a change there reaches these tests.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { daemonAt } from "../../dist/hosted/provider.js";

let made;

/** { arch, bytes, sha, packed, file }: the daemon, its sha256, the gzip uploaded, and that gzip in a file. Read once a process. */
export function daemonUpload() {
	made ??= (async () => {
		const arch = execFileSync("docker", ["version", "--format", "{{.Server.Arch}}"], { encoding: "utf8" }).trim();
		const read = daemonAt(fileURLToPath(new URL(`../../dist/computerd-linux-${arch}`, import.meta.url)));
		const packed = await read.gz();
		const dir = mkdtempSync(join(tmpdir(), "computerd-upload-"));
		process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
		const file = join(dir, "computerd.gz");
		writeFileSync(file, packed);
		return { arch, bytes: read.daemon, sha: read.sha256, packed, file };
	})();
	return made;
}
