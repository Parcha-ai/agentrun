// docker/start.sh's hands for the launcher's secrets: node reads, sorts and writes them, so that no program but node
// and sh ever holds one or a pipe that carries one. In the image both are root's and 0711, and another process of
// their uid reads none of their descriptors or memory (dumpable-check.mjs); every other program is readable there.
// A shell variable holds no NUL, so start.sh keeps the secrets as base64, which no command line ever carries.
//
//   node secrets-hand.mjs read LEN     LEN bytes from stdin (the launcher's pipe), as base64 on stdout; exits 1, saying
//                                      how many came, when stdin ends first
//   node secrets-hand.mjs drop NAME... base64 NAME=VALUE NUL pairs on stdin, less each pair of a NAME, as base64
//   node secrets-hand.mjs write        base64 on stdin, its bytes on stdout (a secrets pipe)
import { readSync, writeSync } from "node:fs";

const [mode, ...rest] = process.argv.slice(2);

/** Up to `limit` bytes from stdin, or all of it. */
function stdin(limit = Infinity) {
  const chunks = [];
  let got = 0;
  for (;;) {
    const chunk = Buffer.alloc(Math.min(65_536, limit - got));
    if (chunk.length === 0) break;
    const n = readSync(0, chunk, 0, chunk.length, null);
    if (n === 0) break;
    chunks.push(chunk.subarray(0, n));
    got += n;
  }
  return Buffer.concat(chunks, got);
}

function stdout(bytes) {
  for (let at = 0; at < bytes.length; ) at += writeSync(1, bytes, at, bytes.length - at);
}

if (mode === "read" && rest.length === 1 && /^\d+$/.test(rest[0])) {
  const length = Number(rest[0]);
  const bytes = stdin(length);
  if (bytes.length !== length) {
    process.stderr.write(`agentrun-serve: the launcher's pipe ended after ${bytes.length} of ${length} bytes\n`);
    process.exit(1);
  }
  stdout(Buffer.from(bytes.toString("base64")));
} else if (mode === "drop") {
  const names = new Set(rest);
  const bytes = Buffer.from(stdin().toString("latin1"), "base64");
  const kept = [];
  for (let at = 0; at < bytes.length; ) {
    let end = bytes.indexOf(0, at);
    if (end < 0) end = bytes.length - 1;
    const pair = bytes.subarray(at, end + 1);
    const equals = pair.indexOf(0x3d);
    if (!names.has(pair.subarray(0, equals < 0 ? pair.length : equals).toString("latin1"))) kept.push(pair);
    at = end + 1;
  }
  stdout(Buffer.from(Buffer.concat(kept).toString("base64")));
} else if (mode === "write" && rest.length === 0) {
  stdout(Buffer.from(stdin().toString("latin1"), "base64"));
} else {
  process.stderr.write("usage: secrets-hand.mjs read LEN | drop NAME... | write\n");
  process.exit(2);
}
