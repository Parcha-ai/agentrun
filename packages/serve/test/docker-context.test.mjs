// What the image's build sees: the repository's .dockerignore over a context with a file of every kind, copied by
// BuildKit as the Dockerfile's `COPY . .` copies it. A secret (.env, .env.*, .npmrc) stays out wherever it is, and so do
// installed dependencies and build output. Skipped where Docker's buildx is missing. And what the image is built from.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { scratch } from "./support.mjs";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const buildx = spawnSync("docker", ["buildx", "version"], { stdio: "ignore" }).status === 0;

test("the image's build context holds the workspace and the console's sources, and never a .env, an .npmrc, node_modules or dist", { skip: !buildx && "docker buildx is not installed", timeout: 120_000 }, async (t) => {
  const dir = await scratch(t);
  const context = join(dir, "context");
  const kept = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.base.json", "packages/serve/src/server.ts", "packages/serve/docker/Dockerfile", "packages/serve/scripts/dial-conformance.mjs", "scripts/build-workspaces.mjs", "apps/console/package.json", "apps/console/pnpm-lock.yaml", "apps/console/pnpm-workspace.yaml", "apps/console/index.html", "apps/console/src/main.tsx"];
  const dropped = [
    ".env", ".env.local", ".env.production", ".npmrc",
    "packages/serve/.env", "packages/serve/.env.test", "packages/serve/.npmrc", "packages/serve/src/.env",
    "scripts/.env", "examples/.env", "apps/console/.env",
    "node_modules/zod/index.js", "packages/serve/node_modules/x/index.js", "packages/serve/dist/cli.js", "packages/serve/tsconfig.tsbuildinfo",
    "apps/console/node_modules/vite/index.js", "apps/console/dist/index.html", "apps/viewer/index.html",
    ".git/config", "docs/releasing.md", "examples/starter/index.ts", "examples/typed-research.ts", "render.yaml", "changes/x.md",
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

test("every stage builds on one digest-pinned debian trixie base, its Node the verified 24.22.3 alone, and the runtime has git 2.40 or newer", async () => {
  const dockerfile = await readFile(join(ROOT, "packages/serve/docker/Dockerfile"), "utf8");
  const stages = [...dockerfile.matchAll(/^FROM (?:--platform=\S+ )?(\S+)(?: AS (\S+))?$/gm)].map(([, image, name]) => ({ image, name }));
  assert.deepEqual(stages.map((stage) => stage.name), ["node", "android", "build", "adb", "docker", "ffmpeg", undefined], "a node stage, the Android SDK's stage, a build stage, the adb stage, the Docker client's stage, the ffmpeg stage and a runtime stage");
  assert.match(stages[0].image, /^debian:trixie-slim@sha256:[0-9a-f]{64}$/, "plain Debian, pinned by digest: no other Node in any layer");
  for (const stage of stages) assert.equal(stage.image, stages[0].image, "one base for every stage");
  // The node stage installs the release through install-node.sh, which verifies it against the pinned signer.
  const [, node] = dockerfile.split(/^FROM /m);
  assert.match(node, /^ARG NODE_VERSION=24\.22\.3$/m, "Node 24.22.3, the November 2026 security release");
  assert.match(node, /^ARG NODE_SIGNER=[0-9A-F]{40}$/m, "the signer pinned by its full fingerprint");
  assert.match(node, /^ARG NODE_RELEASE_KEYS=[0-9a-f]{40}$/m, "nodejs/release-keys pinned by commit");
  assert.match(node, /sh \/usr\/local\/sbin\/install-node\.sh "\$NODE_VERSION" "\$NODE_SIGNER" "\$NODE_RELEASE_KEYS" \/opt\/node/, "installed by the verifying script");
  assert.equal(dockerfile.match(/^COPY --from=node \/opt\/node\/ \/usr\/local\/$/gm)?.length, 2, "the build and runtime stages take that Node, and only it");
  const runtimeNode = /^RUN \[ "\$\(node --version\)" = v24\.22\.3 \][^\n]*\\\n[^\n]*find \/ -xdev -type f -name node ! -path \/usr\/local\/bin\/node/m;
  assert.match(dockerfile.slice(dockerfile.lastIndexOf("\nFROM ")), runtimeNode, "the runtime fails on any other node binary");
  // A source project's capture needs git (source-sync/capture-git.ts); the image holds itself to 2.40 by its own choice, and
  // trixie's is 2.47.
  const runtime = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
  const install = /apt-get install [^\n]*/.exec(runtime)?.[0] ?? "";
  assert.match(install, /--no-install-recommends/, "without recommends");
  for (const pkg of ["tini", "git"]) assert.match(install, new RegExp(`\\s${pkg}(\\s|$)`), `the runtime installs ${pkg}`);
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
  assert.ok(at("sha256sum -c") > at("curl") && at("sha256sum -c") < at("unzip -q"), "the zip is checked before anything in it is unpacked");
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
  assert.ok(at("https://download.docker.com/linux/static/stable/") >= 0, "from Docker's own static builds");
  assert.ok(at("sha256sum -c") > at("curl") && at("sha256sum -c") < at("tar -xzf"), "the tarball is checked before anything in it is unpacked");
  assert.ok(at("docker/docker --version") > at("tar -xzf"), "the build runs the client it unpacked, and holds it to its version");
  const runtime = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
  assert.doesNotMatch(/apt-get install [^\n]*/.exec(runtime)?.[0] ?? "", /\sdocker-cli(\s|$)/, "no Debian docker-cli (built with Go 1.24)");
  assert.match(runtime, /^COPY --from=docker \/opt\/docker\/docker \/usr\/local\/bin\/docker$/m, "the runtime has it on PATH");
  assert.match(runtime, /^RUN \[ "\$\(command -v docker\)" = \/usr\/local\/bin\/docker \] && docker --version \| grep -qF 'Docker version 29\.10\.1, '$/m, "an image without it, or with another, fails the build");
});

test("the image's Go builds use Go 1.26.11, the version both go.mod files name, and its npm is 11.21.3 from a tarball pinned by sha256", async () => {
  const dockerfile = await readFile(join(ROOT, "packages/serve/docker/Dockerfile"), "utf8");
  assert.match(dockerfile, /^COPY --from=golang:1\.26\.11-trixie@sha256:[0-9a-f]{64} \/usr\/local\/go \/usr\/local\/go$/m, "Go 1.26.11, pinned by digest");
  assert.equal(dockerfile.match(/^COPY --from=golang:/gm)?.length, 1, "one Go toolchain");
  for (const mod of ["packages/computer/daemon/go.mod", "packages/serve/runas/go.mod"])
    assert.match(await readFile(join(ROOT, mod), "utf8"), /^go 1\.26\.11$/m, `${mod} names the image's Go, which CI's setup-go installs`);
  const [, node] = dockerfile.split(/^FROM /m);
  assert.match(node, /^ADD --checksum=sha256:[0-9a-f]{64} https:\/\/registry\.npmjs\.org\/npm\/-\/npm-11\.21\.3\.tgz \/tmp\/npm\.tgz$/m, "npm 11.21.3, by sha256");
  assert.match(node, /npm install --global --prefix \/opt\/node --offline [^\n]*\/tmp\/npm\.tgz/, "installed from that tarball alone");
  assert.match(node, /\[ "\$\(PATH="\/opt\/node\/bin:\$PATH" npm --version\)" = 11\.21\.3 \]/, "and held to 11.21.3");
});

test("the image's ffmpeg is the recorder's alone: built from FFmpeg, x264 and zlib pinned by sha256 on the build machine, no Debian ffmpeg, and checked by running the recorder on it", async () => {
  const dockerfile = await readFile(join(ROOT, "packages/serve/docker/Dockerfile"), "utf8");
  const stage = /^FROM --platform=\$BUILDPLATFORM \S+ AS ffmpeg\n([\s\S]*?)\n\nFROM /m.exec(dockerfile)?.[1] ?? "";
  for (const source of [/https:\/\/ffmpeg\.org\/releases\/ffmpeg-[\d.]+\.tar\.xz \/tmp\/ffmpeg\.tar\.xz/, /https:\/\/snapshot\.debian\.org\/archive\/debian\/\d{8}T\d{6}Z\/pool\/main\/x\/x264\/\S+\.orig\.tar\.xz \/tmp\/x264\.tar\.xz/, /https:\/\/github\.com\/madler\/zlib\/releases\/download\/\S+\.tar\.xz \/tmp\/zlib\.tar\.xz/])
    assert.match(stage, new RegExp(`^ADD --checksum=sha256:[0-9a-f]{64} ${source.source}$`, "m"), `${source.source}, by sha256`);
  assert.match(stage, /--disable-everything /, "nothing but what the recorder names");
  for (const part of ["--enable-protocol=pipe,file", "--enable-demuxer=image2pipe", "--enable-parser=png,mjpeg", "--enable-decoder=png,mjpeg", "--enable-filter=scale,pad,format", "--enable-encoder=libx264", "--enable-muxer=mp4"])
    assert.ok(stage.includes(` ${part} `), `the recorder's ${part}`);
  const runtime = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
  assert.doesNotMatch(/apt-get install [^\n]*/.exec(runtime)?.[0] ?? "", /\sffmpeg(\s|$)/, "no Debian ffmpeg in the runtime");
  const copy = runtime.indexOf("COPY --from=ffmpeg /opt/ffmpeg/ /usr/local/\n");
  const check = runtime.indexOf("node /opt/agentrun/packages/serve/docker/ffmpeg-check.mjs");
  assert.ok(copy >= 0 && check > copy && check > runtime.indexOf("COPY --from=build"), "the runtime runs the recorder on the ffmpeg it copied, once the server's files are in");
});

test("the build stage builds phoned after the daemon, with a digest-pinned JDK 17 and the Android SDK's files from zips pinned by sha256", async () => {
  const dockerfile = await readFile(join(ROOT, "packages/serve/docker/Dockerfile"), "utf8");
  const stage = /^FROM \S+ AS android\n([\s\S]*?)\n\nFROM /m.exec(dockerfile)?.[1] ?? "";
  assert.match(stage, /^COPY --from=eclipse-temurin:17\.\S+@sha256:[0-9a-f]{64} \/opt\/java\/openjdk \/opt\/jdk-17$/m, "Temurin 17, pinned by digest");
  assert.match(stage, /^ADD --checksum=sha256:[0-9a-f]{64} https:\/\/dl\.google\.com\/android\/repository\/platform-35_r02\.zip \/tmp\/platform\.zip$/m, "platforms;android-35, from Google, by sha256");
  assert.match(stage, /^ADD --checksum=sha256:[0-9a-f]{64} https:\/\/dl\.google\.com\/android\/repository\/build-tools_r35_linux\.zip \/tmp\/build-tools\.zip$/m, "build-tools;35.0.0, from Google, by sha256");
  const build = /^FROM \S+ AS build\n([\s\S]*?)\n\nFROM /m.exec(dockerfile)?.[1] ?? "";
  assert.match(build, /^COPY --from=android \/opt\/jdk-17 \/opt\/jdk-17$/m);
  assert.match(build, /^COPY --from=android \/opt\/android-sdk \/opt\/android-sdk$/m);
  const at = (text) => build.indexOf(text);
  const daemon = at("pnpm --filter @parcha/agentrun-computer run build:daemon");
  const phoned = at("JAVA_HOME=/opt/jdk-17 ANDROID_HOME=/opt/android-sdk pnpm --filter @parcha/agentrun-computer run build:phoned");
  const check = at("pnpm --filter @parcha/agentrun-computer run check:phoned");
  assert.ok(daemon >= 0 && phoned >= 0 && check >= 0, `the stage builds the daemon, builds phoned and checks it (${daemon}, ${phoned}, ${check})`);
  assert.ok(phoned > daemon, "phoned builds after the daemon");
  assert.ok(check > phoned, "the build fails without phoned's dex jar, stamped with the package version");
  // CI's phoned job lays out the same SDK files from the same zips: one pair of pins.
  const action = await readFile(join(ROOT, ".github/actions/android-toolchain/action.yml"), "utf8");
  const pins = (text) => [...new Set(text.match(/\b[0-9a-f]{64}\b/g))].sort();
  assert.deepEqual(pins(action), pins(stage.split("\n").filter((line) => line.startsWith("ADD ")).join("\n")), "the action's zips are the Dockerfile's");
});

test("the build stage builds the console before the server, so the server's dist carries it, and keeps none of its sources", async () => {
  const dockerfile = await readFile(join(ROOT, "packages/serve/docker/Dockerfile"), "utf8");
  const build = dockerfile.slice(0, dockerfile.lastIndexOf("\nFROM "));
  const at = (text) => build.indexOf(text);
  const built = at("(cd apps/console && pnpm install --frozen-lockfile --ignore-scripts --store-dir /tmp/pnpm-store && pnpm run build)");
  assert.ok(built > at("pnpm install --frozen-lockfile --ignore-scripts --store-dir /tmp/pnpm-store \\") && built < at(" && pnpm run build &&"), "the console builds after the workspace's install and before its build");
  assert.ok(at("test -f packages/serve/dist/console/index.html") > at(" && pnpm run build &&"), "the build fails without the console in the server's dist");
  assert.ok(at("rm -rf /tmp/pnpm-store") > built && at("rm -rf /tmp/pnpm-store") < at(" && pnpm run build &&"), "pnpm's store leaves the layer once both installs are done");
  assert.ok(at("rm -rf apps") > at("test -f packages/serve/dist/console/index.html"), "the console's sources and dependencies leave the image");
});
