// The Linux daemon's own version, the source it stands for and the bytes that source builds to: one record, which the
// daemon's build stamps and is checked against (scripts/build-daemon.mjs), and which every provider that runs the daemon
// holds a computer's hello to. It is apart from the package's version, so releases with the same daemon source ship the same
// bytes. A computer that fetches the daemon from a server runs it only at the sha256 its runner expects, so a server and a
// runner on two such releases accept each other's daemon.
//
// A change to the daemon's source raises DAEMON_VERSION, above every version it had, and records the new source and bytes
// here; scripts/check-daemon-version.mjs holds a pull request to that. `npm run build:daemon` prints the values to record.

/** What the daemon reports in its hello, and prints for `computerd version`. */
export const DAEMON_VERSION = "0.1.0-beta.1643";

/** The digest of the source that version is built from (scripts/daemon-source.mjs, sourceDigest). */
export const DAEMON_SOURCE = "sha256:b7cbf7e5cc74f735394495ce8792e2e01bf08449e44e8187ee55c26d3ffd1d73";

/** The sha256 of dist/computerd-linux-<arch>, built with the Go version daemon/go.mod names. */
export const DAEMON_SHA256 = {
	amd64: "add9cd6dab10eff7eb6dfdda7a0dcc0a612e8ceac0100bc2f1d31fdcb0625d45",
	arm64: "326a75df6e6b4703d1ed35b7af56602ace9a30f306661e8435d0680380467dfc",
} as const;
