// The Linux daemon's own version, the source it stands for and the bytes that source builds to: one record, which the
// daemon's build stamps and is checked against (scripts/build-daemon.mjs), and which every provider that runs the daemon
// holds a computer's hello to. It is apart from the package's version, so releases with the same daemon source ship the same
// bytes. A computer that fetches the daemon from a server runs it only at the sha256 its runner expects, so a server and a
// runner on two such releases accept each other's daemon.
//
// A change to the daemon's source raises DAEMON_VERSION, above every version it had, and records the new source and bytes
// here; scripts/check-daemon-version.mjs holds a pull request to that. `npm run build:daemon` prints the values to record.

/** What the daemon reports in its hello, and prints for `computerd version`. */
export const DAEMON_VERSION = "0.1.0-beta.1300";

/** The digest of the source that version is built from (scripts/daemon-source.mjs, sourceDigest). */
export const DAEMON_SOURCE = "sha256:f35ea4764c298f4c1baa3aee481a8c8585d5f68fdfb27c822756851a6d2f27b6";

/** The sha256 of dist/computerd-linux-<arch>, built with the Go version daemon/go.mod names. */
export const DAEMON_SHA256 = {
	amd64: "e83ee8b403dfc9a720c1d9a7bb3774b302ea092f11b6466330fcfb2e3a28bb97",
	arm64: "1a62c2224639e1cab96a6c2029ea8b919c78a478f202ce3ad05ef6253dd30773",
} as const;
