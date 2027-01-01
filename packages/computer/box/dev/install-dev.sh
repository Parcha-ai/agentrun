#!/bin/sh
# The dev box image's build, as POSIX shell run as root on the box image (this folder's Dockerfile copies it and
# agentrun-dev-services into one folder and runs it). The Dockerfile's comment says what each part is for.
#
#   sh install-dev.sh            the whole build
#   sh install-dev.sh checked    the checks alone
#   sh install-dev.sh tool_uid   the tool user's ids alone
#   sh install-dev.sh image_env  the env the image declares for a run's commands alone
#   sh install-dev.sh tool_gh    the tool user's gh, and its usage data off, alone
#
# It reads the network through apt (the base's Debian mirrors), and for Go, Node 22, bun, uv, pnpm and gh through their
# release downloads over https alone, each checked against the sum pinned here before it is unpacked. A sum is the
# vendor's own published one: go.dev/dl's JSON, Node's SHASUMS256.txt, bun's SHASUMS256.txt, uv's .sha256 files, the
# npm registry's integrity for pnpm, and the gh_<version>_checksums.txt of GitHub CLI's release. Run twice on one machine it ends the same: each step looks for what it makes first.
set -eu

# Go: the current stable release, newer than the go.mod files of this repository need.
GO_VERSION=1.27.5
GO_SHA256_AMD64=174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91
GO_SHA256_ARM64=6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb
# Node 22, for projects that still pin it. The box image's Node 24 stays node on PATH; this one is /opt/node22.
NODE22_VERSION=22.24.0
NODE22_SHA256_AMD64=d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2
NODE22_SHA256_ARM64=2c80687029b236cb3db838be270e061391b6cee0bf32ac9aa303a3f15c405152
# bun at the repository's .bun-version. On amd64 the baseline build, which needs no AVX2: a vendor's CPU is unknown here.
BUN_VERSION=1.4.5
BUN_SHA256_AMD64=dcb23a18a1c2fff12d57bcef696dbbb42eb67fde29f43816ecb595459a24c463
BUN_SHA256_ARM64=18656a3bf0ea5641f5796ae4213b75255579a70a0fded2f337933785568cdf84
UV_VERSION=0.13.17
UV_SHA256_AMD64=aed32e5d7f83da8d91dc5cd266791282eb2c4d0393ae825d26786d1cf72ac55c
UV_SHA256_ARM64=2eefc2d3869caf3d37b709ac7c06b5edf41fedae286a0c0d98f62ee20f8980b4
# pnpm at the repository's packageManager, its npm tarball by the registry's sha512. Not corepack's: corepack keeps what
# it prepares under the user's home, and a box's commands get only PATH and HOME (/tmp for the tool user), so a build-time
# prepare is never seen by the tool user and every first pnpm would download it. pnpm itself still switches to a
# project's packageManager version when one names another.
PNPM_VERSION=12.22.0
PNPM_SHA512=894940a3d9a57dfa6fd373990fb4e41e09c2f2d76d982ed1d75275d39267f988fb4e2d40900cbe9921c68d97c67aa1a1096d276633db248f7b34927ac9ddb7a4
# GitHub CLI, ahead of the box image's Debian gh on PATH (that one stays at /usr/bin/gh). Its `gh pr edit` needs 2.82.1
# or newer: older releases ask GitHub for classic projects, which it no longer serves.
GH_VERSION=2.108.0
GH_SHA256_AMD64=09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e
GH_SHA256_ARM64=46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02
PG_MAJOR=17
SERVICES=/usr/local/bin/agentrun-dev-services
IMAGE_ENV=/etc/agentrun/image.env
# The 1Password CLI's shim, installed by the box image this one is built FROM (../install.sh): checked here alone.
OP_SHIM=/usr/local/bin/op
# The setuid and setgid files the box image had before this build: the dev image adds none (openssh-client's
# ssh-keysign and ssh-agent come with them, and lose them here; a tool runs with no_new_privs anyway).
SETID_BASE=/usr/local/share/agentrun-box-dev/base-setid

here=$(dirname "$0")

# fetch URL FILE SUM TOOL: the download over https alone, checked by TOOL (sha256sum or sha512sum) before anything reads it.
fetch() {
	curl -fsSL --proto =https -o "$2" "$1"
	echo "$3  $2" | "$4" -c -
}

