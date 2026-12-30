#!/bin/sh
# The listed browser image's build, as POSIX shell: every step of it, run as root on the base the Dockerfile starts from
# (Debian 13), with the package's compiled files beside this folder (../dist). The Dockerfile's comment says what each
# part is for. It reads the network through apt, from one snapshot.debian.org instant, and for Node's release, checked by
# sha256. Run twice on one machine it ends the same.
set -eu

# The Node release the box image runs (box/install.sh), its program and its license alone: no npm.
NODE_VERSION=24.22.3
NODE_SHA256_AMD64=4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb
NODE_SHA256_ARM64=6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c
APP=/usr/local/lib/agentrun-browser
COMMAND=/usr/local/sbin/agentrun-browser

here=$(cd "$(dirname "$0")" && pwd)

# Chromium and the fonts pages are drawn with, and every package of the base at that same instant. curl and xz go again:
# they fetch and unpack Node, and nothing in the sandbox uses them.
packages() {
	sed -i -E 's#^URIs: http://deb\.debian\.org/(debian|debian-security)$#URIs: https://snapshot.debian.org/archive/\1/20261229T144018Z#' /etc/apt/sources.list.d/debian.sources
	! grep -q 'deb\.debian\.org' /etc/apt/sources.list.d/debian.sources || { echo "an apt source still names the live mirror" >&2; exit 1; }
	apt-get -o Acquire::Check-Valid-Until=false update
	export DEBIAN_FRONTEND=noninteractive
	apt-get upgrade -y
	apt-get install -y --no-install-recommends ca-certificates chromium curl fonts-dejavu-core fonts-liberation fonts-noto-cjk fonts-noto-color-emoji util-linux xz-utils
	case "$(dpkg --print-architecture)" in
	amd64) arch=x64; sum=$NODE_SHA256_AMD64 ;;
	arm64) arch=arm64; sum=$NODE_SHA256_ARM64 ;;
	*) echo "no Node build for $(dpkg --print-architecture)" >&2; exit 1 ;;
	esac
	curl -fsSL --retry 5 -o /tmp/node.tar.xz "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$arch.tar.xz"
	echo "$sum  /tmp/node.tar.xz" | sha256sum -c -
	install -d -m 0755 /usr/local/share/doc/node
	tar -xJf /tmp/node.tar.xz -C /usr/local/bin --strip-components=2 --no-same-owner "node-v$NODE_VERSION-linux-$arch/bin/node"
	tar -xJf /tmp/node.tar.xz -C /usr/local/share/doc/node --strip-components=1 --no-same-owner "node-v$NODE_VERSION-linux-$arch/LICENSE"
	rm /tmp/node.tar.xz
	apt-get purge -y --auto-remove curl xz-utils
	rm -rf /var/lib/apt/lists/*
}

# The two users, by the ids src/listed-browser/main.ts starts each child as.
users() {
	for user in agentrun-gate:2520 agentrun-page:2521; do
		name=${user%:*}
		id=${user#*:}
		getent group "$name" >/dev/null || groupadd --gid "$id" "$name"
		id -u "$name" >/dev/null 2>&1 || useradd --uid "$id" --gid "$id" --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$name"
	done
}

# The gate and the supervisor, root's alone to write, and the command that starts them.
programs() {
	rm -rf "$APP"
	install -d -m 0755 "$APP"
	cp -R "$here/../dist/." "$APP/"
	printf '%s\n' '{ "type": "module" }' > "$APP/package.json"
	chown -R root:root "$APP"
	chmod -R u=rwX,go=rX "$APP"
	printf '%s\n' '#!/bin/sh' "exec /usr/local/bin/node $APP/listed-browser/main.js \"\$@\"" > "$COMMAND"
	chmod 0755 "$COMMAND"
}

# No program gives its caller another user's rights, and what the image is for is there.
checked() {
	find / -xdev -type f -perm /6000 -exec chmod a-s {} +
	[ -z "$(find / -xdev -type f -perm /6000)" ]
	! command -v sudo >/dev/null 2>&1 || { echo "the image has sudo" >&2; exit 1; }
	[ -z "$(find /usr/local ! -type l \( -perm /022 -o ! -user root \))" ]
	[ "$(/usr/local/bin/node --version)" = "v$NODE_VERSION" ]
	[ -s /usr/local/share/doc/node/LICENSE ] && [ -s /usr/share/doc/chromium/copyright ]
	/usr/lib/chromium/chromium --version
	/usr/bin/setpriv --version
}

packages
users
programs
checked
