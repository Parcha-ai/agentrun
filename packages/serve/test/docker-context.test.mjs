// What the image's build sees: the repository's .dockerignore over a context with a file of every kind, copied by
// BuildKit as a Dockerfile's COPY copies it. A secret (.env, .env.*, .npmrc) stays out wherever it is, and so do
// installed dependencies, build output and the packages' and scripts' test files. Only this check needs live Docker.
// The remaining tests read the build stages without calling Docker.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { scratch } from "./support.mjs";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const LIVE = process.env.AGENTRUN_COMPUTER_LIVE_DOCKER === "1";

test("the image's build context holds the workspace and the console's sources, and never a .env, an .npmrc, node_modules, dist or a test file of a package's test folder or of the scripts", {
  skip: LIVE ? false : "set AGENTRUN_COMPUTER_LIVE_DOCKER=1 to run on real Docker",
  timeout: 120_000,
}, async (t) => {
  if (spawnSync("docker", ["buildx", "version"], { stdio: "ignore" }).status !== 0) return t.skip("docker buildx is not installed");
  const dir = await scratch(t);
  const context = join(dir, "context");
  const kept = ["connector/LICENSE", "connector/NOTICE", "connector/PROVENANCE.md", "connector/src/agentrun_connector/remote.py", "connector/src/agentrun_connector/secret_shapes.json", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.base.json", "packages/serve/src/server.ts", "packages/serve/docker/Dockerfile", "packages/serve/scripts/dial-conformance.mjs", "packages/serve/docker/build-inputs.mjs", "packages/serve/test/fixtures/run-export/golden.json", "packages/serve/test/support.mjs", "packages/computer/test-fixture-free.ts", "scripts/build-workspaces.mjs", "scripts/test-helpers.mjs", "apps/console/package.json", "apps/console/pnpm-lock.yaml", "apps/console/pnpm-workspace.yaml", "apps/console/index.html", "apps/console/src/main.tsx",
    // The console's own test files: its build type-checks them and Tailwind reads class names from them.
    "apps/console/src/App.test.tsx", "apps/console/src/components/ui/tokens.test.ts", "apps/console/credential-gate.test.mjs",
    // A file named like a test outside a test folder stays, as the published package holds it: only the test folders' go.
    "packages/serve/templates/starter/workflow.test.mjs", "packages/dsl/skills/author/example.test.ts", "packages/serve/src/thing.test.ts", "packages/computer/src/view.test.tsx"];
  const dropped = [
    "connector/.venv/pyvenv.cfg", "connector/tests/test_remote.py", "connector/src/agentrun_connector/__pycache__/remote.pyc",
    ".env", ".env.local", ".env.production", ".npmrc",
    "packages/serve/.env", "packages/serve/.env.test", "packages/serve/.npmrc", "packages/serve/src/.env",
    "scripts/.env", "examples/.env", "apps/console/.env",
    "node_modules/zod/index.js", "packages/serve/node_modules/x/index.js", "packages/serve/dist/cli.js", "packages/serve/tsconfig.tsbuildinfo",
    "apps/console/node_modules/vite/index.js", "apps/console/dist/index.html", "apps/viewer/index.html",
    ".git/config", "docs/releasing.md", "examples/starter/index.ts", "examples/typed-research.ts", "render.yaml", "changes/x.md",
    // The packages' and the scripts' test files and the console's e2e folder: a change to them alone leaves every layer
    // of the image's build cached.
    "packages/serve/test/server.test.mjs", "packages/serve/test/e2e/deep/flow.test.mjs", "packages/computer/test/view.test.mjs",
    "scripts/changes.test.mjs", "scripts/lib/pick.test.mjs", "apps/console/e2e/run.mjs", "apps/console/e2e/flows/sign-in.mjs",
  ];
  for (const path of [...kept, ...dropped]) {
    await mkdir(dirname(join(context, path)), { recursive: true });
    await writeFile(join(context, path), path.includes(".env") || path.endsWith(".npmrc") ? "SECRET=planted\n" : "x\n");
  }
  await copyFile(join(ROOT, ".dockerignore"), join(context, ".dockerignore"));
  // The Dockerfile sits outside the context, so the context's own .dockerignore is the one BuildKit reads.
  await writeFile(join(dir, "Dockerfile"), "FROM scratch\nCOPY . /\n");
  const out = join(dir, "out");
  execFileSync("docker", ["buildx", "build", "--quiet", "--file", join(dir, "Dockerfile"), "--output", `type=local,dest=${out}`, context], { stdio: ["ignore", "ignore", "pipe"] });
  for (const path of kept) assert.ok(existsSync(join(out, path)), `${path} is in the context`);
  for (const path of dropped) assert.equal(existsSync(join(out, path)), false, `${path} is not in the context`);
});

