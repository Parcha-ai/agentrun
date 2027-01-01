// The Linux daemon's own version, the source it stands for and the bytes that source builds to: one record, which the
// daemon's build stamps and is checked against (scripts/build-daemon.mjs), and which every provider that runs the daemon
// holds a computer's hello to. It is apart from the package's version, so releases with the same daemon source ship the same
// bytes. A computer that fetches the daemon from a server runs it only at the sha256 its runner expects, so a server and a
// runner on two such releases accept each other's daemon.
//
// A change to the daemon's source raises DAEMON_VERSION, above every version it had, and records the new source and bytes
// here; scripts/check-daemon-version.mjs holds a pull request to that. `npm run build:daemon` prints the values to record.

/** What the daemon reports in its hello, and prints for `computerd version`. */
export const DAEMON_VERSION = "0.1.0-beta.1646";

/** The digest of the source that version is built from (scripts/daemon-source.mjs, sourceDigest). */
export const DAEMON_SOURCE = "sha256:8f3c1981c7d3a432c9b3605aa461816f00d7127713da4c0b5bcbcf59cd274cff";

/** The sha256 of dist/computerd-linux-<arch>, built with the Go version daemon/go.mod names. */
export const DAEMON_SHA256 = {
	amd64: "421493f0e32dca7614560e8e24f799ad11934c8d5dd48e69aa0afa04d3b34de0",
	arm64: "0f2ea33bf64eaece036b5021b59524563df88e5b62f0741f21e3d0c7140d4de8",
} as const;
