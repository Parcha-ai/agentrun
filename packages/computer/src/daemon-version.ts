// The Linux daemon's own version, the source it stands for and the bytes that source builds to: one record, which the
// daemon's build stamps and is checked against (scripts/build-daemon.mjs), and which every provider that runs the daemon
// holds a computer's hello to. It is apart from the package's version, so releases with the same daemon source ship the same
// bytes. A computer that fetches the daemon from a server runs it only at the sha256 its runner expects, so a server and a
// runner on two such releases accept each other's daemon.
//
// A change to the daemon's source raises DAEMON_VERSION, above every version it had, and records the new source and bytes
// here; scripts/check-daemon-version.mjs holds a pull request to that. `npm run build:daemon` prints the values to record.

/** What the daemon reports in its hello, and prints for `computerd version`. */
export const DAEMON_VERSION = "0.1.0-beta.1490";

/** The digest of the source that version is built from (scripts/daemon-source.mjs, sourceDigest). */
export const DAEMON_SOURCE = "sha256:561b041757c9fec992a9704d4cac2b69f33b555ca2dbdbe22283668db4495450";

/** The sha256 of dist/computerd-linux-<arch>, built with the Go version daemon/go.mod names. */
export const DAEMON_SHA256 = {
	amd64: "afeb4c4946fc79f9e38ea348a2463dd04305c390f470b6713f241f1e0b983c3d",
	arm64: "735319530e60bbb8205b7c7d8045977b4c9c9e84e2e069e9684fd45408ffe814",
} as const;