test("every stage builds on one digest-pinned debian trixie base, its Node the verified 26.13.0 alone, and the runtime has git 2.40 or newer", async () => {
  const dockerfile = await readFile(join(ROOT, "packages/serve/docker/Dockerfile"), "utf8");
  const stages = [...dockerfile.matchAll(/^FROM (?:--platform=\S+ )?(\S+)(?: AS (\S+))?$/gm)].map(([, image, name]) => ({ image, name }));
  assert.deepEqual(stages.map((stage) => stage.name), ["node", "android", "inputs", "computerd", "runas", "phoned", "deps", "console", "build", "pack", "packed", "runtime-deps", "layout", "adb", "docker", "ffmpeg", undefined], "a node stage, the Android SDK's stage, the build inputs' stage, the daemon's, the run helper's and phoned's stages, the dependencies' stage, the console's, the build's, its archives' (pack, packed), the runtime dependencies' and the layout's stages, the adb stage, the Docker client's stage, the ffmpeg stage and a runtime stage");
  assert.match(stages[0].image, /^debian:trixie-slim@sha256:[0-9a-f]{64}$/, "plain Debian, pinned by digest: no other Node in any layer");
  // The three stages that start from the installed dependencies build on the deps stage, which builds on that base; the
  // pack stage on the build, the layout on the runtime dependencies, and packed holds the archives alone.
  const on = { console: "deps", build: "deps", "runtime-deps": "deps", pack: "build", packed: "scratch", layout: "runtime-deps" };
  for (const stage of stages) assert.equal(stage.image, on[stage.name] ?? stages[0].image, `one base for every stage: ${stage.name ?? "runtime"}`);
  // The node stage installs the release through install-node.sh, which verifies it against the pinned signer.
  const [, node] = dockerfile.split(/^FROM /m);
  assert.match(node, /^ARG NODE_VERSION=26\.13\.0$/m, "Node 26.13.0, the official build");
  assert.match(node, /^ARG NODE_SIGNER=[0-9A-F]{40}$/m, "the signer pinned by its full fingerprint");
  assert.match(node, /^ARG NODE_RELEASE_KEYS=[0-9a-f]{40}$/m, "nodejs/release-keys pinned by commit");
  assert.match(node, /sh \/usr\/local\/sbin\/install-node\.sh "\$NODE_VERSION" "\$NODE_SIGNER" "\$NODE_RELEASE_KEYS" \/opt\/node/, "installed by the verifying script");
  const takers = dockerfile.split(/^FROM /m).slice(1).filter((stage) => /^COPY --from=node \/opt\/node\/ \/usr\/local\/$/m.test(stage)).map((stage) => /^\S+(?: AS (\S+))?/.exec(stage)?.[1] ?? "runtime");
  assert.deepEqual(takers, ["inputs", "computerd", "phoned", "deps", "runtime"], "each stage that runs node takes that Node, or starts from the deps stage, which has");
  assert.equal(dockerfile.match(/^COPY --from=node /gm)?.length, takers.length, "and only it");
  const runtimeNode = /^RUN \[ "\$\(node --version\)" = v26\.13\.0 \][^\n]*\\\n[^\n]*find \/ -xdev -type f -name node ! -path \/usr\/local\/bin\/node/m;
  assert.match(dockerfile.slice(dockerfile.lastIndexOf("\nFROM ")), runtimeNode, "the runtime fails on any other node binary");
  // A source project's capture needs git (source-sync/capture-git.ts); the image holds itself to 2.40 by its own choice, and
  // trixie's is 2.47.
  const runtime = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
  const install = /apt-get install [^\n]*/.exec(runtime)?.[0] ?? "";
  assert.match(install, /--no-install-recommends/, "without recommends");
  for (const pkg of ["tini", "git", "openssh-client"]) assert.match(install, new RegExp(`\\s${pkg}(\\s|$)`), `the runtime installs ${pkg}`);
  // Node 26 links libatomic: the runtime installs Debian's libatomic1 (a dpkg record, so an image scanner reports it),
  // copies no libatomic.so.1 from another stage, and fails the build unless the library Node loads is that package's.
  assert.match(install, /\slibatomic1(\s|$)/, "the runtime installs libatomic1");
  assert.doesNotMatch(runtime, /libatomic\.so\.1/, "and copies no libatomic.so.1 into it");
  const apt = [...runtime.matchAll(/^RUN (?:[^\n]*\\\n)*[^\n]*/gm)].map(([run]) => run).find((run) => run.includes("apt-get install")) ?? "";
  assert.match(apt, /ldd \/usr\/local\/bin\/node[^\n]*libatomic/, "the build finds the libatomic node loads");
  assert.match(apt, /dpkg -S "\$a" \| grep -q '\^libatomic1:'/, "and fails unless libatomic1 owns it");
  // The RUN that reads git's version, continuation lines included, fails the build below the image's own 2.40.
  const guard = [...runtime.matchAll(/^RUN (?:[^\n]*\\\n)*[^\n]*/gm)].map(([run]) => run).find((run) => run.includes("git --version")) ?? "";
  assert.match(guard, /dpkg --compare-versions "\$v" ge 2\.40\b/, "the build compares the git it installed with 2.40");
  assert.match(guard, /\|\| \{[^}]*\bexit 1; \}/, "an older git fails the build");
});

test("the amd64 image carries adb from Android platform-tools r35.0.2, its zip pinned by sha256; the arm64 image none", async () => {
  const dockerfile = await readFile(join(ROOT, "packages/serve/docker/Dockerfile"), "utf8");
  const stage = /^FROM \S+ AS adb\n([\s\S]*?)\n\nFROM /m.exec(dockerfile)?.[1] ?? "";
  assert.match(stage, /^ARG PLATFORM_TOOLS_ZIP=https:\/\/dl\.google\.com\/android\/repository\/platform-tools_r35\.0\.2-linux\.zip$/m, "r35.0.2, from Google");
  assert.match(stage, /^ARG PLATFORM_TOOLS_SHA256=acfdcccb123a8718c46c46c059b2f621140194e5ec1ac9d81715be3d6ab6cd0a$/m, "the zip's sha256");
  const at = (text) => stage.indexOf(text);
  assert.ok(at('if [ "$TARGETARCH" = amd64 ]') >= 0 && at('if [ "$TARGETARCH" = amd64 ]') < at("curl"), "fetched for amd64 alone");
  const fetched = at('sh /usr/local/sbin/fetch-pinned.sh "$PLATFORM_TOOLS_ZIP" /tmp/platform-tools.zip "$PLATFORM_TOOLS_SHA256" \\\n');
  assert.ok(fetched > at("curl") && fetched < at("unzip -q"), "the zip is fetched and checked before anything in it is unpacked");
  assert.ok(at("adb version") > at("unzip -q"), "the build runs the adb it unpacked, and holds it to 35.0.2");
  const runtime = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
  assert.match(runtime, /^COPY --from=adb \/opt\/adb\/ \/usr\/local\/bin\/$/m, "the runtime has it on PATH");
  assert.match(runtime, /^RUN \[ "\$\(dpkg --print-architecture\)" != amd64 \] \|\| \[ "\$\(command -v adb\)" = \/usr\/local\/bin\/adb \]$/m, "an amd64 image without it fails the build");
});

test("the image's Docker client is Docker's static 29.10.1, each architecture's tarball pinned by sha256, and no Debian docker-cli", async () => {
  const dockerfile = await readFile(join(ROOT, "packages/serve/docker/Dockerfile"), "utf8");
  const stage = /^FROM \S+ AS docker\n([\s\S]*?)\n\nFROM /m.exec(dockerfile)?.[1] ?? "";
  assert.match(stage, /^ARG DOCKER_VERSION=29\.10\.1$/m, "29.10.1, built with a supported Go");
  assert.match(stage, /^ARG DOCKER_SHA256_AMD64=[0-9a-f]{64}$/m, "the amd64 tarball's sha256");
  assert.match(stage, /^ARG DOCKER_SHA256_ARM64=[0-9a-f]{64}$/m, "the arm64 tarball's sha256");
  const at = (text) => stage.indexOf(text);
  const fetched = at('sh /usr/local/sbin/fetch-pinned.sh "https://download.docker.com/linux/static/stable/$a/docker-$DOCKER_VERSION.tgz" /tmp/docker.tgz "$s" \\\n');
  assert.ok(fetched >= 0, "from Docker's own static builds, by the architecture's sha256");
  assert.ok(fetched > at("curl") && fetched < at("tar -xzf"), "the tarball is checked before anything in it is unpacked");
  assert.ok(at("docker/docker --version") > at("tar -xzf"), "the build runs the client it unpacked, and holds it to its version");
  const runtime = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
  assert.doesNotMatch(/apt-get install [^\n]*/.exec(runtime)?.[0] ?? "", /\sdocker-cli(\s|$)/, "no Debian docker-cli (built with Go 1.24)");
  assert.match(runtime, /^COPY --from=docker \/opt\/docker\/docker \/usr\/local\/bin\/docker$/m, "the runtime has it on PATH");
  assert.match(runtime, /^RUN \[ "\$\(command -v docker\)" = \/usr\/local\/bin\/docker \] && docker --version \| grep -qF 'Docker version 29\.10\.1, '$/m, "an image without it, or with another, fails the build");
});

