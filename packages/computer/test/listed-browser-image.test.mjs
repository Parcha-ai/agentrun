// The listed browser's image (browser/Dockerfile, which runs browser/install.sh), read as text: no network, no docker.
// What it does once built is docker/listed-browser.docker.test.mjs's.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "yaml";
import { browserRecipeHash, PROGRAMS, RECIPE } from "../browser/recipe.mjs";
import { DOCKER_BASE } from "../dist/index.js";
import { RELAY_PORT } from "../dist/listed-browser/devtools-relay.js";
import { GATE_UID, PAGE_UID } from "../dist/listed-browser/main.js";
import { snapshotApt } from "./snapshot-apt.mjs";

const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
const DIST = join(PACKAGE, "dist");
const read = (name) => readFileSync(join(PACKAGE, name), "utf8");
const github = (name) => parse(read(`../../.github/${name}`));
const lines = (text) => text.replace(/\\\n\s*/g, " ").split("\n").filter((line) => line.trim() && !line.trim().startsWith("#"));
const INSTRUCTIONS = lines(read("browser/Dockerfile"));
const INSTALL = read("browser/install.sh");
const STEPS = lines(INSTALL).join("\n");
const IMAGE = "ghcr.io/parcha-ai/agentrun-browser";

test("it starts from the default recipe's base, pinned by the same digest, and every step is install.sh's", () => {
  assert.deepEqual(INSTRUCTIONS.filter((line) => line.startsWith("FROM ")), [`FROM ${DOCKER_BASE}`]);
  assert.deepEqual(INSTRUCTIONS.filter((line) => line.startsWith("RUN ")), ["RUN sh /tmp/agentrun-browser/browser/install.sh && rm -rf /tmp/agentrun-browser"]);
  assert.match(INSTALL, /^set -eu$/m);
  execFileSync("sh", ["-n", join(PACKAGE, "browser/install.sh")]);
});

test("its Debian packages, Chromium among them, come from snapshot.debian.org over https at one instant", () => {
  snapshotApt(STEPS);
  assert.match(STEPS, /apt-get install -y --no-install-recommends [^\n]*\bchromium\b/);
  assert.ok(STEPS.indexOf("apt-get upgrade -y") > STEPS.indexOf("update"), "the base's own packages move to that instant too");
});

// Under `set -e` a command after `!` never ends the script, whatever it answers: each guard has to say so and exit itself.
test("a guard that finds what it refuses ends the build, in words: the live mirror still in apt's sources, and sudo", (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "browser-guards-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const guards = lines(INSTALL).map((line) => line.trim()).filter((line) => line.startsWith("!"));
  assert.equal(guards.length, 2);
  const sources = join(dir, "debian.sources");
  const run = (guard) => spawnSync("sh", ["-c", `set -eu\n${guard.replace("/etc/apt/sources.list.d/debian.sources", sources)}\necho went on`], { encoding: "utf8", env: { PATH: `${dir}:/usr/bin:/bin` } });
  const [mirror, sudo] = guards;
  writeFileSync(sources, "URIs: https://snapshot.debian.org/archive/debian/20261229T144018Z\n");
  assert.equal(run(mirror).stdout, "went on\n");
  writeFileSync(sources, "URIs: http://deb.debian.org/debian-other\n");
  const refused = run(mirror);
  assert.deepEqual([refused.status, refused.stdout, refused.stderr], [1, "", "an apt source still names the live mirror\n"]);
  writeFileSync(join(dir, "sudo"), "#!/bin/sh\n", { mode: 0o755 });
  const found = run(sudo);
  assert.deepEqual([found.status, found.stdout, found.stderr], [1, "", "the image has sudo\n"]);
});

test("its Node is the box image's release, checked by the same sha256s", () => {
  const pins = (text) => [...text.matchAll(/^(NODE_\w+)=(\S+)$/gm)].map((match) => match.slice(1, 3));
  assert.equal(pins(INSTALL).length, 3);
  assert.deepEqual(pins(INSTALL), pins(read("box/install.sh")));
  assert.match(STEPS, /echo "\$sum {2}\/tmp\/node\.tar\.xz" \| sha256sum -c -/);
});

