# The box image

The image a remote computer with an Archil mount starts from: a small Debian with Git and the GitHub CLI (gh), the archil
client pinned by version and sha256, the root helper `agentrun-archil`, the tool user `agentrun-tool` (uid and gid
2510), FUSE and nftables, `op` (the 1Password CLI's shim, below), a desktop with nothing started (Xvfb, xfwm4 and the apps an agent opens), and no sudo. One
image serves a sandbox and a desktop. The Dockerfile's comment says what each part is for.
The image includes no GitHub account or credentials.

### Experimental shared disks

Archil, Daytona and Groundbox accept the provider option `sharedMount: true` on amd64 with exec. It is off by default.
It does not enable exclusive folder mounts. Modal, E2B and dial connections do not offer it.
The image keeps the folder client at `/usr/bin/archil`. The separate 1.2.0 client runs with upgrades disabled.
Only the amd64 package has a pinned checksum, so arm64 keeps the folder client alone.

Give the computer its usual run and epoch labels and a mount of the form
`{ kind: "archil", shared: true, disk, region, token, cwd: "agents/a1", readOnly: ["desk"], hidden: [".private"] }`.
Commands default to that agent directory under `/workspace`. Other agents' directories are on the same disk.
With `alone: true` (and no `readOnly` or `hidden`) only that agent directory is mounted, at the same path: the rest of
the disk is not in the computer.
The helper always binds `repos` read-only. The optional lists name additional read-only directories and directories
to cover with empty root-only mounts. Use distinct names other than `agents` and `repos`.
A missing mount stops a command with code `stale`. A mount lost during the command means its last writes may be missing.
A failed file call checks for the same condition. A successful one needs no extra mount read.
Shared checkin syncs and unmounts only this computer's disk. Ordinary share and checkin refuse a busy computer.
For sleep or deletion, the provider uses `checkin end`. For a lost shared mount the caller can pass
`remount: true` and `onNote` to `archilMount` to use `share` with `restart` and receive the notice when
background programs were ended. The provider sends the same notice through its `onNote` before sleep.
A failed sleep leaves the computer awake with its deadline unchanged. If the helper was killed while
computerd was stopped, the next helper to acquire the lock takes over that stop and resumes computerd
on exit. Both transitions require a process list visible to root and Linux pidfds.
The caller owns the key and ends the old computer before
starting its replacement. Revocation ends reads and writes within a minute.

Every step of the build is `install.sh`, POSIX shell run as root on the Dockerfile's base (`python:3.12-slim`), with
`agentrun-archil` beside it. The Dockerfile only copies the two and runs it. A vendor that builds images in its own
account from a running machine (a snapshot, a blueprint, a template) boots that base, copies both files into one folder,
runs `sh install.sh` as root and snapshots the result. A second run on the same machine ends the same.

A vendor whose base is Ubuntu 24.04 runs the same `install.sh`. Ubuntu has no `firefox-esr` (its `firefox` is a snap),
so where `apt-cache policy firefox-esr` reads no candidate, the desktop step adds Mozilla's APT repository first: its
signing key fetched over https and refused unless the file holds that one key, fingerprint
`35BAA0B33E9EB396F59CA838C0BA5CE6DC6315A3`; a pin in `/etc/apt/preferences.d/mozilla` that lets
`packages.mozilla.org` supply `firefox-esr` and its `firefox-esr-*` packages and puts everything else from it at -1,
so it never replaces a package of the base's; and the source, signed by that key alone. A base whose apt has
`firefox-esr` (Debian's) keeps its own package and never reaches Mozilla.

The image also serves a vendor that boots it with env but has no exec stream into it: the machine dials the server
(`spec/computer/attach.md`). `install.sh` writes `agentrun-dial` to `/usr/local/bin`, root's, 0755, and the
Dockerfile's `CMD` runs it when the provider's create set `AGENTRUN_ATTACH_URL`, and `sleep infinity` otherwise, so
one image serves both. It fetches the server's `computerd` with the machine's token (`AGENTRUN_DAEMON_URL`), checks it
against `AGENTRUN_DAEMON_SHA256` before anything runs, starts `computerd init $AGENTRUN_INIT_ARGS` in a clean
environment, and becomes `computerd attach` with `AGENTRUN_ATTACH_URL` and `AGENTRUN_ATTACH_TOKEN` alone in its
environment. A vendor whose own entrypoint must stay the machine's first process runs `agentrun-dial` from it.

Its tag is the recipe's hash: the first 12 hex of the sha256 of `Dockerfile`, `install.sh`, `agentrun-archil` and `op`,
the files it copies (`recipe.mjs`). A changed recipe is a new image, and the same recipe is the one built before.

Each release publishes it (`.github/workflows/release.yml`, the `box` job) as `ghcr.io/parcha-ai/agentrun-box:<recipe hash>`
and `:<release tag>`, for linux/amd64, and builds the public E2B template `agentrun-archil-<recipe hash>` from it in the
same job, which E2B's provider starts in any account as `boxE2bTemplate()` (`src/box-image.ts`). The build-*
scripts here say how to build it for each provider. `build-daytona.py --documents` builds it with the documents layer
on top (`../documents/documents.sh`, the libraries that write Office files, which the Docker box's documents image runs
too) as a snapshot of its own, `agentrun-documents-<hash>`, the hash covering this recipe and that layer: this recipe's
hash, and the snapshot named by it, stay as they are.

## The dev box image

`dev/` is a second recipe, built FROM the box image: the same tool user and no sudo, plus the tools a coding agent
builds and tests with. Those are gcc, g++ and make with the common C headers, Go, pnpm, bun, uv, Node 22 at `/opt/node22`
(the box image's Node 24 stays `node`), PostgreSQL 17 with pgvector, Valkey (also `redis-server` and `redis-cli`), and
what terminal tests use: tmux to run a CLI in, `ip` (iproute2) to bring up loopback in a network namespace of their own,
and strace to slow a program's calls.
`gh` is GitHub CLI's own release at `/usr/local/bin`, ahead of the box image's Debian `gh` on PATH, whose `gh pr edit` fails
on GitHub. Its usage data is off in this image (`GH_TELEMETRY=false`).
Tools never get root, so anything a run needs from apt has to be baked in here. The build adds no setuid or setgid file: what
its packages bring with one (openssh-client's `ssh-keysign` and `ssh-agent`) loses the bit, and the build's checks fail on
any it adds. `dev/install-dev.sh` is the whole build.
It pins every release download by version and sha256 (pnpm's npm tarball by sha512) and installs the rest from Debian.
`dev/licenses.json` lists each tool's license, and `docs/dependencies.md` repeats that list.

Postgres and Valkey are installed with no cluster and nothing running. `agentrun-dev-services start` starts both as
whoever runs it, listening on 127.0.0.1 only. Their data goes in `$AGENTRUN_DEV_SERVICES_DIR`, which defaults to
`$HOME/.agentrun-dev-services`. The command then prints `DATABASE_URL`, `REDIS_URL` and the `PG*` variables to eval.
`stop`, `status` and `env` do what their names say. A port another server already answers on is refused rather than
shared, and `stop` ends only the servers that folder started: a pid file counts only while its process works in that
folder's data folder. A home kept across a restart can hold pid files whose pids now belong to other processes, and
those files are removed without signalling anyone. `env` prints the ports the running servers use. `start` and `stop`
hold a lock on the folder while they run, so two calls on one folder take turns, and a failed `start` stops whatever
it started. `stop` stops both servers even when one doesn't end within `AGENTRUN_DEV_STOP_SECONDS` (60), and exits 1
naming it.

A computer ends everything a command started when that command returns, daemons included, unless the command was
started to keep them. So an agent runs `agentrun-dev-services start` with its background tool (`bash_background`), or
from a terminal or coding CLI that stays open. Servers started from a plain `bash` call stop when that call returns.

`op` in the box image (and so in the dev image built FROM it) is a shim, not the 1Password CLI. A run started with
its own 1Password service account token (`onepassword_token`) gets it as `OP_SERVICE_ACCOUNT_TOKEN` in each of the
computer's commands' environment, so `op read` and `op run` sign in with it. The shim: `op` is fetched from 1Password on first use and verified, and is
not redistributed, since 1Password's terms give no right to redistribute the binary. On a user's first `op` call, the
shim downloads the pinned release from `cache.agilebits.com` and checks three things: the zip's SHA-256, the binary's
SHA-256, and, with gpgv, the zip's detached signature: a good one by 1Password's code-signing key, whose fingerprint
the shim pins, from a key that hasn't expired or been revoked. Then it puts the binary and `op.sig` in
`$HOME/.local/share/agentrun-op`, and after them a stamp that names what was checked: `gpg`, or `sha256` where gpgv
was missing. Later calls run the binary from there while it is a regular file and the stamp and its size still match.
A `sha256` stamp is checked against `op.sig` first once gpgv is there: a good signature makes the stamp `gpg`. Anything
else gpgv reports is a refusal that sets aside the binary, `op.sig` and stamp that call checked (never ones another
call has put since) and runs nothing. Only a check this machine can't make (no `base64` or `sha256sum`, or no scratch
folder in `TMPDIR`) leaves the cache as it is and runs the binary, as without gpgv. Where the cache folder is
read-only, a good signature still runs the binary, and the stamp stays `sha256`. Anything else is downloaded and
checked again. Each entry is put by renaming a checked copy over its path, so calls racing through a first use each
run a whole binary, and each call sweeps the staging entries and download folders, named by pid, that killed calls
left an hour or more ago, never a running or paused call's. A failed check removes the download, and nothing runs. The
first call needs egress to `cache.agilebits.com`, which is on the server's default box allow-list, as are 1Password's
account hosts. A server that sets its own `AGENTRUN_BOX_ALLOW` adds them to it. Without egress, `op` exits 1 and says so; it doesn't retry.

The image's tag is the dev recipe's hash (`recipe.mjs` `devRecipeHash`). That hash covers the box recipe's hash and the
files in `dev/`, so a box change also makes a new dev image. Each release's `box` job publishes it as
`ghcr.io/parcha-ai/agentrun-box-dev:<dev recipe hash>` after the box image and its template, passing the box image it
just published as `BOX_IMAGE`.
An agent picks it with `computer: { kind: "sandbox", provider: "archil", image: "dev" }`, and its sandbox starts from
that image (`src/box-image.ts` `boxDevImageRef`). A run's second computer (`AGENTRUN_OFFLOAD`) starts from it too. Archil is the one provider with a `dev` configuration; every
provider with a fixed image list refuses `dev`. Daytona, Modal and E2B take an image the caller names, so on them `dev`
means a snapshot, image or template called `dev` in that account, never this image. To build it locally from the
repository's root:

```sh
box=$(node --input-type=module -e "import { recipeHash } from './packages/computer/box/recipe.mjs'; console.log(recipeHash())")
docker build --build-arg BOX_IMAGE=ghcr.io/parcha-ai/agentrun-box:$box -t agentrun-box-dev packages/computer/box/dev
```