test("the image's Go builds use Go 1.26.11, the version both go.mod files name, and its npm is 11.21.3 from a tarball pinned by sha256", async () => {
  const dockerfile = await readFile(join(ROOT, "packages/serve/docker/Dockerfile"), "utf8");
  assert.match(dockerfile, /^COPY --from=golang:1\.26\.11-trixie@sha256:[0-9a-f]{64} \/usr\/local\/go \/usr\/local\/go$/m, "Go 1.26.11, pinned by digest");
  const toolchains = dockerfile.match(/^COPY --from=golang:\S+ /gm) ?? [];
  assert.equal(toolchains.length, 2, "the daemon's stage and the run helper's stage each take Go");
  assert.equal(new Set(toolchains).size, 1, "one Go toolchain");
  for (const mod of ["packages/computer/daemon/go.mod", "packages/serve/runas/go.mod"])
    assert.match(await readFile(join(ROOT, mod), "utf8"), /^go 1\.26\.11$/m, `${mod} names the image's Go, which CI's setup-go installs`);
  const [, node] = dockerfile.split(/^FROM /m);
  assert.match(node, /^RUN sh \/usr\/local\/sbin\/fetch-pinned\.sh https:\/\/registry\.npmjs\.org\/npm\/-\/npm-11\.21\.3\.tgz \/tmp\/npm\.tgz [0-9a-f]{64}$/m, "npm 11.21.3, by sha256");
  assert.match(node, /npm install --global --prefix \/opt\/node --offline [^\n]*\/tmp\/npm\.tgz/, "installed from that tarball alone");
  assert.match(node, /\[ "\$\(PATH="\/opt\/node\/bin:\$PATH" npm --version\)" = 11\.21\.3 \]/, "and held to 11.21.3");
});

test("the image's ffmpeg is the recorder's alone: built from FFmpeg, x264 and zlib pinned by sha256 on the build machine, no Debian ffmpeg, and checked by running the recorder on it", async () => {
  const dockerfile = await readFile(join(ROOT, "packages/serve/docker/Dockerfile"), "utf8");
  const stage = /^FROM --platform=\$BUILDPLATFORM \S+ AS ffmpeg\n([\s\S]*?)\n\nFROM /m.exec(dockerfile)?.[1] ?? "";
  for (const source of [/https:\/\/snapshot\.debian\.org\/archive\/debian\/\d{8}T\d{6}Z\/pool\/main\/x\/x264\/\S+\.orig\.tar\.xz \/tmp\/x264\.tar\.xz/, /https:\/\/github\.com\/madler\/zlib\/releases\/download\/\S+\.tar\.xz \/tmp\/zlib\.tar\.xz/])
    assert.match(stage, new RegExp(`^RUN sh /usr/local/sbin/fetch-pinned\\.sh ${source.source} [0-9a-f]{64}$`, "m"), `${source.source}, by sha256`);
  assert.match(stage, /^RUN sh \/usr\/local\/sbin\/fetch-pinned\.sh https:\/\/ffmpeg\.org\/releases\/ffmpeg-[\d.]+\.tar\.xz \/tmp\/ffmpeg\.tar\.xz [0-9a-f]{64}$/m, "ffmpeg.org's, tried again when its server drops it, by sha256");
  assert.match(stage, /--disable-everything /, "nothing but what the recorder names");
  for (const part of ["--enable-protocol=pipe,file", "--enable-demuxer=image2pipe", "--enable-parser=png,mjpeg", "--enable-decoder=png,mjpeg", "--enable-filter=scale,pad,format", "--enable-encoder=libx264", "--enable-muxer=mp4"])
    assert.ok(stage.includes(` ${part} `), `the recorder's ${part}`);
  const runtime = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
  assert.doesNotMatch(/apt-get install [^\n]*/.exec(runtime)?.[0] ?? "", /\sffmpeg(\s|$)/, "no Debian ffmpeg in the runtime");
  const copy = runtime.indexOf("COPY --from=ffmpeg /opt/ffmpeg/ /usr/local/\n");
  const check = runtime.indexOf("node /opt/agentrun/packages/serve/docker/ffmpeg-check.mjs");
  assert.ok(copy >= 0 && check > copy && check > runtime.indexOf("COPY --from=build"), "the runtime runs the recorder on the ffmpeg it copied, once the server's files are in");
});


const DOCKERFILE = join(ROOT, "packages/serve/docker/Dockerfile");
/** A named stage's instructions: from its FROM to the next one, past the blank line and the comments that introduce that. */
const stageOf = (dockerfile, name) => new RegExp(`^FROM \\S+ AS ${name}\\n([\\s\\S]*?)\\n\\n(?:#[^\\n]*\\n)*FROM `, "m").exec(dockerfile)?.[1] ?? "";
/** Each RUN of a stage, its continuation lines included. */
const runs = (stage) => [...stage.matchAll(/^RUN (?:[^\n]*\\\n)*[^\n]*/gm)].map(([run]) => run);
/** The arguments of each COPY a stage makes from the build context. */
const contextCopies = (stage) => [...stage.matchAll(/^COPY (?!--from=)(.*)$/gm)].map(([, args]) => args);
/** The context paths those COPYs name (each one's last argument is where it goes). */
const copiedPaths = (stage) => contextCopies(stage).flatMap((args) => args.split(" ").slice(0, -1));
/** The entries .dockerignore lets into the context, the console aside. */
const allowlist = async () => (await readFile(join(ROOT, ".dockerignore"), "utf8")).split("\n").filter((line) => line.startsWith("!")).map((line) => line.slice(1).replace(/\/$/, "")).filter((entry) => !entry.startsWith("apps/console"));

const RELATIVE_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g;

