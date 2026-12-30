// The Linux daemon's own version, the source it stands for and the bytes that source builds to: one record, which the
// daemon's build stamps and is checked against (scripts/build-daemon.mjs), and which every provider that runs the daemon
// holds a computer's hello to. It is apart from the package's version, so releases with the same daemon source ship the same
// bytes. A computer that fetches the daemon from a server runs it only at the sha256 its runner expects, so a server and a
// runner on two such releases accept each other's daemon.
//
// A change to the daemon's source raises DAEMON_VERSION, above every version it had, and records the new source and bytes
// here; scripts/check-daemon-version.mjs holds a pull request to that. `npm run build:daemon` prints the values to record.

/** What the daemon reports in its hello, and prints for `computerd version`. */
export const DAEMON_VERSION = "0.1.0-beta.1640";

/** The digest of the source that version is built from (scripts/daemon-source.mjs, sourceDigest). */
export const DAEMON_SOURCE = "sha256:8776e273e2c83784089d22ea2b685c15542817f1ccf718e67915cc2df6f7352f";

/** The sha256 of dist/computerd-linux-<arch>, built with the Go version daemon/go.mod names. */
export const DAEMON_SHA256 = {
	amd64: "64c4c2b240c10ce34bf1dec155c4647601b6fc2a408998e600eff7c879c971ee",
	arm64: "3c0a4fd5ab799e90ae4fe32e79dcc41a90337b1a9202141e8842d038257f269d",
} as const;
