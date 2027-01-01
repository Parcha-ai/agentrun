# The dev box image: the box image (../Dockerfile) plus what a coding agent builds and tests with. A computer's tools run
# as agentrun-tool, which never has root, so nothing a run needs from apt can be installed from the run: it is baked in
# here instead. An agent asks for it by name, `computer: { kind: "sandbox", provider: "archil", image: "dev" }`
# (descriptors/archil.ts), and starts from ghcr.io/parcha-ai/agentrun-box-dev:<dev recipe hash> (src/box-image.ts
# boxDevImageRef). What it adds:
#
#   - gcc, g++, make and the C headers Python and Node packages build against (build-essential, pkg-config, libpq-dev,
#     libffi-dev, libssl-dev), from Debian;
#   - Go, a second Node (22, at /opt/node22, beside the box image's 24, which stays the default), bun, uv and pnpm,
#     each a release pinned by version and checked by sha256 (pnpm's npm tarball by its sha512);
#   - gh, GitHub CLI's own release, pinned and checked the same way, at /usr/local/bin ahead of the box image's Debian gh,
#     whose `gh pr edit` fails on GitHub; its usage data is off in this image (GH_TELEMETRY=false);
#   - PostgreSQL 17 with pgvector and Valkey (Redis's protocol, also as redis-server and redis-cli; Debian's own redis
#     is Redis 8, under the AGPL), from Debian, with no cluster and nothing started: agentrun-dev-services starts both
#     as the tool user, on 127.0.0.1 alone, with their data under that user's home;
#   - jq, zip and unzip, openssh-client, procps, lsof, less and gpgv;
#   - tmux, iproute2 (ip) and strace, for terminal tests: they run a CLI in tmux, in a network namespace whose loopback ip
#     brings up, and slow its calls with strace;
#   - op, the 1Password CLI's shim, comes from the box image (../op), which the dev image is built FROM.
#
# No docker, no sudo, and no secret or account of any kind. Every step is install-dev.sh's, which this file copies with
# the helper and runs as root, as the box image's Dockerfile runs install.sh. USER and CMD are the box image's.
#
# BOX_IMAGE is the box image it is built FROM, the published ghcr.io/parcha-ai/agentrun-box:<box recipe hash>, which
# release.yml's box job passes. The build has no default for it, so it never starts from another box by accident.
# Its tag is the dev recipe's hash (../recipe.mjs devRecipeHash), which covers the box recipe's hash, so a changed box is
# a new dev image too.
ARG BOX_IMAGE
FROM ${BOX_IMAGE}
# For what starts from the image. A run's command gets it from /etc/agentrun/image.env, which install-dev.sh writes.
ENV GH_TELEMETRY=false

COPY install-dev.sh /tmp/agentrun-box-dev/install-dev.sh
COPY agentrun-dev-services /tmp/agentrun-box-dev/agentrun-dev-services
RUN sh /tmp/agentrun-box-dev/install-dev.sh && rm -rf /tmp/agentrun-box-dev