/** A script and every file it imports by a relative path, followed through, as paths from the repository's root. */
async function withImports(entry) {
  const seen = new Set();
  const walk = async (path) => {
    if (seen.has(path)) return;
    seen.add(path);
    for (const [, spec] of (await readFile(join(ROOT, path), "utf8")).matchAll(RELATIVE_IMPORT)) await walk(relative(ROOT, resolve(ROOT, dirname(path), spec)));
  };
  await walk(entry);
  return [...seen].sort();
}

const CONSOLE = join(ROOT, "apps/console");
/** The console's own code files, its installed dependencies, build output and e2e folder aside: each one's path, its path
 *  in the console and its text. */
async function consoleSources() {
  const out = [];
  for (const entry of await readdir(CONSOLE, { recursive: true, withFileTypes: true })) {
    const file = join(entry.parentPath, entry.name);
    const inApp = relative(CONSOLE, file);
    if (!entry.isFile() || !/\.(ts|tsx|mjs|js)$/.test(entry.name) || /^(node_modules|dist|e2e)\//.test(inApp)) continue;
    out.push({ file, inApp, text: await readFile(file, "utf8") });
  }
  return out;
}
/** A test's `?raw` read: Vite hands that file to the test's run, and the build's type-check takes its type from
 *  vite/client without reading it, so the build never reads it. */
const rawInTest = (inApp, spec) => spec.includes("?") && /\.test\.tsx?$/.test(inApp);

/** The paths outside apps/console that the console's own files import by a relative path, a test's `?raw` read aside. */
async function consoleImportsOutside() {
  const outside = new Set();
  for (const { file, inApp, text } of await consoleSources()) {
    for (const [, spec] of text.matchAll(RELATIVE_IMPORT)) {
      if (rawInTest(inApp, spec)) continue;
      const target = resolve(dirname(file), spec.replace(/\?.*$/, ""));
      if (relative(CONSOLE, target).startsWith("..")) {
        const source = !existsSync(target) && existsSync(`${target}.ts`) ? `${target}.ts` : target;
        outside.add(relative(ROOT, source));
      }
    }
  }
  return [...outside].sort();
}

const BARE_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"'./][^"']*)["']/g;
/** What the console's own files import outside apps/console through one of its tsconfig's aliases (`paths`, from its
 *  `baseUrl`, the console's folder), a test's `?raw` read aside: each file reached, with the file that imports it and
 *  how. An alias names a folder, but a path through it can leave that folder: `@dsl/edit` is under packages/dsl/src,
 *  `@dsl/../schema/workflow.schema.json` under packages/dsl/schema. */
async function consoleAliasImportsOutside(paths) {
  const aliases = Object.entries(paths).map(([alias, [target]]) => ({ alias: alias.replace(/\*$/, ""), target: target.replace(/\*$/, ""), wild: alias.endsWith("*") }))
    .sort((a, b) => b.alias.length - a.alias.length);
  const found = [];
  for (const { inApp, text } of await consoleSources()) {
    for (const [, spec] of text.matchAll(BARE_IMPORT)) {
      if (rawInTest(inApp, spec)) continue;
      const bare = spec.replace(/\?.*$/, "");
      const alias = aliases.find((a) => (a.wild ? bare.startsWith(a.alias) : bare === a.alias));
      if (!alias) continue;
      const target = resolve(CONSOLE, alias.target + (alias.wild ? bare.slice(alias.alias.length) : ""));
      if (relative(CONSOLE, target).startsWith("..")) found.push({ inApp, spec, path: relative(ROOT, target) });
    }
  }
  return found;
}

test("phoned, the daemon and the run helper build in stages of their own, from their own folders and versions alone, phoned with a digest-pinned JDK 17 and the Android SDK's files from zips pinned by sha256", async () => {
  const dockerfile = await readFile(DOCKERFILE, "utf8");
  const stage = stageOf(dockerfile, "android");
  assert.match(stage, /^COPY --from=eclipse-temurin:17\.\S+@sha256:[0-9a-f]{64} \/opt\/java\/openjdk \/opt\/jdk-17$/m, "Temurin 17, pinned by digest");
  assert.match(stage, /^RUN sh \/usr\/local\/sbin\/fetch-pinned\.sh https:\/\/dl\.google\.com\/android\/repository\/platform-35_r02\.zip \/tmp\/platform\.zip [0-9a-f]{64}$/m, "platforms;android-35, from Google, by sha256");
  assert.match(stage, /^RUN sh \/usr\/local\/sbin\/fetch-pinned\.sh https:\/\/dl\.google\.com\/android\/repository\/build-tools_r35_linux\.zip \/tmp\/build-tools\.zip [0-9a-f]{64}$/m, "build-tools;35.0.0, from Google, by sha256");
  const phoned = stageOf(dockerfile, "phoned");
  assert.match(phoned, /^COPY --from=android \/opt\/jdk-17 \/opt\/jdk-17$/m);
  assert.match(phoned, /^COPY --from=android \/opt\/android-sdk \/opt\/android-sdk$/m);
  const at = (text) => phoned.indexOf(text);
  const built = at("JAVA_HOME=/opt/jdk-17 ANDROID_HOME=/opt/android-sdk node scripts/build-phoned.mjs");
  assert.ok(built >= 0 && at("node scripts/check-phoned-jar.mjs") > built, "the build fails without phoned's dex jar, stamped with the package version");
  const daemon = stageOf(dockerfile, "computerd");
  assert.match(daemon, /node scripts\/build-daemon\.mjs \\\n && test -x dist\/computerd-linux-amd64 && test -x dist\/computerd-linux-arm64 /, "the daemon's script builds both architectures, and the build fails without either");
  assert.match(daemon, /-o \.\.\/dist\/computerd-fixture-linux-amd64 \.\/cmd\/fixture/, "and the fixture daemon");
  // Each copies its own folder and the scripts it runs, never the checkout, so an edit elsewhere leaves it cached.
  for (const [name, text] of [["phoned", phoned], ["computerd", daemon], ["runas", stageOf(dockerfile, "runas")]]) {
    const copies = contextCopies(text);
    assert.ok(copies.length > 0, `${name} copies its inputs`);
    for (const args of copies) assert.match(args, /^(packages\/computer\/(scripts\/\S+\.mjs|src\/daemon-version\.ts|daemon|daemon-android)\b|packages\/serve\/runas\/)/, `${name} copies only its own inputs: ${args}`);
  }
  for (const [name, text] of [["phoned", phoned], ["computerd", daemon]]) {
    // The runtime copies each one's dist as its stage leaves it: readable by all, writable by root alone.
    assert.match(runs(text).at(-1) ?? "", / && chmod -R a\+rX,go-w dist$/, `${name}'s dist ends a+rX,go-w`);
  }
  // Of the package's manifest phoned reads the version it stamps: the inputs stage cuts the manifest to it, so no other
  // edit to package.json rebuilds it. The daemon has a version of its own and reads none of the manifest, so a release
  // that leaves the daemon alone builds the same bytes.
  assert.match(phoned, /^COPY --from=inputs \/out\/computer\/package\.json \.\/$/m, "phoned takes the package's version from the inputs stage");
  assert.doesNotMatch(daemon, /package\.json/, "the daemon's build reads no manifest");
  // Neither stage holds pnpm or the manifest's scripts, so each runs its package script's command itself. The two are held
  // equal here, and each stage copies every script its command imports.
  const { scripts } = JSON.parse(await readFile(join(ROOT, "packages/computer/package.json"), "utf8"));
  for (const [name, text, script] of [["computerd", daemon, "build:daemon"], ["phoned", phoned, "build:phoned"], ["phoned", phoned, "check:phoned"]]) {
    assert.match(scripts[script] ?? "", /^node scripts\/[\w-]+\.mjs$/, `${script} is one node command: when it changes, change the ${name} stage with it`);
    assert.ok(text.includes(` ${scripts[script]} \\\n`), `the ${name} stage runs ${script}'s command, ${scripts[script]}`);
    for (const file of await withImports(scripts[script].replace(/^node /, "packages/computer/"))) assert.ok(copiedPaths(text).includes(file), `the ${name} stage copies ${file}, which ${script} runs`);
  }
  // The daemons reach the image in the computer package's archive (the pack stage packs them, as the release's build:daemon
  // leaves them); the fixture daemon and phoned, which no archive holds, the layout lays beside them.
  assert.match(stageOf(dockerfile, "pack"), /^COPY --from=computerd \/src\/packages\/computer\/dist\/computerd-linux-amd64 \/src\/packages\/computer\/dist\/computerd-linux-arm64 \/src\/packages\/computer\/dist\/computerd\.json packages\/computer\/dist\/$/m, "the computer package packs with the daemon");
  const layout = stageOf(dockerfile, "layout");
  assert.match(layout, /^COPY --from=computerd \/src\/packages\/computer\/dist\/computerd-fixture-linux-amd64 packages\/computer\/dist\/$/m, "the fixture daemon beside it");
  assert.match(layout, /^COPY --from=phoned \/src\/packages\/computer\/dist\/phoned\.jar packages\/computer\/dist\/$/m, "and phoned");
  // CI's phoned job lays out the same SDK files from the same zips: one pair of pins.
  const action = await readFile(join(ROOT, ".github/actions/android-toolchain/action.yml"), "utf8");
  const pins = (text) => [...new Set(text.match(/\b[0-9a-f]{64}\b/g))].sort();
  assert.deepEqual(pins(action), pins(stage.split("\n").filter((line) => line.startsWith("RUN sh /usr/local/sbin/fetch-pinned.sh https://")).join("\n")), "the action's zips are the Dockerfile's");
});

