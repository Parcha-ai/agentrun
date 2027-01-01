# AgentRun's one image, the server and its runners, built from a checkout of this repository (from its root):
#   docker build -f packages/serve/docker/Dockerfile -t agentrun-server .
# One image for both, so a runner always knows the schema of the store its server set up. The default command is the
# server and one runner beside it, two processes in one container (docker/start.sh); with runners of their own, the
# server takes --no-runner and each runner is the same image given `runner --data /data --name <name> [--loops N]`
# (deploy/README.md, and deploy/compose.yaml for a server and two runners on one store). Everything they keep is under
# /data: mount one volume there, the same one in each.
# The base is pinned by digest (a multi-arch index); the dependencies by the workspace's pnpm-lock.yaml, dev ones
# included: the pi packages the server loads are the workspace's development dependencies, peers of its packages.
# Node is 26.13.0, the official build, installed from nodejs.org by install-node.sh, which verifies
# the release's signed checksums (the image has run Node 24.22.3 until now, and the package's `engines` floor is unchanged). The
# base is plain Debian trixie, so no other Node is in any layer. Node 26 holds more runs per runner pod than Node 24 (the
# memory the runner and each run process keep is smaller); the PR that moved it has the measurements.
FROM debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2 AS node
RUN apt-get update -qq \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ca-certificates curl gnupg xz-utils libatomic1 >/dev/null \
 && rm -rf /var/lib/apt/lists/*
COPY packages/serve/docker/install-node.sh /usr/local/sbin/install-node.sh
ARG TARGETARCH
# The key that signed this release's SHASUMS256.txt, by fingerprint, read from nodejs/release-keys at a pinned commit.
ARG NODE_VERSION=26.13.0
ARG NODE_SIGNER=C82FA3AE1CBEDC6BE46B9360C43CEC45C17AB93C
ARG NODE_RELEASE_KEYS=481637f813e912c4aa3622d7964ab426c97b8e8d
RUN sh /usr/local/sbin/install-node.sh "$NODE_VERSION" "$NODE_SIGNER" "$NODE_RELEASE_KEYS" /opt/node
# Node 26's binary links libatomic, which Debian's slim base lacks. Each build stage that takes this Node also takes the
# library from this stage, into the same multiarch directory under /usr/lib that Debian's libatomic1 uses (the jailed panes
# read /usr/lib, not /usr/local/lib), as a RUN with a mount so the Node copies below stay what the tests pin. The shipped
# image installs Debian's libatomic1 instead (its last stage), so a scanner sees the package.
# npm 11.21.3 in place of the 11.20.0 this Node ships: 11.20.0 bundles brace-expansion 5.0.9 and undici 6.28.0, each with
# a published advisory; 11.21.3 bundles 5.0.12 and 6.29.1. The server's npm installs a harness on first use
# (src/harness-install.ts), so it stays in the image. Its tarball is pinned by sha256 and bundles every dependency, so the
# install fetches nothing (--offline).
COPY packages/serve/docker/fetch-pinned.sh /usr/local/sbin/fetch-pinned.sh
RUN sh /usr/local/sbin/fetch-pinned.sh https://registry.npmjs.org/npm/-/npm-11.21.3.tgz /tmp/npm.tgz ee5fc68e724c4bdba38db9d96d9c661d4e736e4be7001ae44d2fbbaa52159514
RUN PATH="/opt/node/bin:$PATH" npm install --global --prefix /opt/node --offline --ignore-scripts --no-audit --no-fund /tmp/npm.tgz >/dev/null \
 && rm /tmp/npm.tgz \
 && [ "$(PATH="/opt/node/bin:$PATH" npm --version)" = 11.21.3 ]

# The Android SDK files phoned's build reads, at the pin of packages/computer/scripts/android-sdk.mjs: the platform's
# android.jar and core-for-system-modules.jar (platforms;android-35, r02), and d8 (build-tools;35.0.0), a jar the JDK
# runs on either architecture. Each zip from Google pinned by sha256; the JDK's jar takes the three files out, so no
# unzip is installed and nothing else of them is kept. The JDK is Eclipse Temurin 17's, pinned by digest (a multi-arch
# index); the phoned stage takes it from here.
FROM debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2 AS android
COPY --from=eclipse-temurin:17.0.21_9-jdk@sha256:5465815640e10433422217335e15a523a3e57021a1f2ae0fc3849380d237979f /opt/java/openjdk /opt/jdk-17
RUN apt-get update -qq \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ca-certificates curl >/dev/null \
 && rm -rf /var/lib/apt/lists/*
COPY packages/serve/docker/fetch-pinned.sh /usr/local/sbin/fetch-pinned.sh
RUN sh /usr/local/sbin/fetch-pinned.sh https://dl.google.com/android/repository/platform-35_r02.zip /tmp/platform.zip 0988cacad01b38a18a47bac14a0695f246bc76c1b06c0eeb8eb0dc825ab0c8e0
RUN sh /usr/local/sbin/fetch-pinned.sh https://dl.google.com/android/repository/build-tools_r35_linux.zip /tmp/build-tools.zip bd3a4966912eb8b30ed0d00b0cda6b6543b949d5ffe00bea54c04c81e1561d88
RUN install -d /tmp/x /opt/android-sdk/platforms /opt/android-sdk/build-tools/35.0.0/lib && cd /tmp/x \
 && /opt/jdk-17/bin/jar xf /tmp/platform.zip android-35/android.jar android-35/core-for-system-modules.jar \
 && /opt/jdk-17/bin/jar xf /tmp/build-tools.zip android-15/lib/d8.jar \
 && mv android-35 /opt/android-sdk/platforms/android-35 \
 && mv android-15/lib/d8.jar /opt/android-sdk/build-tools/35.0.0/lib/d8.jar \
 && rm -rf /tmp/x /tmp/platform.zip /tmp/build-tools.zip

# The build is cut into stages by what each reads, so an edit rebuilds only the stages whose inputs it changed, and the
# runtime lays what changes least first: a source edit reuses the installed dependencies and every build that does not
# read the file, and replaces only the image's last, small layers. Go's build cache and npm's cache are cache mounts: no
# layer holds one, they only speed a rebuild on a builder that keeps them, and Go and npm check what they take from one
# (Go by the hash of each input, npm by the lock's sha512). pnpm's store is not a cache mount: see the deps stage.

# The narrow inputs later stages take in place of whole files or folders (docker/build-inputs.mjs): the pnpm version
# package.json pins, the files `pnpm install` reads (the lockfiles, the workspace's settings, each package's package.json
# and, of each bin it links, the mode and `#!` line alone), and the computer package's version alone, which phoned's
# build stamps. This stage runs again for any change to the context, but its output changes only when one
# of those does, so the stages that copy from it are reused for every other edit.
FROM debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2 AS inputs
COPY --from=node /opt/node/ /usr/local/
RUN --mount=from=node,source=/usr/lib,target=/n for f in /n/*-linux-gnu/libatomic.so.1; do d=/usr/lib/$(basename "$(dirname "$f")"); mkdir -p "$d" && cp -L "$f" "$d/"; done && ldconfig
RUN --mount=type=bind,target=/ctx node /ctx/packages/serve/docker/build-inputs.mjs /ctx /out

# The computer daemon (computerd), built for both architectures into the computer package's dist, where a computer finds
# it, from packages/computer/daemon and the daemon's own version (src/daemon-version.ts) alone, so a release that leaves
# both as they were ships the same bytes: its build stamps that version and records the source
# it came from (dist/computerd.json). Go 1.26.11, the version both go.mod files name, from the official image pinned by
# digest (a multi-arch index). The toolchain stays in this stage; GOTOOLCHAIN=local fetches no other. The runtime copies
# dist as this stage leaves it, so it ends readable by all and writable by root alone (a+rX,go-w), as the build's tree
# does.
FROM debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2 AS computerd
COPY --from=node /opt/node/ /usr/local/
RUN --mount=from=node,source=/usr/lib,target=/n for f in /n/*-linux-gnu/libatomic.so.1; do d=/usr/lib/$(basename "$(dirname "$f")"); mkdir -p "$d" && cp -L "$f" "$d/"; done && ldconfig
COPY --from=golang:1.26.11-trixie@sha256:f9e99477a80ccd7adfb69780510b22c7249ce9169885f18aa762cd886e75e018 /usr/local/go /usr/local/go
ENV PATH=/usr/local/go/bin:$PATH GOTOOLCHAIN=local GOPATH=/tmp/go CGO_ENABLED=0
WORKDIR /src/packages/computer
COPY packages/computer/scripts/build-daemon.mjs packages/computer/scripts/daemon-source.mjs scripts/
COPY packages/computer/src/daemon-version.ts src/
COPY packages/computer/daemon daemon/
RUN --mount=type=cache,id=agentrun-go-build,target=/root/.cache/go-build \
    node scripts/build-daemon.mjs \
 && test -x dist/computerd-linux-amd64 && test -x dist/computerd-linux-arm64 \
 && (cd daemon && GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o ../dist/computerd-fixture-linux-amd64 ./cmd/fixture) \
 && chmod -R a+rX,go-w dist

# agentrun-runas (packages/serve/runas), the helper that starts each run's process as a uid of its own, and agentrun-jail
# (its jail/ folder), which starts a codemode script's host, or a pane's CLI, confined, each built for this image's
# architecture alone, from their own folder; the final stage copies them.
FROM debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2 AS runas
COPY --from=golang:1.26.11-trixie@sha256:f9e99477a80ccd7adfb69780510b22c7249ce9169885f18aa762cd886e75e018 /usr/local/go /usr/local/go
ENV PATH=/usr/local/go/bin:$PATH GOTOOLCHAIN=local GOPATH=/tmp/go CGO_ENABLED=0
WORKDIR /src/packages/serve/runas
COPY packages/serve/runas/ ./
RUN --mount=type=cache,id=agentrun-go-build,target=/root/.cache/go-build \
    go build -trimpath -ldflags=-s -o /opt/runas/agentrun-runas . \
 && go build -trimpath -ldflags=-s -o /opt/runas/agentrun-jail ./jail

# phoned, the phone's driver (dist/phoned.jar), which the phone provider pushes to each phone, from
# packages/computer/daemon-android and the package's version alone, with a JDK 17 and the Android SDK's files (the android
# stage), which stay here. Its dist ends a+rX,go-w too.
FROM debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2 AS phoned
COPY --from=node /opt/node/ /usr/local/
RUN --mount=from=node,source=/usr/lib,target=/n for f in /n/*-linux-gnu/libatomic.so.1; do d=/usr/lib/$(basename "$(dirname "$f")"); mkdir -p "$d" && cp -L "$f" "$d/"; done && ldconfig
COPY --from=android /opt/jdk-17 /opt/jdk-17
COPY --from=android /opt/android-sdk /opt/android-sdk
WORKDIR /src/packages/computer
COPY --from=inputs /out/computer/package.json ./
COPY packages/computer/scripts/build-phoned.mjs packages/computer/scripts/android-sdk.mjs packages/computer/scripts/check-phoned-jar.mjs scripts/
COPY packages/computer/daemon-android daemon-android/
RUN JAVA_HOME=/opt/jdk-17 ANDROID_HOME=/opt/android-sdk node scripts/build-phoned.mjs \
 && node scripts/check-phoned-jar.mjs \
 && chmod -R a+rX,go-w dist

# The workspace's dependencies. pnpm, the version package.json's packageManager pins (the inputs stage reads it out, so
# no other edit to package.json fetches pnpm again), installs the workspace as a checkout does (nodeLinker: hoisted, so
# node_modules is laid out as npm's was), from its install inputs alone. Its store sits beside the tree while it installs
# and leaves in the same RUN, so no layer holds it. Never a cache mount: pnpm links each file from a store on the tree's
# own filesystem, so files of one content (two builds of one binary, a package installed at two paths) are one inode in
# the image, about 250 MB less of it, and a mount is another filesystem, where every file would be a copy. The console's
# stage, the build stage and the runtime's dependencies all start from this stage, so a source edit installs nothing
# again; an edit to a manifest, a lockfile, the workspace's settings or a bin's `#!` line does, and rebuilds those three.
FROM debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2 AS deps
COPY --from=node /opt/node/ /usr/local/
RUN --mount=from=node,source=/usr/lib,target=/n for f in /n/*-linux-gnu/libatomic.so.1; do d=/usr/lib/$(basename "$(dirname "$f")"); mkdir -p "$d" && cp -L "$f" "$d/"; done && ldconfig
RUN [ "$(node --version)" = v26.13.0 ]
COPY --from=inputs /out/pnpm-version /tmp/pnpm-version
RUN npm install --global --ignore-scripts --no-audit --no-fund "pnpm@$(cat /tmp/pnpm-version)" \
 && [ "$(pnpm --version)" = "$(cat /tmp/pnpm-version)" ]
WORKDIR /src
COPY --from=inputs /out/workspace/ ./
RUN pnpm install --frozen-lockfile --ignore-scripts --store-dir /tmp/pnpm-store \
 && rm -rf /tmp/pnpm-store

# The console (apps/console, its own lockfile), built from its own inputs alone: its folder (its test files too: its
# build type-checks them and Tailwind reads class names from them), the sources it imports through its aliases (INPUTS in
# scripts/build-console.mjs: the DSL's, serve's timeline and tool names, the client's run statuses, web's text-urls, pi-browser's core and the
# workflow views'), the
# run-export fixture its share page's fixture imports, and the scripts its build runs. An edit to anything else leaves
# this stage cached, and an import of a file it does not copy fails its build: the stage holds nothing else to read in
# its place. (A glob over a folder it lacks would match nothing in silence; the one its build reads, Tailwind's
# `content`, stays inside apps/console and the folders this stage copies, and docker-context.test.mjs holds it there.)
FROM deps AS console
COPY --from=inputs /out/console/ ./
RUN cd apps/console && pnpm install --frozen-lockfile --ignore-scripts --store-dir /tmp/pnpm-store \
 && rm -rf /tmp/pnpm-store
COPY apps/console apps/console
COPY packages/dsl/src packages/dsl/src
COPY packages/dsl/schema packages/dsl/schema
COPY packages/client/src/run-status.ts packages/client/src/
COPY packages/client/src/restart-policy.ts packages/client/src/
COPY packages/serve/src/timeline packages/serve/src/timeline
COPY packages/serve/src/message-api.ts packages/serve/src/
COPY packages/serve/src/tool-names.ts packages/serve/src/
COPY packages/serve/src/questions.ts packages/serve/src/
COPY packages/serve/src/person-day.ts packages/serve/src/
COPY packages/serve/src/refusal-words.ts packages/serve/src/
COPY packages/serve/src/device-kinds packages/serve/src/device-kinds
COPY packages/serve/src/runner/failure-cause.ts packages/serve/src/runner/
COPY packages/serve/src/redact/shapes.json packages/serve/src/redact/
COPY packages/web/src/text-urls.ts packages/web/src/
COPY packages/pi-browser/src/core packages/pi-browser/src/core
COPY packages/workflow-ui/src packages/workflow-ui/src
COPY packages/serve/test/fixtures/run-export/golden.json packages/serve/test/fixtures/run-export/
COPY scripts/build-console.mjs scripts/credential-shapes.mjs scripts/is-main.mjs scripts/pnpm-command.mjs scripts/pnpm-lock.mjs scripts/
RUN cd apps/console && pnpm run build

# The workspace's build, from the checkout without the console (the three entries below, with the manifests the deps stage
# holds, are the context's allowlist less apps/console), so an edit to the console leaves the first RUN cached. It runs the
# root build script without the console (package.json's `build`: check-node, then build-workspaces --console, which builds
# the console beside the workspaces); the console's own stage builds that. packages/ comes whole, the Go and Java sources with it, since the image ships
# them: an edit to those rebuilds the workspace too, besides its own stage.
# The coding-agent CLIs the adapters develop against (dev dependencies, so pnpm installs them) are removed after the
# workspace build, which type-checks against them: the Claude Agent SDK with its platform packages (they hold the Claude
# CLI) and the Codex CLI with its platform packages (they hold its binary), with their bin links. Each installs itself on
# first use into the data's harnesses (src/harness-install.ts): docker/image-check.sh names them. Never `pnpm prune --prod`:
# the pi packages the server loads are dev dependencies too. The image's node_modules is the runtime-deps stage's, which
# leaves them out by the same list; they go here too, so the harness bake below runs beside the tree the image ships.
FROM deps AS build
COPY tsconfig.base.json ./
COPY scripts scripts
COPY packages packages
RUN node scripts/check-node.mjs && node scripts/build-workspaces.mjs \
 && rm -rf node_modules/@anthropic-ai/claude-agent-sdk node_modules/@anthropic-ai/claude-agent-sdk-* \
      node_modules/@anthropic-ai/claude-code node_modules/.bin/claude \
      node_modules/@openai/codex node_modules/@openai/codex-* node_modules/.bin/codex
# The console the console's stage built, into the server's dist by the step of the server's build that copies it there
# (scripts/copy-page.mjs, which the build above ran with no console to copy); then the console's files go: the image keeps
# the built ones alone.
# Every file ends readable by all and writable by root alone (a+rX,go-w). find changes only the files that are not, so
# this layer holds no second copy of the dependency tree the install laid.
COPY --from=console /src/apps/console/dist apps/console/dist
RUN node packages/serve/scripts/copy-page.mjs && test -f packages/serve/dist/console/index.html && rm -rf apps \
 && find /src ! -type l \( ! -perm -444 -o -perm /022 -o \( \( -type d -o -perm /111 \) ! -perm -111 \) \) -exec chmod a+rX,go-w {} +
# The CLI harnesses this image runs without fetching them, when the build names them (AGENTRUN_BAKE_HARNESSES, say
# claude-agent,codex; none by default, so the image ships no coding-agent CLI): each laid by the first use's own `npm ci`
# from the lock serve ships, at its adapter's pin, every package held to its sha512, into /opt/harnesses (outside the
# tree image-check.sh reads), root's and read-only, each sealed beside it (<id>@<version>-<platform>.seal.json: the
# digest of its files and of its lock). Each claim verifies the install at the pin and loads it directly
# from here (AGENTRUN_BAKED_HARNESSES, below), without a link from the data volume. A refused install cannot be
# replaced from npm. An API-only server fetches no harness at run time. A missing harness fails on first use.
# OpenCode (opencode) is baked the same way and adds about 205 MiB (80 MB compressed). An API-only server runs it only from
# here, and only where AGENTRUN_SERVE_HARNESSES names it.
# Each harness's programs (Codex and the programs it starts, the Claude CLI, OpenCode) are left 0711, so a
# process the server's user starts from one is not dumpable; the seal holds their sha256, mode and size, which the server
# checks without reading them. Nothing after the seal adds read back: only group and other write come off.
# npm's cache is a cache mount: a rebuild on a builder that keeps it fetches no package again, and npm checks each one
# against the lock's sha512 either way.
ARG AGENTRUN_BAKE_HARNESSES=""
RUN --mount=type=cache,id=agentrun-npm-cache,target=/root/.npm,sharing=locked \
    install -d -m 0755 /opt/harnesses \
 && if [ -n "$AGENTRUN_BAKE_HARNESSES" ]; then node packages/serve/scripts/bake-harnesses.mjs /opt/harnesses "$AGENTRUN_BAKE_HARNESSES"; fi \
 && chmod -R go-w /opt/harnesses
# The pinned Codex a Codex pane runs (runner/codex-attach.ts ATTACH_CODEX_VERSION: its agent loop on the server), laid at
# /opt/agentrun-codex (BAKED_CODEX, outside the tree image-check.sh reads) by the pane's own script, its platform package
# checked against the pinned integrity before it is unpacked (scripts/bake-pane-codex.mjs). A pane's start then fetches
# no Codex on the server: the script finds this copy first. AGENTRUN_BAKE_PANE_CODEX=0 leaves it out, and a pane fetches it
# on first use, as before.
ARG AGENTRUN_BAKE_PANE_CODEX=1
RUN --mount=type=cache,id=agentrun-npm-cache,target=/root/.npm,sharing=locked \
    install -d -m 0755 /opt/agentrun-codex \
 && if [ "$AGENTRUN_BAKE_PANE_CODEX" = 1 ]; then node packages/serve/scripts/bake-pane-codex.mjs /opt/agentrun-codex; fi \
 && chmod -R a+rX,go-w /opt/agentrun-codex

# Every package the release packs (scripts/pack-packages.mjs, the list verify-packages packs and checks), packed from this
# build as npm packs it, the computer package with the daemon its own stage built for both architectures. The image is laid
# from these archives (the layout stage), never from the build's tree. The release replaces the stage `packed` with the
# archives its verify job checked and the publish job uploads (--build-context packed=.release/packages), so a released
# image runs the bytes npm serves.
FROM build AS pack
COPY connector connector
COPY --from=computerd /src/packages/computer/dist/computerd-linux-amd64 /src/packages/computer/dist/computerd-linux-arm64 /src/packages/computer/dist/computerd.json packages/computer/dist/
RUN node scripts/pack-packages.mjs /packed

FROM scratch AS packed
COPY --from=pack /packed/ /

# What the image keeps of the workspace's dependencies: the installed tree without the coding-agent CLIs (the build stage's
# list), every file readable by all and writable by root alone. It reads none of the checkout's source, so the runtime's
# layer of it, by far the image's largest, is rebuilt only when an install input changes.
FROM deps AS runtime-deps
RUN rm -rf node_modules/@anthropic-ai/claude-agent-sdk node_modules/@anthropic-ai/claude-agent-sdk-* \
      node_modules/@anthropic-ai/claude-code node_modules/.bin/claude \
      node_modules/@openai/codex node_modules/@openai/codex-* node_modules/.bin/codex \
      node_modules/@parcha/agentrun-computer-bench node_modules/@parcha/agentrun-slack \
 && find /src/node_modules ! -type l \( ! -perm -444 -o -perm /022 -o \( \( -type d -o -perm /111 \) ! -perm -111 \) \) -exec chmod a+rX,go-w {} +

# The packages the image runs, each laid from its archive (lay-packages.mjs) beside its own node_modules from the install,
# so the image runs the files npm ships and none of the checkout's: no source, no test, no build script. The workspace's
# other packages (computer-bench and slack, which the release does not pack) go, and their links went above. Then what the image
# adds that no package ships, each named: serve's docker/ (the entrypoint's start.sh, the checks the build runs), the two
# operator scripts an image runs (dial-conformance.mjs, and bake-harnesses.mjs, which an image built from this one bakes
# its harnesses with), phoned and the computerd fixture (their own stages). Every file ends readable by all and writable
# by root alone.
FROM runtime-deps AS layout
COPY --from=packed / /tmp/packed/
COPY packages/serve/docker/lay-packages.mjs /tmp/lay/packages/serve/docker/
COPY scripts/pack-packages.mjs scripts/is-main.mjs scripts/npm-command.mjs /tmp/lay/scripts/
RUN node /tmp/lay/packages/serve/docker/lay-packages.mjs /tmp/packed /src \
      $(node --input-type=module -e 'console.log((await import("/tmp/lay/scripts/pack-packages.mjs")).PACKED_DIRECTORIES.join(" "))') \
 && rm -rf /tmp/packed /tmp/lay
COPY packages/serve/docker packages/serve/docker
# The build stages' downloader, which the finished image has no use for.
RUN rm packages/serve/docker/fetch-pinned.sh
COPY packages/serve/scripts/dial-conformance.mjs packages/serve/scripts/bake-harnesses.mjs packages/serve/scripts/bundle-runner.mjs packages/serve/scripts/compile-runner.mjs packages/serve/scripts/
# dial-conformance.mjs, bundle-runner.mjs and compile-runner.mjs ask scripts/is-main.mjs whether they are the command: the one file of the
# repository's scripts/ the image keeps.
COPY scripts/is-main.mjs scripts/
# The runner's own bundle (bundle-runner.mjs: the runner and a run's process, their dependencies and the workspace's
# packages in it), bundled from the serve package as its archive laid it and the dependencies installed beside it, into
# its dist/runner-bundle/. The image's runners start from it (docker/start.sh). No package ships it: it holds code the
# image already carries under node_modules.
RUN node packages/serve/scripts/bundle-runner.mjs && test -f packages/serve/dist/runner-bundle/bin.js
COPY --from=computerd /src/packages/computer/dist/computerd-fixture-linux-amd64 packages/computer/dist/
COPY --from=phoned /src/packages/computer/dist/phoned.jar packages/computer/dist/
RUN find /src/packages /src/scripts ! -type l \( ! -perm -444 -o -perm /022 -o \( \( -type d -o -perm /111 \) ! -perm -111 \) \) -exec chmod a+rX,go-w {} +

# adb (Android platform-tools), which the phone provider drives its phone with from this machine: r35.0.2, its zip
# pinned by sha256. Google builds platform-tools for x86-64 Linux alone, so the arm64 image carries no adb, and the
# server says so in Settings → Computers ("this server's image has no adb for arm64 (…): Phone harness needs an x86-64
# server"). It needs only the C library.
FROM debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2 AS adb
ARG TARGETARCH
ARG PLATFORM_TOOLS_ZIP=https://dl.google.com/android/repository/platform-tools_r35.0.2-linux.zip
ARG PLATFORM_TOOLS_SHA256=acfdcccb123a8718c46c46c059b2f621140194e5ec1ac9d81715be3d6ab6cd0a
COPY packages/serve/docker/fetch-pinned.sh /usr/local/sbin/fetch-pinned.sh
RUN install -d /opt/adb \
 && if [ "$TARGETARCH" = amd64 ]; then \
      apt-get update -qq \
      && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ca-certificates curl unzip >/dev/null \
      && sh /usr/local/sbin/fetch-pinned.sh "$PLATFORM_TOOLS_ZIP" /tmp/platform-tools.zip "$PLATFORM_TOOLS_SHA256" \
      && unzip -q -j /tmp/platform-tools.zip platform-tools/adb -d /opt/adb \
      && /opt/adb/adb version | grep -q '^Version 35\.0\.2-'; \
    fi

# The Docker client (the CLI alone, no daemon), for a run's Docker box: Docker's own static build of 29.10.1, its tarball
# for each architecture pinned by sha256, and only its docker binary kept. Debian's docker-cli (26.1) was built with Go
# 1.24, which gets no more security fixes; Docker builds this one with a supported Go (go1.27.4). Its API version
# negotiation still reaches the Docker Engine 26 this image's compose.yaml asks of a host.
FROM debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2 AS docker
ARG TARGETARCH
ARG DOCKER_VERSION=29.10.1
ARG DOCKER_SHA256_AMD64=061642059fa7f2ed9b2f04a327a951cff4249585cf04b2661c2a6539197c9962
ARG DOCKER_SHA256_ARM64=a38c8a9ef6d17bce07499bfd3a3688542274769dc3b4f75c06ea2705fe65053e
COPY packages/serve/docker/fetch-pinned.sh /usr/local/sbin/fetch-pinned.sh
RUN case "$TARGETARCH" in amd64) a=x86_64 s="$DOCKER_SHA256_AMD64" ;; arm64) a=aarch64 s="$DOCKER_SHA256_ARM64" ;; *) echo "no Docker client for $TARGETARCH" >&2; exit 1 ;; esac \
 && apt-get update -qq \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ca-certificates curl >/dev/null \
 && sh /usr/local/sbin/fetch-pinned.sh "https://download.docker.com/linux/static/stable/$a/docker-$DOCKER_VERSION.tgz" /tmp/docker.tgz "$s" \
 && install -d /opt/docker \
 && tar -xzf /tmp/docker.tgz -C /opt/docker --strip-components=1 docker/docker \
 && /opt/docker/docker --version | grep -qF "Docker version $DOCKER_VERSION, "

# ffmpeg, which records an agent's screen where its computer says record: true (src/computer-record.ts), built with only
# what the recorder's arguments use: PNG and JPEG frames piped in (image2pipe), scaled, padded and turned into yuv420p,
# H.264 by x264 into fragmented MP4, one static binary of about 6 MB in place of Debian's ffmpeg (about 158 MiB with its
# libraries). FFmpeg 9.0.2, x264 0.165.3223 (Debian's source tarball of it, from snapshot.debian.org) and zlib 1.4 (PNG's
# inflate), each pinned by sha256. Built on the build machine's own architecture for the image's, a cross compiler for
# the other one, so the arm64 image never compiles under emulation. x264 makes the binary GPL, as Debian's ffmpeg was:
# their licence files go beside it, in /usr/local/share/doc/ffmpeg.
FROM --platform=$BUILDPLATFORM debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2 AS ffmpeg
ARG BUILDARCH
ARG TARGETARCH
RUN apt-get update -qq \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ca-certificates curl >/dev/null \
 && rm -rf /var/lib/apt/lists/*
COPY packages/serve/docker/fetch-pinned.sh /usr/local/sbin/fetch-pinned.sh
RUN sh /usr/local/sbin/fetch-pinned.sh https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz /tmp/ffmpeg.tar.xz 8c3850283eb25fa026482078a04051e0be17347b09ef81a0849bec15a96e002e
RUN sh /usr/local/sbin/fetch-pinned.sh https://snapshot.debian.org/archive/debian/20261101T000000Z/pool/main/x/x264/x264_0.165.3223%2Bgit20250910.0480cb0.orig.tar.xz /tmp/x264.tar.xz de68ca43d0c6e09baeb86a38ed5cde86b0a84a21d6babcc569804201dc9df133
RUN sh /usr/local/sbin/fetch-pinned.sh https://github.com/madler/zlib/releases/download/v1.4/zlib-1.4.tar.xz /tmp/zlib.tar.xz 4f11c512053d7bab8d9e9b89bde3575add3e4c50a383b42ef6cb837035fc5a7c
RUN case "$TARGETARCH" in amd64) t=x86_64-linux-gnu a=x86_64 ;; arm64) t=aarch64-linux-gnu a=aarch64 ;; *) echo "no ffmpeg for $TARGETARCH" >&2; exit 1 ;; esac \
 && cross="" && if [ "$BUILDARCH" != "$TARGETARCH" ]; then cross="gcc-$(echo "$t" | tr _ -) libc6-dev-$TARGETARCH-cross"; fi \
 && apt-get update -qq \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends gcc libc6-dev make nasm pkgconf xz-utils $cross >/dev/null \
 && rm -rf /var/lib/apt/lists/* \
 && j="$(nproc)" && p=/opt/ff && install -d /tmp/z /tmp/x /tmp/f \
 && tar -xJf /tmp/zlib.tar.xz -C /tmp/z --strip-components=1 && cd /tmp/z \
 && CHOST="$t" ./configure --static --prefix="$p" >/dev/null && make -j"$j" install >/dev/null \
 && tar -xJf /tmp/x264.tar.xz -C /tmp/x --strip-components=1 && cd /tmp/x \
 && ./configure --host="$t" --cross-prefix="$t-" --prefix="$p" --enable-static --disable-cli --bit-depth=8 --chroma-format=420 \
      --disable-opencl --disable-avs --disable-swscale --disable-lavf --disable-ffms --disable-gpac --disable-lsmash >/dev/null \
 && make -j"$j" install-lib-static >/dev/null \
 && tar -xJf /tmp/ffmpeg.tar.xz -C /tmp/f --strip-components=1 && cd /tmp/f \
 && PKG_CONFIG_LIBDIR="$p/lib/pkgconfig" ./configure --enable-cross-compile --arch="$a" --target-os=linux --cross-prefix="$t-" \
      --pkg-config=pkg-config --pkg-config-flags=--static --extra-cflags="-I$p/include" --extra-ldflags="-L$p/lib -static" \
      --disable-everything --disable-autodetect --disable-doc --disable-debug --disable-network --disable-programs --enable-ffmpeg \
      --disable-avdevice --disable-swresample --enable-gpl --enable-libx264 --enable-zlib \
      --enable-protocol=pipe,file --enable-demuxer=image2pipe --enable-parser=png,mjpeg --enable-decoder=png,mjpeg \
      --enable-filter=scale,pad,format --enable-encoder=libx264 --enable-muxer=mp4 >/dev/null \
 && make -j"$j" ffmpeg >/dev/null \
 && install -d /opt/ffmpeg/bin /opt/ffmpeg/share/doc/ffmpeg \
 && "$t-strip" -o /opt/ffmpeg/bin/ffmpeg ffmpeg \
 && cp LICENSE.md COPYING.GPLv2 /opt/ffmpeg/share/doc/ffmpeg/ \
 && cp /tmp/x/COPYING /opt/ffmpeg/share/doc/ffmpeg/COPYING.x264 && cp /tmp/z/LICENSE /opt/ffmpeg/share/doc/ffmpeg/LICENSE.zlib

# The audio reader is a separate executable. Build the same pinned sources again
# with no protocols and no CLI. Only the MOV demuxer and AAC decoder are linked.
RUN case "$TARGETARCH" in amd64) t=x86_64-linux-gnu a=x86_64 ;; arm64) t=aarch64-linux-gnu a=aarch64 ;; *) exit 1 ;; esac \
 && mkdir /tmp/audio && tar -xJf /tmp/ffmpeg.tar.xz -C /tmp/audio --strip-components=1 && cd /tmp/audio \
 && ./configure --enable-cross-compile --arch="$a" --target-os=linux --cross-prefix="$t-" \
      --disable-everything --disable-autodetect --disable-doc --disable-debug --disable-network --disable-programs \
      --disable-avdevice --disable-swresample --disable-swscale --disable-avfilter --disable-protocols \
      --disable-x86asm --enable-demuxer=mov --enable-decoder=aac >/dev/null \
 && make -j"$(nproc)" libavformat/libavformat.a libavcodec/libavcodec.a libavutil/libavutil.a >/dev/null \
 && cp COPYING.LGPLv2.1 /opt/ffmpeg/share/doc/ffmpeg/
COPY packages/serve/docker/audio-samples.c /tmp/audio/
RUN case "$TARGETARCH" in amd64) t=x86_64-linux-gnu ;; arm64) t=aarch64-linux-gnu ;; *) exit 1 ;; esac \
 && cd /tmp/audio && "$t-gcc" -std=c17 -O2 -static -s -I. audio-samples.c \
      libavformat/libavformat.a libavcodec/libavcodec.a libavutil/libavutil.a \
      -lm -pthread -o /opt/ffmpeg/bin/agentrun-audio-samples \
 && /usr/bin/test -s /opt/ffmpeg/bin/agentrun-audio-samples
# A native build also checks the process limits and syscall allowlist at
# the first input read. The instrumented executable stays in this stage.
COPY packages/serve/docker/audio-samples-limits.c /tmp/audio/
RUN if [ "$BUILDARCH" = "$TARGETARCH" ]; then \
      cd /tmp/audio && gcc -std=c17 -O2 -static -I. audio-samples.c audio-samples-limits.c \
        -Wl,--wrap=setrlimit,--wrap=alarm,--wrap=av_max_alloc,--wrap=fread \
        libavformat/libavformat.a libavcodec/libavcodec.a libavutil/libavutil.a \
        -lm -pthread -o limits || exit 1; \
      rc=0; ./limits </dev/null || rc=$?; test "$rc" = 73 || exit 1; \
      if [ "$TARGETARCH" = amd64 ]; then \
        rc=0; CHECK_COMPAT_ARCH=1 ./limits </dev/null || rc=$?; \
        test "$rc" = 159; \
      fi; \
    fi

FROM debian:trixie-slim@sha256:a72b4433de1cf7d6bae0c4cee74d0547f58601a643b3375f070c51600d63b6b2
COPY --from=node /opt/node/ /usr/local/
# Node's libatomic comes from Debian's libatomic1 below (apt), not copied: the image ships it, so it has a dpkg record and
# an image scanner reports its advisories. Nothing before that step runs Node.
# The node user (1000:1000) the official node image has, which the server runs as and /data belongs to.
RUN groupadd --gid 1000 node && useradd --uid 1000 --gid node --shell /bin/bash --create-home node
# A run's process runs as a user of its own: slot s of a runner as uid and gid 1001 + s (s < 256, the helper's compiled
# range), each a user with no home and no shell in a group of its own. node is in none of them, and no slot is in node's
# group: node stays in one group (its own, 1000), so a platform that reads its groups at start (Northflank's environment
# injector refused 257) sees one. A run's folders are its slot's uid's and node's group's (2770, setgid) while it runs, the
# helper's `own`, so the server reads them through that one group and nothing of one run is another's.
RUN s=0 && while [ "$s" -lt 256 ]; do \
      id=$((1001 + s)) \
      && groupadd --gid "$id" "run-$s" \
      && useradd --uid "$id" --gid "$id" --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "run-$s" \
      && s=$((s + 1)); \
    done \
 && [ "$(id -G node)" = 1000 ] \
 && [ "$(id -G run-0)" = 1001 ] && [ "$(id -G run-255)" = 1256 ]
# tini is PID 1, so the run processes the server starts are reaped and get its SIGTERM. git is for an agent's learning
# folder, which needs 2.32 or newer; this image holds itself to 2.40 by its own choice: trixie's is 2.47. The Docker client
# (the docker stage) is copied in below: with the host's Docker socket mounted (compose.yaml at the repository's root), a
# run's Docker box is a container beside this one.
# ca-certificates: git's HTTPS (a run's pull request checkout, runner/pr-checkout.ts) trusts nothing without them, and the
# slim base purges them. libcap2-bin: setcap gives the run helper its capabilities below, and getcap checks them.
# libatomic1: Node 26 links it (the node stage's comment); installed, not copied, so this image's package list holds it.
# The build then checks that the libatomic Node loads is that package's file (dpkg -S on ldd's path), not another copy.
# /data is the server's, and a run's process (another uid) crosses it to its own folders without listing it (0711).
RUN apt-get update -qq \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends tini git ca-certificates libcap2-bin libatomic1 openssh-client >/dev/null \
 && rm -rf /var/lib/apt/lists/* \
 && a="$(readlink -f "$(ldd /usr/local/bin/node | awk '/libatomic/{print $3}')")" \
 && dpkg -S "$a" | grep -q '^libatomic1:' && node --version >/dev/null && ssh -V \
 && install -d -o node -g node -m 0711 /data
RUN v="$(git --version | cut -d' ' -f3)" && dpkg --compare-versions "$v" ge 2.40 \
 || { echo "git $v is older than 2.40" >&2; exit 1; }
# The root the server takes the image's installs from (sealedExecOnly, harness-install.ts bakedLook): written here, as
# root, read-only, never from the environment or a run's input.
RUN install -d -o root -g root -m 0755 /etc/agentrun \
 && printf '/opt/harnesses\n' > /etc/agentrun/baked-harnesses \
 && chown root:root /etc/agentrun/baked-harnesses && chmod 0444 /etc/agentrun/baked-harnesses
# Everything from here to the build's tree below comes from stages that read none of the workspace's TypeScript (the run
# helper's reads its own Go source alone), so an edit to it rebuilds none of these layers. They are in order of how
# seldom they change.
# The phone provider's adb on PATH, on amd64 (the adb stage); the arm64 image has none.
COPY --from=adb /opt/adb/ /usr/local/bin/
RUN [ "$(dpkg --print-architecture)" != amd64 ] || [ "$(command -v adb)" = /usr/local/bin/adb ]
# The Docker client on PATH (the docker stage), the one docker in the image.
COPY --from=docker /opt/docker/docker /usr/local/bin/docker
RUN [ "$(command -v docker)" = /usr/local/bin/docker ] && docker --version | grep -qF 'Docker version 29.10.1, '
# The recorder and the protocol-free audio helper, with their respective GPL and LGPL licences.
COPY --from=ffmpeg /opt/ffmpeg/ /usr/local/
# The run helper (the runas stage): root:node 0750, so only the server's user starts it, with the file capabilities
# it switches to a slot's uid by (setuid, setgid), empties the run's bounding set with (setpcap) and gives a run's folders
# to its slot and back with (chown, kept alone while it does), each set here in the
# final stage, where no later COPY can drop them. The build fails unless getcap reads exactly that set back and the
# helper's own check finds it effective, as node, the user it runs as, and unless util-linux's flock is there: the runner
# locks each run's slot on the data directory with it.
COPY --from=runas /opt/runas/agentrun-runas /usr/local/bin/agentrun-runas
RUN chown root:node /usr/local/bin/agentrun-runas && chmod 0750 /usr/local/bin/agentrun-runas \
 && setcap cap_chown,cap_setuid,cap_setgid,cap_setpcap+ep /usr/local/bin/agentrun-runas \
 && caps="$(getcap /usr/local/bin/agentrun-runas)" \
 && { [ "$caps" = "/usr/local/bin/agentrun-runas cap_chown,cap_setgid,cap_setuid,cap_setpcap=ep" ] \
      || { echo "the run helper's capabilities are \"$caps\", not cap_chown,cap_setgid,cap_setuid,cap_setpcap=ep" >&2; exit 1; }; } \
 && [ "$(stat -c '%U:%G %a' /usr/local/bin/agentrun-runas)" = "root:node 750" ] \
 && setpriv --reuid=node --regid=node --init-groups /usr/local/bin/agentrun-runas check \
 && flock --version >/dev/null
# The script jail (the runas stage): root:root 0755 with no file capabilities, so a run's process starts it whatever uid
# the run has, and it never holds a capability. The build fails unless getcap reads none and the mode is exactly that.
COPY --from=runas /opt/runas/agentrun-jail /usr/local/bin/agentrun-jail
RUN chown root:root /usr/local/bin/agentrun-jail && chmod 0755 /usr/local/bin/agentrun-jail \
 && caps="$(getcap /usr/local/bin/agentrun-jail)" \
 && { [ -z "$caps" ] || { echo "the script jail has capabilities: $caps" >&2; exit 1; }; } \
 && [ "$(stat -c '%U:%G %a' /usr/local/bin/agentrun-jail)" = "root:root 755" ]
# The workspace's dependencies (the runtime-deps stage), the tree's node_modules, by far the image's largest layer: it is
# laid before the build's tree, so a source edit keeps it. One COPY, so the files pnpm linked to one inode stay one.
COPY --from=runtime-deps --chown=root:root /src/node_modules /opt/agentrun/node_modules
# The packages, each laid from the archive the release packs (the layout stage), the one script they import from the
# repository's scripts/, then the baked harnesses.
COPY --from=layout --chown=root:root /src/packages /opt/agentrun/packages
COPY --from=layout --chown=root:root /src/scripts /opt/agentrun/scripts
COPY --from=build --chown=root:root /opt/harnesses /opt/harnesses
COPY --from=build --chown=root:root /opt/agentrun-codex /opt/agentrun-codex
# The build fails if any of it is left anywhere in the tree, a nested copy included, or if the Codex CLI the tree holds
# is not the build its adapter is pinned to.
RUN sh /opt/agentrun/packages/serve/docker/image-check.sh /opt/agentrun
# One Node in the image, the verified 26.13.0: the build fails on any other executable named node.
RUN [ "$(node --version)" = v26.13.0 ] && [ "$(command -v node)" = /usr/local/bin/node ] \
 && other="$(find / -xdev -type f -name node ! -path /usr/local/bin/node -print)" \
 && { [ -z "$other" ] || { printf 'another node binary in the image:\n%s\n' "$other" >&2; exit 1; }; }
# What a run's process compiles at its start, compiled once here (compile-runner.mjs) and kept beside the runner's bundle in
# dist/runner-bundle/compiled/: root's, readable by every run and written by none (src/runner/run-compiled.ts). Made on this
# tree and by this node, since Node keeps an entry under its file's path and its own version, and with no later step that
# changes a file of the bundle; one that did not match its file would be compiled again, never used.
RUN node /opt/agentrun/packages/serve/scripts/compile-runner.mjs \
 && [ -z "$(find /opt/agentrun/packages/serve/dist/runner-bundle/compiled \( ! -user root -o -perm /022 \) -print -quit)" ]
# The package's own command on PATH, so the words the console and the CLI give work in the image's shell as written
# (`agentrun-serve reset-password --data /data`, on Render's Shell too). The launcher finds dist/cli.js beside itself through
# its real path, so a link to it runs the same server CLI.
RUN ln -s /opt/agentrun/packages/serve/launcher/agentrun-serve /usr/local/bin/agentrun-serve \
 && [ "$(command -v agentrun-serve)" = /usr/local/bin/agentrun-serve ]
# The build fails unless the recorder, run on the ffmpeg above, turns PNG frames and then JPEG frames into H.264 files
# (docker/ffmpeg-check.mjs).
RUN [ "$(command -v ffmpeg)" = /usr/local/bin/ffmpeg ] && node /opt/agentrun/packages/serve/docker/ffmpeg-check.mjs
RUN node /opt/agentrun/packages/serve/docker/audio-samples-check.mjs
# The programs that hold a secret while they run are root's and 0711: their users may execute them, not read them.
# node is the server, its runner and each run's process; sh is the launcher and docker/start.sh; tini is PID 1, which
# keeps the launcher's pipe; perl is the subreaper shim each run's process starts under where runs share the server's
# uid (AGENTRUN_RUN_USER=same, src/runner/subreaper.ts), holding the run's keys and its channel to the runner until it
# execs node. The kernel starts a program its user cannot read with fs.suid_dumpable as its dumpable flag:
# at 0 or 2 (the launcher refuses to start at any other), another process of the same uid opens none of its environment,
# descriptors, maps or memory, at any ptrace_scope: neither a run's own tool (the run's process holds the run's keys) nor
# a program of the server's user (the server holds them all). Every other program is readable, so neither the launcher
# nor docker/start.sh runs one holding a secret or its pipe. This is the last change to the four files, and the build
# fails unless docker/dumpable-check.mjs, run as node, finds each one refused, docker/exec-only-probe.mjs, run as node,
# is refused the environment of a node and of a perl it starts, and docker/exec-window-check.mjs, run as node, reads no
# canary from the launcher's chain (launcher, tini, node) through any fork or exec of it, nor from a run's process
# started as the runner starts one under AGENTRUN_RUN_USER=same (the shim, then node), its keys on fd 3.
RUN chown root:root /usr/local/bin/node /usr/bin/dash /usr/bin/tini /usr/bin/perl \
 && chmod 0711 /usr/local/bin/node /usr/bin/dash /usr/bin/tini /usr/bin/perl \
 && [ "$(readlink -f /bin/sh)" = /usr/bin/dash ] \
 && [ "$(readlink -f /usr/bin/perl)" = /usr/bin/perl ] \
 && setpriv --reuid=node --regid=node --init-groups node /opt/agentrun/packages/serve/docker/dumpable-check.mjs \
 && setpriv --reuid=node --regid=node --init-groups node /opt/agentrun/packages/serve/docker/exec-only-probe.mjs \
 && setpriv --reuid=node --regid=node --init-groups node /opt/agentrun/packages/serve/docker/exec-only-probe.mjs /usr/bin/perl -e 'sleep 15' \
 && setpriv --reuid=node --regid=node --init-groups node /opt/agentrun/packages/serve/docker/exec-window-check.mjs \
 && setpriv --reuid=node --regid=node --init-groups node /opt/agentrun/packages/serve/docker/exec-window-check.mjs --run
WORKDIR /opt/agentrun
USER node
# AGENTRUN_IN_IMAGE: this image says it is itself (place-offers.ts containerOf), where Kubernetes and containerd mark nothing.
# AGENTRUN_BAKED_HARNESSES: where the harnesses the build laid are (none unless AGENTRUN_BAKE_HARNESSES named them).
ENV NODE_ENV=production AGENTRUN_IN_IMAGE=1 AGENTRUN_BAKED_HARNESSES=/opt/harnesses
EXPOSE 7340
VOLUME ["/data"]
# The launcher hands the secrets over its pipe; tini is PID 1; docker/start.sh runs the command. `server-and-runner` and
# the server's options: the server with --no-runner and a runner beside it, each a process of its own, so the runner's
# journal writes never queue the API's reads; one ending ends the container, non-zero. Any other command (`runner ...`,
# `reset-password ...`, server options alone) is that one process, as given. A runner, either way, starts from the
# runner's own bundle (dist/runner-bundle/bin.js, which the layout stage bundles), and its runs' processes from the
# same bundle; AGENTRUN_RUNNER_BUNDLE=0 starts it as `agentrun-serve runner` instead.
ENTRYPOINT ["/opt/agentrun/packages/serve/launcher/agentrun-serve", "--", "/usr/bin/tini", "--", "/bin/sh", "/opt/agentrun/packages/serve/docker/start.sh"]
# SIGTERM reaches both. The runner gives a busy run 6 s to finish its turn, so a stop (about 1.5 s more) ends inside
# Docker's default 10 s grace; a turn cut off resumes at the next start.
CMD ["server-and-runner", "--data", "/data", "--listen", "0.0.0.0", "--port", "7340", "--drain-timeout", "6s"]