# Every setuid or setgid file on the image's own filesystem, sorted.
setid() { find / -xdev -type f -perm /6000 2>/dev/null | LC_ALL=C sort; }

arch="$(dpkg --print-architecture)"
case "$arch" in
amd64) go_arch=amd64; go_sum=$GO_SHA256_AMD64; node_arch=x64; node_sum=$NODE22_SHA256_AMD64; bun_arch=x64-baseline; bun_sum=$BUN_SHA256_AMD64; uv_arch=x86_64; uv_sum=$UV_SHA256_AMD64; gh_sum=$GH_SHA256_AMD64 ;;
arm64) go_arch=arm64; go_sum=$GO_SHA256_ARM64; node_arch=arm64; node_sum=$NODE22_SHA256_ARM64; bun_arch=aarch64; bun_sum=$BUN_SHA256_ARM64; uv_arch=aarch64; uv_sum=$UV_SHA256_ARM64; gh_sum=$GH_SHA256_ARM64 ;;
*) echo "no dev image for $arch" >&2; exit 1 ;;
esac

# Debian's: the compilers and headers, PostgreSQL with pgvector, Valkey, and the day-to-day tools. postgresql-common goes
# first, so its createcluster.conf says no main cluster before postgresql-17 would make one (and start nothing): every
# cluster is the tool user's own (agentrun-dev-services). postgresql-common's ssl-cert makes a snakeoil key at install,
# the same in every copy of a published image: no cluster here uses it, so it is removed.
packages() {
	if [ ! -f "$SETID_BASE" ]; then mkdir -p "${SETID_BASE%/*}" && setid >"$SETID_BASE"; fi
	apt-get update -qq
	DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends postgresql-common >/dev/null
	sed -i -E 's/^#? *create_main_cluster *=.*/create_main_cluster = false/' /etc/postgresql-common/createcluster.conf
	grep -q '^create_main_cluster = false$' /etc/postgresql-common/createcluster.conf
	DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
		build-essential pkg-config libpq-dev libffi-dev libssl-dev \
		"postgresql-$PG_MAJOR" "postgresql-$PG_MAJOR-pgvector" valkey-server \
		jq zip unzip openssh-client procps lsof less gpgv tmux iproute2 strace >/dev/null
	rm -rf /var/lib/apt/lists/*
	rm -f /etc/ssl/private/ssl-cert-snakeoil.key /etc/ssl/certs/ssl-cert-snakeoil.pem
	# The server's own programs, which Debian keeps off PATH (psql and pg_isready are on it already).
	for x in initdb pg_ctl postgres; do ln -sf "/usr/lib/postgresql/$PG_MAJOR/bin/$x" "/usr/local/bin/$x"; done
	# Valkey by Redis's names too, for scripts and test helpers that look for redis-server and redis-cli.
	ln -sf /usr/bin/valkey-server /usr/local/bin/redis-server
	ln -sf /usr/bin/valkey-cli /usr/local/bin/redis-cli
}

go_release() {
	if [ "$(/usr/local/go/bin/go env GOVERSION 2>/dev/null)" != "go$GO_VERSION" ]; then
		fetch "https://go.dev/dl/go${GO_VERSION}.linux-${go_arch}.tar.gz" /tmp/go.tar.gz "$go_sum" sha256sum
		rm -rf /usr/local/go
		tar -xzf /tmp/go.tar.gz -C /usr/local --no-same-owner
		rm -f /tmp/go.tar.gz
	fi
	for x in go gofmt; do ln -sf "/usr/local/go/bin/$x" "/usr/local/bin/$x"; done
}

node22_release() {
	if [ "$(/opt/node22/bin/node --version 2>/dev/null)" != "v$NODE22_VERSION" ]; then
		fetch "https://nodejs.org/dist/v${NODE22_VERSION}/node-v${NODE22_VERSION}-linux-${node_arch}.tar.xz" /tmp/node22.tar.xz "$node_sum" sha256sum
		rm -rf /opt/node22
		mkdir -p /opt/node22
		tar -xJf /tmp/node22.tar.xz -C /opt/node22 --strip-components=1 --no-same-owner
		rm -f /tmp/node22.tar.xz
	fi
	# node22 by name; a project that wants its npm too puts /opt/node22/bin first on PATH.
	ln -sf /opt/node22/bin/node /usr/local/bin/node22
}

bun_release() {
	if [ "$(/usr/local/bin/bun --version 2>/dev/null)" != "$BUN_VERSION" ]; then
		fetch "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-${bun_arch}.zip" /tmp/bun.zip "$bun_sum" sha256sum
		rm -rf /tmp/bun
		unzip -q /tmp/bun.zip -d /tmp/bun
		install -m 0755 -o root -g root "/tmp/bun/bun-linux-${bun_arch}/bun" /usr/local/bin/bun
		rm -rf /tmp/bun /tmp/bun.zip
	fi
	ln -sf bun /usr/local/bin/bunx
}

uv_release() {
	if [ "$(/usr/local/bin/uv --version 2>/dev/null | cut -d' ' -f2)" != "$UV_VERSION" ]; then
		fetch "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-${uv_arch}-unknown-linux-gnu.tar.gz" /tmp/uv.tar.gz "$uv_sum" sha256sum
		rm -rf /tmp/uv
		mkdir -p /tmp/uv
		tar -xzf /tmp/uv.tar.gz -C /tmp/uv --strip-components=1 --no-same-owner
		for x in uv uvx; do install -m 0755 -o root -g root "/tmp/uv/$x" "/usr/local/bin/$x"; done
		rm -rf /tmp/uv /tmp/uv.tar.gz
	fi
}

pnpm_release() {
	if [ "$(/usr/local/bin/pnpm --version 2>/dev/null)" != "$PNPM_VERSION" ]; then
		fetch "https://registry.npmjs.org/pnpm/-/pnpm-${PNPM_VERSION}.tgz" /tmp/pnpm.tgz "$PNPM_SHA512" sha512sum
		npm install --global --ignore-scripts --no-audit --no-fund --no-update-notifier /tmp/pnpm.tgz >/dev/null
		rm -rf /tmp/pnpm.tgz /root/.npm
	fi
}

# A run's command gets none of the image's ENV: computerd starts it in a clean environment, with PATH and the lines of
# IMAGE_ENV (computer package: image-spec.ts IMAGE_ENV_FILE, daemon execrun imageEnvPath). So what the image sets for
# tools is written there: GitHub CLI's usage data off. The Dockerfile's ENV says the same to what starts from the image.
image_env() {
	mkdir -p "${IMAGE_ENV%/*}"
	grep -qx 'GH_TELEMETRY=false' "$IMAGE_ENV" 2>/dev/null || echo 'GH_TELEMETRY=false' >>"$IMAGE_ENV"
	chmod 0644 "$IMAGE_ENV"
}

# as_tool COMMAND...: COMMAND as computerd starts a run's: the tool user, a clean environment of PATH, then IMAGE_ENV's
# lines, and a HOME made for the call and removed, so the image keeps nothing the command wrote there.
as_tool() (
	tool_home=$(mktemp -d)
	chown 2510:2510 "$tool_home"
	declared=$(cat "$IMAGE_ENV" 2>/dev/null) || declared=
	IFS='
'
	set -f
	status=0
	# shellcheck disable=SC2086 # one word for each of IMAGE_ENV's lines
	setpriv --reuid=2510 --regid=2510 --clear-groups env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin $declared HOME="$tool_home" "$@" || status=$?
	rm -rf "$tool_home"
	exit "$status"
)

# tool_gh_version GH: the version GH says when a run's command asks it.
tool_gh_version() {
	as_tool "$1" --version | sed -n '1s/^gh version \([^ ]*\) .*/\1/p'
}