test("the deps stage installs the pinned pnpm and then the workspace, each from the inputs stage alone, with pnpm's store beside the tree and never on a cache mount", async () => {
  const dockerfile = await readFile(DOCKERFILE, "utf8");
  const inputs = stageOf(dockerfile, "inputs");
  assert.match(inputs, /^RUN --mount=type=bind,target=\/ctx node \/ctx\/packages\/serve\/docker\/build-inputs\.mjs \/ctx \/out$/m, "the inputs stage cuts them from the context");
  assert.deepEqual(contextCopies(inputs), [], "and copies none of it into a layer");
  const deps = stageOf(dockerfile, "deps");
  assert.deepEqual(contextCopies(deps), [], "the deps stage reads nothing from the context, so only a change to an install input rebuilds it");
  const steps = [
    "\nCOPY --from=inputs /out/pnpm-version /tmp/pnpm-version\n",
    '\nRUN npm install --global --ignore-scripts --no-audit --no-fund "pnpm@$(cat /tmp/pnpm-version)" \\\n && [ "$(pnpm --version)" = "$(cat /tmp/pnpm-version)" ]\n',
    "\nCOPY --from=inputs /out/workspace/ ./\n",
    "\nRUN pnpm install --frozen-lockfile --ignore-scripts --store-dir /tmp/pnpm-store \\\n && rm -rf /tmp/pnpm-store",
  ];
  const places = steps.map((step) => deps.indexOf(step));
  for (const [index, place] of places.entries()) assert.ok(place >= 0 && (index === 0 || place > places[index - 1]), `in order, step ${index + 1}: ${steps[index].trim().split("\n")[0]}`);
  // pnpm links each file from a store on the tree's own filesystem, so files of one content are one inode in the image. A
  // cache mount is another filesystem, where every file is a copy: about 250 MB more in the image. So each install's store
  // sits beside its tree and leaves in the same RUN, and no layer holds it.
  const installs = dockerfile.split(/^FROM /m).flatMap(runs).filter((run) => /\bpnpm install\b/.test(run));
  assert.equal(installs.length, 2, "the workspace's install and the console's");
  for (const run of installs) {
    assert.doesNotMatch(run, /--mount=type=cache/, "pnpm's store is on no cache mount");
    assert.doesNotMatch(run, /--package-import-method/, "pnpm links from its store, its default");
    assert.match(run, / --store-dir \/tmp\/pnpm-store \\\n && rm -rf \/tmp\/pnpm-store$/, "the store leaves in the install's own RUN");
  }
});