test("what it redistributes keeps its license, and licenses.json names each at the version install.sh takes", () => {
  assert.match(STEPS, /tar -xJf \/tmp\/node\.tar\.xz -C \/usr\/local\/share\/doc\/node [^\n]*\/LICENSE"/);
  assert.match(STEPS, /\[ -s \/usr\/local\/share\/doc\/node\/LICENSE \] && \[ -s \/usr\/share\/doc\/chromium\/copyright \]/);
  const { image, tools } = JSON.parse(read("browser/licenses.json"));
  assert.equal(image, IMAGE);
  const named = tools.map(({ name }) => name).join(" ");
  const installed = STEPS.match(/apt-get install -y --no-install-recommends ([^\n]*)/)[1].split(" ").filter((name) => !/^(curl|xz-utils)$/.test(name));
  for (const name of installed) assert.ok(named.includes(name), name);
  assert.equal(tools.find(({ name }) => name === "Node.js").version, INSTALL.match(/^NODE_VERSION=(.+)$/m)[1]);
});

test("the recipe names every file the gate and the supervisor load, no other, and the Dockerfile copies those alone to where they import each other", () => {
  const loaded = new Set();
  const load = (file) => {
    const name = relative(DIST, file);
    if (loaded.has(name)) return;
    loaded.add(name);
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, /\b(?:import|require)\(/, `${name} loads nothing later, by a name this can't see`);
    for (const [, from] of text.matchAll(/^(?:import|export) (?:[^"';]* from )?"([^"]+)";/gm)) {
      if (from.startsWith(".")) load(resolve(dirname(file), from));
      else assert.match(from, /^node:/, `${name} needs ${from}, which the image does not have`);
    }
  };
  for (const entry of ["main.js", "gate.js"]) load(join(DIST, "listed-browser", entry));
  assert.deepEqual([...loaded].sort(), [...PROGRAMS].sort());

  const copied = INSTRUCTIONS.filter((line) => line.startsWith("COPY ")).flatMap((line) => {
    const [to, ...from] = line.split(/\s+/).slice(1).reverse();
    return from.map((name) => ({ name, to: join(to, name.split("/").at(-1)) }));
  });
  assert.deepEqual(copied.map(({ name }) => name).sort(), RECIPE.filter((name) => name !== "browser/Dockerfile").sort());
  for (const { name, to } of copied) assert.equal(to, `/tmp/agentrun-browser/${name}`);
});

test("the hash is of every one of its files, so a changed program is a new image", (t) => {
  const copy = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "browser-recipe-"));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  for (const name of RECIPE) cpSync(join(PACKAGE, name), join(copy, name));
  const before = browserRecipeHash(copy);
  assert.equal(before, createHash("sha256").update(Buffer.concat(RECIPE.map((name) => readFileSync(join(PACKAGE, name))))).digest("hex").slice(0, 12));
  assert.equal(execFileSync(process.execPath, [join(PACKAGE, "browser/recipe.mjs")], { encoding: "utf8" }), `${browserRecipeHash()}\n`);
  for (const name of RECIPE) {
    const own = readFileSync(join(copy, name));
    writeFileSync(join(copy, name), Buffer.concat([own, Buffer.from("\n")]));
    assert.notEqual(browserRecipeHash(copy), before, name);
    writeFileSync(join(copy, name), own);
  }
});

test("the list can be read where nothing is built: a check of the packed package imports it in a clean checkout", (t) => {
  const copy = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "browser-recipe-"));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  cpSync(join(PACKAGE, "browser/recipe.mjs"), join(copy, "browser/recipe.mjs"));
  const script = "const { RECIPE } = await import(process.env.RECIPE_URL); console.log(RECIPE.join());";
  const read = execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, RECIPE_URL: pathToFileURL(join(copy, "browser/recipe.mjs")).href } });
  assert.equal(read, `${RECIPE.join()}\n`);
});

test("its two users are the ones the supervisor starts its children as, with no shell and no home", () => {
  const users = STEPS.match(/for user in ([^;]+);/)?.[1].trim().split(/\s+/);
  assert.deepEqual(users, [`agentrun-gate:${GATE_UID}`, `agentrun-page:${PAGE_UID}`]);
  assert.match(STEPS, /useradd [^\n]*--no-create-home --home-dir \/nonexistent --shell \/usr\/sbin\/nologin/);
});

test("it holds no key and no setting: no ENV, ARG, port or secret mount, and it starts no browser by itself", () => {
  assert.deepEqual(INSTRUCTIONS.filter((line) => /^(ENV|ARG|EXPOSE|ENTRYPOINT|VOLUME|ADD) /.test(line)), []);
  assert.doesNotMatch(read("browser/Dockerfile") + INSTALL, /--mount=type=secret|KEY|TOKEN/);
  assert.deepEqual(INSTRUCTIONS.filter((line) => line.startsWith("CMD ")), ['CMD ["sleep", "infinity"]']);
});

test("the package ships it, and the README's port is the relay's", () => {
  assert.ok(JSON.parse(read("package.json")).files.includes("browser"));
  for (const name of RECIPE) assert.ok(statSync(join(PACKAGE, name)).isFile(), name);
  assert.match(read("README.md"), new RegExp(`\\{"ready":true,"port":${RELAY_PORT}\\}`));
  assert.ok(read("README.md").includes(`\n${INSTALL.match(/^COMMAND=(.+)$/m)[1]} start < settings.json\n`), "the README gives the command's whole path");
});

// --- how it is published (.github/workflows/release.yml's browser-image job; release-workflow.test.mjs holds when it runs) ---