gh_release() {
	if [ "$(tool_gh_version /usr/local/bin/gh 2>/dev/null)" != "$GH_VERSION" ]; then
		fetch "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${arch}.tar.gz" /tmp/gh.tar.gz "$gh_sum" sha256sum
		rm -rf /tmp/gh
		mkdir -p /tmp/gh
		tar -xzf /tmp/gh.tar.gz -C /tmp/gh --strip-components=1 --no-same-owner
		install -m 0755 -o root -g root /tmp/gh/bin/gh /usr/local/bin/gh
		rm -rf /tmp/gh /tmp/gh.tar.gz
	fi
}

# What this build brought with a setuid or setgid bit loses it.
setid_stripped() {
	setid | LC_ALL=C comm -13 "$SETID_BASE" - | while IFS= read -r file; do chmod ug-s "$file"; done
}

services() {
	install -m 0755 -o root -g root "$here/agentrun-dev-services" "$SERVICES"
}

# Each tool at its pinned version, where the tool user's PATH finds it, the box image's Node still the default, and
# still no way to root: Debian's packages here bring no sudo, and a build that finds one fails.
# The tool user is the box image's 2510:2510 (its own step, so a test can run it against a passwd of its own).
tool_uid() {
	[ "$(id -u agentrun-tool):$(id -g agentrun-tool)" = "2510:2510" ] || { echo "agentrun-tool is not 2510:2510" >&2; exit 1; }
}