test("the console builds in a stage of its own, from its own inputs alone, so an edit to anything else leaves its build cached", async () => {
  const dockerfile = await readFile(DOCKERFILE, "utf8");
  assert.match(dockerfile, /^FROM deps AS console$/m, "on the installed workspace");
  const stage = stageOf(dockerfile, "console");
  const at = (text) => stage.indexOf(text);
  const inputs = at("COPY --from=inputs /out/console/ ./\n");
  const installed = at("\nRUN cd apps/console && pnpm install --frozen-lockfile --ignore-scripts --store-dir /tmp/pnpm-store \\\n");
  const built = at("\nRUN cd apps/console && pnpm run build");
  assert.ok(inputs >= 0 && installed > inputs && stage.search(/^COPY (?!--from=)/m) > installed, "its install inputs, then its install, before any of its sources: an edit to a source installs nothing again");
  assert.ok(built > stage.lastIndexOf("\nCOPY "), "then its build, once every source is in");
  // What its build reads outside its folder: the aliases its tsconfig maps there, the inputs its own build script names
  // (scripts/build-console.mjs hashes them to tell whether a build is current), and what its files import by a relative path.
  const { paths } = JSON.parse(await readFile(join(ROOT, "apps/console/tsconfig.json"), "utf8")).compilerOptions;
  const aliased = Object.values(paths).flat().filter((target) => target.startsWith("../../")).map((target) => target.slice("../../".length).replace(/\/\*$/, ""));
  const named = [.../^const INPUTS = \[([^\n]*)\];$/m.exec(await readFile(join(ROOT, "scripts/build-console.mjs"), "utf8"))[1].matchAll(/'([^']+)'/g)].map(([, path]) => path);
  const imported = await consoleImportsOutside();
  assert.ok(aliased.length >= 5 && named.includes("apps/console/src") && imported.includes("packages/serve/test/fixtures/run-export/golden.json"), "the three lists are read");
  const needed = new Set([...aliased, ...named.filter((path) => !path.startsWith("apps/console/")), ...imported]);
  const sources = copiedPaths(stage);
  assert.ok(sources.includes("apps/console"), "the stage copies the console's folder");
  for (const path of needed) assert.ok(sources.some((source) => path === source || path.startsWith(`${source}/`)), `the stage copies ${path}, which the console's build reads`);
  // An import through an alias reaches outside the console as a relative one does, and can leave the folder the alias
  // names: each file it reaches is one the stage copies and the build script hashes.
  const reached = await consoleAliasImportsOutside(paths);
  assert.ok(reached.some(({ spec }) => spec.startsWith("@dsl/")), "the imports through an alias are read");
  const under = (path, folders) => folders.some((folder) => path === folder || path.startsWith(`${folder}/`));
  for (const { inApp, spec, path } of reached) {
    assert.ok(under(path, sources), `the stage copies ${path}, which apps/console/${inApp} imports as ${spec}`);
    assert.ok(under(path, named), `build-console.mjs's INPUTS names ${path}, which apps/console/${inApp} imports as ${spec}`);
  }
  // And nothing more: a path its build does not read would rebuild the console for an edit that cannot change it.
  for (const source of sources.filter((path) => path !== "apps/console" && !path.startsWith("scripts/"))) assert.ok(needed.has(source), `the console's build reads ${source}`);
  // Tailwind reads class names by a glob, and a glob over a folder the stage lacks matches nothing in silence, where an
  // import fails the build: every path it reads is inside the console's folder, which the stage copies whole, or inside a
  // folder outside it that the stage copies (the workflow views' sources).
  const content = [.../^\s*content: \[([^\]]*)\],$/m.exec(await readFile(join(ROOT, "apps/console/tailwind.config.ts"), "utf8"))[1].matchAll(/["']([^"']+)["']/g)].map(([, path]) => path);
  const copiedFolder = (path) => /^\.\.\/\.\.\/[^*]+\/\*\*\/[^/]+$/.test(path) && !path.slice("../../".length).includes("..") && under(path.slice("../../".length).replace(/\/\*\*\/[^/]+$/, ""), sources);
  assert.ok(content.length >= 2 && content.every((path) => (path.startsWith("./") && !path.includes("..")) || copiedFolder(path)), `Tailwind's content stays inside apps/console or a folder the stage copies: ${content.join(", ")}`);
  const { scripts } = JSON.parse(await readFile(join(ROOT, "apps/console/package.json"), "utf8"));
  assert.match(scripts.build, / && node \.\.\/\.\.\/scripts\/build-console\.mjs --stamp$/, "its build ends by running the root's build-console.mjs");
  const scriptImports = [...new Set((await withImports("scripts/build-console.mjs")).concat(imported.filter((path) => path.startsWith("scripts/"))))].sort();
  assert.deepEqual(sources.filter((path) => path.startsWith("scripts/")).sort(), scriptImports, "so the stage copies the scripts the build and console import, and no other");
});

const CODE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
/** The code files at and under a context path, installed dependencies, build output and the console's e2e folder aside
 *  (the console's build reads none of the three). */