test("the release builds it from the archive npm serves: its hash is the one an installed package computes", (t) => {
  const { steps } = github("workflows/release.yml").jobs["browser-image"];
  const step = steps.find(({ id }) => id === "recipe");
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "browser-release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of [...RECIPE, "browser/recipe.mjs", "package.json"]) cpSync(join(PACKAGE, name), join(dir, "package", name));
  /** The step as a runner runs it, in a checkout of its own that holds the archive packed now. */
  const run = (checkout) => {
    const root = join(dir, checkout);
    mkdirSync(join(root, ".release/packages"), { recursive: true });
    execFileSync("tar", ["-czf", join(root, ".release/packages/computer-1.tgz"), "package"], { cwd: dir });
    writeFileSync(join(root, ".release/release-plan.json"), JSON.stringify({ packages: [{ directory: "computer-use", filename: "other.tgz" }, { directory: "computer", filename: "computer-1.tgz" }] }));
    writeFileSync(join(root, "out"), "");
    const done = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run], { cwd: root, encoding: "utf8", env: { PATH: `${dirname(process.execPath)}:${process.env.PATH}`, GITHUB_WORKSPACE: root, GITHUB_OUTPUT: join(root, "out") } });
    return { ...done, out: readFileSync(join(root, "out"), "utf8") };
  };
  const good = run("good");
  assert.equal(good.status, 0, good.stderr);
  assert.equal(good.out, `package=${join(dir, "good/.release/listed-browser")}\nhash=${browserRecipeHash()}\n`);
  // An archive without a program of the recipe names no image.
  rmSync(join(dir, "package/dist/listed-browser/gate.js"));
  const bad = run("bad");
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /listed-browser\/gate\.js/);
  assert.equal(bad.out, "");
});

test("a recipe is built once, tested before it is pushed, pushed for linux/amd64 under its hash and the release's tag, and read back with no credentials", () => {
  const { "browser-image": job, box } = github("workflows/release.yml").jobs;
  assert.equal(job.env.IMAGE, IMAGE);
  const at = (pattern) => job.steps.findIndex((step) => pattern.test(step.run ?? step.uses ?? ""));
  assert.equal(job.steps.find(({ id }) => id === "published").run, box.steps.find(({ id }) => id === "published").run, "the box job's, which box-recipe.test.mjs runs");
  const [tested, push, tag, open] = [at(/^\.\/\.github\/actions\/listed-browser-image$/), at(/^docker\/build-push-action@/), at(/imagetools create/), at(/ghcr-published\.mjs/)];
  assert.ok(at(/imagetools inspect/) < tested && tested < push && push < tag && tag < open && open === job.steps.length - 1);
  const missing = "steps.published.outputs.published != 'true'";
  assert.deepEqual([tested, push, tag, open].map((step) => job.steps[step].if), [missing, missing, "steps.published.outputs.published == 'true'", undefined]);
  const folder = "${{ steps.recipe.outputs.package }}";
  assert.deepEqual(job.steps[tested].with, { package: folder });
  assert.deepEqual(job.steps[push].with, { context: folder, file: `${folder}/browser/Dockerfile`, platforms: "linux/amd64", push: true, provenance: "mode=max", sbom: true, tags: "${{ env.IMAGE }}:${{ steps.recipe.outputs.hash }}\n${{ env.IMAGE }}:${{ inputs.tag }}\n" });
  assert.equal(job.steps[tag].run, 'docker buildx imagetools create --tag "$IMAGE:$RELEASE_TAG" "$IMAGE:$RECIPE"');
  assert.equal(job.steps[open].env.BROWSER_REF, "${{ env.IMAGE }}:${{ steps.recipe.outputs.hash }}");

  const [build, , run] = github("actions/listed-browser-image/action.yml").runs.steps;
  assert.equal(build.uses, job.steps[push].uses);
  assert.deepEqual([build.with.context, build.with.file, build.with.platforms, build.with.load, build.with.push], ["${{ inputs.package }}", "${{ inputs.package }}/browser/Dockerfile", "linux/amd64", true, undefined], "built here, pushed nowhere");
  assert.deepEqual([run.run, run.env], ["node --test packages/computer/test/docker/listed-browser.docker.test.mjs", { AGENTRUN_LISTED_BROWSER_IMAGE: build.with.tags }]);
});

test("a pull request that changes a file of the recipe, or its Docker test, builds and tests the image by the release's own steps, with nothing to push it with", () => {
  const workflow = github("workflows/listed-browser-image.yml");
  const { paths } = workflow.on.pull_request;
  const covered = (path) => paths.some((pattern) => (pattern.endsWith("/**") ? path.startsWith(pattern.slice(0, -2)) : path === pattern));
  const sources = RECIPE.map((name) => name.replace(/^dist\/(.*)\.js$/, "src/$1.ts"));
  for (const name of [...sources, "test/docker/listed-browser.docker.test.mjs", "test/fixtures/listed-browser/driver.mjs"]) {
    assert.ok(statSync(join(PACKAGE, name)).isFile(), name);
    assert.ok(covered(`packages/computer/${name}`), name);
  }
  assert.ok(covered(".github/actions/listed-browser-image/action.yml"));
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.doesNotMatch(JSON.stringify(workflow), /secrets\.|login-action/);
  const { steps } = workflow.jobs.image;
  const buildx = (from) => from.find(({ uses }) => uses?.startsWith("docker/setup-buildx-action@"));
  assert.deepEqual(buildx(steps), buildx(github("workflows/release.yml").jobs["browser-image"].steps));
  assert.deepEqual(steps.at(-1), { uses: "./.github/actions/listed-browser-image", with: { package: "packages/computer" } });
});
