// The image starts node, sh (dash) and tini non-dumpable: each is root's and 0711, so its user may execute it and not
// read it, and the kernel refuses another process of that uid its environment, descriptors, maps and memory. The
// Dockerfile sets that as its last change to the three files, then runs docker/dumpable-check.mjs as node, and the build
// fails unless each one refuses it. Here the check is run against a program its user can read (this Node), which it must
// refuse, and the Dockerfile is read for the change and the check's place.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const CHECK = fileURLToPath(new URL("../docker/dumpable-check.mjs", import.meta.url));
const DOCKERFILE = new URL("../docker/Dockerfile", import.meta.url);
const PROGRAMS = ["/usr/local/bin/node", "/usr/bin/dash", "/usr/bin/tini"];

test("the dumpable check fails a program its user can read, naming each entry another process of its uid reads, and reads its control", { skip: process.platform !== "linux" && "/proc is Linux's", timeout: 60_000 }, () => {
  const run = spawnSync(process.execPath, [CHECK, process.execPath], { encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
  assert.equal(run.status, 1, `${run.stdout}${run.stderr}`);
  const lines = run.stderr.trim().split("\n");
  assert.ok(lines.includes(`dumpable check: FAIL ${process.execPath} is readable by uid ${process.getuid()}, so a process of that uid starts it dumpable`), run.stderr);
  for (const entry of ["environ", "fd", "maps"]) {
    assert.ok(lines.includes(`dumpable check: FAIL ${process.execPath}'s process gives its ${entry} to another process of its uid (read)`), `${entry}: ${run.stderr}`);
  }
  assert.ok(!run.stderr.includes("the control"), `the control, a readable program, is read: ${run.stderr}`);
});

test("the image makes node, sh and tini root's and 0711 after its last change to them, and its build runs the dumpable check on those three as node", async () => {
  const dockerfile = await readFile(DOCKERFILE, "utf8");
  const final = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
  const at = final.indexOf("RUN chown root:root /usr/local/bin/node /usr/bin/dash /usr/bin/tini");
  assert.ok(at > 0, "the final stage gives node, dash and tini to root");
  // The whole RUN: its lines up to the first that does not continue.
  const lines = final.slice(at).split("\n");
  const run = lines.slice(0, lines.findIndex((line) => !line.endsWith("\\")) + 1).join("\n");
  assert.match(run, /&& chmod 0711 \/usr\/local\/bin\/node \/usr\/bin\/dash \/usr\/bin\/tini \\/, "and makes each 0711");
  assert.match(run, /&& \[ "\$\(readlink -f \/bin\/sh\)" = \/usr\/bin\/dash \]/, "sh is dash");
  assert.match(run, /&& setpriv --reuid=node --regid=node --init-groups node \/opt\/agentrun\/packages\/serve\/docker\/dumpable-check\.mjs$/, "the check runs as node, on its own list");
  // Nothing after it writes one of the three: no COPY into /usr/local or /usr/bin, no apt-get, no other chmod or chown.
  const after = final.slice(at + run.length);
  for (const line of after.split("\n").filter((l) => /^(COPY|ADD|RUN)\b/.test(l))) {
    assert.doesNotMatch(line, /\/usr\/local\/?( |$)|\/usr\/local\/bin|\/usr\/bin|apt-get|chmod|chown/, `a later line may change the three: ${line}`);
  }
  // The check's own list is the three the Dockerfile changes.
  const source = await readFile(CHECK, "utf8");
  assert.ok(source.includes(`: ${JSON.stringify(PROGRAMS).replaceAll(",", ", ")};`), "dumpable-check.mjs checks node, dash and tini by default");
});