async function codeFiles(path) {
  const under = await readdir(join(ROOT, path), { recursive: true, withFileTypes: true }).catch((error) => {
    if (error.code === "ENOTDIR") return undefined;
    throw error;
  });
  const files = under ? under.filter((entry) => entry.isFile()).map((entry) => relative(ROOT, join(entry.parentPath, entry.name))) : [path];
  return files.filter((file) => CODE_FILE.test(file) && !/(?:^|\/)(?:node_modules|dist)\/|^apps\/console\/e2e\//.test(file));
}
/** The files a relative import reads, as paths from the root: the file it names, or the source TypeScript reads for that
 *  name, and the declarations beside a script. None when nothing on disk answers to the name. */
function filesImported(from, spec) {
  const named = relative(ROOT, resolve(ROOT, dirname(from), spec.replace(/\?.*$/, "")));
  const isFile = (path) => statSync(join(ROOT, path), { throwIfNoEntry: false })?.isFile() === true;
  const script = /\.([cm]?)jsx?$/.exec(named);
  if (script) {
    const stem = named.slice(0, script.index);
    const read = [named, `${stem}.d.${script[1]}ts`].filter(isFile);
    return read.length ? read : [`${stem}.${script[1]}ts`, `${stem}.tsx`].filter(isFile).slice(0, 1);
  }
  return ["", ".ts", ".tsx", ".d.ts", ".js", ".mjs", ".json", "/index.ts", "/index.tsx", "/index.js"].map((end) => named + end).filter(isFile).slice(0, 1);
}

test("every file the console stage's files import by a relative path, types too, followed through, is one the stage copies", async () => {
  const sources = copiedPaths(stageOf(await readFile(DOCKERFILE, "utf8"), "console")).map((path) => path.replace(/\/$/, ""));
  const copied = (path) => sources.some((source) => path === source || path.startsWith(`${source}/`));
  const queue = (await Promise.all(sources.map(codeFiles))).flat();
  const seen = new Set(queue);
  assert.ok(seen.has("apps/console/src/main.tsx") && seen.has("packages/serve/src/tool-names.ts"), "the stage's files are read");
  const missing = [];
  for (const file of queue) {
    const { importedFiles, referencedFiles } = ts.preProcessFile(await readFile(join(ROOT, file), "utf8"), true, true);
    const specs = [...importedFiles.map(({ fileName }) => fileName).filter((spec) => /^\.\.?(?:\/|$)/.test(spec)), ...referencedFiles.map(({ fileName }) => fileName)];
    for (const spec of specs) {
      if (file.startsWith("apps/console/") && rawInTest(file.slice("apps/console/".length), spec)) continue;
      const targets = filesImported(file, spec);
      if (!targets.length) missing.push(`${file} imports ${spec}, which names no file`);
      for (const target of targets) {
        if (!copied(target)) missing.push(`${target}, which ${file} imports`);
        else if (CODE_FILE.test(target) && !seen.has(target)) {
          seen.add(target);
          queue.push(target);
        }
      }
    }
  }
  assert.deepEqual(missing, [], `the console stage of packages/serve/docker/Dockerfile copies every file its files import; it lacks:\n${missing.join("\n")}`);
});

test("the build stage builds the workspace from the checkout without the console, then takes the console its stage built into the server's dist", async () => {
  const dockerfile = await readFile(DOCKERFILE, "utf8");
  assert.match(dockerfile, /^FROM deps AS build$/m, "on the installed workspace");
  const build = stageOf(dockerfile, "build");
  // The deps stage holds the manifests. The build takes the workspace sources, then the pack stage adds the connector.
  assert.deepEqual(await allowlist(), ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.base.json", "packages", "scripts", "connector/LICENSE", "connector/NOTICE", "connector/PROVENANCE.md", "connector/src/agentrun_connector/*.py", "connector/src/agentrun_connector/secret_shapes.json"], "the allowlist, less apps/console, including the pack stage's connector sources");
  assert.deepEqual(contextCopies(build), ["tsconfig.base.json ./", "scripts scripts", "packages packages"], "the stage copies the allowlist's entries the deps stage does not hold, and not the console");
  // The root's build script, less the console's step: the console's stage ran that.
  assert.equal(JSON.parse(await readFile(join(ROOT, "package.json"), "utf8")).scripts.build, "node scripts/check-node.mjs && node scripts/build-workspaces.mjs --console", "the root's build: when it changes, change the build stage with it");
  const at = (text) => build.indexOf(text);
  const built = at("\nRUN node scripts/check-node.mjs && node scripts/build-workspaces.mjs \\\n");
  const consoleIn = at("\nCOPY --from=console /src/apps/console/dist apps/console/dist\n");
  const paged = at("\nRUN node packages/serve/scripts/copy-page.mjs && test -f packages/serve/dist/console/index.html && rm -rf apps \\\n");
  assert.ok(built > at("\nCOPY packages packages\n") && at("\nCOPY packages packages\n") >= 0, "the workspace builds once its sources are in");
  assert.ok(consoleIn > built, "the console comes in after the workspace's build, so an edit to the console leaves that build cached");
  assert.ok(paged > consoleIn, "then the server's dist takes it, the build fails without it there, and the console's own files leave the image");
  assert.equal(build.match(/^COPY --from=console /gm)?.length, 1, "of the console's stage, the build takes its built files alone");
  for (const run of runs(build)) assert.doesNotMatch(run, /build-console|pnpm run build/, "no RUN of this stage builds the console");
  assert.match(runs(build).find((run) => run.includes("copy-page.mjs")) ?? "", / && find \/src ! -type l [^\n]* -exec chmod a\+rX,go-w \{\} \+$/, "the tree ends readable by all and writable by root alone");
});

test("the image's packages are laid from the archives the release packs: packed here outside a release, the release's own in one, and nothing of the checkout beside them but what the image names", async () => {
  const dockerfile = await readFile(DOCKERFILE, "utf8");
  const { PACKED_DIRECTORIES } = await import(pathToFileURL(join(ROOT, "scripts/pack-packages.mjs")).href);
  // The pack stage: the build's tree, with the daemon its stage built, packed by the list verify-packages packs.
  assert.match(dockerfile, /^FROM build AS pack$/m);
  const pack = stageOf(dockerfile, "pack");
  assert.deepEqual(runs(pack), ["RUN node scripts/pack-packages.mjs /packed"], "packed as the release packs, by its list");
  assert.deepEqual(pack.match(/^COPY .*$/gm), ["COPY connector connector", "COPY --from=computerd /src/packages/computer/dist/computerd-linux-amd64 /src/packages/computer/dist/computerd-linux-arm64 /src/packages/computer/dist/computerd.json packages/computer/dist/"], "the CLI packs its connector sources and the computer package packs its daemon for both architectures");
  // The stage the release replaces (--build-context packed=...): the archives alone, at its root.
  assert.match(dockerfile, /^FROM scratch AS packed\nCOPY --from=pack \/packed\/ \/\n\n/m, "the archives alone, so a build context of the release's archives stands in for it");
  // The layout: over the runtime's dependencies (each package's own node_modules from the lock), each package laid from
  // its archive by the same list, then the image's own additions, each named.
  assert.match(dockerfile, /^FROM runtime-deps AS layout$/m);
  const layout = stageOf(dockerfile, "layout");
  assert.match(layout, /^COPY --from=packed \/ \/tmp\/packed\/$/m, "it takes the stage packed, whichever stands for it");
  assert.match(runs(layout)[0], /^RUN node \/tmp\/lay\/packages\/serve\/docker\/lay-packages\.mjs \/tmp\/packed \/src \\\n +\$\(node --input-type=module -e '[^']*PACKED_DIRECTORIES[^']*'\) \\\n && rm -rf \/tmp\/packed \/tmp\/lay$/, "lay-packages.mjs lays the list pack-packages.mjs packs, then the archives go");
  assert.deepEqual(contextCopies(layout), [
    "packages/serve/docker/lay-packages.mjs /tmp/lay/packages/serve/docker/",
    "scripts/pack-packages.mjs scripts/is-main.mjs scripts/npm-command.mjs /tmp/lay/scripts/",
    "packages/serve/docker packages/serve/docker",
    "packages/serve/scripts/dial-conformance.mjs packages/serve/scripts/bake-harnesses.mjs packages/serve/scripts/bundle-runner.mjs packages/serve/scripts/compile-runner.mjs packages/serve/scripts/",
    "scripts/is-main.mjs scripts/",
  ], "of the checkout, the layout's tools and the image's own additions alone");
  assert.ok(runs(layout).includes("RUN node packages/serve/scripts/bundle-runner.mjs && test -f packages/serve/dist/runner-bundle/bin.js"), "the runner's bundle, from the laid serve package, which the image's runners start from");
  assert.deepEqual([...layout.matchAll(/^COPY --from=(computerd|phoned) (\S+)/gm)].map(([, stage, path]) => `${stage} ${path}`), [
    "computerd /src/packages/computer/dist/computerd-fixture-linux-amd64",
    "phoned /src/packages/computer/dist/phoned.jar",
  ], "and the two computer files no package ships");
  assert.match(runs(layout).at(-1), /^RUN find \/src\/packages \/src\/scripts ! -type l .* -exec chmod a\+rX,go-w \{\} \+$/, "every file readable by all and writable by root alone");
  // A workspace package the release does not pack leaves the image, and so does its link in node_modules.
  const unpacked = [];
  for (const directory of await readdir(join(ROOT, "packages"))) {
    const manifest = join(ROOT, "packages", directory, "package.json");
    if (existsSync(manifest) && !PACKED_DIRECTORIES.includes(directory)) unpacked.push(JSON.parse(await readFile(manifest, "utf8")).name);
  }
  const removed = runs(stageOf(dockerfile, "runtime-deps")).join("\n").match(/node_modules\/@parcha\/\S+/g) ?? [];
  assert.deepEqual(removed.map((path) => path.slice("node_modules/".length)).sort(), unpacked.sort(), "runtime-deps drops the link of every workspace package the release does not pack, and no other");
});

test("the runtime lays what changes least first: the tools, then the dependencies from a stage that reads no source, then the packages laid from their archives", async () => {
  const dockerfile = await readFile(DOCKERFILE, "utf8");
  assert.match(dockerfile, /^FROM deps AS runtime-deps$/m, "the runtime's dependencies start from the installed workspace");
  assert.equal(stageOf(dockerfile, "runtime-deps").match(/^(COPY|ADD) /gm), null, "and read nothing else: only a change to an install input rebuilds them");
  const runtime = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
  const at = (text) => runtime.indexOf(text);
  const deps = at("\nCOPY --from=runtime-deps --chown=root:root /src/node_modules /opt/agentrun/node_modules\n");
  assert.ok(deps >= 0, "the runtime takes node_modules from the runtime's dependencies");
  // One COPY of it: within one, the files pnpm linked to one inode stay one.
  assert.equal(runtime.match(/^COPY --from=runtime-deps /gm)?.length, 1, "in one COPY");
  for (const copy of ["COPY --from=adb ", "COPY --from=docker ", "COPY --from=ffmpeg ", "COPY --from=runas ", "setcap cap_chown,cap_setuid,cap_setgid,cap_setpcap+ep"]) assert.ok(at(copy) >= 0 && at(copy) < deps, `${copy.trim()} comes before the dependencies, which change more often`);
  assert.equal(runtime.slice(deps).match(/^COPY --from=(adb|docker|ffmpeg|runas) /gm), null, "and none of them after");
  // The packages from the layout stage, laid from the archives the release packs, then the baked harnesses: nothing of the
  // checkout's tree (its scripts, its root manifests, a package's sources) reaches the runtime.
  const copies = [...runtime.matchAll(/^COPY --from=(layout|build|computerd|phoned) (.*)$/gm)].map(([, stage, args]) => `${stage} ${args}`);
  assert.deepEqual(copies, [
    "layout --chown=root:root /src/packages /opt/agentrun/packages",
    "layout --chown=root:root /src/scripts /opt/agentrun/scripts",
    "build --chown=root:root /opt/harnesses /opt/harnesses",
    "build --chown=root:root /opt/agentrun-codex /opt/agentrun-codex",
  ], "the laid packages, the one repository script they import, then the baked harnesses and the pane's pinned Codex");
  assert.ok(at("\nCOPY --from=layout ") > deps, "after the dependencies, by far the image's largest layer");
  assert.equal(contextCopies(runtime).length, 0, "and nothing straight from the checkout");
});

test("every file the image adds beside the archives finds each file it imports by a relative path in the image", async () => {
  const dockerfile = await readFile(DOCKERFILE, "utf8");
  const layout = stageOf(dockerfile, "layout");
  const { PACKED_DIRECTORIES } = await import(pathToFileURL(join(ROOT, "scripts/pack-packages.mjs")).href);
  // What the layout adds from the context after the packages are laid (its own tools under /tmp/lay leave with the archives).
  const added = contextCopies(layout).filter((args) => !args.endsWith(" /tmp/lay/") && !args.includes("/tmp/lay/")).flatMap((args) => {
    const parts = args.split(" ");
    const [dest, sources] = [parts.at(-1), parts.slice(0, -1)];
    return sources.map((source) => ({ source, dest }));
  });
  const inImage = async (path) => {
    for (const { source, dest } of added) {
      if (path === source || (dest === source && path.startsWith(`${source}/`))) return true;
      if (dest.endsWith("/") && path === `${dest}${source.split("/").at(-1)}`) return true;
    }
    // A file of a laid package: its archive holds what its package.json's `files` names (npm packs each entry whole).
    const [top, directory, ...rest] = path.split("/");
    if (top !== "packages" || !PACKED_DIRECTORIES.includes(directory)) return false;
    const { files = [] } = JSON.parse(await readFile(join(ROOT, "packages", directory, "package.json"), "utf8"));
    const under = rest.join("/");
    return files.some((entry) => under === entry || under.startsWith(`${entry}/`));
  };
  const scripts = [];
  for (const { source } of added) {
    if (source.endsWith(".mjs")) scripts.push(source);
    else if (source === "packages/serve/docker") for (const file of await readdir(join(ROOT, source))) if (file.endsWith(".mjs")) scripts.push(`${source}/${file}`);
  }
  assert.ok(scripts.includes("packages/serve/scripts/dial-conformance.mjs") && scripts.includes("packages/serve/scripts/bake-harnesses.mjs"));
  for (const script of scripts) {
    for (const file of await withImports(script)) {
      if (file === script) continue;
      assert.ok(await inImage(file), `${script} imports ${file}, which the image does not hold`);
    }
  }
  // Serve's archive holds its dist bundled (scripts/pack-stage.mjs): of its JavaScript only the entries keep their paths, so
  // each serve dist file a helper imports by path is one of them.
  const { ENTRIES } = await import(pathToFileURL(join(ROOT, "packages/serve/scripts/pack-stage.mjs")).href);
  // A helper reaches one by a path relative to itself, or by its absolute path in the image (/opt/agentrun/...).
  const byImagePath = /["'`]\/opt\/agentrun\/(packages\/serve\/dist\/[^"'`]+)["'`]/g;
  for (const script of scripts) {
    const text = await readFile(join(ROOT, script), "utf8");
    const files = [...[...text.matchAll(RELATIVE_IMPORT)].map(([, spec]) => relative(ROOT, resolve(ROOT, dirname(script), spec))), ...[...text.matchAll(byImagePath)].map(([, file]) => file)];
    for (const file of files.filter((each) => each.startsWith("packages/serve/dist/") && each.endsWith(".js"))) {
      assert.ok(Object.hasOwn(ENTRIES, file.slice("packages/serve/dist/".length).replace(/\.js$/, "")), `${script} imports ${file}, which serve's bundle keeps only if pack-stage.mjs names it an entry`);
    }
  }
});