# The gh on the tool user's PATH is the pinned one, not the box image's Debian gh behind it, and a run's command gets
# GH_TELEMETRY=false.
tool_gh() {
	[ "$(tool_gh_version gh)" = "$GH_VERSION" ] || { echo "the tool user's gh is not $GH_VERSION" >&2; exit 1; }
	[ "$(as_tool sh -c 'printf %s "${GH_TELEMETRY-}"')" = false ] || { echo "the tool user's commands do not get GH_TELEMETRY=false" >&2; exit 1; }
}

checked() {
	! command -v sudo >/dev/null 2>&1 || { echo "the image has sudo" >&2; exit 1; }
	[ ! -e /etc/sudoers ] && [ ! -e /etc/sudoers.d ] || { echo "the image has a sudoers file" >&2; exit 1; }
	tool_uid
	tool_gh
	added=$(setid | LC_ALL=C comm -13 "$SETID_BASE" -)
	[ -z "$added" ] || { echo "the dev image adds setuid or setgid files: $added" >&2; exit 1; }
	for x in gcc g++ make pkg-config jq zip unzip gpgv tmux ip strace ssh ps lsof less flock timeout psql pg_isready initdb pg_ctl postgres valkey-server valkey-cli redis-server redis-cli "$SERVICES" "$OP_SHIM"; do
		command -v "$x" >/dev/null || { echo "the image has no $x" >&2; exit 1; }
	done
	[ "$(go env GOVERSION)" = "go$GO_VERSION" ] || { echo "the image's go is not $GO_VERSION" >&2; exit 1; }
	[ "$(node22 --version)" = "v$NODE22_VERSION" ] || { echo "the image's node22 is not $NODE22_VERSION" >&2; exit 1; }
	case "$(node --version)" in v24.*) ;; *) echo "the image's node is not the box image's 24" >&2; exit 1 ;; esac
	[ "$(bun --version)" = "$BUN_VERSION" ] || { echo "the image's bun is not $BUN_VERSION" >&2; exit 1; }
	[ "$(uv --version | cut -d' ' -f2)" = "$UV_VERSION" ] || { echo "the image's uv is not $UV_VERSION" >&2; exit 1; }
	[ "$(pnpm --version)" = "$PNPM_VERSION" ] || { echo "the image's pnpm is not $PNPM_VERSION" >&2; exit 1; }
	postgres --version | grep -q " $PG_MAJOR\." || { echo "the image's postgres is not $PG_MAJOR" >&2; exit 1; }
	[ -f "/usr/share/postgresql/$PG_MAJOR/extension/vector.control" ] || { echo "the image has no pgvector for postgres $PG_MAJOR" >&2; exit 1; }
	[ ! -d "/var/lib/postgresql/$PG_MAJOR/main" ] || { echo "the image has a system cluster" >&2; exit 1; }
	head -1 "$OP_SHIM" | grep -qx '#!/bin/sh' || { echo "$OP_SHIM is not the shim: the image must not carry the 1Password CLI itself" >&2; exit 1; }
}

case "$*" in
"") packages; go_release; node22_release; bun_release; uv_release; pnpm_release; image_env; gh_release; services; setid_stripped; checked ;;
checked | tool_uid | image_env | tool_gh) "$1" ;;
*) echo "usage: sh install-dev.sh [checked|tool_uid|image_env|tool_gh]" >&2; exit 2 ;;
esac
