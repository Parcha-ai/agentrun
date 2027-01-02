# @parcha/agentrun-computer

Published from the next release; nothing else in the repository uses it yet.

```sh
npm install @parcha/agentrun-computer@latest
```

```ts
import { providerFor, providerModule } from "@parcha/agentrun-computer";
// One provider's class, from its own subpath: the package root loads no provider.
import { DockerProvider } from "@parcha/agentrun-computer/docker";
// The mount rule alone: loads no provider, no vendor SDK and no conformance code.
import { checkMount, readBackOf, WORKSPACE, type MountSpec } from "@parcha/agentrun-computer/mount";
```

The package root holds the protocol, the registry and the descriptors, and loads no provider: a provider loads by its
id (`providerFor(id, options)`, which imports that one provider's file), or from its subpath (`/docker`, `/daytona`,
`/modal`, `/e2b`, `/orgo`, `/orgo-desktop`, `/phone-harness`, `/browserbase`, `/kernel`, `/local-chrome`, `/boxd`, `/smolcloud`, `/groundbox`, `/vercel`, `/sprites`, `/instabox`, `/northflank`, `/maritime`, `/freestyle`, `/archil`, `/archil-browser`, `/tensorlake`). A provider's
option types (`DockerProviderOptions`, `ModalProviderOptions` and the like) come from its subpath too, not the root.

The package carries the daemon for Linux amd64 and arm64 in `dist/`, so a provider runs it with no Go on the host. A
vendor's SDK is the host's: Modal's `modal` package is imported only when the Modal provider is built, and the surface
loads WABT only when compiling WebAssembly text. A provider's mount kinds are its descriptor's `mounts`, read with `descriptorOf(id).mounts`,
which loads no provider file at all.

Every install carries all of `dist/`, whatever the host's architecture and whichever provider it uses: both daemons
(a Docker host on either architecture and every remote provider use one of them, and the archive does not know which),
every provider's module, and the conformance CLI and suite with the live sweep. At 0.1.0-beta.31 (`npm pack
--dry-run --json`) that is 122 files, 3,688,167 bytes packed and 9,234,731 unpacked; the two daemons are 8,216,900 of
the unpacked bytes (4,219,042 amd64, 3,997,858 arm64) and the conformance code 238,421. The trade: no Go, no download
and no install script on the host, for one daemon more than the host runs: about 4 MB unpacked and 1.6 MB compressed.

The open platform's computer protocol. A computer is anything an agent can run commands on: a container, a microVM, a
full VM, a machine. The protocol has two layers:

- **A daemon in every computer.** `computerd` is one small static Go program (Linux, amd64 and arm64, no cgo). It speaks
  JSON-RPC 2.0, one JSON object per line, over stdin and stdout, so it works in a computer with no network.
- **One provisioner per vendor.** A provisioner makes, finds and ends computers, and opens a stream to the daemon
  inside. It never runs commands itself: the daemon does. This package has five: Docker, Modal's VM runtime, Daytona,
  E2B (desktops) and boxd (microVMs, contributed by Michiel Voortman), each one line of the provider registry (see
  [Adding a computer](#adding-a-computer)).

The protocol is published as a spec, [`spec/computer/`](../../spec/computer/README.md), at base protocol version 0.2
(`PROTOCOL_VERSION`). Embedded devices use the 0.3 Wasm extension (`EMBEDDED_PROTOCOL_VERSION`). Its JSON Schema and constants are generated from
`src/protocol.ts` by `node scripts/generate-computer-spec.mjs`, and a test fails when they drift.

## What it does today

The daemon answers `hello`, `ping`, `exec.run`, the `files.*` methods, `tar.*`, the `process.*` methods and
`deadline.extend`; hello reports kind `linux` and groups `["exec", "files", "processes"]` (see [The protocol
extension](#the-protocol-extension-kind-daemon-modes-screen-input-apps-lifetime)). With an X display it also answers
`screen.shot`, `screen.read`, `input.actions` and the `apps.*` methods, and reports kind `desktop` with `screen`,
`input.pointer`, `input.keys` and `apps` (see [The X11 shim](#the-x11-shim)).

```text
→ {"jsonrpc":"2.0","id":1,"method":"hello","params":{"client":"me"}}
← {"jsonrpc":"2.0","id":1,"result":{"protocol":"0.2","version":"0.1.0-beta.30","os":"linux","kind":"linux","arch":"arm64","groups":["exec","files","processes"]}}
→ {"jsonrpc":"2.0","id":2,"method":"exec.run","params":{"argv":["uname","-m"],"timeoutMs":5000}}
← {"jsonrpc":"2.0","id":2,"result":{"exitCode":0,"stdout":"YWFyY2g2NAo=","stderr":"","timedOut":false,"truncated":false}}
```

- `exec.run` takes argv, never a shell string. A shell is the caller's choice: `["sh", "-c", "..."]`.
- Each run has a guard: the daemon starts itself again as `computerd guard`, a child subreaper for that one run, and
  the guard starts the program in a process group of its own. Whatever the program starts stays under the guard, even
  a child that calls `setsid` or double-forks, since the kernel hands an orphan to its nearest subreaper. When the
  program ends, the guard kills and reaps every process left under it, then reports the program's exit code or signal.
  A signal is named without `SIG`, here and in `process.wait` and `process.list`: `"TERM"`, `"KILL"` (a signal with no
  name is its number, `"63"`).
  On timeout, or when the call is cancelled with `$/cancelRequest {id}`, the guard sends SIGTERM to the group and
  every process under it, then SIGKILL 2 s later. A timeout is a result with `timedOut: true`; a cancel is an
  `aborted` error. Nothing a run starts outlives it. `timeoutMs` counts from the call, the start included: a guard that
  never reports the program's start (its exec stalled on a filesystem) is killed with everything under it, and the run
  times out.
- `stdout` and `stderr` come back apart, in base64. Each keeps at most 360 KiB (`maxOutput`, the default and the most):
  both, in base64, fit one 1 MiB line. The rest is read and dropped, and `truncated` is true.
- The environment is PATH (the daemon's), HOME, USER and LOGNAME for the user, then, when init relays to an egress
  proxy (`init --egress`, [below](#open-and-an-allowlist-the-egress-proxy)), `HTTP_PROXY`, `HTTPS_PROXY`, their lowercase forms
  and `NO_PROXY`, then `env` over them. Programs default to `LANG=C.UTF-8` when the locale is installed and neither
  the image's declared environment nor `env` sets `LANG`, `LC_ALL` or `LC_CTYPE`. Nothing else of the daemon's environment
  is passed on.
- `user` is a name or `uid[:gid]`. A daemon without CAP_SETUID and CAP_SETGID cannot switch users and answers `denied`.
  Init leaves itself no capability (below), so a command runs as the daemon's own user.
- Requests run at once; replies may come in any order. A line over 1 MiB gets an error reply and the connection goes
  on. When the input ends, what still runs on that connection is cancelled: an `exec.run`, never a process.
- Errors are `{code, message, data: {kind}}`, with kind `not_found`, `invalid`, `timeout`, `aborted`, `denied`, `limit`,
  `unsupported`, `exists`, `not_dir` or `is_dir`.

### Init, the socket and the bridge

- `computerd init --deadline <time> [--max-deadline <time>]` is the computer's first process. It listens on a unix socket,
  `/run/agentrun/computerd.sock` (or `AGENTRUN_COMPUTERD_SOCKET`); the socket is 0600, so only the daemon's user can
  connect. Init does not make the socket's directory, since a non-root init cannot write under `/run`: the provider
  gives it, the daemon's user's alone (mode 0700). Init exits 1, saying why, when the directory is missing, is not the
  user's alone, or is not writable by it.
  Every connection is served by the same daemon with one process table, which is how a process outlives the call and
  the connection that started it. A socket left by an init that is gone is replaced; a live one is refused.
- `computerd init --deadline <time> --user <uid:gid>` is for a vendor that runs every computer as root and has no user
  of its own to give (Modal), or whose images' privilege tools cannot be relied on (Daytona). Init starts as root,
  makes `$HOME` and the socket's directory that user's alone (0700, never through a symbolic link), and becomes uid:gid
  with no supplementary groups, dropping its privileges on the way as below: from there it is the daemon a Docker
  computer runs. With `DISPLAY` set (a desktop), init first gives a uid and gid with no entry in `/etc/passwd` and
  `/etc/group` one, named `agentrun-tool` (or `agentrun-<id>` when that name is taken), home `$HOME`, shell `/bin/sh`:
  a desktop's programs look their user up (D-Bus's session bus, a terminal's shell). `--user 0:0` is root with no capability. Without
  root, init refuses `--user` in words; a Docker computer is given its user by `docker run --user` and never passes it.
- `computerd init ... --user <uid:gid> --own-network` is how every remote provider starts init (Daytona, E2B, Modal).
  A remote vendor runs its own agent in the computer beside the daemon's programs (Daytona's toolbox on 2280, E2B's
  envd on 49983), listening on the loopback and on every address the computer has and running commands as root, or as
  a user with sudo, for whoever reaches it: without this, any program could ask it for root. Init, still root:
  refuses uid 0 for its programs (root shares its uid with every root process of the vendor's); refuses to start while
  any other process holds that uid (one could be signalled, traced or written to by them, and a vendor's agent among
  them would be theirs to command), naming each; moves every one of its threads into a new network namespace and
  brings its loopback up over rtnetlink (RTM_NEWLINK with IFF_UP on lo's index, as `ip link set lo up` does; and
  RTM_NEWADDR for 127.0.0.1/8 where the kernel gave lo none), never by the SIOCSIFFLAGS ioctl, which gVisor's netstack
  refuses in a new namespace (ENOTTY, live on Modal's gVisor, 11-11). It reads back lo up and running, 127.0.0.1 on it
  and a listener there reached, and that no thread stayed behind and that the loopback alone is up or addressed
  (a kernel with the tunnel modules loaded gives every new namespace its fallback tunnels, tunl0, gre0, sit0 and the
  rest, down with no address: they stay so, since no program holds CAP_NET_ADMIN, and computerd's probe reports any
  it could bring up, which every read-back refuses); then drops as below, and installs a seccomp filter on every thread that refuses (EPERM) a socket of family
  `AF_VSOCK` (a network namespace does not cut vsock, where a virtual machine's agent may listen) and `io_uring_setup`
  (its rings open sockets past a filter on `socket(2)`), and gives `ENOSYS` to every call of another architecture or
  table (32-bit x86, x32). So init and every program it starts reach their own loopback and nothing else: no address of
  the computer's, no listener on its loopback, no abstract unix socket outside, no vsock. The vendor's exec of
  `computerd stdio` stays outside and still reaches init's socket: a unix socket with a path is not in a network
  namespace. It needs root with CAP_SYS_ADMIN and CAP_NET_ADMIN (a VM's root, a privileged container); without them, or
  with any read-back short, init refuses to start in words and the computer fails closed. `--own-network` takes no
  `--egress`; for a spec whose network is `open` or a list it takes `--network open|allow:<list>`, and init, still
  root and in the machine's own network, first starts the egress proxy (`daemon/internal/egress`): as nobody, on a
  Unix socket root's and the tool user's group's alone (`/opt/agentrun/egress/egress.sock`), to the public internet
  only (Docker's egress table, plus the machine's own addresses), and with a list to its hosts alone, refused before
  any lookup. Init relays its loopback port 3128 to that socket and gives its programs the proxy env; their namespace
  stays their loopback alone. With `--network` it also takes `--public-egress <IPv4>:<port>` (the adapter's
  `publicEgress`): the proxy then opens each tunnel to port 443 (HTTP CONNECT or SOCKS5 CONNECT) that passed every
  check to that address instead of the checked one, carrying the program's bytes unchanged, so a gate there admits by
  the TLS ClientHello's server name. The proxy reads that ClientHello first and carries the tunnel only when its server
  name is the host the checks passed (so a listed host's tunnel never carries an off-list name to the gate); a tunnel
  to an IP literal, or whose first bytes name no host or another, is closed with nothing sent. Plain HTTP and every
  other port dial the checked address. Unset, nothing changes;
  a malformed value, or one without `--network`, and init refuses to start. The code is `daemon/internal/isolate`; `test/docker/loopback-block.docker.test.mjs` runs each
  provider's start in a root container beside a stand-in agent on 2280 and 49983.
- **Where root may not make the network namespace, init makes it inside a user namespace.** Root holds no
  CAP_SYS_ADMIN on gVisor (Modal's GPU runtime), so `unshare(CLONE_NEWNET)` is EPERM. It may make a user namespace with
  a network namespace inside it (a live probe on Modal's gVisor, 11-11). Init doesn't ask the vendor which it is: it
  tries the plain namespace first, and on EPERM alone (`isolate.ErrNoNetworkNamespace`) it takes this way, whatever the
  vendor.
  - Init starts itself again as `computerd userns-init --started-in <its network namespace>`: a child in a new user
    namespace that maps every uid and gid to itself, and a new network namespace. The root parent writes the map, which
    needs CAP_SETUID and CAP_SETGID. The map keeps every id as it is, so the files the programs make, HOME, and the run's
    folder belong to the same uid inside and out.
  - The child does all of the above but make the namespace. Before touching anything, it reads back
    (`isolate.KeepOwnNetwork`) that no thread is in the namespace it was started from. Then it brings the loopback up
    over rtnetlink and reads it back, as above. The live T4 run at the fallback's first head (11-11) made the user and
    network namespace, then failed at lo on the ioctl.
  - The first init keeps no capability (no_new_privs, every set empty). It passes SIGTERM and SIGINT on, reaps, and exits
    with the child's code.
  - If neither way works, init refuses to start in words that name both, and the computer fails closed.
  - hello says which fence holds, `fence: "netns"` or `"userns-netns"`. Every provider that starts init with
    `--own-network` (Daytona, E2B, Orgo, Modal) refuses a hello that names neither.
- **Init drops its privileges itself, as any user, root included,** before it listens, so the line holds on every
  vendor and not only where the provider drops capabilities (Docker: `--cap-drop ALL`). On every thread it sets
  `no_new_privs`; drops from the bounding set each capability up to the kernel's last
  (`/proc/sys/kernel/cap_last_cap`) that is still there; makes the uid change, with `--user`; empties the ambient set
  and, by `capset`, the effective, permitted and inheritable sets (a uid of 0 keeps them through any uid change); and
  reads all of it back. So init, every program it starts and every program those start hold no capability in any set
  (`CapInh`, `CapPrm`, `CapEff`, `CapBnd` and `CapAmb` all `0000000000000000`, `NoNewPrivs` 1), and with the bounding
  set empty not even a program root starts gains one. Root without a capability is root to the file system's
  permission bits only: it owns what uid 0 owns. Emptying the bounding set needs CAP_SETPCAP; a capability already
  gone is not dropped again, so a process started with an empty bounding set needs none. When a capability cannot be
  dropped (EPERM, such as a user with a bounding set and no CAP_SETPCAP, as `go test` runs on a host), or the binary
  links cgo (one call cannot reach every thread), init refuses to start, in words, and exits 1.
- **That refusal is policy: init fails closed.** A vendor that starts the daemon as a non-root user with a bounding
  set it cannot empty (a Kubernetes `runAsUser` without `capabilities: drop: ["ALL"]`, say, or `docker run --user`
  without `--cap-drop ALL`) gets no computer, not a computer that runs anyway. The line this package holds is that
  every set reads back zero, so no program in a computer holds a capability or can gain one. `no_new_privs` already
  stops a gain through `exec` (a setuid-root file, file capabilities); the empty bounding set is the second,
  independent limit on the same gain, and init cannot prove from inside that a bounding set it was handed is harmless
  on every kernel and vendor it runs on. So it does not run with capabilities it cannot prove gone. A refusal is said, in words naming the capability and EPERM, and is
  fixed where it starts: drop every capability for the user, or start init as root holding CAP_SETPCAP so it drops
  them itself. A start that went on would be silent, and every program in the computer would inherit it.
- **The daemon's Go tests run without cgo, as computerd is built.** Go builds with cgo wherever it finds a C compiler,
  so a plain `go test ./...` makes test binaries that link cgo, and in one of those init refuses to start for cgo
  (ENOTSUP) alone. The test entry of `cmd/computerd` and `internal/daemon` (`internal/nocgo`, from `TestMain`) builds
  such a package's test binary again with `CGO_ENABLED=0 go test -c` and the `-tags` and `-ldflags` the first was
  built with (read from its build info), runs it with the same arguments and
  environment, and exits with its code; a binary without cgo runs its tests itself, and a `-race` build (which needs
  cgo) skips the tests of the drop. On a host as another user the refusal for EPERM and both deadline tests run (init
  takes its deadline and refuses for the bounding set). The root path (`TestBecome...`, `TestUnprivilegedLeavesRoot...`)
  needs root with capabilities and skips there; CI's `computer-docker` job covers it with the pid1 commands matrix
  (`test/docker/pid1-commands.docker.test.mjs`: root containers with Docker's default capabilities and the two
  `--own-network` needs, or `--cap-add ALL`, as 1000:1000, the refusal of 0:0 and the refusal without CAP_SETPCAP), and
  computerd's end at its deadline with the Docker live tests. The test binaries (`CGO_ENABLED=0 go test -c`) also run
  as root in a container by hand: `internal/isolate`'s and the isolated `TestBecome...` need CAP_SYS_ADMIN and
  CAP_NET_ADMIN (`docker run --cap-add SYS_ADMIN --cap-add NET_ADMIN`), and the refusal without them needs a
  container with Docker's defaults.
- `computerd probe [--sockets] [--connect <host:port>[/udp]]...` prints one JSON line: the uid and gid it runs as, the
  kernel's release, `interfaces` (the network interfaces its network namespace holds: `["lo"]` alone under
  `--own-network`), `reached` (the targets that answered), `accepted` (the targets that accepted a TCP connection and
  sent nothing back) and `results`, each target's `protocol`, `outcome` (`refused`, `accepted` or `answered`), `bytes`
  and `detail` in words. It always adds what network none is proven by from inside: `routes`, every IPv4 and IPv6
  route the namespace holds, read over rtnetlink (`RTM_GETROUTE`), each `family` (`inet` or `inet6`), `dst` (CIDR;
  `0.0.0.0/0` or `::/0` is a default route), `type` (`unicast`, `local`, `unreachable`, ...), `table` and `iface` (`""`
  with no output interface), or `null` with `routesError` in words when the dump could not be read whole (one that
  ends without `NLMSG_DONE` is not whole); `nameservers`, `/etc/resolv.conf`'s nameserver addresses (the resolver
  library's `127.0.0.1` and `::1` when it names none); and `dns`, the TCP and UDP sockets that listen on port 53 in
  the namespace (`listeners`, as below) and what of them it could not read (`incomplete`). With `--sockets` it adds the isolation case's two listings: `sockets`, the unix sockets it can
  connect to, by path or by abstract name (`@...`, which its network namespace holds), and `listeners`, the TCP and UDP sockets that listen in its own network namespace (TCP in
  LISTEN and UDP bound with no peer, read from `/proc/net/tcp`, `tcp6`, `udp` and `udp6`), each with its `protocol`,
  `address`, `port`, `uid`, the `owner` that holds it (`pid N (command)`, where `/proc` shows that process's
  descriptors) and `computerd` (that owner runs computerd's own program); each listing names in `incomplete` what it
  could not search or read. `isolation.vendor-agent` fails on a listener that is not computerd's; under `--own-network`
  computerd listens on nothing there, so on any listener. A provider whose vendor reads nothing back runs it through `exec.run` (below, Modal), under the rule in
  [Network none, read from inside](#network-none-read-from-inside-nothing-answers). `computerd probe --diagnose` asks
  more: for 1.1.1.1, 8.8.8.8, 9.9.9.9 and 151.101.1.57 (Fastly's anycast edge, which is no resolver) on 443/tcp,
  80/tcp and 53/udp it reports `refused` (no TCP accept, no UDP answer), `accepted` (an accept, no answer) or
  `answered` (a TLS ServerHello, an `HTTP/1.x` status line, a DNS response with the query's id), with 3 s to connect and
  3 s to answer, 15 s in all and at most 4 KiB read per check, and a `verdict`: `egress`, `accepted-only` or `none`.
  It sends nothing of the computer's: a ClientHello with a random nonce, `HEAD / HTTP/1.0`, a query for `example.com`.
- `computerd stdio` is a thin bridge: it connects to the socket (waiting up to 3 s for a computer that has just
  started) and copies bytes both ways until either side ends. With no daemon to reach it says so on stderr and exits 1;
  it never serves on its own.
- `computerd pair <server URL> [--name <name>]`, `computerd attach` and `computerd unpair` make a Linux box of your own
  a paired computer: pair reads the console's code from stdin and keeps the token in a file only its user can read,
  attach dials with it, unpair deletes it ([attach.md, A Linux box](../../spec/computer/attach.md#a-linux-box)). A box
  with a display pairs as a desktop; one with none (a `linux` hello) pairs as a sandbox that holds a run's folder as a
  synced folder in its `/workspace`, a directory of init's user's own, mode 0700, never a link, made once as root with
  a tmpfiles.d line. A run's shell can read and write everything that user can, so make it a user of its own
  (`useradd --system --create-home agentrun`, no lingering, no crontab), never a person's login user.
- Init is a child subreaper (PID 1 in Docker is one anyway) and reaps every orphan. It also sweeps, on each SIGCHLD and
  once a second: a child of its own that is not one of its guards can only be an orphan whose guard died (a program can
  kill its own guard, since both run as the same user), so it is killed with everything under it. A process orphaned by
  something run with `docker exec`, outside the daemon, is ended the same way.
- On SIGTERM or SIGINT (`docker stop`), and at its deadline, init first stops taking new programs: from then on
  `process.start` and `exec.run` are refused as `unsupported` ("the computer is shutting down"). It waits (up to 3 s)
  for the starts already under way to start their program, then sends SIGTERM to every guard, each of which ends its
  program's group and descendants with SIGKILL 2 s later; whatever is still under init 5 s after the SIGTERM is killed,
  and init exits 0. So every program that started gets SIGTERM before any SIGKILL. Connections stay open until init
  exits, so reads, waits and lists still answer. One shutdown serves all three.
- A guard also ends its program when its control pipe from the daemon closes, so no program outlives the daemon.
- `deadline.extend({ at })` moves init's deadline to `at` (an ISO time) and answers `{ at }`, the deadline it holds
  after. It refuses in words an earlier time (`invalid`), one past `--max-deadline`, the most the provider allowed at
  start (`limit`), and any move when init got no `--max-deadline` (`unsupported`); a refusal moves nothing. Init
  refuses to start with a maximum before its deadline.

### Network none, read from inside: nothing answers

Where a vendor reads no network policy back, `computerd probe` stands for one, and network none holds only when
**nothing answers within 10 s**: a target counts as reached only when bytes come back from it. One rule for every
provider.

- **The gate, before the first call, on every network.** A hosted provider (Modal, E2B and the others built on
  `HostedProvider`) starting a computer proves from the sandbox's own state before `create` answers, in the targetless
  probe it already runs for its uid, gid and kernel (no exec of its own), that its programs have no way out of their
  namespace: no interface up but `lo`, no route out (no default route, IPv4 or IPv6, and none on another interface; an
  `unreachable`, `blackhole` or `prohibit` route drops what it matches and is no way out), and no resolver the
  namespace can reach (`nameservers` read, and no port-53 listener in the namespace). The rule is the same under none,
  open and a list: under open or a list the programs' namespace is network none's, and they reach out only through
  init's relay on their own loopback (`127.0.0.1:3128`), which carries each connection over a Unix socket to the
  egress proxy outside, where names resolve; so no resolver is needed inside. Routes, nameservers or listeners it could
  not read prove nothing and refuse alike. On any refusal the computer is deleted and `create` fails `refused` in
  words naming the network declared, such as `network: declared none, read back a route out: inet unicast 0.0.0.0/0
  dev eth0`, `network: declared open, …` or, for a list, by its count, `network: declared allow (3 hosts), …`; the
  run's first call never goes out. It costs one route dump (about 1 ms) and the port-53 listing's reads, which run
  beside the rest of the probe. Orgo's Linux desktop (network none alone) runs the same gate at create, and on an
  agent's computer whose daemon an attach installs again. Attach and `network(ref)` read as before. A unix socket that
  reaches out of the sandbox is not a route and is not read here.
- **Open and a list: the outside addresses before the answer.** After the gate, a computer under open or a list tries
  the outside addresses and init's relay before `create` answers, as before: a direct answer from any outside address
  refuses it, the relay must answer, and the proxy's policy file must serve the form asked. The outside is reachable
  through the proxy there, so this is its tripwire, run before the answer; it gets no `CreatedComputer.tripwire`.
- **The tripwire, beside the first call (network none).** The outside-address probe (the targets below) no longer runs
  before `create` answers: it starts once the gate passed and runs beside the run's first calls, as
  `CreatedComputer.tripwire`. On Orgo it tries Orgo's agent's ports on both loopbacks beside the outside addresses. The probe runs on create's own
  connection, which the first connect shares; a probe that gets no answer there within its bound (`probeMs` and 5 s of
  slack: a big answer can hold the stream behind it) is tried once more on a bridge of its own before anything is
  read of it, so a tripwire that fails for no answer takes up to twice that bound (70 s at the defaults). A probe the
  daemon answers, whatever it says, is never tried again. The claim sends each call at once and holds its answer until the tripwire settles. On
  any reach, or a probe that could not be run or read (an error proves nothing, so it is never a pass), the provider
  deletes the computer and the tripwire fails `refused` in words; every held answer is that refusal, every later call
  is refused before it is sent (the provider's delete may have failed, so nothing more reaches the computer), the run
  ends failed in the same words, and the claim never makes the computer again in its place. The claim watches the
  tripwire from create's answer, before it connects: one that fails while the connect is out (the delete then answers
  the connect gone) still ends the run in its words, at the claim, at the run's first call or in place of a lost
  computer. The conformance run treats
  a computer as ready only once its tripwire settled ok: a failure fails the case that needed it in its words, and the
  computer is deleted after the tripwire settled. A case that judges whether create made a computer (a planted key's,
  a spec `check()` refused) still sees that it did, whatever its tripwire read. A call cancelled while
  its answer is held answers `aborted` at once, but a computer is released only after its tripwire settled, so a run
  cancelled under it ends once the probe does (its bounds, below: milliseconds where every target is refused, up to
  the 10 s read bound where a firewall accepts first). A tripwire that passes says its accepted-with-no-answer targets on `onNote`, not in
  create's `notes`.

- **Targets.** `host:port` is tried over TCP; `host:port/udp` (the `/udp` suffix, on `--connect` and in a provider's
  `probeTargets`) is sent a DNS query over UDP. Modal's and E2B's defaults are TCP to `1.1.1.1:443`, `8.8.8.8:443`
  and `[2606:4700:4700::1111]:443`, and DNS over UDP to `1.1.1.1:53/udp` and `[2606:4700:4700::1111]:53/udp`: DNS over
  UDP is the classic path out of a sandbox that drops TCP.
- **Each TCP target gets a request by its port**, so a server that waits for its client speaks: 443 a TLS 1.2
  ClientHello, 80 an HTTP/1.0 `HEAD /`, 53 a DNS query for example.com (behind its 2-byte length), and any other port
  an HTTP `HEAD /` (the most common protocol where the client speaks first; a server that speaks first, as SSH and SMTP
  do, answers whatever is sent). The ClientHello names the server (SNI) only when the target's host is a name: an IP
  literal is no server name (RFC 6066, section 3), so `1.1.1.1:443` gets none. The HTTP request's `Host` is the
  target's host. **A UDP target**, whatever its port, gets one datagram: a recursive DNS query for example.com's A
  records with a random id.
- **Bounds:** 10 s to connect, 10 s from the request to the answer, at most 4 KiB read per target, every target at once.
  The probe runs once per create (and per attach and `network(ref)`), so its window is wide: a transparent proxy that
  connects onward lazily, under load, still answers within it. Modal's and E2B's 30 s bound on the probe's `exec.run`
  covers the longest a probe can take (20 s).
- **Outcomes.** `refused`: no connection, or for UDP no reply (UDP has no accept, so a datagram that brings nothing back
  is refused, as is one the far side's ICMP port-unreachable answers). `answered`: any byte came back, whatever it is: a
  ServerHello, a TLS alert (a server that will not serve the hello still spoke), an HTTP status line, a DNS response
  with the query's id and the response bit, a banner, or bytes of no expected protocol (the detail says which; over UDP
  a datagram that is not the DNS response still came back, and is an answer). Only `answered` is `reached`, and a
  provider refuses network none on any. `accepted`: a TCP connection, then nothing back within the bound, closed or
  held open.
- **An accepted-but-silent connection is recorded, never refused and never hidden.** Some firewalls accept every
  outbound connection first and decide after, closing a denied one with nothing sent back (E2B documents exactly this).
  Such a connection shows that nothing came back, so it is not counted as reached. The provider keeps the computer and
  names the targets in words: on `onNote` once a create's tripwire passed, and in `notes` on what `attach` finds, such
  as `network: none; accepted with no answer (no bytes came back): 1.1.1.1:443, 8.8.8.8:443`. `network(ref)` reads
  back none. The conformance report carries the provider's notes too, each naming its computer (see
  [Conformance](#conformance)).
- **What the rule can and cannot detect.** It detects a TCP or UDP path that carries bytes back within 10 s on a probed
  host:port. It cannot detect:
  - a one-way leak: a path that forwards outbound bytes and drops every reply reads accepted or refused, never answered;
  - a port that is not probed: the probe shows its own targets are blocked, not every address;
  - a client-first server that silently drops what it is sent: a TCP target whose server waits for its own protocol and
    drops a first message it cannot parse (an HTTP `HEAD` sent to a port that speaks something else) reads `accepted`.
    The defaults never meet this (443 gets TLS, 53 DNS); only an operator's own `probeTargets` can.
- **What it changes.** Only a provider that probes, on a vendor whose firewall accepts first, reads differently: E2B
  ([below](#network)), whose computers with network none the accept-counts rule refused, and are now kept with notes.
  Docker reads its network back from `docker inspect` (`--network none` leaves no interface but `lo`, so a TCP
  connection is refused outright and a UDP datagram has no route, which `test/docker/pid1-commands.docker.test.mjs`
  pins with the probe itself, every default target refused); Daytona reads `networkBlockAll` back from its API and runs
  no probe; Modal's live run with `blockNetwork` read back no TCP accept at any target under the earlier accept-counts
  rule, so nothing it accepted is newly let through. The UDP targets have not yet run live on Modal.

### Processes

A process is a program started under its own guard, as `exec.run`'s are, that keeps running after its call returns.
Its whole tree ends when the program ends or is signalled to its end. Ids are `p1`, `p2`, ...; data is base64.

| Method | Params | Result |
| --- | --- | --- |
| `process.start` | `argv, cwd?, env?, user?, pty?: {cols, rows}, stdin?, log?, waitGroup?, orphans?: "keep"` | `{id, pid}`: `pid` is the program's. `cwd`, `env` and `user` are as for `exec.run`. Without `stdin` (and without a pty) stdin is /dev/null. `log`, `waitGroup` and `orphans` are below |
| `process.read` | `id, stream, offset, maxBytes?, waitMs?` | `{data, nextOffset, dropped, exited, size, capped?, logError?}`: `stream` is `stdout` or `stderr`, or `pty`, or `log`; at most 512 KiB a call (more is `limit`); `size` is the stream's bytes so far, kept or dropped |
| `process.write` | `id, data?, close?` | `{}`: to stdin, or the terminal; `close` closes stdin after the data |
| `process.signal` | `id, signal` | `{}`: `TERM`, `INT`, `KILL` or `HUP`, to the program's process group, except `INT` with a pty (below); to a process that has ended it does nothing |
| `process.resize` | `id, cols, rows` | `{}`: the terminal's new size; the program gets SIGWINCH |
| `process.list` | `from?` | `{processes, truncated, next}`: `processes` are `{id, pid, argv, argvClipped, pty, running, exitCode, signal, startedAt, endedAt}` in start order, times in milliseconds since the epoch; at most 768 KiB a reply: when `truncated`, list again with `from` set to `next`. Pages follow start order, not places in the table, so a process dropped between two pages makes the next skip none |
| `process.wait` | `id, timeoutMs` | `{running, exitCode, signal}`: waits up to `timeoutMs` (0 to a day) for the end, which comes once all the program wrote before it exited is in its log and streams; `running` is true on timeout |

- Each stream keeps its last 8 MiB in a ring. Offsets count bytes since the process started; `nextOffset` is where the
  next read starts. A read below the ring's start begins at its start, and `dropped` says how many bytes were lost; an
  offset past the end is `invalid`. `exited` is true once the process has ended and nothing is left past `nextOffset`.
- `waitMs` (at most 30 000) makes a read wait, when nothing past `offset` has come yet, until bytes come, the process
  ends, or the time is up. So a client follows a process with one call in flight and no busy loop.
- A process whose guard was killed reports the guard's end; one whose guard init's shutdown reaped first reports `KILL`.
- A listing holds at most 64 KiB of each argv, in JSON. A longer one is listed by its first arguments that fit, with
  `argvClipped` set; the caller that started it has the whole of it.
- With `pty`, stdout and stderr are one `pty` stream, and the program runs in a session of its own with the terminal
  as its controlling terminal (setsid and TIOCSCTTY in the guard). A terminal has no stdin to close: write `"\x04"`
  for the end of input, or signal `HUP`.
- `INT` to a process with a pty is ^C: it goes to the terminal's foreground process group, as the terminal driver
  sends it, so it ends the job a shell runs in the foreground and the shell reads on. The daemon reads that group on
  the terminal it holds (TIOCGPGRP) and has the guard signal it only when it is in the program's own session (and so
  under the guard); a terminal the program handed to another session is refused as `denied`, and nothing is
  signalled. The group can end between that check and the signal, and its id go to a group in another session, so the
  guard checks again right before it signals: a group with no process left in the program's session is not signalled,
  and the reply says `INT` was not sent: `{note}`. A terminal with no foreground group left (the program let go of it, or is ending) has `INT` go to the
  program's group, and the reply says so: `{note}`. `TERM`, `KILL` and `HUP` always go to the program's group.
- Starts take turns. A `process.start` cancelled while it waits for its turn, or before its program runs, is `aborted`,
  and nothing it started is left. The 30 s wait for the guard to report back includes handing it the program.
  If it gives no answer, the daemon ends that guard and its descendants and returns a `timeout` error.
- Writes to one process take turns. A write waits at most 10 s, its turn included, for the program to read; the rest is
  a `timeout` error that says how much was written. A cancelled write, waiting for its turn or writing, is `aborted`.
- The guard keeps no copy of a program's stdin, stdout or stderr pipes once the program runs. So when the program, and
  everything it started, have closed stdin (`exec 0<&-`), a write fails at once as `invalid`, while the program runs
  on. A terminal is kept open by the guard until the program ends.
- The table holds at most 256 processes, running or ended. A start into a full table drops the process that ended
  first (its output with it) once the new program runs; a start that is refused drops nothing. When all 256 run, the
  start is refused as `limit`.
- The rings, of running and ended processes alike, hold at most 256 MiB of output together (256 entries' full rings
  would be 4 GiB, the default box's memory). Past that, the daemon first lets go of the rings of the processes that
  ended first until it is back under. Such a process stays listed with its exit status; a read of its streams returns
  no data, `dropped` counts every byte from `offset` on, and `exited` is true. When no ended ring is left and running
  processes still hold more, each running process's ring stops growing and keeps at most an equal share of the budget
  (never under 64 KiB), dropping its oldest bytes; a read from an offset it dropped reports them in `dropped`.
- `log` is an absolute path for a new file the daemon makes and writes the first 16 MiB of the output to, stdout and
  stderr (or the terminal's) as they come; later output is dropped there while the process runs on. The daemon makes
  the missing directories and the file itself, never through a link: each directory is entered from the one above it
  with `O_NOFOLLOW|O_DIRECTORY`, and the file is made with `O_CREAT|O_EXCL|O_NOFOLLOW`, mode 0644, the daemon's. A
  link at the path or at any directory on its way is refused as `denied`, a file already there as `exists`, and the
  program never starts; a start that fails after the file was made removes it. The `log` stream reads it through the
  daemon's own open file, never by the path, so a rename or removal under it changes nothing read: `size` is the bytes
  the log holds, `capped` says output past them was dropped, and `dropped` is 0. A write to the log that fails or
  writes short (a full disk) stops the log for good: nothing after it is written, so the file stays a true prefix of
  the output, and `logError` says why. The log holds all of the output once its stream reads `exited`; the process's
  end can come before that.
- `waitGroup`: the process runs until its program and every live process left in its process group (with a pty, its
  session) have ended, and reports the program's own exit. A signal goes once to each process group of the run: the
  program's, and every other group its live processes are in (a terminal session's jobs), by the group's id. On a pty,
  the program's exit hangs up the terminal's foreground group, as a terminal does.
- `orphans: "keep"`: when the process ends, what it started that still runs (a daemon in its own session) is not ended:
  it runs on under the guard, unsignalled, until it ends or the computer does. Without it, it is ended with the process.

`src/processes.ts` has `readAll(client, id, stream, {offset?, waitMs?, signal?})`, which pages a stream by offset
until the process ends and returns its bytes, where it ended and what the ring dropped, and `listProcesses(client)`,
which pages `process.list` and returns every process.

### Files

Every path is absolute, and the daemon cleans it; a relative path is `invalid`. Files are read and written as the
daemon's user, and data is base64. In a Docker computer that is the computer's user, non-root by default, so it writes
in `/work` (its home) and `/tmp`; the image's root-owned directories are `denied`.

| Method | Params | Result |
| --- | --- | --- |
| `files.read` | `path, offset?, length?` | `{data, eof, size}`: at most 512 KiB a call; a larger `length` is `limit` |
| `files.write` | `path, data, offset?, append?, mode?, parents?` | `{size}`: replaces the file unless `offset` or `append`; makes it if missing (through a dangling symlink too); `mode` is set when given (a new file gets 0644); `parents` makes missing directories |
| `files.stat` | `path, follow?` | `{type, size, mode, mtimeMs, uid, gid, target?}`: `type` is `file`, `dir`, `symlink` or `other`; a symlink is reported as one unless `follow` |
| `files.list` | `path, depth?, offset?` | `{entries, truncated}`: entries carry the stat fields and `path`, in walk order (by name, a directory before its contents); `depth` 1 (default) to 16; symlinks are listed, never entered; at most 1000 entries (and 768 KiB) a reply: when `truncated`, list again with `offset` plus the entries read; `missed`, where present, names what could not be read (`{path, dir, why}`, `why` being `denied`, `too_long` or `fault`), at most 20 a reply, and counts the rest in `more` |
| `files.mkdir` | `path, parents?, mode?` | `{}`: mode 0755 unless given; a directory already there is `exists`, or fine with `parents` |
| `files.move` | `from, to, overwrite?` | `{}`: a rename; without `overwrite` it never replaces what is at `to` (`exists`), checked in the same step as the rename (renameat2 with RENAME_NOREPLACE; a file is linked and unlinked where that is missing, a directory refused); across filesystems is `unsupported` |
| `files.remove` | `path, recursive?` | `{}`: a directory with entries is `is_dir` unless `recursive`; a symlink is removed, never followed; `/` is `denied` |

Tar archives move whole trees without holding an archive in memory, and no line passes 1 MiB:

- `tar.pull.begin {path}` returns `{id}` for the tar of a file (one entry, its name) or a directory (entries relative
  to it); `tar.pull.read {id, maxBytes?}` returns `{data, eof}`, the next `maxBytes` (default and most 512 KiB) of the
  archive, fewer only at its end; `tar.pull.end {id}` returns `{}`, stops the pull and frees it, and may be sent
  again. The daemon writes the archive only as it is read, so a pull holds at most one read's bytes. Symlinks are
  archived as links; sockets, devices and pipes are left out. A connection has at most 8 pulls open, and those still
  open when it ends are ended with it.
- `tar.push.begin {path}` makes the directory if missing and returns `{id}`; `tar.push.write {id, data}` hands it the
  next bytes (send each after the last one's reply), and extraction runs as they come; `tar.push.end {id}` returns
  `{entries}`. Files, directories and symlinks are extracted with their modes and never chowned; a file gets its
  header's mtime, as tar gives it (`FolderSync.push` into a synced folder sets 2000-01-01); a directory keeps
  owner access until the archive ends, then gets its mode, deepest first, whether the push made it or found it. An
  entry that is absolute, has a `..` part, or has a symlink or a file on its way is `denied`, and ends the push;
  entries before it stay. A symlink at an entry's own name is replaced, never followed. A file is written beside its
  target and renamed into place, so a failed or abandoned push leaves no half file. Hard links, devices and pipes are
  `invalid`. A connection has at most 8 pushes open, and those still open when it ends are ended with it.

`src/files.ts` has the helpers that go past one call: `readFile(client, path)`, `writeFile(client, path, bytes)` (a
`mode` is set with the last chunk, so a read-only file over 512 KiB can be written),
`pushTar(client, dir, bytes | AsyncIterable<Uint8Array>)`, `pullTar(client, path)` (the archive's bytes) and
`pullTarStream(client, path, {signal})` (`{chunks, done}`: one `tar.pull.read` each time the loop asks for a chunk,
and how the pull ended). Every call is a request and its reply: a slow reader holds back only its own pull, so
`pushTar(client, dir, pullTarStream(client, path).chunks)` copies a tree on one connection. A push or pull that began
is always ended, whether it finished, failed, was left or was aborted. `pushTar` owns its source: unless the source is
read to its end, the push calls its `return()` however it ends, so a pull piped into a push that fails is ended too.

`src/tar.ts` moves a file's body piece by piece both ways: a `TarEntry` with `size` and `chunks` (an async iterable)
in place of `body` is written as its chunks come, and fails in words where they end short of `size` or run past it;
`untarPieces(chunks, {take})` gives each file entry with `size` and `chunks` in place of `body` (read them before
asking for the next entry; what is left is passed over). `untarStream` still gives each entry whole.

`FolderSync` (the synced folder's delta, `src/sync-folder.ts`) holds a bounded number of bytes, never a whole folder
or large file. Each file's bytes are held under a grant of a `ByteBudget`, a semaphore on bytes that every sync in the
process shares (`syncBudget`, `SYNC_BUDGET_BYTES` = 256 MiB; `new FolderSync(client, sink, {budget})` takes another).
A file up to `SYNC_WINDOW_BYTES` (16 MiB) is held whole under a grant of its size. A larger one goes to a sink that
has `putStream(path, size, chunks)` in pieces, under a grant of `SYNC_WINDOW_BYTES`, and that sink holds at most that
much of it at once and writes nothing at `path` until every piece has landed. A sink with no `putStream` is handed
each file whole, under a grant of its size cut to the budget, so that file moves alone. Grants are given first asked,
first given, and no holder asks for a second grant, so a large file is never passed over and no sync waits on another
forever. A large file read again whose size and hash match the last put (the racy rule's re-read, a `touch`) is
hashed as it is read and put nothing, as a whole one is.

### Security

- A push confines every write to its directory at the moment of the write, even while other pushes, or programs in
  the computer running as another user, change the tree under it. The daemon opens the directory once and reaches
  each entry from that descriptor one name at a time, never following a symlink (`openat` with `O_NOFOLLOW`, `mkdirat`,
  `renameat`, `symlinkat`, `fchmod` on a descriptor). No path is checked and then used by name, so a directory swapped
  for a symlink between two steps refuses the entry instead of redirecting it.
- `files.write`, `files.mkdir`, `files.move` and `files.remove` act on the absolute path the caller chose and make no
  promise to confine it: they resolve it by name, as any program in the computer would, and follow a symlink on the
  way. The daemon does not confine them: the container is the only boundary. A provider that runs the daemon as root
  and programs as a lesser user must confine these calls first. A caller that needs a write held inside one directory
  against a concurrent actor pushes a tar into that directory.
- `files.read`, `files.write` and a pull open a file first and then check what they opened (`fstat` on the
  descriptor), never a path checked and then opened by name. The open carries `O_NONBLOCK`, so a FIFO or a device,
  there from the start or swapped in by another program, never makes it wait: `files.read` and `files.write` refuse
  it as `invalid` (a directory is `is_dir`), and a pull leaves it out. A pull opens each file with `O_NOFOLLOW` and
  writes its tar header from that descriptor's `fstat`, so the header matches the bytes it reads; a file that became
  a symlink is left out too.

`src/protocol.ts` and `daemon/internal/methods` are the two definitions of these methods, TypeScript and Go (the Go
params and results of `files.*` and `tar.*` sit beside their code in `daemon/internal/files`).

## Kinds: the computer an agent is given

A provider declares its machine kind in `capabilities().kind`. An agent selects a setting kind with
`computer: { kind, provider? }`. The kernel uses the capability groups in `SETTING_KINDS` to offer tools.

| setting kind | machine kinds | required groups | optional groups |
| --- | --- | --- | --- |
| `none` | | | (the run's folder only: no computer) |
| `sandbox` | `linux` | `exec`, `files`, `processes` | |
| `desktop` | `desktop` | `screen`, `input.pointer`, `input.keys` | `exec`, `files`, `processes`, `apps`, `ui`, `stream` |
| `phone` | `android`, `ios` | `screen`, `input.touch`, `apps` | `input.keys`, `apps.install`, `ui`, `stream` |
| `browser` | `browser` | `cdp` | `stream`, `downloads` |
| `embedded` | `embedded` | `wasm` | |

- `serves(capabilities, kind)` is true when `capabilities().kind` is one of the kind's machine kinds and every required
  group is declared, so a provider that drops a group stops serving the kind; `servingRefusals` says why not in words,
  and `kindOf` names the setting kind capabilities serve (machine kinds are apart, so at most one).
- `PROVIDERS` is what Settings offers: each entry's `id`, `label`, `keys` (the serve-side names Settings accepts, each
  required or not; never a value), `mounts` (the mount kinds its computers take; `[]` cannot mount the run's folder),
  `metered` (the vendor bills by time), and `capabilities`, the machine kind and groups of each configuration it
  offers. Its `kinds` are derived from those by `serves`, never written by hand, without the kinds its descriptor says it
  gives no agent (`unserved`): Settings lists a provider under its `kinds` alone, so one with none is not offered.
- An entry's `defaultImage` names the image a computer of each setting kind starts from when its setting names none,
  each the constant its provider module owns. A kind with no entry has no default, and the caller refuses the setting in
  words. Docker has none: serve builds its image itself.

  | id | defaultImage |
  | --- | --- |
  | docker | none |
  | daytona | sandbox: `DAYTONA_DEFAULT_SNAPSHOT` ("default") |
  | modal | none: `prepareImage()` answers the box image (`boxImageRef()`) |
  | e2b | none: `prepareImage()` answers the box template (`boxE2bTemplate()`), for a sandbox and a desktop alike |
  | smolcloud | none: `prepareImage()` answers the box image (`boxImageRef()`) |
  | vercel | none: `prepareImage()` answers the box image's tag in the project's registry (`boxVercelImage()`) |
  | orgo | desktop: `ORGO_BASE_IMAGE` ("linux") |
  | phone-harness | phone: `PHONE_IMAGE` ("android") |
  | browserbase, kernel, local | browser: `BROWSER_IMAGE` ("chromium") |

  | id | label | kinds | keys (required unless marked) | mounts | metered |
  | --- | --- | --- | --- | --- | --- |
  | docker | Docker | sandbox, desktop | none | bind | no |
  | daytona | Daytona | sandbox | `DAYTONA_API_KEY`; `DAYTONA_API_URL`, `DAYTONA_TARGET`, `DAYTONA_ARCHIL_EGRESS`, `DAYTONA_ATTACH_EGRESS`, `DAYTONA_PUBLIC_EGRESS`, `DAYTONA_LISTED_MS`, `DAYTONA_WARM_POOL` (optional) | none (`unmounted`: archil); archil with `DAYTONA_ARCHIL_EGRESS` (`mountsWith`) | yes |
  | modal | Modal | sandbox | `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET` | archil | yes |
  | e2b | E2B | sandbox, desktop | `E2B_API_KEY`; `AGENTRUN_E2B_DOMAIN`, `AGENTRUN_E2B_API_URL`, `AGENTRUN_E2B_TEMPLATE` (optional) | archil | yes |
  | groundbox | Groundbox | sandbox, desktop | `GROUNDBOX_API_KEY`, `GROUNDBOX_ARCHIL_MOUNT` (optional) | sync by default, archil with `GROUNDBOX_ARCHIL_MOUNT=1` | yes |
  | orgo | Orgo | desktop (Linux; Windows and macOS with `os`) | `ORGO_API_KEY` | none | yes |
  | phone-harness | Phone harness | phone | `PHONE_HARNESS_API_KEY` | none | yes |
  | browserbase | Browserbase | browser | `BROWSERBASE_API_KEY`, `BROWSERBASE_PROJECT_ID` | none | yes |
  | kernel | Kernel | browser | `KERNEL_API_KEY` | none | yes |
  | local | Local Chrome | browser | none | none | no |

- A provider's capabilities and mounts are its descriptor's, and nowhere else. A unit test holds each provider built
  from the test fakes, in each configuration, to its entry's capabilities and mounts. browserbase and kernel are data until their provider file joins
  the registry; that test then holds each to its file.
- `testConnection()` (optional on `ComputerProvider`) is Settings' test of a provider's keys: ONE account-level read
  that never creates a computer, so it never spends. Docker (one `docker ps`), Daytona and E2B (one listing page) count
  the provider's own computers by its label from that one answer, never reading each back, so a busy account answers as
  fast and one computer's read never fails a working key; a further page reads "or more". Orgo reads its workspace's
  computers; Modal reads its app without making it (an app not made yet is still a connection). It answers `{ detail }` in words, or an
  error: `unauthorized` for a key the vendor refused, `unreachable` for a vendor not reached in time, else the read's
  own code; no message carries a key. A full live check (create, then the kind's conformance) is the QA board's.
  `TestConnection` is the serve side's signature, `(providerId, { keys, signal })`, keys by their serve-side names.
- A browser computer's connection carries `cdp: { url }`, its CDP target: a secret, never logged and never in a
  result, a report or an error. A provider whose browser needs more adds it there: `headers`, sent with the socket's
  upgrade and as secret as the URL, and `maxMessageBytes`, the longest message a driver takes from that browser. Neither
  is set by a provider here, and a target with neither is dialled by its URL alone.
- A provider passes a setting kind's conformance with `--kind` (see [Conformance](#conformance)).

### Paired embedded devices

Select `{ kind: "embedded", provider: "cmp-…" }` with the ID of an operator-paired device.
Set `definition.tool_settings.embedded.permission` to `"allow"` on the agent. A server denial overrides this grant.
The device hello declares
`esp-idf` and only the `wasm` group. The agent calls `computer_wasm_run`, which maps to `surface.call("wasm.run", args)`.
Pass exactly one of `wat` (UTF-8 WebAssembly text), `module` (standard base64) or a supported `preset`.
The source and decoded module each have a 16 KiB limit. The host compiles text with WABT and sends
the binary to the device. A default install includes WABT. If you omit optional dependencies, install
`wabt@1.0.39` to use `wat` or `preset`.
Compiled modules work without WABT.

A device advertising `wasm.named` accepts a `tool` label of 1–40 ASCII letters, digits, dots, dashes or underscores
starting with a letter or digit. With `wasm.mic_event`, `event` binds the call to a 32-digit lowercase hex event ID.
The receipt reports the module SHA-256, timing, an integer result or rejection reason, and up to eight effects.
Check `effectsApplied` for hardware confirmation. When `hello.features["wasm.simulated"] === true`,
the surface adds `simulated: true` to every Wasm receipt and requires `effectsApplied: false`, even if
a virtual speaker ran. Otherwise the surface omits `simulated`. A receipt cannot set its own mode.
Folded WAT expressions and flat control instructions share a limit of 64 nested levels. The client waits up to 30 seconds for a Wasm reply. A lost reply or a mismatched receipt leaves the outcome uncertain. The surface never resends the call.

### Run a reviewed StackChan preset

On a paired M5Stack StackChan K151 with `wasm.named: true`, the surface can compile a reviewed guest
for you. The tool label defaults to the preset name. Omit `tool`, pass an empty string or use that exact
name. Only the compiled module, label and optional event ID go to the device.

```js
await surface.call("wasm.run", { preset: "dance" });
await surface.call("wasm.run", { preset: "mail", voice_file: "greeting.wav" });
```

`dance` plays built-in clip 2 and `mail` plays built-in clip 1. Both reject `event` and `peak`.
A nonempty `voice_file` replaces the final sound with clip 3 using the reader below. If the voice
cannot be used, the surface never falls back to a built-in clip.

For `clap`, pass the exact event ID and integer peak from the same double-clap event on a device
advertising `wasm.mic_event: true`. The ID must be 32 lowercase hex digits and the peak must be
500–32768 inclusive. This preset has no voice override.

```js
const { value } = await surface.call("wasm.run", { preset: "clap", event: id, peak });
```

The guest checks the event-bound microphone reading before staging any effects. An exact match
runs the dance with clip 2 and returns 1. A mismatch or an expired reading of zero returns 0 with
no effects. A driver refusal stays a refusal. The surface never retries without the event ID.

### Draw a frame and time the next effect

The `frame` argument requires `wat` and a device advertising `wasm.frame_mono`.
Supply 128 × 64 binary digits in row order, with `1` for a lit pixel. The surface packs the left pixel
into the most significant bit. It attaches a `board.frame.mono` section before any final audio section.
Together with the program these must fit in 16 KiB. A program on the StackChan draws the image by calling
`board.emit(4, 1)` once. It can use `board.emit(5, ms)` with `wasm.wait_ms`, from 1 to 1000 ms per pause and
up to 2000 ms combined. Frames and waits count toward the eight effects. For example, on a board offering both,

```js
const frame = Array.from({length: 8192}, (_, i) =>
  (i % 128 - 64) ** 2 + (Math.floor(i / 128) - 32) ** 2 < 24 ** 2 ? "1" : "0").join("");
const wat = '(module (import "board" "emit" (func $e (param i32 i32))) ' +
  '(func (export "run") (result i32) (call $e (i32.const 4) (i32.const 1)) ' +
  '(call $e (i32.const 5) (i32.const 300)) (call $e (i32.const 1) (i32.const 80)) (i32.const 1)))';
const { value } = await surface.call("wasm.run", { wat, frame });
```

Require a matching receipt with `screenRendered` and `effectsApplied` on a physical board.
Its `elapsedMs` must cover the sum of all applied waits.
A simulator will always report `effectsApplied: false`. Never automatically resend on a missing receipt.
On a driver advertising `wasm.mic_once_75s`, use the event ID only once, before 75 seconds have elapsed.

### Play one voice clip with a Wasm call

On a device advertising `wasm.voice_ulaw8: true`, the host can supply a run-scoped reader to
`createSurface(client, hello, { readVoice })`. Its signature is
`(file: string, signal?: AbortSignal) => Promise<Uint8Array>`. Authorize the file for the current run,
enforce the run directory boundary and limit the read to 66,000 bytes. Reject oversized files instead of
returning a prefix. The surface has no default file reader.

Pass `voice_file` with `wat` or the `dance` or `mail` preset. Use a basename matching `[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}\.wav`.
An empty string omits the option. For example, a named call on a device that also advertises `wasm.named` can play a cue.

```js
const { value } = await surface.call("wasm.run", {
  tool: "greeting",
  voice_file: "greeting.wav",
  wat: `(module
    (import "board" "emit" (func $emit (param i32 i32)))
    (func (export "run") (result i32)
      i32.const 3 i32.const 3 call $emit
      i32.const 1))`,
});
```

Use a complete RIFF/WAVE file with mono signed 16-bit PCM at 8000 or 16000 Hz, up to two seconds.
For an already authorized local MP3 export from fal or ElevenLabs, this FFmpeg command converts the
whole file offline. Choose a short source. The surface rejects overlong clips without trimming them.

```sh
ffmpeg -v error -nostdin -n -protocol_whitelist pipe -f mp3 -i pipe:0 \
  -map 0:a:0 -ac 1 -ar 8000 -c:a pcm_s16le -map_metadata -1 greeting.wav < authorized.mp3
```

Make the converted file available to the run through the host's normal file controls. The surface filters
16 kHz PCM before downsampling and encodes G.711 mu-law at 8 kHz. It appends one final
`board.voice.ulaw8` custom section. The complete module must still fit in 16 KiB. The file name stays
with the host. The module contains audio, so treat it as private. The surface reserves that section for
the reader and refuses `voice_file` with raw `module` input.

Only one clip can be staged. Clips 0–2 keep their built-in meanings. A device refusal returns
`outcome: "rejected"` with the reason. A completed voice request must confirm clip 3 and the exact
byte count and SHA-256 of the complete upload. Physical playback requires `effectsApplied: true`.
A simulator confirms the staged clip with `simulated: true` and `effectsApplied: false`. Missing or
inconsistent confirmation raises a surface error. Check the outcome before considering another call.

## The protocol extension: kind, daemon modes, screen, input, apps, lifetime

The types and the conformance cases for computers past a Linux shell: desktops, Android and iOS phones. This package
has the types, the cases, the daemon's screen and input on X11 ([The X11 shim](#the-x11-shim)), the desktop fixture and
a Docker desktop; a phone provider comes in a later change. Docker declares `linux` with computerd as PID 1 unless it is
made a desktop, so on a plain Docker computer every new case skips in words.

**Kind.** `capabilities().kind` is `"linux" | "desktop" | "android" | "ios" | "browser" | "embedded"`, and hello repeats it. `os` stays: it names
the platform the key table and exec need; kind names the shape the tools need. Only these pairs are valid
(`kindRefusals(capabilities)` names any other in words, and the case `health.kind-consistent` fails it):

| kind | os | daemon | Core groups, besides health, provider and drift |
| --- | --- | --- | --- |
| `linux` | linux | `pid1` or `child` | `exec`, `files`, `processes`; network `none` |
| `desktop` | linux (windows, macos later) | `pid1`, `child` or `none` | linux's, when daemon is not `none`; and `screen`, `input.pointer`, `input.keys` |
| `android` | android | `none` | `screen`, `input.touch`; exec and files only when declared |
| `ios` | ios | `none` | `screen`, `input.touch` |
| `browser` | linux | `none` | `cdp`: its connection's CDP target (see [Browsers](#browsers-browserbase-and-kernel)) |
| `embedded` | esp-idf | `none` | `wasm` |

The groups `cdp`, `stream` and `downloads` are the provider's (`PROVIDER_GROUPS`): a browser's CDP target, a live view of
the screen (`provider.stream()`), the files a browser saved. A computerd hello never lists them.

**Daemon mode.** `capabilities().daemon` says who answers the methods. `pid1`: computerd init is the computer's main
process, so its exit ends the computer (Docker). `child`: the vendor's own agent is the main process and starts init at
boot; init's exit does not end the computer (Daytona, whose toolbox daemon starts init detached), and it
must not run under a supervisor that restarts it. `none`: no computerd runs, and the provider answers the same methods
itself, from our server (adb, a vendor API). Either way a connection's `client` is a `ComputerClient` (`call(method,
params, { signal })` and `close()`): `DaemonClient` over a stream, or a provider's in-process client.

**Groups.** `capabilities().groups` is one flat list, repeated in hello's `groups`: `exec`, `files`, `processes`,
`screen`, `input.pointer`, `input.keys`, `input.touch`, `apps`, `apps.install`, `ui`, and the provider's
`cdp`, `stream`, `downloads`. Each is optional unless kind makes it Core. The drift check and Docker's `connect` refuse a hello whose kind or groups differ from what the
provider declares, either way.

| group | methods |
| --- | --- |
| `screen` | `screen.shot({ region? })`: a PNG (8-bit, non-interlaced), its first `MAX_CHUNK_BYTES` in `data`, with `width`, `height` (the image's pixels, the input coordinate space, never downscaled), `scale` and `cursor?`; `screen.read({ id, offset })` for the rest. One shot is held, until its eof or the next shot. `screen.watch({ after, waitMs?, maxWidth?, quality? })`: the live view's frames, paced by the caller's ack (`after`, the seq of the last frame it has whole; an older one gets the newest frame at once; on a computer whose hello lists `screen.ahead`, one past the newest waits as the newest does, so two asks can be in flight): the next frame once the screen or the pointer changed, else `changed: false` when `waitMs` (default 2000, at most 10000) is over. Computerd on a desktop learns what changed from the X server's DAMAGE extension and gives at most 15 frames a second; on an X server without DAMAGE, `screen.watch` is refused, `unsupported`, in words. A frame is `{ seq, changed, format, frameWidth, frameHeight, width, height, cursor? }` and its bytes as a shot's (`data`, `id` and `screen.read`); `format` is `jpeg` from computerd and from phoned (scaled to `maxWidth`, default 1280, at `quality`, default 60); phoned reads the phone's screen at most every 200 ms while a watch waits, and encodes only a changed one, and the phone-harness provider's watch asks 720 wide when its caller names no width. One watch per connection. |
| `input.pointer` | `input.actions`: `move`, `down`, `up`, `click` (`count` 1-3, held `keys`), `drag` (a path of 2 or more points), `scroll` (`unit` clicks or px) |
| `input.keys` | `input.actions`: `key` (one key pressed, or a combo released in reverse; `repeat`), `hold` (`ms`), `type` |
| `input.touch` | `input.actions`: `tap`, `long_press`, `swipe`, `pinch` (`scale` above 1 apart, below together), `button` (back, home, app_switch) |
| `apps`, `apps.install` | `apps.list` (`{ apps, foreground }`), `apps.launch({ id, url?, background? })`, `apps.terminate`; `apps.install({ path })` of a file already in the computer |
| `ui` | `ui.observe({ target?, full?, image?, since? })`: `{ state, app, window, nodes, diff?, image?, truncated }`, at most 5000 flat nodes, each `{ ref, role, name?, value?, id?, bounds, parent?, flags?, actions? }` with an ARIA role and bounds in window points. `ui.act({ target?, state?, steps, expect?, foreground? })`: `{ steps, state?, window?, changed, expect? }`, each step's `route` and `verified`, or its refusal (`stale`, `denied`, ...) as the last; `window: "closed"` in place of `state` when the app has no window left. `expect` is `{ text?, ref?, gone?, timeoutMs? }`, or `{ window: { title?, role? } }` to wait for a window. The rules are in [`wire.md`](../../spec/computer/wire.md#the-ui-group); `UiEngine` (`src/ui-engine.ts`) keeps them over a `UiSource`, `UiSession` (`src/client.ts`) is the typed caller, and `@parcha/agentrun-computer/fake-ui-driver` answers them from scripted apps for tests |

**The live view's seam** (`src/screen-watch.ts`). The runner's viewer reads a computer through
`provider.watch?(ref, handlers, { signal?, maxWidth?, quality? })`:
- `handlers.frame(frame, ack)` gets each whole `ScreenFrame` (`{ seq, format, bytes, width, height, frameWidth,
  frameHeight, cursor? }`), and the next frame is asked for only once `ack()` is called. `width` and `height` are the
  screen's real pixels, the input space; only `frameWidth` and `frameHeight` scale to `maxWidth`.
- `handlers.ended(error)` is called once if the computer goes, with the code `gone`, `unreachable`, `refused` or
  `unsupported`, in words with no URL. `close()` and the signal end the watch with no `ended()`.
- The answer's `input(actions)` sends `input.actions` on the watch's own connection, and `close()` lets that
  connection go. After the end, `input()` refuses in words.

`daemonWatch` is the one implementation behind every provider's `watch()` (Docker, Daytona, Modal, E2B, Orgo, the
phone harness): a computer whose hello has no `screen` is refused as `unsupported`. It adapts the internal seam,
`watchScreen(connection, options)`: pull-paced `frames` (each `next()` the ack), `act(actions)` and `close()`, whose
failures are `ScreenWatchError`s. On a computer that lists `screen.ahead` it keeps a second ask in flight, one frame
ahead, so frames come at the screen's pace and not one each round trip; a frame bettered before `next()` asked for it
is dropped. `toAction(event, kind)` maps the viewer's `ViewerEvent`s, in the screen's upright
pixels, to input actions, or to a `Refusal` (`{ field, message }`) for what a kind cannot take:
- a desktop takes the mouse (a move, and a button down or up at a point; with a modifier held, the up is one click
  with its keys and the down only moves; each up is one click, so a double-click is two and never a `count`), the
  wheel (in clicks, about 120 px a notch, 20 clicks at most an event),
  keys (combos with the modifiers held, Shift kept: ctrl+shift+s) and typed text; never ctrl+alt+backspace or
  ctrl+alt+F1 to F12, which end or switch the X display;
- a phone (`android`, `ios`) takes taps, swipes (0 to 1000 ms, clamped), back, home and recents (`app_switch`), keys
  and typed text;
- a typed text holds 65,536 characters at most (`checkActions` refuses more as `limit` too, as computerd does);
- anything else, and an event whose fields are not what its type says, is refused in words: `toAction` never throws.

`toAction` is stateless. A viewer maps through `createActionMapper(kind)`, one per take-over: its `map(event)` answers
as `toAction` does, but a desktop's mouse press decides the strategy for the press and its release together (a
modifier let go before the up still clicks once, with the keys held at the down; a plain press stays plain), and its
`release()` gives the ups for every button it pressed and has not released, then forgets them (on blur, or when the
take-over ends). No key is ever among them: the protocol presses and releases a key within its action.

The seam reads a frame by the size it says (never past it, never over 64 MiB, and whole at the end), keeps 8 inputs
in flight at most on a watch (one more is refused as `limit`), and redacts every error and a failed action's words
(`redactWords`: URLs, logins, bearers, secret-named parameters, key and token shapes, and host or IPv4 endpoints).

No error in this seam holds a URL or a secret (`redactWords`). A phone's frames are upright with no rotation of ours:
screencap gives the display in its current orientation, and `input tap` takes the same space.

Points are `[x, y]` in the full screenshot's pixels, origin top left; a region shot never changes that space. A key is a
name in `KEYS` (enter, tab, space, backspace, delete, escape, insert, the arrows, home, end, pageup, pagedown, f1-f12,
shift, ctrl, alt, super, capslock) or one printable ASCII character (0x21-0x7e); the daemon's Go table
(`daemon/internal/keys`) mirrors it, and a Go test keeps the two equal.
Model vocabularies (Anthropic's `Return` or `ctrl+s`, OpenAI's keypress) are mapped to these by a tool adapter on the
server, once per model family, never per vendor.

`input.actions` rules: the whole batch is checked first (its shape, at most `MAX_ACTIONS` = 100 actions, every key
against `KEYS`, each action's group against what is declared, a px scroll where only clicks exist, and wait plus hold at
most `MAX_BATCH_WAIT_MS` = 300 s); a failure returns `{ done: 0, failed: { index, kind, message } }` and nothing runs.
`checkActions(actions, groups, { pixelScroll? })` is that check, for an implementer, an early caller, or an in-process
client. Then the actions run in order and stop at the first failure (a point off the display, a display gone) with
`done` = its index, and every button and key the batch pressed and did not release is released. A success keeps state:
a `down` with no `up` stays down into the next batch. A cancel stops before the next action and releases as a failure
does.

**Lifetime.** `capabilities().maxLifetimeMs` is the vendor's hard cap for the provider instance (Docker: 30 days).
`checkLifetime(lifetimeMs, capabilities)` is the one rule every `check()` shares: a whole number of milliseconds above
0, at most the cap, refused in words with no vendor call. A provider may offer `extend(ref, ttlMs)`, which sets the
deadline to now + ttlMs (never earlier than the current deadline, never past create + maxLifetimeMs: either is refused
in words with the deadline unchanged, so an extend never shortens a computer's life) by moving the vendor's timer, the
deadline label and init's own deadline (`deadline.extend`, up to the `--max-deadline` the provider gave init at start),
and `stream(ref)`, the vendor's live screen URL. Docker
has neither: its deadline is a container label, which cannot change after create, so ask for the whole lifetime at
create. The janitor counts a deadline more than maxLifetimeMs (and a minute of clock skew) past now as unreadable, and
deletes it.

Brains never run inside the computer: a computer only takes tool calls. There is no duplex group and no "brain and
hands" placement.

### The X11 shim

computerd drives the X display named by `DISPLAY` when init started, in pure Go (`daemon/internal/x11`, written against
the X protocol with no cgo and no dependency, so the daemon stays one static binary): pixels from `GetImage` on the
root window, input from the XTEST extension's `FakeInput`, with no program started for any action. The image needs
only an X server. Only a display in this computer is driven: the unix socket, or TCP to a loopback address; any other
`DISPLAY` is refused before anything is sent to it, so this host's cookie never goes elsewhere. Neither the X server
nor the Xauthority file is trusted (any program of the computer's user can replace either): the cookie is read from
`$XAUTHORITY` or `~/.Xauthority` only when that is a regular file of at most 64 KiB, and a symbolic link, a FIFO or a
device there is refused in words without being read; a setup with a scanline pad other than 8, 16 or 32, or keycodes
that are not a range from 8 up, is refused; and each reply is bounded by what its request can get back (a `GetImage`
by its rectangle), so a longer one ends the connection before anything is allocated for it. A `screen.shot` or
`input.actions` waiting for another to finish with the display waits no longer than its own request, then answers
`aborted`.

- The display is reached when it is first asked for, and again after it goes: hello declares `screen`,
  `input.pointer`, `input.keys` and `apps`, and kind `desktop`, only while the display answers with XTEST. So a
  provider may start its X server through `process.start` after init is up. With no display (`DISPLAY` unset, nothing
  answering, no XTEST) nothing is declared, and each method is `unsupported`, saying why.
- Programs get no `DISPLAY` from the daemon (exec and process environments stay minimal): one that should show on the
  display is given it in `env`. An app the `apps` group opens is given it.
- `apps` (`daemon/internal/apps`) answers as a Mac's does, the same methods and the same answers. `apps.list` reads the
  desktop files of `$XDG_DATA_HOME/applications` and each of `$XDG_DATA_DIRS` (default `~/.local/share`, then
  `/usr/local/share` and `/usr/share`), as the Desktop Entry spec says: the apps there are, by their desktop file ids
  (`org.xfce.mousepad`), with their names; hidden and `NoDisplay` entries, and a `TryExec` that is not there, are left
  out. So is an app whose desktop file computerd's own user could change: on the way to it from `/`, every symbolic
  link followed, the user owns a folder, a link or the file, or the mode bits or the kernel (`faccessat2`, which reads
  ACLs) let it write the file or a folder holding one of them (a sticky folder only where it owns what is in it), or
  computerd runs as root. The entry is read from the file that walk checked, opened without following a link and
  refused if another took its place, and read again for each launch. An app runs what its desktop file says, so such a
  file, written through `files`, would run any command with exec off: `apps.launch` and `apps.terminate` refuse such an
  app by its id as `denied`, naming the file and why (a refused file is not read, so its name finds nothing), though
  `apps.terminate` still ends one this computerd launched before its file was refused. Its `foreground` is the
  app of the window manager's active window, else of the top window. `apps.launch({ id, url? })` takes an id, a name
  (`Mousepad`) or a program (`mousepad`), starts the entry's `Exec` (`url` in its `%u`/`%f` field; an entry with none
  refuses a `url` as `invalid`; a `url` is an absolute URL with a scheme, `https://…` or `file:///…`, or an absolute
  path, `/…`, and anything else, such as a leading `-` or a relative path, is refused `invalid` and nothing starts; the
  surface refuses a leading `-` itself, before the call leaves it) as `process.start` does with orphans `keep`, with
  `DISPLAY`, and answers `{}` once a new window of the app shows, raised and focused (through the window manager's
  `_NET_ACTIVE_WINDOW` when one runs, waiting up to 2 s for it to be the active window), so keys typed right after
  reach it; none within 10 s is `timeout`, "no window within 10 s", and the app runs on. An
  app already running with a window is brought to the front and answers at once, unless a `url` is given. A
  window is the app's by the launch that made it (`_NET_WM_PID` and the process's parents), else by its `WM_CLASS`
  (the entry's `StartupWMClass`, its id's last part or its program). `background` is `unsupported`: a Linux desktop
  opens an app in front. `apps.terminate` sends TERM, then KILL, to the app's launches and its windows' processes, and
  answers once none of its windows shows and none of its launches runs, a launch that never showed a window included.
- `screen.shot` is a PNG of the root window or a region inside it (one outside is `invalid`), with `scale` 1 and
  `cursor` from `QueryPointer`. A connection holds one shot, until it is read to its end or the next shot; a
  `screen.read` of another id is `not_found`. A cancelled shot stops waiting for the server's replies at once and
  gives the display back. Known limit: a shot cancelled while its request is still being written, to an X server that
  has stopped reading its socket, waits out that write's 30 s bound first.
- `input.actions` checks the whole batch first, as `checkActions` does, and on X11 also refuses: a touch action
  (`unsupported`: X11 has no touch), a pixel scroll (`unsupported`: the wheel turns in clicks), a point or click count
  that is not whole (`invalid`), an unknown field, and text with a character no key types (a control character other
  than newline and tab, `invalid`). Its own bounds are `limit`: 64 Ki characters a `type`, 10,000 clicks a scroll,
  1000 points a drag, 16 keys at once; and `repeat` is at most 100 (`MAX_KEY_REPEAT`), checked after the action's
  group as `checkActions` does. Then the batch runs; a point off the display stops it there
  (`invalid`, naming the display's size), and an X error from the server stops it at the action that sent it: the
  batch waits for the server (one round trip) after each action with a button, a key or a keyboard map change, so no
  later action runs, and `done` and `failed` say what did. A cancel stops it at the next key, click or point, releases
  what the batch held, and answers `aborted`.
- Scroll: `dy` above 0 turns down, below 0 up, `dx` right and left, one wheel click each, vertical first. A key or
  character that needs shift gets it, pressed before and released after. `type` gives exactly its text whatever
  Caps Lock is: when it is on, it is turned off for the typing and back on after, as xdotool does. A `key` action
  presses keys as a keyboard does, so Caps Lock applies to it.
- Typing a character the keyboard map has no key for (é on a US map, any CJK character, an emoji) uses the keysym remap
  xdotool does: the character is bound to a keycode with no keysym (`ChangeKeyboardMapping`), then typed with it.
  Unlike xdotool the binding is not undone, which would race a client still reading the map; it stays, so the
  character has a key from then on. When no keycode is free, the binding used longest ago is moved once it has
  settled (1 s after its last key, so clients have read the events bound to it). A program that hangs longer reads the
  new character in place of the old: when a key pressed in the last 10 s was moved, the answer's `note` says to check
  the text. A `type` needing more keycodes at
  once than the map can give is refused as `limit`, before any key, saying to type it in parts.

## Settings

The library takes options only. Every provider is built by its file's `create(options)` (or its class), and every
setting, a vendor key included, is an option: no provider reads an environment variable for a setting, and no provider
file names one. A key is never logged or echoed in an error. Whoever builds a provider owns the names its settings
live under:

- **serve**, at the cutover, reads its own existing names and passes them in, so an owner's settings keep working:

  | serve's name | becomes |
  | --- | --- |
  | `DAYTONA_API_KEY` | Daytona's `apiKey` |
  | `DAYTONA_API_URL` | Daytona's `apiUrl` (unset: Daytona's own, `https://app.daytona.io/api`) |
  | `DAYTONA_TARGET` | Daytona's `target` |
  | `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET` | Modal's `tokenId`, `tokenSecret` |
  | `AGENTRUN_BOX_APP` | Modal's `app` (serve's default, `agentrun`, when unset) |
  | `AGENTRUN_DOCKER_IMAGE` | Docker's `image` option, `{ image: <name> }` (unset: the provider's own recipe); `docker.image()` makes it ready and gives the tag a computer's spec names |
  | `E2B_API_KEY` | E2B's `apiKey`: serve's new name for the E2B box |
  | `AGENTRUN_E2B_DOMAIN`, `AGENTRUN_E2B_API_URL` | E2B's `domain` and `apiUrl` (unset: `e2b.app`, and `https://api.<domain>`) |
  | `AGENTRUN_E2B_TEMPLATE` | E2B's `template`, which its `prepareImage()` answers (unset: the box template); E2B's `imageEnv` too |
  | `BROWSERBASE_API_KEY`, `BROWSERBASE_PROJECT_ID` | Browserbase's `apiKey`, `projectId`: the names pi-browser reads today |
  | `KERNEL_API_KEY` | Kernel's `apiKey`: the name pi-browser reads today |
  | `BOXD_API_KEY`, `BOXD_ORG`, `BOXD_REGION` | boxd's `apiKey`, `org` and `region` (unset: the key's own org, the API's home region) |
  | `SMOLCLOUD_API_KEY` | smol cloud's `apiKey` |
  | `GROUNDBOX_API_KEY` | Groundbox's `apiKey` |
  | `GROUNDBOX_ARCHIL_MOUNT` | Groundbox's `archilMount` (optional). Set to `1` to allow Archil mounts. |
  | `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, `VERCEL_PROJECT_ID` | Vercel Sandbox's `token`, `teamId` and `projectId`, all required |
  | `SPRITES_TOKEN` | Fly Sprites' `token`: the name Fly's own CLI reads |
  | `INSTABOX_API_KEY` | InstaBox's `apiKey`: the name InstaBox's own CLI and SDK read |
  | `NORTHFLANK_API_TOKEN`, `NORTHFLANK_COMPUTER_PROJECT_ID`, `NORTHFLANK_COMPUTER_TEAM_ID` | Northflank's `token` (the name Northflank's own client reads), `projectId` (required, no default) and `teamId` (an organisation token's alone) |
  | `MARITIME_API_KEY` | Maritime's `apiKey`: the name Maritime's own SDK reads |
  | `FREESTYLE_API_KEY` | Freestyle's `apiKey`: the name Freestyle's own SDK and CLI read |
  | `ARCHIL_API_KEY` | Archil's `apiKey`: the key serve's Archil folders take; its `region` is the `archilRegion` setting, with no default and required: serve offers no Archil sandbox until a server names it |
  | `TENSORLAKE_API_KEY` | Tensorlake's `apiKey`: the name Tensorlake's own CLI and SDK read |

- **the conformance CLI and the live harness** (`src/conformance/`: the CLI, each provider's conformance module and the
  sweeps) read their own `COMPUTER_<ID>_*` names, the ones the live scripts set, through each module's
  `settingsFromEnv(env)`, and pass them in. Each provider's section lists its names. They never read serve's names or a
  vendor's bare variable, which on a shared host may hold another account's key.

A default never comes from the environment either: Docker's `daemonCache` defaults to `~/.cache/agentrun-computer`
whatever `XDG_CACHE_HOME` says, and a caller that keeps its cache elsewhere passes `daemonCache`.

Two lines of the library touch the environment, each a guard against a vendor SDK that reads it on its own, not a
setting:

- **Modal, `MODAL_SERVER_URL`** (`modalClient` in `src/modal.ts`). The SDK takes its server from `MODAL_SERVER_URL` and
  has no option for it, so the provider refuses to start while it is set, and sets it to `options.serverUrl` only
  while it constructs the client, putting back what was there after. `process.env` is the whole process's, so
  constructions run one at a time: none sees another's server.
- **E2B, `E2B_SANDBOX_URL`** (`ambientProblem` in `src/e2b.ts`). The SDK sends every sandbox call to it when it is set,
  and no option clears it, so the provider refuses to start while it is set. It only reads.

A proxy isn't read from the environment either. E2B's SDK and Morph's SSH gateway, the two clients Node's own proxy
doesn't reach, follow the one the process installed into Node (`--use-env-proxy`, `NODE_USE_ENV_PROXY` or
`http.setGlobalProxyFromEnv`, which serve calls at start), routed as serve routes `fetch`: `src/env-proxy.ts` reads it
from Node's `https.globalAgent`. A process that installed none has them go direct.

`scripts/check-env.mjs` holds the library to this: it reads every file under `src/` outside `src/conformance/`, those
in its directories (`src/docker/`) included, with TypeScript's parser and fails on any use of `process.env` (dotted,
bracketed, destructured, aliased, through `globalThis` or an import of `node:process`) but these two, each by its
variable, its file and its function. `test/providers.test.mjs` runs it, checks the files it read, and runs it on
fixtures of every evasion it catches.

## Docker

```ts
import { DockerProvider } from "@parcha/agentrun-computer/docker";

const docker = new DockerProvider({ daemonPath: "dist/computerd-linux-amd64", env: process.env });
const made = await docker.create({ image: "debian:bookworm-slim", lifetimeMs: 600_000, network: "none" }, { requestId: "r1#3" });
if (!made.ok) throw new Error(made.error.message);
const connected = await docker.connect(made.value);
if (connected.ok) {
	const ran = await connected.value.client.call("exec.run", { argv: ["uname", "-m"], timeoutMs: 5000 });
	await connected.value.close();
}
await docker.release(made.value, "delete");
```

Every `create` takes a request id (`CreateContext.requestId`, required): the request, not the computer, so a retry of
the same request passes the same id. The contract makes one computer per id, named `computer-<12 hex of sha256(id)>`
(`computerNameFor`), answers it again while it starts or runs, and refuses `exists` once it has ended
([`spec/computer/provider.md`](../../spec/computer/provider.md#idempotent-create)). Docker names the container for the
request: a retry finds the name taken and answers that container, or `exists` when it is stopped, of another spec, or
was deleted.

- `capabilities()` declares kind `linux`, daemon `pid1`, groups `exec`, `files` and `processes`, `maxLifetimeMs`
  of 30 days, and `mount: ["bind"]` (below); there is no `extend()` or `stream()`, and init gets no `--max-deadline`.
- `new DockerProvider({ daemonPath, desktop: {} })` makes desktops: kind `desktop`, with `screen`, `input.pointer`,
  `input.keys` and `apps` too, on an image with an X server (`test/fixtures/desktop/Dockerfile` is Alpine, Xvfb and xterm, the stock app `apps.launch-terminate` opens, about 50 MB).
  `create` gives the daemon `DISPLAY` (`display`, default `:0`), then starts the X server through it with
  `process.start` (`server`, default `Xvfb :0 -screen 0 1280x800x24 -nolisten tcp`), as the computer's user and as any
  program: computerd stays PID 1 and starts nothing itself, and the server is one process in its table that ends with
  the computer. It runs no window manager. `create` waits (`timeoutMs`, default 30 s) until hello declares the display, then runs the drift check;
  a server that ends first, with its last words on stderr, or a display that is not up in time deletes the computer in
  words.
- `check(spec)` refuses in words, with no Docker call: no image, no or a bad `lifetimeMs` (`checkLifetime`: at most
  30 days), a network that is not `none`, `open` or an allowlist the egress proxy takes
  ([below](#open-and-an-allowlist-the-egress-proxy)), a NUL byte in any string, and any field Docker does not support. Once the host has been read (below), it also refuses with `field: "host"` for each enforcement
  the host lacks. `create` never throws on a spec `check` passes.
- Before `docker run`, `create` reads the host's enforcement once per provider (`host()`, from `docker info`; see
  below), and refuses a host that lacks any of it in words, having made nothing.
- `create` runs `docker run` as a non-root user (`--user`, below), with every capability dropped (`--cap-drop ALL`),
  `--security-opt no-new-privileges`, `--ipc private --cgroupns private` (never the daemon's defaults, which a host can
  set to `shareable` or, on cgroup v1, the host's cgroup namespace), `--network none` for every network (`open` and an
  allowlist go through the computer's egress proxy, below), serve's sizes unless the spec gives its own (2
  CPUs as a quota, `--cpu-period 100000 --cpu-quota 200000`, so a host with fewer CPUs still runs one; 4 GiB with swap
  the same; 1024 pids), and the daemon (its copy, next) bind-mounted read-only at `/opt/agentrun/computerd` as
  the entrypoint, `computerd init --deadline <time>`, which is PID 1, holds every process and reaps orphans. The label
  `agentrun.computer.deadline` holds the time `lifetimeMs` ends, and init gets the same time: then it ends every
  process as on SIGTERM (below) and exits 0, which stops the container. Init refuses to start with no deadline.
  Deleting a stopped computer is the janitor's (`lifetime: "janitor"`). A container that is not running after its
  start is removed. The lifetime counts from just before the proxy (for open or an allowlist) and `docker run`, so a Docker host
  that holds the start eats into it: a computer whose init exited 0 because its deadline passed before `docker run`
  finished fails `create` as `timeout`, with the lifetime and how long the start took ("its lifetime of 45 s ended
  before docker run finished (it took 101.2 s)").
- **A computer binds the provider's own copy of the daemon, never `daemonPath`.** `daemonPath` may have any mode this
  process can read (npm installs it 0700 under `umask 077`). `create` copies it to `computerd-<sha256 of its bytes>`,
  mode 0755, in `daemonCache` (default `~/.cache/agentrun-computer`; `XDG_CACHE_HOME` is not read), so every computer
  user may run it, and binds that copy. The copy is written to a temporary file and renamed into place, then hashed
  again before each bind. The directory is made 0700 if missing and is never changed: a link, another user's
  directory, a mode other than 0700, or a directory above it another user may write is refused in words. The drift
  check and `attach` compare the copy's path, which the same daemon bytes give in every process.
- **A computer runs as a non-root user by default; root must be asked for in the spec.** `user` is a uid or uid:gid
  in numbers (a name is refused: the image may not have it; a uid alone is its own gid). The spec's `user` wins, then
  the provider's `user` option, then this process's uid:gid, or `1000:1000` when this process's uid or gid is 0. The
  provider option refuses root and root's group (`"1000:0"` throws); only a spec's `user: "0"` runs a computer as
  root, and only a spec's gid 0 (such as `"1000:0"`) puts it in root's group. That root has no capability either.
- `/run/agentrun`, init's socket directory, is a tmpfs owned by the computer's user, mode 700, with `noexec`, `nosuid`
  and `nodev`, and `size=1m`: it holds only the socket.
- `/work` is the computer's home (`HOME=/work`) and its workdir unless the spec names one: a tmpfs owned by the
  computer's user, mode 700, the one place a non-root user can surely write. It is memory: what it holds counts against
  the memory limit, and it does not survive a stop. So it holds at most half of `memoryMb` (`size=2048m` by default): a
  full `/work` fails a write with "No space left on device" instead of letting the memory limit OOM-kill a process,
  PID 1 included. What lasts is the run's folder, bound at `/workspace` when the spec asks (below).
- `create` ends with the drift check (below): a computer that is not what was declared is deleted, and `create`
  refuses with every mismatch in words.
- `create(spec, { requestId, signal })` passes the signal to every step: `docker info` before `docker run` (an abort there makes
  nothing), `docker run`, and after it inspect and hello (hello also has its own 30 s limit). An abort at any step after `docker run` deletes the computer and returns
  `aborted`; `create` never returns ok once its signal has aborted.
- `connect` runs `docker exec -i <name> /opt/agentrun/computerd stdio`, the bridge to init's socket, and says hello.
  Each `connect` is a connection of its own; processes are shared by all of them. A daemon whose version is not the
  provider's, or that lacks a capability the provider declares, is refused (`refused`) and the stream closed.
- `attach({ id })` finds a computer by its name (`computer-<12 hex digits>`) or its container id (12 to 64 hex digits);
  `attach({ labels })` by labels, which must match exactly one computer: none is `not_found`, more is `invalid`
  ("2 computers match ..."). Then `attach` runs the drift check on what it found: the spec is read back from the
  computer's own report (image, network, sizes, user, workdir, deadline) and held to what `check` allows (and the
  deadline to the ISO time create writes, at most 30 days away), then the whole inspect is checked as at create, and,
  when the computer runs, its daemon's hello. A computer that drifts is refused (`refused`) with every mismatch, and
  left as it is: attach did not make it, so it does not delete it. A stopped computer is checked by inspect alone. A
  computer that passes is returned as its ref with `spec`, the spec read back (`{ image, user, network, cpus,
  memoryMb, pids, workdir, deadline, mount? }`), so a caller sees what it attached to: `user` is `uid:gid` (`"0:0"` for a
  computer whose spec asked for root), `network` the policy read back, and `mount` the run's folder bound at
  `/workspace`, when one is. `list` keeps its own shape (`ComputerInfo`).
- `list(labels)` runs `docker ps -a --filter label=agentrun.computer=1 --filter label=k=v ...`, then inspects the
  matches 50 at a time, reading only the fields it reports, so any number of computers is listed (a computer gone
  between the two is left out). It returns each computer's `ref`, `labels`, `deadline` (a `Date`, or `undefined` when the label is missing or is not
  the ISO time the provider writes), `state` (`running` or `stopped`), `network` as read back, and `mount` when
  something is mounted at `/workspace`.
- `network(ref)` reads the network back: `none` (network mode none, on no network but Docker's own `none`), `open`
  (network mode none, and an egress proxy serving `--open public`, below), `{ allow: [...] }` (below), or
  `{ other: "<words>" }` for anything else, Docker's bridge included, which is never
  reported as a policy. `network(ref, policy)` returns the policy when it is the computer's (an allowlist with the same
  entries, normalized, in any order); any change is refused: a Docker computer's network is fixed at create, since
  Docker cannot move a container with no network onto one, and an allowlist needs its volume mounted at create.
- `release(ref, "stop" | "delete")` finds the computer's egress proxy by its label (below), then runs `docker stop` on
  the computer and then the proxy, or one `docker rm --force --volumes` of the computer and the proxy together, then on
  delete removes its volume, found by its label too. A computer whose own stop or removal fails still has its proxy and
  volume stopped or removed, and the computer's failure is the answer. `capabilities().release` declares both, and
  `stopDeletes` is false: a stopped container is kept until it is deleted. A computer already gone is ok.
- Only containers with the label `agentrun.computer=1` and a computer's name count for `attach`, `list` and `network`;
  any other container is `not_found`.

Expected failures are results (`{ ok: false, error: { code, message } }`), not throws.

What a Docker computer cannot do: run as root or in root's group unless its spec asks, switch users, gain a capability, reach any network
when asked for `none`, reach anything but its list, through its own proxy, when asked for an allowlist, reach a
private, loopback, link-local or metadata address when asked for `open`, write the daemon, or run past its deadline.

### Open and an allowlist: the egress proxy

```ts
const made = await docker.create({ image: "debian:bookworm-slim", lifetimeMs: 600_000, network: { allow: ["pypi.org", "*.pythonhosted.org", "93.184.215.0/24"] } }, { requestId: "r1#3" });
// In the computer, HTTP_PROXY and HTTPS_PROXY name port 3128 on its own loopback for every program computerd starts.
```

A computer whose network is `open` or an allowlist stays `--network none`: its own loopback, no route, no resolver.
Its one way out is its own egress proxy, in a second container the provider makes, reads back and removes with it.
Under `open` the proxy runs with `--open public` and no list: every public host, and the same refusals of private,
loopback, link-local, metadata and this host's own addresses as under a list. A Docker computer is never on Docker's
bridge itself. The proxy is
serve's (`src/docker/egress-proxy.ts`, with its address table in `src/docker/egress-table.ts`), moved here; it holds no
key.

- **The volume** `computer-<hex>-egress`: a tmpfs of 1 MiB, mode 0700, owned by the computer's uid:gid. The proxy
  makes its Unix socket there (0600); the computer mounts it read-only at `/opt/agentrun/egress` (`EGRESS_MOUNT`).
- **The proxy container** `computer-<hex>-egress`: `node` in `EGRESS_IMAGE` (node:22.23.5-trixie-slim, pinned by
  digest; `new DockerProvider({ daemonPath, egress: { image } })` replaces it) runs `dist/docker/egress-main.js`, this
  package's own build, bound read-only with its `package.json`. It is on the provider's egress bridge alone (below),
  publishes no port, and runs as the computer's uid:gid with a read-only root, `--cap-drop ALL`, `no-new-privileges`, 256 MiB, 64
  pids, half a CPU (a fixed quota, not the computer's own cpus), 1024 open files and a bounded log. Its argv holds the list (or `--open public`), the computer's deadline (it ends itself then), this machine's own
  public addresses (refused as `this-host`), `egress.hint`, the words a refusal adds (printable ASCII), and `--max-tunnels` when `egress.maxTunnels` is set.
  `EGRESS_IMAGE` is the one place its digest is written. `create` pulls it at the first allow computer when the host
  lacks it (see Lifetime), so a host with no registry access pulls it ahead, reading the name from this package:
  `docker pull "$(node --input-type=module -e 'import { EGRESS_IMAGE } from "@parcha/agentrun-computer"; console.log(EGRESS_IMAGE)')"`
  (in this repository, from `packages/computer` after a build: `node -e 'import("./dist/index.js").then((m) => console.log(m.EGRESS_IMAGE))'`).
- **The egress bridge** `agentrun-egress`: one user-defined bridge every proxy on the Docker host shares, with
  inter-container traffic off (`com.docker.network.bridge.enable_icc=false`) and the label
  `agentrun.computer.egress-network=1`. The first allow or open `create` makes it, and nothing removes it. No other
  workload's container is on it, so none can reach a proxy or ARP-spoof the gateway the proxies go out through, as one
  with `NET_RAW` could on Docker's default bridge. A `create` that finds a network of that name made otherwise (inter-container
  traffic on, internal, not a local bridge, or without the label) refuses in words and makes nothing; remove that
  network (`docker network rm agentrun-egress`) and create again. A proxy on any other network reads back as other.
- **The computer**: init gets `--egress /opt/agentrun/egress/egress.sock`, listens on port 3128 of its own loopback,
  carries each connection to the socket, and gives every program it starts `HTTP_PROXY` and `HTTPS_PROXY` (and their
  lowercase forms) naming that port, with `NO_PROXY` naming the loopback itself. A program that ignores them reaches
  nothing; one that dials the socket itself meets the same proxy. Init refuses to start when it cannot listen.
- **What a list holds** (`capabilities().allow`): names, exact or `*.suffix` (two labels or more), and CIDRs, IPv4 or
  IPv6, with host bits zero and over no range the address rule refuses; both in one list, at most 256 of each, each on
  ports 80 and 443. `check` refuses anything else in words: an empty list (ask for `none`), an address with no prefix, a
  port, a URL, a private range. On a Docker host that remaps user ids (userns-remap or rootless Docker), open and an
  allowlist are refused before anything is made, as a bind is: the volume's owner and the proxy's code are host ids the computer's
  user does not map to, and the provider does not guess the mapping.
- **The Docker host's own addresses.** The proxy refuses them as `this-host`, so it must know them. Docker does not
  report them; the provider passes this machine's public interface addresses, which are the Docker host's only when
  the provider runs on it. When it runs in a container (`/.dockerenv`, `/run/.containerenv`, or a container's cgroup in
  `/proc/self/cgroup`), or its docker CLI talks to a daemon that is not a local unix socket (`docker context inspect`,
  which resolves the context and `DOCKER_HOST` as the CLI does), open and an allowlist are refused in words before
  anything is made, and `check` says so once it knows, unless `egress.hostAddresses` names the host's addresses (IP addresses),
  which then go to the proxy beside this machine's own. A plain local host is as before. `egress.hostRoot` (default
  `/`) is the root those container signs are read under, for tests and embedders. An address that is not on any
  interface is never seen: a cloud machine's NAT'd or elastic public IP. Put those in `egress.hostAddresses` too. The
  read-back holds every proxy to the addresses as they are now, so a host that gains an address after create reads its
  older proxies back as `other` (fail closed).
- **What the proxy refuses**, each before any socket opens: a name off the list, before any lookup, so it never
  leaves the host; an IP literal outside a listed CIDR of its own family; any port but 80 and 443; a listed name or
  address that is private, loopback, link-local, metadata, multicast or reserved, in any form it is written (decimal,
  octal, hex, IPv4-mapped, NAT64, 6to4), or one of this machine's own; a Host header that names another host than the
  URI; SOCKS5 BIND and UDP ASSOCIATE; an HTTP upgrade; past its cap of connections open at once (64 unless
  `egress.maxTunnels` sets a whole number from 1 to 256: the proxy's 1024 open files hold two per connection; anything
  else is refused when the provider is made) or 20,000 in all; past the cap a new one is answered 429. A name is
  resolved once, every answer is checked, and the checked address is the one dialled, so rebinding a name between the
  check and the dial reaches nothing new; a redirect reaches the client as sent and is never followed. A log line holds
  the host, port, address and class, never a path, query or header. A refusal reads `403 <host> is not on this box's
  network list: <hint>`, the words serve's model sees today. The proxy does not open TLS, so a CONNECT to a listed CDN
  name can carry an SNI for any other tenant of that CDN (domain fronting); listing a CDN's shared name lists every site
  behind it. That is inherent to a CONNECT proxy, and the same as serve.
- **Lifetime.** `create` first makes sure the computer's image and the proxy's are on the host (`docker image inspect`,
  then `docker pull` for one that is not; a failed pull fails create in words, with nothing made). It then makes the
  volume, starts the proxy and waits for its ready line (`egress.readyMs`, 10 s), then runs the computer; both runs
  take `--pull never`, so no pull happens between the volume and the computer. A proxy that ends first, or is not ready in time, fails create in its own words; the proxy and the
  volume are removed, and the computer is never run. `release` removes the proxy with the computer, in the same
  `docker rm`, and then the volume, each found by the label `agentrun.computer.egress=<computer>`, never by name alone,
  so the janitor's sweep and `releaseOlder` remove them too. A release cut off once that call is made leaves no proxy
  running without its computer. Parts left with no computer (one removed by hand, or a provider that died between its
  proxy and its computer) the sweep removes too (`sweepLeftovers`): a proxy or volume with the egress label, and the
  sweep's labels, past its deadline label or older than a create could take (its ready wait and two minutes), and
  whose computer is not there, read by name right before that part's removal (a read that fails keeps it). A sweep
  given `mine` removes only the ones whose labels it answers true for, asked before the computer is read, so callers
  sharing a Docker host each remove their own (serve: a run of its store that no claim holds). A part with an owner
  label is never removed: Docker makes no agent's computer. Each is removed by what the label found, never by a name.
  The volume carries the computer's deadline and the spec's labels for this. Until then the proxy stops forwarding at
  its deadline.
- **Read-back.** `network`, `list` and `attach` read open or the allowlist from Docker: network mode none, the egress volume
  read-only at its path, init's relay in its command, and a proxy container that carries the computer's label and
  deadline, runs while the computer runs, is hardened and bounded as above (its memory and swap, pids limit, private
  IPC and cgroup namespaces, and json-file log of 1m and 2 files included) with exactly its volume and code, and whose
  argv holds the list (or `--open public`) and refuses every one of the Docker host's own addresses the provider
  requires now (more is fine), and whose `--max-tunnels`, if any, is a cap create gives (1 to 256), whatever the cap is
  set to now, so a changed setting leaves running proxies as they are. Anything less is `{ other: "network allow, but its egress proxy ... <why>" }` (or
  `network open, ...`). **A crashed proxy** is not
  restarted: the computer then reaches nothing, its network reads back `other` ("is not running"), and `attach` refuses
  it, so a caller makes a new computer. `list` reads every listed computer's proxy in one more inspect.

### Mounting the run's folder

A computer mounts the run's folder; tools then run inside it. The spec has one field for it, `mount`, and every
computer has the folder at one path, `/workspace` (`WORKSPACE`). `HOME` stays where the provider puts it (`/work` on
Docker): `/workspace` is only the mount.

```ts
import { WORKSPACE } from "@parcha/agentrun-computer";
import { DockerProvider } from "@parcha/agentrun-computer/docker";

const docker = new DockerProvider({ daemonPath: "dist/computerd-linux-amd64", env: process.env });
// The run folder must exist, by its canonical path, and be writable by docker.user (below).
const made = await docker.create({ image: "debian:bookworm-slim", lifetimeMs: 600_000, network: "none", mount: { kind: "bind", path: "/data/runs/r1/work" } }, { requestId: "r1#3" });
// In the computer: files.read({ path: `${WORKSPACE}/notes.md` }), exec.run({ argv: ["make"], cwd: WORKSPACE, ... })
```

- `ComputerSpec.mount` is `{ kind: "bind", path }`, a folder on the provider's host bound in (the local Docker
  computer), or `{ kind: "archil", disk, region, folder, token }`, the run's folder (such as
  `agents/<a>/runs/<r>/work`) inside an Archil disk in its region, mounted in a remote computer.
  `capabilities().mount` lists the kinds a provider takes; absent, it takes none. Each provider's descriptor declares
  the same kinds as `mounts` (Docker `["bind"]`; Modal and E2B `["archil"]`; Daytona `[]` for now), so a caller tells
  which provider binds a local folder from its descriptor (`descriptorOf(id)`) without building one.
- `checkMount(mount, declared)` (`src/mount.ts`) is the one rule every provider's `check` runs, with no vendor call: a
  kind the provider does not declare is refused in words (`this provider does not take a mount of kind archil; it takes
  bind`); a bind's `path` is absolute, canonical (its own realpath, so what is read back is what is bound: Docker
  reports a bind's source as given, a symlink included), an existing directory on the host, with no NUL; an Archil
  mount's `disk`, `region`, `folder` and `token` are non-empty strings with no NUL, the `folder` relative to the disk's root and
  with no `..` part. A field the kind does not have is refused.
- **The token is a secret.** No refusal names an Archil field's value (a token put in the wrong field is not echoed),
  and what a provider reads back of a mount, `MountReadBack` (`readBackOf(mount, epoch)`), is its kind and source
  alone: `{ kind: "bind", path }` or `{ kind: "archil", disk, region, folder, exclusive, epoch }`, or
  `{ other: "<words>" }` for a mount at `/workspace` the provider never makes. An Archil mount's `epoch` is the
  computer's `agentrun.epoch` label (Archil's hold on a folder carries none); an Archil mount with no epoch reads back
  as `{ other }`, in words. The token is never in a label, a read-back or an error.
- **An Archil egress gateway (`HostedOptions.archilEgress`; Daytona's `DAYTONA_ARCHIL_EGRESS`).** For a target whose
  runners reach Archil only through a gateway, `<IPv4 gateway>:<mount lane>:<data lane>` (such as
  `192.0.2.40:18100:42050`), an Archil egress relay the operator runs. The helper's mount then starts `computerd archil-relay` on the computer's loopback (127.0.0.1:3129) and
  an nftables table of its own (`inet agentrun_archil`) that redirects root's TCP to 8100 (the mount endpoint) and 32050
  (the file servers, at the raw addresses the mount endpoint returns) to the relay and resets every other TCP to those
  ports. The relay sends each connection to the gateway's lane for its port with a PROXY v2 header naming the original
  destination; the gateway admits only a destination that proves, by certificate, the Archil name the client asked for.
  A relay that cannot reach the gateway closes the connection, so the client reaches nothing. Unset, nothing changes.
- **Docker takes a bind.** `create` adds `--mount type=bind,src=<path>,dst=/workspace` after the daemon's mount:
  read-write, propagation `rprivate`. A path Docker's `--mount` cannot hold (a comma, a double quote, a line break) is
  refused by `check`.
- **The run folder must be writable by the computer's user.** The provider binds the folder as it is and never chowns
  or chmods it: whoever makes the run folder gives it that user, the spec's `user` or the provider's (`docker.user`,
  this process's uid:gid by default). `create` checks it after reading the host (`docker info`) and before
  `docker run`, as the kernel will: the owner's, the group's or others' bits of the folder's mode, by the user's uid
  and gid, must allow write and search; else it refuses in words (`the run folder /data/runs/r1/work is not writable
  by the computer's user 1000:1000: it is owned by 0:0 with mode 0755; ...`). A computer's user has no capabilities,
  root included, so no other way in. On an SELinux host the folder needs a label containers may use; the provider
  does not relabel it.
- **No bind on a host that remaps user ids.** Under userns-remap or rootless Docker (`docker info`'s
  `SecurityOptions` holds `name=userns` or `name=rootless`; `host().remap`), a computer's uid is another uid on the
  host, so the folder's owner says nothing about whether the computer can write it. The provider does not guess the
  mapping from `/etc/subuid`: `create` with a bind on such a host is refused in words before any `docker run`
  (`this Docker host remaps user ids (rootless Docker), so the run folder's owner on the host is not the computer's
  user, ...`), and `check` refuses it too once the host is read. A computer with no mount is made there as before.
  The conformance case `mount.run-folder-bind` fails on such a host, in those words: the provider declares a bind this
  host cannot give.
- `attach` and `list` read the mount back from `docker inspect` (`mountOf(inspected)`): a read-write bind at
  `/workspace` is `{ kind: "bind", path }`; a read-only one, a volume or two mounts there is `{ other }`, and `attach`
  refuses such a computer. The drift check (below) holds a computer to the mount it was asked for: the bind there, from
  that path, read-write, `rprivate`, and no other mount.

### A provider in a container: the `volume` option

A provider that runs in a container of the Docker it drives, given that Docker's socket (the server under
`docker compose`), has paths the Docker daemon does not: its files are on a named volume the daemon mounted into its
container. A bind of its daemon copy or of a run folder names a path that exists only inside that container, so every
`docker run` would fail. The `volume` option says where its files are:

```ts
// The server's container has the named volume agentrun_agentrun-data mounted at /data.
const docker = new DockerProvider({
	daemonPath: "dist/computerd-linux-amd64",
	daemonCache: "/data/computer-cache", // at or below volume.root
	volume: { name: "agentrun_agentrun-data", root: "/data" },
});
await docker.create({ image: "debian:bookworm-slim", lifetimeMs: 600_000, network: "none", mount: { kind: "bind", path: "/data/disk/agents/a1/runs/r1/work" } }, { requestId: "r1#3" });
```

- `volume: { name, root }`: `name` is the named volume, as `docker volume ls` names it; `root` is where this process
  has it mounted, an absolute path. Without the option, nothing changes: every path is bound as it is.
- With it, the daemon and the run's folder are mounted as the volume's subpaths, never binds of this process's paths
  and never the volume's root, and every subpath is a directory (Docker mounts a directory subpath on every engine that
  has `volume-subpath`; nothing leans on a file). The daemon is staged in `daemonCache` as `daemon-<sha256>/`, holding
  `computerd` (0755) and an empty `egress/`, written in a temporary directory and renamed into place, reused when the
  same; that directory is mounted read-only at `/opt/agentrun`, so the daemon is `/opt/agentrun/computerd` as on every
  computer and an allowlist's egress volume has its mount point. `--mount type=volume,src=<name>,dst=/opt/agentrun,
  volume-subpath=<daemon dir below root>,volume-nocopy,readonly`, and `--mount type=volume,src=<name>,dst=/workspace,
  volume-subpath=<folder below root>,volume-nocopy`. `volume-nocopy`: Docker never copies the image's files at the
  destination into the volume.
- `daemonCache` must be at or below `root`; the provider throws in words when it is made with one that is not. A run
  folder must be below `root`; `check` and `create` refuse one that is not, or the root itself, in words, before any
  `docker run`.
- `volume-subpath` takes Docker Engine 26 or later (API 1.45). The provider reads the engine with `docker info`
  (`host().engine`); `create` refuses an older one, or one that reports no version, in words before anything is made,
  and `check` does too once the host is read.
- `attach` and `list` read the run's folder back from the volume's subpath (`HostConfig.Mounts`) as the path below
  `root` that `create` was given, `{ kind: "bind", path }`. The drift check holds the daemon's and the folder's mounts to
  the volume, its subpaths, read-only and read-write, and no bind.
- The run folder is still checked for the computer's user as above: the provider reads it at its own path.
- **An allowlist's proxy too.** The egress proxy's code (`dist/docker/egress-main.js`, `egress-proxy.js`,
  `egress-table.js` and the package's `package.json`) is bound from this package's build, a path the Docker daemon does
  not have either. With the option, `create` stages those four files below the volume's root first, as it stages the
  daemon: in `daemonCache`, in `egress-<sha256 of the files>/` (`docker/` holding the three modules, `package.json`
  beside it; 0755 directories, 0644 files), written in a temporary directory and renamed into place, and reused when
  one with the same bytes and modes is there. A published tree, the daemon's or the proxy's, is never removed or written
  over, since a running computer may have it mounted: providers sharing `daemonCache` that stage at once use the tree
  the first one renamed into place, and a tree at that name that no longer holds the same (a hand edit) is left as it
  is, the new one published beside it as `<name>-<random>`. The read-back (`attach`, `list`, `network`, the drift
  check) takes a computer mounted on `<name>` or any `<name>-<anything>` in that directory whose contents verify, byte
  for byte and mode for mode: two providers that repaired the same tree at once each mounted their own copy, and both
  are as `create` makes one. A source that is not a regular file (a named pipe) is
  refused in words, never waited on. The proxy then mounts that one
  directory, the layout it runs from, whole at `/code` as the volume's subpath, read-only, and the read-back holds it to
  it. The egress volume is a named volume of its own, as before. In a container the provider still needs
  `egress.hostAddresses` for an allowlist (see the egress proxy).

### The image: `ensureImage`

The provider owns the image its computers start from and makes it ready in its own process. There is no state file and
no other process to wait on: Docker's own tag is the shared state.

```ts
import { DockerProvider } from "@parcha/agentrun-computer/docker";

const docker = new DockerProvider({ daemonPath: "dist/computerd-linux-amd64", env: process.env }); // image: the default recipe
const image = await docker.image({ signal });   // built once; one inspect when Docker has it
if (!image.ok) throw new Error(image.error.message);
const made = await docker.create({ image: image.value, lifetimeMs: 600_000, network: "none" }, { requestId: "r1#3" });
```

- `ensureImage(source, { docker?, env?, signal?, timeoutMs?, onWait? })` (`src/docker/image.ts`) gives the tag. `source` is
  `{ recipe }`, a Dockerfile with no build context, or `{ image }`, an image by name.
  - A recipe is built with `docker build --quiet --label agentrun.computer.recipe=<sha256> --tag
    agentrun-computer:<first 12 hex digits> -`, the recipe on stdin (`recipeTag(recipe)`, `recipeHash(recipe)`,
    `RECIPE_LABEL`). It is built only when `docker image inspect` finds no image under the tag, or one whose label is
    not this recipe's whole sha256: a changed recipe is a new tag, and the same recipe is never built twice.
  - An image by name is ready when Docker has it, and pulled once (`docker pull --quiet`) when it has none. It is never
    built.
- `DockerProvider`'s `image` option is that source; the default is `{ recipe: DOCKER_RECIPE }`, the provider's own
  image (`DEFAULT_DOCKER_IMAGE`): `python:3.12-slim` pinned by its index digest (`DOCKER_BASE`), with git, curl,
  xz-utils, ripgrep and socat from apt, and Node.js with its npm in `/usr/local` from the release's own tarball
  (`DOCKER_NODE_VERSION`, checked against `DOCKER_NODE_SHA256` for the host's architecture before it is unpacked), the
  release the box image and serve's own image run. `docker.image({ signal?, timeoutMs?, onWait? })` is `ensureImage` of it with the
  provider's docker CLI. A source that is neither throws at construction, in words.
- **The docker CLI gets only what it reads.** The provider reads no environment: its `env` option is the host's (serve
  passes its own values of the docker descriptor's `hostEnv`), and every docker call it makes (`dockerArch`,
  `ensureImage` and the provider's own, each taking `env` too) is started with the names of it docker reads
  (`DOCKER_ENV_NAMES`), and none of the rest. Library callers pass `env` (serve does): without it docker gets no
  environment at all, so a bare `docker` is found only on the default path (`/usr/bin:/bin`), not in `/usr/local/bin` or
  a snap, and no credential helper is found on PATH; the `docker` option, the CLI's absolute path, is the other way to
  name it. The names: PATH, HOME, TMPDIR, the
  locale, `DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_CONFIG` and Docker's TLS, API and buildx settings, ssh's agent socket,
  `XDG_RUNTIME_DIR` and the proxy (either case), for a daemon or registry that is not local, and the places a pull's
  credential helper (`docker-credential-<name>` on PATH) looks: the Secret Service's bus, GnuPG's home and agent, an AWS
  profile, region and config file, gcloud's config. No key passes (`AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`,
  `AZURE_CLIENT_SECRET`, `DOCKER_CUSTOM_HEADERS`, a content trust passphrase), nor a name shaped as one, a pointer to a
  credential included (`AWS_SHARED_CREDENTIALS_FILE`, `AWS_WEB_IDENTITY_TOKEN_FILE`,
  `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`, `GOOGLE_APPLICATION_CREDENTIALS`, `PASSWORD_STORE_DIR`). A helper that
  signs in from keys in the server's environment (ECR's, with access keys in env) gets none: give it a profile, the
  default credentials file or a role instead.
- **The image is an option only; there is no env name for it.** Another image is named with the `image` option, to
  `new DockerProvider(...)` or to `create({ image: { image: "..." } })`. The library reads no environment (see
  [Settings](#settings)), and Docker's conformance module reads no image name either: a `COMPUTER_DOCKER_IMAGE` in its
  environment is ignored. serve keeps its own setting, `AGENTRUN_DOCKER_IMAGE`,
  and at the cutover passes it in as the `image` option, so there is one name and the owner's setting keeps working.
- **One build per process.** Concurrent callers share one flight per docker CLI and recipe (or image): the first starts
  it, the rest wait on it and ask Docker nothing. A flight is forgotten once it settles, so the next call inspects
  again, and a failure is never kept: the next call tries again.
- **Two processes need no state file.** Same recipe, same tag, same label, so a build is idempotent. Two processes
  that both miss the tag both build, BuildKit sharing its cache. With Docker 29's containerd image store the first to
  tag wins and the others fail with `already exists`; with the classic store the last one wins. Either way a build or
  pull that fails asks Docker once more, and the tag on an image of this recipe is the answer, so every process ends
  with the tag. A computer made from an image that lost its tag keeps it, as Docker holds an image by its id.
- `onWait(making, tag)` is told once, before a caller waits on a build or pull (`"build"` or `"pull"`), its own or one
  it joined, and never when Docker has the image: a caller shows its own "preparing" row with it
  (`DOCKER_RECIPE_HAS` is the default image's contents in words). `docker.image()` takes it too.
- **One bound, the caller's signal.** `timeoutMs` (default `IMAGE_TIMEOUT_MS`, 10 minutes) covers a flight's inspect and
  its build or pull, and the first caller's bound is the flight's; past it the docker CLI is killed (`timeout`). A
  caller's `signal` ends its own wait (`aborted`); when the last caller waiting aborts, the build or pull is killed.
- **The words hold none of Docker's output**, only what happened and the next step: Docker not answering ("is it
  running, and may this user reach it?"); a build that could not reach the network, could not pull its base, ran out
  of disk space, or could not install a package; a recipe Docker could not parse (`at line 2`) or whose step failed
  (``failed at the step `RUN make` with exit code 2``), the recipe's own words; a registry that refused a pull, has no
  such image, or could not be reached. A source that is neither a recipe with a `FROM` line nor an image name, or a
  bound that is not one, is `invalid` before Docker is called.

### The drift check

After `docker run`, `create` reads the computer's own report and compares it with the spec, in `drift(spec, inspected,
hello, expected)`, a pure function that returns one sentence per mismatch (`inspectDrift` is its inspect half). The
check is closed: every field of `HostConfig` and `Config` is either one create asks for, one with a stated default,
or one that widens nothing the box bounds; any other field, one a later Docker adds included, must be empty (absent,
null, `""`, 0, false, `[]` or `{}`), or it is drift naming it. The table below was made from `docker inspect` of a
computer this provider made on Docker 29.

From `docker inspect`, what create asks for:

| Field | Must be |
| --- | --- |
| network (`HostConfig.NetworkMode`, `NetworkSettings.Networks`, and for open or an allowlist the egress volume, init's relay and the proxy container) | `none`, `open` or the allowlist as declared, read back as `network(ref)` does |
| `HostConfig.CapDrop`, `CapAdd`, `Privileged` | `["ALL"]`, nothing added, false |
| `HostConfig.SecurityOpt` | exactly `["no-new-privileges"]`: `seccomp=unconfined`, `apparmor=unconfined`, `label=disable`, `systempaths=unconfined` or any other option is drift |
| `HostConfig.IpcMode`, `CgroupnsMode` | `private`, `private` |
| `HostConfig.Runtime` | `runc` |
| `HostConfig.MaskedPaths`, `ReadonlyPaths` | hold Docker's own since 20.10 (`/proc/acpi`, `/proc/asound`, `/proc/kcore`, `/proc/keys`, `/proc/latency_stats`, `/proc/sched_debug`, `/proc/scsi`, `/proc/timer_list`, `/proc/timer_stats`, `/sys/firmware`; `/proc/bus`, `/proc/fs`, `/proc/irq`, `/proc/sys`, `/proc/sysrq-trigger`); a newer Docker's extra masked paths are fine |
| `HostConfig.PidsLimit` | `pids`, or 1024 |
| `HostConfig.Memory`, `MemorySwap` | both `memoryMb` MiB, or 4096 MiB |
| `HostConfig.CpuPeriod`, `CpuQuota` | 100000, and `cpus` (or 2) times 100000 |
| `HostConfig.Tmpfs` | exactly `/work` and `/run/agentrun`, each with that uid and gid, `mode=0700`, `nosuid` and `nodev` (`/work` `exec` and `size=` half of `memoryMb` in MiB, `/run/agentrun` `noexec` and `size=1m`); options in any order; a missing or other size, or another tmpfs, is drift |
| `HostConfig.Mounts`, `Mounts` | the provider's daemon binary bound read-only at `/opt/agentrun/computerd` (propagation `rprivate`); when the spec has a `mount`, then the run's folder bound read-write at `/workspace` from exactly that path (propagation `rprivate`); for an allowlist, then the computer's own egress volume read-only at `/opt/agentrun/egress`; and no other mount of any type: an image's `VOLUME` is drift too, so an image that declares one is refused |
| `Config.User` | the uid:gid asked for: the spec's, the provider's, or the default |
| `Config.Image`, `WorkingDir` | the spec's image; its `workdir`, or `/work` |
| `Config.Env` | one `HOME`, `HOME=/work`; the image's other variables are its own |
| `Config.Entrypoint`, `Cmd` | `["/opt/agentrun/computerd"]`, `["init", "--deadline", <the deadline label's value>]`, and for open or an allowlist `"--egress", "/opt/agentrun/egress/egress.sock"` after it |
| `Config.Labels` | `agentrun.computer=1`, the deadline as written, and every label the spec asked for; others are the image's |
| `AppArmorProfile` | `docker-default` when the host has AppArmor, else empty |
| `ProcessLabel` | of type `container_t` when the host has SELinux, else empty |

Defaults other than empty: `HostConfig.RestartPolicy` no restart (`{"Name": "no"}`; a restart policy would bring a
computer back after its deadline), `Isolation` empty or `default`, `MemorySwappiness` null or -1.

Must be empty, each a mismatch by name: `Binds`, `VolumeDriver`, `VolumesFrom`, `PortBindings`, `PublishAllPorts`,
`Links`, `ExtraHosts`, `Dns`, `DnsOptions`, `DnsSearch`, `PidMode`, `UTSMode`, `UsernsMode`, `Cgroup`, `CgroupParent`,
`GroupAdd`, `Devices`, `DeviceCgroupRules`, `DeviceRequests`, `Sysctls`, `OomKillDisable`, `OomScoreAdj`,
`CpuShares`, `NanoCpus`, `CpuRealtimePeriod`, `CpuRealtimeRuntime`, `CpusetCpus`, `CpusetMems`, `CpuCount`,
`CpuPercent`, `MemoryReservation`, `KernelMemory`, `KernelMemoryTCP`, `BlkioWeight`, `BlkioWeightDevice`,
`BlkioDeviceReadBps`, `BlkioDeviceWriteBps`, `BlkioDeviceReadIOps`, `BlkioDeviceWriteIOps`, `IOMaximumIOps`,
`IOMaximumBandwidth`, `StorageOpt`, `Init`, `Annotations`, `AutoRemove`, `ReadonlyRootfs`; `Config.Volumes`; and
every field not named in this section.

Irrelevant, not checked: `HostConfig.LogConfig` (the host's log driver), `ConsoleSize`, `ContainerIDFile` (a
client-side file), `ShmSize` (`/dev/shm` is charged to the computer's memory), `Ulimits` (an rlimit cannot raise a
cgroup limit); `Config.Hostname`, `Domainname`, `AttachStdin`, `AttachStdout`, `AttachStderr`, `Tty`, `OpenStdin`,
`StdinOnce`, `ExposedPorts` (nothing is published), `Healthcheck`, `ArgsEscaped`, `OnBuild`, `StopSignal`,
`StopTimeout`, `Shell`, `MacAddress`, `NetworkDisabled`: the image's settings, which act only inside the computer.
The rest of the report (`State`, `NetworkSettings` past its networks, paths, `Driver`) is Docker's own bookkeeping.

From the daemon's `hello`, over one short connection: the provider's version, `os` linux, `kind` linux, exactly the
groups in `capabilities().groups` (in any order; one more or one fewer is drift), and `arch` the Docker host's
architecture (`docker info`, x86_64 as amd64, aarch64 as arm64). `attach` also reports the hello's `kind` in the spec
it reads back, when the computer is running.

Any mismatch, or a computer that cannot be inspected or whose daemon does not answer, and the computer is deleted
before `create` returns `refused` with every mismatch. A computer is never left running wider than it was declared.
`attach` runs the same check and refuses, but never deletes.

### The host's enforcement

A computer's sizes are cgroup limits, which only a host that enforces them makes real. `host()` reads `docker info`
once per provider (a failed read is not kept, so the next call reads again), and `hostOf(info)` turns it into the
host's architecture, its security modules, and each enforcement it lacks:

| `docker info` | Required | Refusal |
| --- | --- | --- |
| `MemoryLimit` | true | this Docker host does not enforce memory limits, so a computer's memory size is only configuration |
| `SwapLimit` | true | ... swap limits, so a computer could swap past its memory size |
| `PidsLimit` | true | ... pids limits, so a computer's pids limit is only configuration |
| `CPUCfsQuota`, `CPUCfsPeriod` | true | ... CPU quotas (periods), so a computer's cpus are only configuration |
| `SecurityOptions` seccomp | present, its profile not `unconfined` | this Docker host has no seccomp (its default seccomp profile is unconfined), so a computer could make any system call |
| `SecurityOptions` apparmor, selinux | reported | none: the drift check expects the profile or label Docker then gives every container |

Seccomp is required: it is a computer's only system call filter, and every Linux Docker has it. AppArmor and SELinux
are reported, not required: a host has the one its distribution ships, or neither, and a computer's confinement does
not rest on them (no capabilities, no-new-privileges, seccomp, its own namespaces); where the host has one, a computer
without its profile or label is drift. `create` and `attach` refuse on a host that lacks any requirement, before any
other Docker call; `check` refuses too once the host has been read.

### The janitor

A Docker computer stops itself at its deadline (init exits), but Docker deletes nothing, so the provider declares
`lifetime: "janitor"` and `sweep(provider, { labels?, now?, signal? })` (in `src/janitor.ts`) deletes computers instead. It works for any provider that declares `lifetime: "janitor"`
and refuses one that declares `"vendor"`. It lists the provider's computers with `labels` (all of them by default) and
deletes each whose deadline is at or before `now`, or whose deadline is missing or unreadable, stopped or running (a
computer past its deadline has usually stopped itself already). A deadline more than the provider's `maxLifetimeMs`
past `now` (and a minute of clock skew) counts as unreadable: no computer the provider made carries one. It keeps the
rest and
returns `{ deleted, kept }`. It never touches a container the provider does not list: on Docker, one without
`agentrun.computer=1` and a computer's name. A computer it cannot delete does not stop it; the result is then an error
naming it and what was deleted.

This package does not schedule the janitor. Whoever runs computers runs `sweep` on a schedule (a cron job, or a timer
in a long-lived service), with Docker's CLI on its PATH. A computer stops at its deadline whether the janitor runs or not;
its stopped container may stay up to one interval longer.

```ts
import { sweep } from "@parcha/agentrun-computer";
import { DockerProvider } from "@parcha/agentrun-computer/docker";

const swept = await sweep(new DockerProvider({ daemonPath: "dist/computerd-linux-amd64" }));
if (swept.ok) console.log(`deleted ${swept.value.deleted.join(", ") || "none"}; kept ${swept.value.kept}`);
```

### Run and epoch labels: `releaseOlder`

The claim epoch is the one fence for runs and computers. Every computer of a run carries two labels, set in one place
(`src/labels.ts`): `agentrun.run` (`RUN_LABEL`), the run's id, and `agentrun.epoch` (`EPOCH_LABEL`), the claim epoch of
the runner that made it, in decimal. A new claim is epoch + 1, and its first step is to release the run's computers of
a lower epoch. The labels sit outside each provider's own `agentrun.computer` namespace, so every provider takes them
as a caller's labels, with no code of its own: Docker writes them with `--label` and lists them with `--filter`.

- `runLabels(run, epoch, server?, start?)` gives the two labels for `ComputerSpec.labels`, a third, `agentrun.run.server`
  (`RUN_SERVER_LABEL`), with a server: the id of the server whose run it is, and a fourth, `agentrun.run.start`
  (`RUN_START_LABEL`), with a start too: when the server made the run, in whole milliseconds. A run id is a caller's,
  one run's within one server's store, and a store may remove a run and make another under its id, so serve gives
  every computer of its runs its server's id and the run's start, lists and releases them by the run, the server and
  the start together, and folds the server's id and the run's start into the create's request id: two servers on one
  vendor account never take, attach or delete each other's computer for a run of the same id, and a run made again
  under a removed run's id never adopts that run's computer, nor is fenced by its epoch. A run id (and a server id) is
  a non-empty string with no NUL byte, the strictest rule the providers share for a label's value (`runProblem`); an
  epoch is a whole number from 0 to 2^53 - 1 (`epochProblem`); a start is a whole number of milliseconds, 0 or more,
  given only beside a server. Anything else throws, in words.
- A provider that keeps only a hash of the run (Orgo's names) keeps `runHashOf(run, server?, start?)`: of the run, with
  its server's id and its start where the computer carries them, so a listing by the run, the server and the start is
  read from the name, and a listing with no run to match gives the hash as `agentrun.run.hash` (`RUN_HASH_LABEL`).
  Render's sandbox names carry the same hash beside the run's labels file: a listing by the run and a server leaves
  another server's sandbox of the run id out by its name, never reading its file (the guest's root may rewrite it),
  and a file whose run, server or start is not its name's is not read.
- An agent's persistent computer attached or released under a claim (`ComputerClaim`, `{ run, epoch, start? }`) is
  fenced only by a claim of the same run and start at a higher epoch: a hold of an earlier run of the id never fences.
- `epochOf(labels)` reads a computer's epoch: decimal digits with no sign, leading zero or space, up to 2^53 - 1. A
  missing label is `not_found`; anything else is `invalid`, in words naming what the label reads.
- `releaseOlder(provider, run, epoch, { signal?, labels? })` (in `src/janitor.ts`) lists the run's computers by
  `agentrun.run` (and by each of `labels`, such as `{ "agentrun.run.server": id, "agentrun.run.start": start }`) and
  deletes each with a lower epoch, and each whose epoch label is missing or unreadable, since it cannot prove it is
  current (named in `unproven`, with why). It keeps the run's computers of this epoch. It holds each listed computer to
  the run's label and to every one of `labels` again, so a computer of another run, of another server's run of the
  same id, or of an earlier run of the id, is never touched (nor counted as a later claim's), whatever `list` gives. It
  returns `{ released, kept, unproven }`.
- `releaseUnheld(provider, run, epoch, held, { signal?, labels? })` is the claim's own sweep, for when it lets the run
  go: it lists the run's computers by `agentrun.run` (and by each of `labels`, held to every one again as
  `releaseOlder` does) and deletes each of this epoch that `held(info)` refuses, keeping every one of another epoch,
  another run, another server's run of the id or an earlier run of it, or the agent's tenure. A browser one create of a request made and then lost, kept
  by its recovery, is one: nothing holds it, and the vendor alone would end it. It returns
  `{ released, held, failed }`, each released computer with its labels and, when the listing gives it, `createdAt`,
  from which its time is charged; a release that fails is named in `failed` and the rest go on. Its options may carry
  `releasing(computer)`, run before each release is sent (a host saves what it books the computer's time by, so a
  process that ends before the booking leaves a record a later one books from; one that throws holds that computer back,
  named in `failed`), and `released(computer)`, run as each release answers, before the next is sent (a host books it
  there, so a later release that hangs leaves it booked).
- **Fenced.** A computer of the run with a higher epoch means a later claim holds the run: `releaseOlder` is refused
  (`refused`, `fenced: run "r1" has computer-… at epoch 4, above this claim's epoch 3; …`) before it releases
  anything.
- **A partial cleanup is a failure.** Every release is attempted; when any fails, the result is an error naming each
  computer left and why, and what was released. A takeover goes on (revoke, then mount) only on `ok`. An aborted call
  starts no further release and says which ran.
- It revokes no mount: there is no `unmount` on the provider. Revoking an Archil mount is the root helper's, run inside
  the computer through the provider's own exec, and a deleted computer holds no mount.

```ts
import { releaseOlder, RUN_START_LABEL, runLabels, RUN_SERVER_LABEL } from "@parcha/agentrun-computer";
import { DockerProvider } from "@parcha/agentrun-computer/docker";

const docker = new DockerProvider({ daemonPath: "dist/computerd-linux-amd64", env: process.env });
// A claim at epoch 3 takes the run over: the computers of epochs 1 and 2 go first.
const older = await releaseOlder(docker, "r1", 3, { labels: { [RUN_SERVER_LABEL]: "0123456789ab", [RUN_START_LABEL]: "1764547200000" } });
if (!older.ok) throw new Error(older.error.message); // fenced, or a computer that could not be released
await docker.create({ image: "debian:bookworm-slim", lifetimeMs: 600_000, network: "none", labels: runLabels("r1", 3, "0123456789ab", 1764547200000) }, { requestId: "0123456789ab:1764547200000:r1#3" });
```

### Waiting for a vendor: `waitUntil`

`waitUntil(read, done, { boundMs, signal?, minMs?, maxMs?, what?, describe? })` (in `src/wait.ts`) is the one bounded
wait a provider uses when the vendor reads a state back later than it acted, such as a computer ended by a release. It
reads at once, then after pauses that double from `minMs` (250 ms) to `maxMs` (5 s), never past `boundMs`, and
returns the first state `done` accepts. Each read gets a signal that aborts at the bound or on the caller's abort; a
read still pending then is not waited for, and one that throws is not done. Past the bound it returns a `timeout`, on
the caller's abort an `aborted`, each naming `what` was waited for and the last state read (`describe`). It has no
vendor's types: the shared adapter's release, a create that deletes its machine, and the one live sweep wait through it
(`settle`, until get answers none for a machine twice running; one read `gone` is still going), for every hosted vendor.

## Modal

```ts
import { ModalClient } from "modal"; // this package's optional dependency; it imports nothing from the SDK at load
import { ModalProvider } from "@parcha/agentrun-computer/modal";

const modal = new ModalProvider({
	sdk: new ModalClient(),
	app: "computers",
	// daemonPath: the daemon to upload; default this package's dist/computerd-linux-amd64 (pnpm run build:daemon)
});
const made = await modal.create({ image: "debian:bookworm-slim", lifetimeMs: 600_000, network: "none" }, { requestId: "r1#3" });
```

Modal runs on the shared machine-host adapter ([PROVIDERS.md](PROVIDERS.md)): `src/modal.ts` is Modal's `MachineHost`,
the SDK's types (`import type`, erased at build) and the client it is made with, and
`src/hosted/provider.ts` does everything below that is not Modal's own. `create` takes the caller's request id
(`{ requestId }`, serve's is the run's claim): the computer's name is `computer-` and the first 12 hex digits of its
sha256, and a retry of the same request finds the computer the first made instead of making a second. A Modal sandbox
runs on the VM runtime, or on gVisor for a GPU computer (below). Its unit tests read what the provider hands the SDK
(a recorder of the slice), never how Modal behaves; Modal's own lifecycle is proven by the live conformance kit.

- **Capabilities.** Kind `linux`, daemon `pid1`, groups `exec`, `files` and `processes`, `maxLifetimeMs` the
  instance's cap (24 hours, or less with the `maxLifetimeMs` option), and user `uid` only, never `root` (below). Daemon
  `pid1` because init is the sandbox's main process and its exit ends the computer (next item); no `extend` or
  `stream`. Network `none` alone, and `vendorAgentPorts` empty: no listener of Modal's inside a sandbox is documented,
  and isolation.vendor-agent checks the interfaces alone.
- **The daemon goes in through exec.** The sandbox's command is the adapter's pid1 entrypoint (`src/hosted/scripts.ts`,
  POSIX sh, BusyBox and coreutils alike): it waits, bounded, for `/opt/agentrun/computerd` to be there and executable,
  then `exec`s `computerd init --deadline <iso> --user <uid:gid> --own-network --max-deadline <iso>` with `HOME=/work`.
  Modal runs the command as the sandbox's main process and finishes the sandbox when it exits, so after the `exec`
  init is that process and the sandbox lives as long as init does. Whether that process is PID 1 is not documented;
  init reaps as a subreaper either way. If no daemon arrives within the wait, the entrypoint says so on stderr and
  exits 3, which ends the sandbox. Modal has no file API, so the adapter streams the daemon into `cat` as root through
  `sandbox.exec([...], { mode: "binary" })` (stdin in 256 KiB writes, the SDK's own chunk), then runs the shared install:
  it puts the daemon beside its path, `/opt/agentrun/computerd.part`, and moves it into place only once it reads the
  sha256 uploaded, so the entrypoint never starts a half-written daemon or another one. Exec's stdin goes through
  Modal's command router, not the sandbox's network, so network none still works. A Docker-gated test
  (`test/docker/pid1-commands.docker.test.mjs`) runs the entrypoint, the install and the bridge in a root container with
  no network.
- **After the first create, from a baked image.** The provider bakes the image with the daemon installed
  (`Sandbox.snapshotFilesystem`, kept a day, `ttlMs`) from a seed sandbox made for it alone (command `sleep 300`),
  which is terminated once the image is made. Each later create is a new sandbox from that image (`images.fromId`).
  Its one `verify` command reads the daemon back, checks it against the create's sha256 and writes the marker the
  entrypoint waits for: no upload and no install ([PROVIDERS.md](PROVIDERS.md), "A baked image"). The bake is scoped
  to the client's token id, server and app, so it needs a token id in the client's profile.
- **The daemon becomes the computer's user.** Modal containers always run as root and ignore an image's `USER`, so
  `--user` is how a Modal computer gets the non-root default the protocol asks for (2510:2510, or the `daemonUser`
  option), or the uid its spec asks for (`spec.user`, a uid or uid:gid in numbers). Init leaves itself and every program
  no capability in any set (see Init, above).
- **A Modal computer never runs as root.** `check()` and `create()` refuse a spec whose `user` is root, in words, before
  any Modal call. Every connection is Modal's own exec of the adapter's stdio command, outside the daemon, with Modal's
  root capabilities; after the install `/opt/agentrun/computerd` and `/opt/agentrun` are `0:0 755`, and `/` and `/opt`
  are the image's, `0:0 755` in Debian and Alpine, so a computer user that is not root cannot touch that path, and the
  stdio command runs the daemon only while its path is root's alone. Root with no capability would still own every one
  of them. attach reads the user back from inside and refuses root.
- **The stream** is the adapter's stdio command through `sandbox.exec`: its stdin and stdout are the `DaemonClient`'s
  stream. Modal has no kill for an exec, so every exec starts under the shared pid wrapper (`PID_WRAPPER`,
  `src/hosted/scripts.ts`), and the host's `kill` runs a second exec that kills that pid and every process under it,
  while it has the start time the wrapper read, then ends the exec's stdin.
- **Lifetime is Modal's.** Every sandbox's `timeoutMs` is its lifetime, rounded up to whole seconds, so Modal ends it
  then whatever runs in it. The longest is 24 hours, or less with the `maxLifetimeMs` option; `check` refuses a longer
  one with `checkLifetime`, the rule every provider shares. `sweep` refuses a Modal provider.
- **Network.** `none` is `blockNetwork: true`, and the daemon's programs have their own loopback alone besides; an
  Archil computer's sandbox keeps Modal's network on for root to reach Archil, and its tools' none is init's own. Modal
  has no read-back of a sandbox's policy, so `networkReadBack` is false and the probe from inside stands for one, at
  create, attach and `network(ref)` (see [Network none, read from inside](#network-none-read-from-inside-nothing-answers)).
  `open` and an allowlist are refused in words, and a change of network after create is refused.
- **Sizes are limits**, as in Docker: `cpus` (at least 0.25) becomes `cpuLimit` in physical cores (2 CPUs each) and
  `memoryMb` becomes `memoryLimitMiB`, each with Modal's default request (0.125 cores, 128 MiB) or less. `pids` and
  `workdir` are refused: Modal has no pids limit, and a computer works in `/work`, its home.
- **Tags.** A sandbox's labels are the adapter's (`agentrun.computer`, its name, deadline and image, and a GPU
  computer's GPUs; no max-deadline, which only `extend` reads) and the caller's. Modal takes 10 tags, 512 bytes of them,
  names and values together, and a computer with a mount, a network list and a run's labels passes 512 bytes as they
  are, so the adapter keeps them packed (the host's `labels.packed`): two tags, `agentrun` with the computer's name and
  `agentrun-0` with the labels deflated, and get and list answer them unpacked. `check()` packs them as create gives
  them, its own at their longest, and refuses in words with no call where the packed tags pass either bound; create
  refuses the same words first. A sandbox made before the tags were packed carries its labels as tags, and reads as
  them (`labels.packed.unpacked`): a listing by name asks for the labels as given beside the packed name, within the
  one bound, so a request that made one sandbox of each form across an upgrade has both seen. The upgrade is one-way: a
  server from before the change asks for the labels as given alone, so its retry of a create can make a second sandbox
  beside a packed one. A newer server's create of that request keeps the older of the two only while the two creates
  race, its own reads of the name after its sandbox is made seeing both; a later create of that request that finds both
  already there refuses as `exists`, naming both ids, and keeps both. The extra sandbox then lasts until it is deleted
  or Modal ends it at its lifetime. Upgrade every server that shares a Modal app together to avoid it. A caller's label
  named `agentrun` or `agentrun-<n>` is refused in words, on every hosted computer: those names hold the packed labels.
  An Archil computer's mount label records the folder's agent alone, as on every host: the folder's run is the
  `agentrun.run` label's. `list` is `sandboxes.list({ appId, tags })` over the provider's app: running sandboxes only,
  and one Modal still lists after its terminate is polled and left out once `poll()` reads it finished.
- **release** `delete` is `terminate()`, and the adapter waits until get answers none (`poll()` reads it finished).
  `stop` is refused as `unsupported`: terminate is a sandbox's only end.
- **GPU.** `capabilities().gpu` declares Modal's GPU types by its own names (guide/gpu): `T4`, `L4`, `A10`, `L40S`,
  `A100` (40 GB), `A100-40GB`, `A100-80GB`, `RTX-PRO-6000`, `H100`, `H200`, `B200`, `B300`, at most 8 to a computer.
  `spec.gpu: { type, count }` becomes the SDK's `gpu` (`"T4"`, `"A100-80GB:2"`), and since Modal offers GPUs on gVisor
  only, such a sandbox runs with `runtime: "gvisor"`; every other computer stays on the VM runtime. The probe's kernel
  is held to it at create: gVisor's on a GPU computer, a VM's on any other. Modal reads no GPU back: the adapter's
  `agentrun.computer.gpu` label records them, and attach and a retry read them there. `gpu.mounts` is `[]`: a GPU with an Archil mount is refused (checkGpu).
- **The loopback fence on gVisor.** Modal's gVisor gives root no CAP_SYS_ADMIN, so init, given the same
  `--own-network`, makes its programs' network namespace inside a user namespace (the daemon's fallback, any vendor).
  Declared: `gpu.fence: "userns-netns"`; read back: hello's `fence`, and create notes it. Proven in Docker
  (`test/docker/pid1-commands.docker.test.mjs` and `loopback-block.docker.test.mjs`), not yet live on Modal.
- **The app.** `list` (and so Settings' test, one listing) reads the app with `createIfMissing: false`, which makes
  nothing: an app not made yet lists no sandboxes and is a connection all the same. Only `create` makes the app.

### What every Modal fact rests on

SDK: `modal-labs/modal-client@64880502f2ac3d39750c028b7ccfe21e10adbb45` (npm `modal` 0.11.1): paths are under `js/src/`
unless they start with `modal_proto/`. Docs: modal.com, read 2026-11-05.

| Fact | Citation |
| --- | --- |
| `sandboxes.create(app, image, params)`; `runtime`, `command`, `timeoutMs` (default 5 min), `workdir`, `cpu`, `cpuLimit`, `memoryMiB`, `memoryLimitMiB`, `blockNetwork`, `tags` | `sandbox.ts:356-474`, `808-867` |
| `timeoutMs` must be a whole number of seconds; `cpuLimit` needs `cpu` and is at least it; the same for memory | `sandbox.ts:534-542`, `654-698` |
| `timeoutMs` is the sandbox's maximum lifetime, sent as `timeoutSecs` (300 when unset) | `sandbox.ts:375-376`, `730-733` |
| Runtime `"gvisor" \| "vm"`; unset lets Modal choose, so it is always sent | `sandbox.ts:242-258`; [guide/sandboxes#runtimes](https://modal.com/docs/guide/sandboxes#runtimes) |
| VM: its own Linux kernel under KVM | [guide/sandbox-networking#security-model](https://modal.com/docs/guide/sandbox-networking#security-model) |
| GPU sandboxes only with `runtime="gvisor"` | [guide/sandboxes#runtimes](https://modal.com/docs/guide/sandboxes#runtimes); [guide/sandbox-resources#gpu-sandboxes](https://modal.com/docs/guide/sandbox-resources#gpu-sandboxes) |
| gVisor reports kernel `4.19.0-gvisor`; a VM's `uname -srn` reads `Linux modal 7.2.6` | [guide/troubleshooting](https://modal.com/docs/guide/troubleshooting); [guide/sandboxes#runtimes](https://modal.com/docs/guide/sandboxes#runtimes) |
| Lifetime: default 5 minutes, up to 24 hours | [guide/sandboxes#timeouts](https://modal.com/docs/guide/sandboxes#timeouts) |
| A sandbox finishes when its entrypoint exits, on terminate, at its timeout or idle timeout, or out of memory; no command runs after | [guide/sandboxes#lifecycle](https://modal.com/docs/guide/sandboxes#lifecycle) |
| The command is the sandbox's entrypoint, "the main process" (default `sleep 48h`), sent as `entrypointArgs` | `sandbox.ts:384-388`, `730`; [guide/sandboxes#running-a-sandbox-with-an-entrypoint](https://modal.com/docs/guide/sandboxes#running-a-sandbox-with-an-entrypoint) |
| Whether the main process is PID 1 | not documented (searched `modal-docs`, `js/src`, `modal-libmodal`: none) |
| Modal containers always run as root; `USER` is ignored | [guide/existing-images#user](https://modal.com/docs/guide/existing-images#user) |
| Images must be `linux/amd64` | [guide/existing-images](https://modal.com/docs/guide/existing-images) |
| `images.fromRegistry(tag)`; `dockerfileCommands(commands)` adds a layer | `image.ts:196-210`, `351-401` |
| Modal's Dockerfile lacks only `EXPOSE`, `HEALTHCHECK`, `LABEL`, `ONBUILD`, `STOPSIGNAL`, `VOLUME` | [guide/existing-images](https://modal.com/docs/guide/existing-images) |
| `sandbox.exec(argv, { mode: "binary" })` gives `stdin` (`writeBytes`, `close`), `stdout`, `stderr` and `wait()` | `sandbox.ts:1272-1290`, `1881-1949`, `2774-2914`; `streams.ts:13-39`, `114-140` |
| exec starts through the task command router; each stdin write is one `TaskExecStdinWrite` at the running offset, and close sends EOF | `sandbox.ts:1915-1926`, `3126-3154`; `modal_proto/task_command_router.proto:420-421` |
| The SDK's own stdin chunk when it streams: 256 KiB | `task_command_router_client.ts:187-193` |
| exec refuses more than 2^16 bytes of argv (ARG_MAX) | `sandbox.ts:1440-1458` |
| No kill or signal for an exec | `modal_proto/task_command_router.proto:397-448` (no kill or signal RPC; exit status fields only) |
| exec on a finished sandbox throws `ConflictError` ("has already finished") | `sandbox.ts:2062-2064`, `2149-2154` |
| `sandboxes.fromId(id)` makes a handle with no call | `sandbox.ts:960-962` |
| `sandboxes.list({ appId, tags })`: running sandboxes only (`includeFinished: false`), with at least those tags | `sandbox.ts:1116-1159`, `1223-1230` |
| `getTags()`, `poll()` (null while running, else the exit code), `terminate()` | `sandbox.ts:1813-1838`, `2761-2772`, `2238-2252` |
| `terminate()` returns once the request is sent; it waits for the sandbox to finish only with `{ wait: true }` | `sandbox.ts:1292-1296`, `2238-2251` |
| `poll()` is `SandboxWait` with timeout 0: null until the server reports a result, then its exit code (137 when terminated) | `sandbox.ts:1491-1511`, `1974-1980`, `2761-2771` |
| terminate sends SIGKILL: a terminated sandbox's code is 137 | [guide/sandboxes#return-codes](https://modal.com/docs/guide/sandboxes#return-codes) |
| A sandbox carries up to 10 tags | [guide/sandboxes#tagging](https://modal.com/docs/guide/sandboxes#tagging) |
| `apps.fromName(name, { createIfMissing })` | `app.ts:32-61` |
| SDK errors are named (`NotFoundError`, `InvalidError`, `ConflictError`) | `errors.ts:94-123` |
| `cpu` is physical cores, 1 core = 2 vCPUs; default request 0.125 cores and 128 MiB; limits cap the burst | [guide/sandbox-resources](https://modal.com/docs/guide/sandbox-resources) |
| No pids limit in the SDK's params | `sandbox.ts:356-474` (searched: none) |
| `blockNetwork` drops all outbound traffic, DNS included | [guide/sandbox-networking#outbound-access-control](https://modal.com/docs/guide/sandbox-networking#outbound-access-control) |
| CIDR allowlist: any protocol, every port; domain allowlist: beta, TLS on 443 only, matched by SNI; the two combine | [guide/sandbox-networking](https://modal.com/docs/guide/sandbox-networking); `sandbox.ts:416-420` |
| No count limit on CIDR entries is documented | [guide/sandbox-networking](https://modal.com/docs/guide/sandbox-networking) (searched: none) |
| No read-back of a sandbox's network policy | `modal_proto/task_command_router.proto:434-437`, `modal_proto/api.proto:5936-5937` (setters only; searched both for a getter: none) |
| `updateNetworkPolicy` cannot change a sandbox made with `blockNetwork`, and updates only an allowlist set at create | [guide/sandbox-networking#dynamic-policy-limitations](https://modal.com/docs/guide/sandbox-networking#dynamic-policy-limitations); `sandbox.ts:2631` |
| No stopped state: terminate is the only end, so `release` declares `["delete"]` and refuses `stop` | `sandbox.ts:2238-2262`; [guide/sandboxes#lifecycle](https://modal.com/docs/guide/sandboxes#lifecycle) |
| The client reads `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET`, else the active `~/.modal.toml` profile, itself | `config.ts:125-145`; `client.ts:123` |
| A `tokenId` and `tokenSecret` passed to `ModalClient` replace both, and clear any OAuth credentials | `client.ts:124-148` |
| The server is `MODAL_SERVER_URL`, else the profile's `server_url`, else `https://api.modal.com:443`; the profile is `MODAL_PROFILE`'s or the active one in `MODAL_CONFIG_PATH` or `~/.modal.toml` | `config.ts:76-82`, `126-143` |
| `ModalClient` declares `endpoint` and never reads it; `getProfile` runs once, at construction, and the control-plane client is made then | `client.ts:51`, `123`, `175`, `281` |
| With a profile's `sandboxV2`, create and list go to the V2 backend, and list then covers both | `sandbox.ts:808-815`, `884-889`, `1116-1122`, `1161-1175` |

### The token, the server and the live run

`create(options)` in `dist/modal.js` builds a real client from `options.tokenId` and `options.tokenSecret`, and the
provider in `options.app` (required: without it, it refuses in words naming the option, before any client). It reads no
setting from the environment (see [Settings](#settings)) and passes the token to `ModalClient` explicitly, so a
`MODAL_TOKEN_ID` or `MODAL_TOKEN_SECRET` on the host is never used. The key goes only to `options.serverUrl` (https
alone), else the SDK's default `https://api.modal.com`: since the client cannot take a server, it refuses while `MODAL_SERVER_URL`
is set, and sets it to its choice only while it constructs the client, one construction at a time and put back after
each, so neither `MODAL_PROFILE` nor a profile in `MODAL_CONFIG_PATH` or `~/.modal.toml` can redirect the key. The
daemon is uploaded from `options.daemonPath`, else `dist/computerd-linux-amd64`, so a run publishes nothing.

The conformance module, `dist/conformance/modal.js` (`--provider modal`), reads the run's settings from its own names
(`settingsFromEnv`) and passes each to `create()` as its option: `COMPUTER_MODAL_TOKEN_ID` and
`COMPUTER_MODAL_TOKEN_SECRET` (never `MODAL_TOKEN_ID` or `MODAL_TOKEN_SECRET`: a host may hold a production token under
those names, and with only them set it refuses, naming the `COMPUTER_MODAL_` pair), `COMPUTER_MODAL_APP`, and, if set,
`COMPUTER_MODAL_SERVER_URL` and `COMPUTER_MODAL_CONNECT` (`connect`); `createProvider()` alone also reads `COMPUTER_MODAL_KIND` (`kind`, `desktop` on dial only). It builds its provider only with `AGENTRUN_COMPUTER_LIVE_MODAL=1` set, checked before
anything else. Its `createDriftedProvider()` uploads a daemon it builds with Go as version `<version>-drift`, so Go must
be on PATH. Every computer of a run gets `maxLifetimeMs` 30 minutes. Core `provider.stop` expects Modal's refusal (it
declares no stop), and the Full `provider.janitor` case is skipped (`lifetime:janitor`, `release:stop`).

A live run is wrapped in the one sweep, with the same settings (it needs no live switch, since it makes nothing):

```sh
before="$(mktemp -d)/before.json"   # each run its own: --before refuses a file that is already there
node packages/computer/dist/conformance/sweep.js --provider modal --before "$before"
AGENTRUN_COMPUTER_LIVE_MODAL=1 pnpm --filter @parcha/agentrun-computer run conformance --provider modal --run "$(node -p 'require(process.argv[1]).run' "$before")"
node packages/computer/dist/conformance/sweep.js --provider modal --after "$before"
```

`--after` deletes only the computers of the run the before file minted, the one `--run` names ([PROVIDERS.md](PROVIDERS.md),
"The live sweep"). `pnpm run test:modal` runs the suite under its own run id, so it is no run this sweep wraps: its
runner and its after hook delete what it made. Its output is `{"swept":n,"gone":m,"stillThere":[ids],"leftAlone":k}`, as for every provider on the adapter. The before
file records where it listed, the app and the server (`sweepScope`), and `--after` refuses, exit 2, before it lists
anything, a file of another app or server, or one that names none: every computer there would read as new.

### Modal on dial

With `connect: "dial"` (a server's `modalConnect` setting; `exec` by default) a Modal sandbox dials the server instead
([PROVIDERS.md](PROVIDERS.md#machines-that-dial-in)): its command is the box image's `agentrun-dial` and the
boot env goes in as `env`, which the SDK sends as an ephemeral Secret (`Secret.fromObject`, modal@0.11.1
`mergeEnvIntoSecrets`). Nothing is uploaded and nothing runs through exec: the host has none. init is `agentrun-dial`'s
child (`daemon: "child"`), and Modal still ends the sandbox at its timeout. No Archil mount; GPUs stay offered, on
gVisor. **Unverified**: that a GPU sandbox on gVisor runs `agentrun-dial` as the VM runtime does (no live run yet). The
conformance module's `dialKit()` refuses, as E2B's does: the Core run happens inside the public server's process. Its
run image with `COMPUTER_MODAL_CONNECT=dial` is the box image, the one that holds `agentrun-dial` (debian:bookworm-slim
on exec, as before).

A dial sandbox may be a desktop (`kind: "desktop"`): the box image's X server, started over the socket it dialed, and
xfwm4, which computerd starts, at 2 CPUs and 4 GiB on the VM runtime, with no GPU. On exec a Modal computer is kind `linux` alone, and the
constructor refuses `kind: "desktop"` in words. The descriptor's desktop configuration selects `connect: "dial"` itself,
so a server whose `modalConnect` is exec still makes its desktop over dial (it needs the dial's public address). In
serve's Mode 2 the run's folder is an Archil mount, which a dial machine takes none of yet, so a Modal desktop there is
refused at `check()` in those words. **Unverified**: Xvfb and the window manager on Modal (no live run yet).

## Daytona

```ts
import { DaytonaProvider } from "@parcha/agentrun-computer/daytona";

const daytona = new DaytonaProvider({ apiKey, daemonPath: "dist/computerd-linux-amd64" });
const made = await daytona.create({ image: "my-snapshot", lifetimeMs: 600_000, network: "none" }, { requestId: "r1#3" });
```

A Daytona computer is a sandbox made through Daytona's v0 REST API with `fetch`: no SDK, and no package beyond this
one. `fetch` and the WebSocket factory are options, so the tests hand them a recorder. The provider is a `MachineHost`
on the shared machine-host adapter ([PROVIDERS.md](PROVIDERS.md)): Daytona's own calls are here, and the lifecycle
around them (the computer's name from the create's request id, the daemon's install and start, the probe, the listing
wait, release's wait for gone) is the adapter's, the same for every hosted vendor.
The key is the caller's to pass: the provider never reads the environment, never sends the key over a redirect or to a
toolbox URL that is not https, and never puts it in a computer. `image` is a Daytona snapshot, by id or name: the
snapshot gives the sandbox its class and its size. `image: "default"` sends no snapshot field at all, and Daytona makes
the sandbox from its default snapshot; the provider never guesses a snapshot's name. (A snapshot that is itself named
`default` is reached by its id.) Create records the image it was asked for in the label `agentrun.computer.image`,
beside the deadline's in the provider's own namespace, and attach reports that as `image`.

On connect exec a Daytona computer is baked by Daytona's own build ([PROVIDERS.md](PROVIDERS.md), "A baked image",
`build`), never by a snapshot of a machine: Daytona's hosted cloud refuses a snapshot over a sandbox's commit
("imageName may not reference an internal Daytona snapshot registry"). After the first create of a snapshot, the
provider builds `<prefix>-<8 hex>-<12 hex>` (`agentrun-seed` unless `bake.prefix` says otherwise) with five Dockerfile
lines (`src/daytona-bake.ts`):

- `FROM` the snapshot's image, pinned to the digest Daytona registered it with. A snapshot that is not active, not
  registered from a digest, or `default` is not built from, and its creates install as before.
- `COPY` the daemon and `baked-start` into `/opt/agentrun`.
- `RUN sha256sum -c` of both against the sha256 the provider computed, then make them root's, mode 755.
- `ENTRYPOINT ["sh", "/opt/agentrun/baked-start"]`. It only idles (`exec sleep 2147483647`): nothing starts as the
  sandbox boots, so a warm pool's sandbox, booted before any create, is the same as one booted for it.

The build context goes to Daytona's object storage with the keys `GET /object-storage/push-access` hands out, in one
SigV4-signed PUT (`src/hosted/s3-put.ts`); those keys sign that put alone and reach no log, note or error. The key
needs `write:snapshots`, plus `delete:snapshots` for the sweep. Without them the build is refused, said once on
`onNote`, and creates install as before.

A create on connect exec sends no env (a warm pool serves only such a create). A create of the built image starts in
one session command, the bridge's own (`HostFacts.readyInBridge`): `ready && stdio`. `ready` runs as root: it makes
the root-only paths root's, reads the daemon back and holds it to the sha256 the provider passes as the command's
argument, makes init's home and socket folder, closes the session buses in `/tmp` and starts init with the run's flags
under `setsid`, its output in its log. Every word of it goes to stderr, none to stdout, where the protocol's first
frame is the first byte the client reads. Once it passed it says so on stderr, waits (bounded) for init's socket, and
`exec`s the daemon's stdio. A daemon that reads another sha256 starts nothing (exit 7) and runs no bridge: the bridge
ends before `hello`, the provider reads ready's words from its stderr, and the create is refused in them, never as a
hello timeout. The sandbox is deleted and the image forgotten, and the next create installs the daemon. A bridge that
ends after ready passed missed the daemon alone, and is tried again as stdio alone: ready, and init's start, run once.

A create that is not baked runs every command with no input (`boot`: install and start, after the upload) in one
`POST /toolbox/{id}/process/execute` (`MachineHost.run`): one request where a session command is four. The toolbox
pipes the command into its shell's stdin, runs it in a process group of its own, kills that group after `timeout`
seconds (a 408), and answers the exit code and the output, stdout and stderr in one
(`apps/daemon/pkg/toolbox/process/execute.go:55-99`, daytonaio/daytona@b5a5d9e7). So the line ends `</dev/null`, its
`timeout` is the provider's `execMs` in whole seconds (60 by default), and it is never sent twice: a second `boot` is a
second start. The daemon's upload is not in it: that is Daytona's file upload, bounded by `uploadMs` (120 s by
default), and `boot` runs once the file is there, so a slow upload never counts against `boot`'s 60 s (`boot` took 96
ms at p50 and 102 ms at most, 3 creates on 12-04). Init is started under `setsid` with its output in its log, so it is out of the killed group and holds
no pipe the toolbox waits on.

The bridge writes `hello` and the daemon's four reads before its log stream opens. The stream reads the command's
log file from its start: `session/execute.go:51` creates the file before the command runs, `session/log.go:43` opens it
on each upgrade, and `internal/util/log_reader.go:15-26` reads from offset 0 (daytonaio/daytona@b5a5d9e7). A name
Daytona holds is refused 409, so a create lists nothing first. The convergence reads run beside the start, and the
POST's answer stands for the read of the sandbox.

`warmPool` (serve's `DAYTONA_WARM_POOL`; a whole number, default 0) keeps that many sandboxes of the current bake's
snapshot started in `DAYTONA_TARGET`, which it needs. Daytona hands a pooled sandbox to a create of that snapshot that
names the pool's target and sends no env. Measured on our account on 12-03, with a settled pool and the provider's own
create body (name, labels, `public`, `ttlMinutes`, `autoStopInterval`, `autoDeleteInterval`): 4/4 served with
`networkBlockAll` true and 4/4 with it false, the POST 62-118 ms. A create with env, or with no target, was never
served. Creates closer together than the pool refills are not served: about 1 s apart, 3 of 12 were. The provider
makes the pool (`POST /warm-pools {snapshot, pool, target}`) once the bake reads active, in the build or the first
find of the process, and sets its size (`PATCH /warm-pools/{id} {pool}`) where it differs. In the sweep it deletes
the pools on the old bake's snapshot by id (`DELETE /warm-pools/{id}`), then the snapshot; pools it cannot list keep
the snapshot for the next sweep. It only ever touches a pool whose `snapshot` is its own bake's name or id, whole:
never a pool on another snapshot, whoever made it. A pool it cannot make is said on `onNote`, and creates start cold.
At 0 it makes no pool call at all, so a pool left from an earlier value is the operator's to delete. Each pooled
sandbox is billed as a running one. api.json names no permission of its own for `/warm-pools`.

Measured in the test org on 12-04, N=20 a row, interleaved, from agentrun-box-91bc4d1eed97 (the vendor's create, then
everything after it, p50/p90/max ms):

| | create | after create | whole start |
| --- | --- | --- | --- |
| install per create (main, its pool serving 20 of 20) | 66/106/137 | 2436/4927/5315 | 2566/4991/5372 |
| built image, ready in the bridge, a warm pool of 2 (19 of 20 served) | 59/85/915 | 255/392/512 | 313/549/1216 |

With the pool, 11 of 20 starts were under 300 ms after the create. What comes after the create is the bridge's one
session command (its session `POST` and exec `POST`, 55-214 ms), then ready in the sandbox, init's socket and `hello`
over the log stream (85-141 ms), then the daemon's four reads. The middle part is flat. The spread is the two toolbox
calls: 91-129 ms in the 11 starts under 300 ms, 150-214 ms in the 9 over it. A run of the same shape earlier the same day
landed 5 of its 20 on one runner whose calls all took longer (the exec call
423-463 ms, after the create 805-945 ms); the other 15 gave 181-473 ms.

By default Daytona uses a synced folder. Without `archilEgress`, `check()` refuses an exclusive Archil folder
before contacting Daytona. Whole disks have a separate experimental opt-in (see [the box image](box/README.md)).

A self-hosted Daytona target whose sandboxes reach Archil through an Archil egress relay does mount it (a run there
completed in Mode 2 on 11-14). Give that relay as `archilEgress` (`DAYTONA_ARCHIL_EGRESS` in Settings,
`COMPUTER_DAYTONA_ARCHIL_EGRESS` for conformance), `<IPv4 gateway>:<mount lane>:<data lane>`, checked at construction
as the adapter checks it. The provider then declares `capabilities().mount` `["archil"]` (the descriptor's
`mountsWith`, through `mountsOf`), `check()` takes an Archil mount, the sandbox is made with network for the mount's
root steps (`networkBlockAll` false), and the helper's mount and revoke go through the relay. The computer starts from a
snapshot of `box/Dockerfile` (`box/build-daytona.py` prints its name), with the daemon user `2510:2510`. A GPU
computer still takes no mount: Daytona's GPU host gives no `/dev/fuse`. Set `archilEgress` only for such a target: on
the hosted cloud the mount would hang until its bound.

### Lifetimes

Every sandbox ends at its TTL (`ttlMinutes`, from `lifetimeMs`). Two options bound it further, each sent on every
create:

| Option | Daytona field | Meaning | Unset |
| --- | --- | --- | --- |
| `autoStopMinutes` | `autoStopInterval` | Daytona stops the sandbox after this many minutes with no outside activity, whatever runs inside it; 0 is never | 0 |
| `autoDeleteMinutes` | `autoDeleteInterval` | Daytona deletes the sandbox after it has been stopped this long; 0 deletes it as soon as it stops | never (`-1` is sent) |

Each is a whole number, 0 or more; the constructor refuses anything else in words. Daytona's idle timer counts toolbox
calls (the daemon's connections are toolbox calls) but not the daemon's own work, so a computer left with no connection
for `autoStopMinutes` stops. A stopped sandbox is still listed, as `stopped`, until Daytona deletes it or the janitor
does. The provider itself never stops one: `release` takes `delete` alone and refuses `stop` as `unsupported`.

### How the daemon gets in, and how it is reached

Daytona runs its own toolbox daemon as the sandbox's first process, and a snapshot we do not build has no `computerd`.
So the provider pushes it in at create and starts it, and reaches it the same way. Every command is a session command
of its own (`runAsync`, `suppressInputEcho`), its argv one shell line, its output read from the command's log stream,
its exit code from the session once that stream ends (the toolbox ends it once the command's exit code is written,
`apps/daemon/internal/util/log_reader.go`), so a command that runs for hours costs no call while it runs. These are
`framedExec`'s pieces (`src/hosted/framed-exec.ts`). The session is deleted once the command ends, or when the
provider ends it. A command whose exit code was read answers without waiting for that DELETE. A DELETE that fails is
reported through `onNote`, and the sandbox's delete waits for those still in flight:

1. Upload the static binary through the toolbox's file upload, to `/tmp/agentrun-computerd-<random>`:
   `/files/upload-v2`, or `/files/upload` when the toolbox answers 404 for it. An older toolbox, as a self-hosted
   Daytona's runners may run, serves only `/files/upload`, which takes the same form; any other refusal is not retried
   on the older route.
2. Install it with the shared install script: root-owned, mode 755, at
   `/opt/agentrun/computerd`, and make `/work` (its home) and `/run/agentrun` (its socket's directory). As root, or
   through passwordless `sudo`; a sandbox with neither is refused in the script's words. Steps 2 and 3 are one session
   command after the upload (an Archil computer's are two, its folder mounted between them). The binary is written
   beside its path and moved into place only once it reads the uploaded sha256; one that reads another is removed and
   refused, and init is never started. The script prints the
   installed binary's sha256 (`sha256sum`, BusyBox's or coreutils'), which must be the uploaded one's. It makes
   `/opt/agentrun` root's, mode 755, even when the snapshot already had it, removes whatever was at the daemon's path
   first, and then holds the whole path to one rule: the binary, `/opt/agentrun`, `/opt` and `/` each owned by root
   and writable by no group and no other user (read with `ls -ldn`, so a symbolic link or an ACL on the way fails it).
   A path that fails is refused in words, with nothing installed. Only root can change an owner or a mode, so the
   rule, once it holds, holds until root changes it.
3. Start `computerd init --deadline <time> --user 2510:2510 --own-network` (`--user` is the `daemonUser` option)
   detached, in a session of its own (`setsid`), its output to `/run/agentrun-init.log`, as root (through `sudo -n`
   when the session's user is not root), in a clean environment and with `/work` as its directory. The command that
   starts it ends at once, and deleting its session leaves init running; a daemon that never answers is reported with
   the last words of that log. Init cuts itself and its programs off from
   the toolbox (below), then drops itself: it gives `/work` and `/run/agentrun` to the daemon's user (mode 700, never
   through a symbolic link), sets `no_new_privs` and empties the capability bounding set on every thread, so a setuid
   program such as `sudo` cannot raise it, then becomes uid and gid 2510 with no supplementary groups and empties the
   inheritable set. The provider relies on no privilege tool of the
   snapshot's: the first live start failed on the snapshot's `setpriv`, and the daemon's own drop replaced it.
4. `connect()` starts `computerd stdio` as root the same way, in a session of its own, to reach a socket in a
   directory that is the daemon's user's alone; it only carries bytes. Init and the bridge each check the daemon's
   path against the same rule before they run it as root, and refuse in words when it fails, so a binary a user
   other than root could have swapped is never run, even on a computer attached from an older install. Its stdin is the command's input
   (`POST .../input`, whole lines, one call after another), and its stdout is the command's log stream, a WebSocket
   with `follow=true`, in which Daytona prefixes each stdout line with `01 01 01` and each stderr line with `02 02 02`
   (split output, asked for with `X-Daytona-Split-Output: true`). Input is sent with `suppressInputEcho`; a line that
   is a request or a notification, never a reply, is dropped in case a toolbox echoes input anyway. An input call
   Daytona answers with its own 500 (its error body, `"statusCode":500`) is sent again, up to three tries with a
   doubling pause: that answer comes from an error before the call is passed on, or from the toolbox's input route
   when it could not open the command's input pipe or its reader is gone (`daytonaio/daytona@b5a5d9e7
   apps/daemon/pkg/session/input.go`), so the line reached no reader. Nothing else is sent again: a call passed on
   that then fails is a 502 (`libs/common-go/pkg/proxy/proxy.go`), and after a 502, 503, 504, a timeout or no answer
   the line may have been read, and a line read twice is a request the daemon runs twice. `close()` deletes the
   session, which ends the bridge and nothing else.

This is the protocol's first binding, stdio over the vendor's exec stream, assembled from two halves: the session
command's input and its log stream are each one-way, and together they are the duplex byte stream `DaemonClient`
needs. The PTY WebSocket is one duplex stream, but a terminal: echo and line discipline would have to be turned off by
the shell before the bridge starts, and the PTY starts a shell, not a command. Daytona's V2 API (alpha) adds argv
processes with `writeStdin` and replayable logs, which would replace the two halves when it is GA.

### Security

The sandbox is the outer boundary, and the toolbox inside it is a way to root that the daemon's programs are cut off
from (the loopback block):

- Daytona's toolbox daemon, the sandbox's first process, listens on port 2280 on every interface and checks no
  credential: its only middlewares are recovery, tracing, logging and errors, and its token is sent only with its
  telemetry. Its `/process/execute` runs any command as the toolbox's user. That user in the default snapshot has
  passwordless `sudo` for every command (`daytona ALL=(ALL) NOPASSWD:ALL`). So whatever reaches the toolbox reaches
  root inside the sandbox.
- So init starts with `--own-network` (see [Init, the socket and the bridge](#init-the-socket-and-the-bridge)): the
  daemon and every program it starts run in a network namespace of their own, with their loopback alone, and reach
  neither port 2280 on the loopback nor the sandbox's own address; vsock and io_uring are refused to them; and init
  refuses to start while another process holds their uid, so a toolbox (or a session shell of its) that runs as the
  daemon's user is refused, not shared. `capabilities().vendorAgentPorts` declares 2280, and the Core case
  isolation.vendor-agent probes it from a program of the computer's user, on both loopbacks. Init takes others' access
  off every socket under `/run`; Daytona's D-Bus session bus sits in `/tmp` (`/tmp/dbus-<10 characters>`, which a
  program of the computer's user could connect to in the live baseline), so create, as root and before init starts,
  takes others' access off each socket `/tmp/dbus-*` names (as on every child host), and its notes name the ones it
  closed. A runner whose root may
  not make a network namespace (no CAP_SYS_ADMIN: a container class on a runner that is not privileged) fails closed:
  init refuses to start, in words, and create deletes the sandbox.
- The provider still installs and starts the daemon through that toolbox, as root or through passwordless `sudo`, and
  refuses a sandbox with neither; anyone with the API key can run a command as root in the sandbox the same way.
- The daemon's user (2510:2510, no capabilities, `no_new_privs` and the seccomp filter on every thread) stops a
  program from raising itself through `sudo` or a setuid file. The rule that keeps the daemon's path root's alone
  holds the binary root runs.
- Network `none` is `networkBlockAll` (Daytona drops what leaves the sandbox on the host) and, beside it, the
  daemon's own namespace. Known gap: `open` and allowlists are refused in words until a proxy carries them out of the
  daemon's own network, the next feature after this one; a computer that needs pip, npm or git from the internet
  cannot be made on Daytona until then. A computer's network is fixed at create: `network()` refuses every change, with
  `refused`, and asks Daytona nothing.
- From outside, anyone with the API key can run a command as root in the sandbox through the same toolbox.

Daytona's container class runs code as root, and the open runner runs it privileged.

What a Daytona computer's programs cannot do: reach any network but their own loopback, reach the toolbox, or outlive
the TTL.

### Capabilities

| Capability | Declared | Why |
| --- | --- | --- |
| `kind` | `linux`; `desktop` on dial | a Linux shell with computerd: exec, files and processes; on dial, `kind: "desktop"` adds the box snapshot's display ([Daytona on dial](#daytona-on-dial)) |
| `lifetime` | `vendor` | `ttlMinutes` destroys the sandbox in any state once it elapses; set to the lifetime in whole minutes, rounded up. Init also ends every process at the deadline itself. |
| `network` | `none`, `open`, `allow` | none: `networkBlockAll` at create, and the daemon's own network namespace; open and a list: not blocked (the account's tier may still limit where it goes), and the daemon's own namespace whose one way out is init's egress proxy (public internet only; a list's hosts alone) |
| `vendorAgentPorts` | `[2280]` | the toolbox's port, on every interface; isolation.vendor-agent checks a program of the computer's user reaches it on neither loopback |
| `isolation` | `container`, or `vm` with `sandboxClass: "linux-vm"` | the class comes from the snapshot |
| `os` | `linux` | Linux classes only; Windows and macOS are not offered here |
| `daemon` | `child` | Daytona's toolbox daemon is the sandbox's first process, and init is started detached through a session command of it (above); on dial init is `agentrun-dial`'s child, and `agentrun-dial` a session command create starts ([Daytona on dial](#daytona-on-dial)) |
| `networkReadBack` | `false` | the network is probed from inside, the same for every hosted vendor |
| `groups` | `exec`, `files`, `processes` | the daemon's own, checked against its hello's `groups`, as is its `kind` |
| `maxLifetimeMs` | 30 days | the cap `check` gives, through the shared `checkLifetime`; Daytona's TTL is whole minutes and documents no cap of its own |
| `user` | none | the daemon runs as the provider's `daemonUser`; a spec cannot name a user |
| `release` | `delete` | `DELETE /sandbox/{id}`; a stop is refused as `unsupported` |
| `gpu` | `H100`; at most 1; none on dial | daytona-gpu's own GPU (`DAYTONA_GPU_SNAPSHOT_GPU`, from GET /snapshots/daytona-gpu). A GPU computer is made from Daytona's GPU snapshot `daytona-gpu` (`DAYTONA_GPU_SNAPSHOT`: its default sandbox image, user `daytona` with passwordless sudo, plus the CUDA toolkit), sent as `snapshot`: its spec's image is `"daytona-gpu"` or `"default"`, and `check` refuses any other (a snapshot of box/Dockerfile among them) in words. A Daytona snapshot carries its own resources, so the create sends none (no `cpu`, `gpu`, `gpuType`, `memory` or `disk`: Daytona refuses them beside a snapshot, 400 "Cannot specify Sandbox resources when using a snapshot"). Another type or count needs a snapshot of its own, so `check` refuses it. A GPU computer's limits, declared on `capabilities().gpu`: `preemptible: true` (daytona.io/pricing lists its GPUs as "Preemptible GPU prices": a run on one can be cut short); `stopDeletes: true` (it is made with `autoDeleteInterval: 0`, whatever `autoDeleteMinutes` says. That is Daytona's ephemeral: its SDK's `ephemeral` sets it, and `CreateSandbox` has no `ephemeral` field, so none is sent. A GPU sandbox has no pause and no snapshot, so stopping it deletes it and nothing on it persists); `region: "earth"` (Daytona's one GPU region, sent as `target` in place of the provider's); `perGpu` 16 vCPU, 100 GiB memory and 400 GiB disk, the snapshot's; `mounts: []`, so a GPU computer with any mount is refused in words: Daytona's GPU host gives no `/dev/fuse`, even to root (live 11-11), and the archil client mounts through FUSE. In serve's Mode 2 the run's folder is an Archil mount, so a Daytona GPU sandbox is refused there, and Settings' `gpu.why` says so. The org needs GPU credits, or the create is refused in Daytona's words. Create notes who installed the daemon: daytona-gpu's `daytona` user through passwordless sudo, or root on a snapshot of box/Dockerfile. The `gpuSnapshot` option names our own GPU snapshot instead: box/Dockerfile as it is, built with one GPU by `box/build-daytona.py --gpu H100` (resources gpu 1 and gpuType H100, named `agentrun-archil-gpu-h100-<recipe hash>`, in region earth). Its user is root, its GPU is the one its name says, and its GPU computers take no mount either. It carries no CUDA toolkit: pip install torch brings its own CUDA runtime; the host gives the driver. A GPU spec's image is then `"default"` or that name. An Archil computer's preflight reads `/dev/fuse`, and one without it is refused in those words ("this computer has no /dev/fuse, so the Archil folder can't be mounted") before anything else |

### What the provider does

- `check(spec)` refuses in words, with no request: no snapshot (or one of blanks or control characters), a lifetime
  that is not 1 ms to 30 days, a network that is not `none` (open and every allowlist alike), a label in the provider's
  own namespace (`agentrun.computer`), `cpus`, `memoryMb` or `pids` (a snapshot's size is its own), `user`, `workdir`
  (the daemon works in `/work`), a GPU computer's snapshot other than the GPU snapshot or `"default"`, and any other
  field.
- What the computer was given is the sandbox's own: `create` answers `resources` (`CreatedComputer.resources`) with
  the `cpu`, `memory` (GiB, as `memoryMb`), `disk` (GiB, as `diskGb`) and GPUs (`gpu` and `gpuType`) Daytona's read of
  the running sandbox says, each only where it says it. These are the figures Daytona bills by, and a host prices
  computer time by them (serve's `AGENTRUN_COMPUTE_USD_PER_*` settings). E2B's create answers its `getInfo`'s `cpuCount`
  and `memoryMB` the same way, and Fly's its machine guest's `cpus` and `memory_mb`; any other provider answers none.
- `create(spec, { requestId })` names the computer `computer-<12 hex digits of sha256(requestId)>` and lists that name
  first: a retry of the same request finds the computer the first one made (the adapter's idempotent create,
  [PROVIDERS.md](PROVIDERS.md)). It sends `POST /sandbox` with that name, the snapshot (none for `"default"`), the
  labels (`agentrun.computer=1`, `agentrun.computer.name`, the deadline, the image, and the most an extend could move
  the deadline to), `public: false`, `networkBlockAll`, `ttlMinutes`, `autoStopInterval` (`autoStopMinutes`; unset, 0,
  since Daytona's idle timer counts only outside traffic and a daemon at work would be stopped), and
  `autoDeleteInterval` (`autoDeleteMinutes`; unset, -1: a stop keeps the sandbox, which the TTL then ends). `POST
  /sandbox` is never retried; a name Daytona already holds (409) is `exists`, and the adapter adopts the sandbox the
  name lists, as a retry does (or answers `exists` when none lists). A create that fails without a 4xx
  answer, or is aborted, may still have made the sandbox, so the adapter deletes the name it chose. Then it waits for
  `started` (polling `GET /sandbox/{id}`), pushes in and starts the daemon, checks the daemon and probes its network
  none from inside, and answers: it never waits for the label listing. Daytona's `GET /sandbox` is eventually
  consistent (`daytonaio/daytona@b5a5d9e7:apps/api/src/sandbox/controllers/sandbox.controller.ts:130-146`: an
  OpenSearch index the API never writes itself), and on a hosted deployment it left new sandboxes unlisted past 15 s.
  So until the listing shows the new sandbox twice running, `list()` (and every sweep through it) and a retry of its
  request on the same provider read it by its id, and a check after create polls the listing. A sandbox still unlisted
  after `listedMs` (15 s unset; `listedMs` or `DAYTONA_LISTED_MS`, in ms) is read by its id: one that reads `started`
  with its labels is kept, one that reads otherwise is deleted, and either is said on `onNote`, naming the labels, the
  sandbox and the wait. Release, or create's signal ending, stops the check. A sandbox that reads `error` or `build_failed` is gone, and create fails `vendor` with Daytona's
  `errorReason`. Any failure or abort after the sandbox exists deletes it, and create never returns ok once its signal
  has aborted.
- `attach({ id })` takes a sandbox id (or a computer's name, which Daytona answers to as well); `attach({ labels })`
  must match exactly one computer. Only a sandbox with `agentrun.computer=1` and a computer's name label counts.
  Attach holds the daemon to the provider's, when the computer is started. It returns `spec`: `image`, the image
  create was asked for (`"default"` stays `"default"`), from its label; the daemon's user, the network, `/work`, the
  deadline and, with one, the GPU.
- `list(labels)` asks Daytona for `agentrun.computer=1` alone, every page, for the ids; the adapter keeps those whose
  `GET /sandbox/{id}` carries the other labels. A sandbox that is `destroying`, `destroyed`, `error` or `build_failed`,
  or whose desired state is `destroyed`, is gone and left out: none of them starts again. `started` is `running`; the
  states on the way to it are starting, and left out; every other state (`stopping`, `pausing`, `stopped`, `archived`,
  `paused`) is `stopped`.
- `network(ref)` is the adapter's probe from inside; `network(ref, policy)` refuses any policy but the one the
  computer has, with `refused` and no request.
- `release(ref, "delete")` deletes: retried on a 5xx, checked against the sandbox, with a forced stop before the last
  attempt. It is idempotent, and refuses a sandbox that is not this provider's. `release(ref, "stop")` is refused as
  `unsupported`, with no request: a Daytona computer is deleted, never stopped and kept.
- Daytona is asynchronous: it answers a delete by setting the sandbox's desired state to `destroyed`, and the sandbox
  gets there later, through `destroying`. Its listing trails it. So release waits until `GET /sandbox/{id}` no longer
  finds the computer, twice running: a 404 or `destroyed`. A sandbox still `destroying`, or with the desired state
  alone, reads gone to every other caller but holds this wait. It polls with pauses that double from `pollMs` up to
  5 s, bounded by the `goneMs` timeout (120 s unset)
  and by the signal `release(ref, how, { signal })` takes. When the bound runs out, release fails in words naming the
  last state Daytona read: it never reports a release it has not seen done. A create that deletes the sandbox it made
  (a failure, an abort) waits the same way before it returns.
- `connect(ref)` answers `gone` for a sandbox that is going (destroying, or asked to destroy), refuses one that is
  not `started`, and a daemon whose hello is not the provider's.
- Every call has its own timeout and takes the caller's signal; reads, the upload and deletes are retried (three tries,
  backoff from `timeouts.retryMs`, 500 ms unset); creates, session commands and input are not.

### The daemon check

Daytona's create options are not read back: what create sent is what the sandbox has. A GPU computer's GPUs are the
adapter's `agentrun.computer.gpu` label, as on every host. From the daemon, over one connection: hello (the provider's version, `linux`, the `arch` option, every daemon
capability), `/proc/self/status` (Uid and Gid the daemon user's four times, no groups, `NoNewPrivs: 1`, `CapInh`,
`CapPrm`, `CapEff`, `CapBnd` and `CapAmb` all zero), `/proc/self/cwd` (`/work`) and `/proc/self/exe`
(`/opt/agentrun/computerd`); its own network (loopback alone), and the probe: no target answers a computer with
network none; and the installed binary's sha256 from the install.

### Conformance on Daytona

`create(options)` in `dist/daytona.js` builds the provider from its options alone and reads no environment (see
[Settings](#settings)): `apiKey` (required), `apiUrl` (default `https://app.daytona.io/api`), `target` (default the
organization's), `daemonPath`, `arch` (`amd64` or `arm64`), `sandboxClass` (`container` or `linux-vm`) and `daemonUser`.
The conformance module, `dist/conformance/daytona.js` (`--provider daytona`), reads the run's settings by these names
when it runs (`settingsFromEnv`) and passes each to `create()` as the option in brackets: `COMPUTER_DAYTONA_API_KEY`
(`apiKey`, required), `COMPUTER_DAYTONA_API_URL` (`apiUrl`), `COMPUTER_DAYTONA_DAEMON` (`daemonPath`),
`COMPUTER_DAYTONA_ARCH` (`arch`), `COMPUTER_DAYTONA_TARGET` (`target`), `COMPUTER_DAYTONA_CLASS` (`sandboxClass`),
`COMPUTER_DAYTONA_USER` (`daemonUser`), `COMPUTER_DAYTONA_GPU_SNAPSHOT` (`gpuSnapshot`) and `COMPUTER_DAYTONA_CONNECT`
(`connect`); the providers it makes also read `COMPUTER_DAYTONA_KIND` (`kind`, `desktop` on dial only). It exports `createProvider()` and `createDriftedProvider()` (which builds a
daemon of another version with Go), and reads `COMPUTER_DAYTONA_SNAPSHOT` (the run's image; unset, `"default"`,
Daytona's default snapshot, or on dial the box image's snapshot, `agentrun-box-<recipe hash>`). It never reads `DAYTONA_API_KEY`, `DAYTONA_API_URL` or `DAYTONA_TARGET`, not even as a
fallback: on a host that runs other Daytona work they may hold another organization's key. Those are serve's names,
which serve passes in itself.

Every sandbox of a run has a bounded life besides its TTL: the module always sets `autoStopMinutes: 30` and
`autoDeleteMinutes: 0`, whatever the environment says. The provider never stops a computer: Core `provider.stop`
expects its refusal. Full `provider.janitor`, which needs a stopped computer kept, is skipped (the lifetime is
`vendor`, and release keeps none). The module exports `conformanceImage()` and `conformanceNotes`; the CLI takes the
image from it when `--image` names none, and prints the note above the verdict (`notes` in `--json`).

```sh
pnpm --filter @parcha/agentrun-computer run conformance --provider daytona [--image <snapshot>]
```

### The sweep around a live run

The live sweep is the shared one, `dist/conformance/sweep.js --provider daytona --before <file>` and `--after <file>`
([PROVIDERS.md](PROVIDERS.md), "The live sweep"); it reads the same `COMPUTER_DAYTONA_API_KEY` and
`COMPUTER_DAYTONA_API_URL` through the conformance module's `createHost`, with no live switch:

```sh
before="$(mktemp -d)/before.json"   # each run its own: --before refuses a file that is already there
node packages/computer/dist/conformance/sweep.js --provider daytona --before "$before"   # before the run
pnpm --filter @parcha/agentrun-computer run conformance --provider daytona --run "$(node -p 'require(process.argv[1]).run' "$before")"
node packages/computer/dist/conformance/sweep.js --provider daytona --after "$before"    # after it
```

`--after` deletes only the computers of the run `--run` names, the id `--before` minted, so another run on the same
account keeps its computers. It prints `{"swept":n,"gone":m,"stillThere":[ids],"leftAlone":k}` (`gone` was `notFound`). A conformance run of
Daytona also sweeps its own label through the host at its end (the report's `cleanup.sweep`).

### Daytona on dial

With `connect: "dial"` (a server's `daytonaConnect` setting, `COMPUTER_DAYTONA_CONNECT` for conformance; `exec` by
default) a Daytona sandbox dials the server instead ([PROVIDERS.md](PROVIDERS.md#machines-that-dial-in)). The host has
no exec and no upload: create sends the boot env as `CreateSandbox.env`, `AGENTRUN_ATTACH_URL` left out, and
`networkBlockAll: false` (the machine's root reaches the server; network none is init's, inside). Once the sandbox reads
`started` (within the create's time; `error` or `build_failed`, or a sandbox being destroyed, fails create in Daytona's
words), create starts `agentrun-dial` itself in a toolbox session of its own, `agentrun-dial`: one async session
command, as root, that sets `umask 077` (so init's start log is root's alone whatever the toolbox's umask, and the
computer's programs inherit 077),
then `&&` takes others' access off each socket `/tmp/dbus-*` names (as the exec path's start does before it starts init),
then `&& AGENTRUN_ATTACH_URL='<url>' exec /usr/local/bin/agentrun-dial`, so a step that fails starts nothing. It is the
launch line E2B's dial runs (`dialLaunch`), with no rootOnly paths here. The URL is no secret; the token stays in the sandbox's
env, which the command inherits, and is on no command line. A session Daytona refuses fails create in its words, and
the sandbox is deleted. So the snapshot's entrypoint is not relied on: a box snapshot registered without one (name,
image and resources alone) dials too, and one whose entrypoint is the box CMD sleeps, with no `AGENTRUN_ATTACH_URL` in
its env, so `agentrun-dial` never runs twice on its own. While create waits for the socket, it reads that command's
exit (`dialExit`, the session's command of the id its start returned): an `agentrun-dial` that exited fails create at
once, and an exit of 3 (its daemon fetch failed, after its own retries) or 5 (its init never listened, and was ended)
starts it once more, by the same line, in a session of its own, `agentrun-dial-2` (`redial`), with a create note. One
that runs and keeps writing is waited for past `createMs`, up to twice it. A machine that does not dial fails with that
command's log first, its last 10 lines within 800 characters (`dialLog`; the adapter replaces every machine token in it
by `<token>`), or "agentrun-dial never started" when create started none. No Archil mount, no GPU, and not `image: "default"` (Daytona's default snapshot holds
no `agentrun-dial`): `check()` refuses each in words. Labels as on exec. A dial sandbox may be a desktop
(`kind: "desktop"`): the box snapshot's X server, started over the socket it dialed, and xfwm4, which computerd starts
(init's `--window-manager`), at the snapshot's 2 CPUs and 4 GiB, with no GPU. On exec a Daytona computer is kind
`linux` alone, and the constructor refuses `kind: "desktop"` in words; the descriptor's desktop configuration selects
`connect: "dial"` itself. Why computerd, not the client, starts the manager here: [PROVIDERS.md](PROVIDERS.md#machines-that-dial-in).
What each part of a dial sandbox rests on:

- **A snapshot, never an image.** A create names a snapshot; a snapshot is made from "any publicly accessible image"
  whose tag is not `latest`, `lts` or `stable` ([docs: create snapshots](https://www.daytona.io/docs/en/snapshots.md#create-snapshots)).
  The one that holds `agentrun-dial` is the box image's, `agentrun-box-<recipe hash>`: `box/build-daytona.py`
  makes it from the published `ghcr.io/parcha-ai/agentrun-box:<recipe hash>` by its linux/amd64 digest, as a deploy
  that registers it does, and refuses when that image is not published; `--from-dockerfile` builds it from
  `box/Dockerfile` instead. A deploy reuses a snapshot of that name only when it holds the published image, so one
  built from the Dockerfile stops it. The conformance module's run image on
  dial is that name. A snapshot carries its own resources: a create that names one sends none (400 "Cannot specify
  Sandbox resources when using a snapshot", live 11-11).
- **The boot env reaches `agentrun-dial`.** The runner puts `env` in the container's env
  ([runner container_configs.go:87](https://github.com/daytonaio/daytona/blob/b5a5d9e7/apps/runner/pkg/docker/container_configs.go#L87)),
  and the toolbox's session shell takes the toolbox's env (`cmd.Env = os.Environ()`,
  [daemon session/create.go:23-24](https://github.com/daytonaio/daytona/blob/b5a5d9e7/apps/daemon/pkg/session/create.go#L23-L24)).
  Live (11-22): a value set in create's `env` was echoed by a session command, which runs as root, and `runAsync` works.
  `AGENTRUN_ATTACH_URL` comes from the command's own line.
- **The dial's log is plain text, framed.** The provider names no SDK version (no `X-Daytona-SDK-Version`), so the
  toolbox skips its own demux and answers a command's logs as text
  ([daemon toolbox/process/session/log.go:55-65](https://github.com/daytonaio/daytona/blob/b5a5d9e7/apps/daemon/pkg/toolbox/process/session/log.go#L55-L65),
  `SkipServerDemux` true for no version,
  [session/common.go:21-24](https://github.com/daytonaio/daytona/blob/b5a5d9e7/apps/daemon/pkg/session/common.go#L21-L24));
  with `X-Daytona-Split-Output: true` the output is not combined
  ([common.go:17-19](https://github.com/daytonaio/daytona/blob/b5a5d9e7/apps/daemon/pkg/session/common.go#L17-L19)),
  so the text is the log file as written, each write behind its stream's prefix, `\x01\x01\x01` or `\x02\x02\x02`
  ([session/log.go:121-137](https://github.com/daytonaio/daytona/blob/b5a5d9e7/apps/daemon/pkg/session/log.go#L121-L137)).
  `dialLog` drops the prefixes, as the daemon does for combined output. Live (11-22): the toolbox's
  `/process/session/entrypoint/logs` answered plain text, not JSON.
- **The image's CMD never runs; the snapshot's entrypoint does.** The container's entrypoint is the toolbox daemon, and
  its arguments are the snapshot's entrypoint, else the image's ENTRYPOINT, never its CMD
  ([runner container_configs.go:143-173](https://github.com/daytonaio/daytona/blob/b5a5d9e7/apps/runner/pkg/docker/container_configs.go#L143-L173));
  the daemon runs them as a command of its entrypoint session, and the sandbox stays up when it exits
  ([daemon main.go:129-164](https://github.com/daytonaio/daytona/blob/b5a5d9e7/apps/daemon/cmd/daemon/main.go#L129-L164)).
  A snapshot built from a Dockerfile with no ENTRYPOINT gets `sleep infinity`
  ([api snapshot.service.ts:883-901](https://github.com/daytonaio/daytona/blob/b5a5d9e7/apps/api/src/sandbox/services/snapshot.service.ts#L883-L901)),
  so `box/build-daytona.py` names the Dockerfile's CMD as the snapshot's `entrypoint`. The provider no longer needs
  it: a snapshot registered another way (an operator's tooling that sends name, image and resources alone) has no
  entrypoint, its pid 1 is the bare toolbox daemon and the toolbox has no entrypoint session (404 "session not found",
  live 11-22), and before create started `agentrun-dial` itself such a sandbox never dialed and failed at
  `createMs` with no word of why.
- **Outbound https, by tier.** Tier 1 and 2 organizations reach "essential services" alone, and those leave out shared
  hosting domains; Tier 3 and 4 have full access
  ([docs: tier-based network restrictions](https://www.daytona.io/docs/en/network-limits.md#tier-based-network-restrictions)).
  A server on such a domain (`*.onrender.com`) is out of a Tier 1 or 2 sandbox's reach unless Daytona adds that exact
  host to the list ([docs: essential services](https://www.daytona.io/docs/en/network-limits.md#essential-services)).
  **Unverified**: our organization's tier, and a dial from it.
- **A target that reaches listed addresses alone: `attachEgress`.** A self-hosted target whose runners drop every
  sandbox connection outside an allow list never reaches a public server. Give the operator's relay on that list as
  `attachEgress` (`DAYTONA_ATTACH_EGRESS` in Settings), `<IPv4 relay>:<port>`, checked at construction: create puts it
  in the boot env as `AGENTRUN_ATTACH_EGRESS`, and `agentrun-dial`'s daemon fetch (curl `--connect-to`) and
  `computerd attach` both open TCP to it and speak TLS and HTTP to the public host through it, so the SNI, the
  certificate checked and `Host` stay the public host's and TLS is end to end. Unset, nothing changes. A relay that
  closes a connection during TLS (curl exit 35) or resets it (56) costs a retry: the fetch is tried again after 1, 2, 4
  then 8 s, for at most 45 s, on any failed connection or HTTP 5xx, and never on a 4xx (exit 7).
- **A computer's HTTPS through the operator's gate: `publicEgress`.** On such a target a computer whose network is
  `open` or a list reaches the internet only through an address on the allow list. Give the operator's gate there as
  `publicEgress` (`DAYTONA_PUBLIC_EGRESS` in Settings), `<IPv4>:<port>`, checked at construction: init is given
  `--public-egress`, and the computer's egress proxy opens each tunnel to port 443 (HTTP CONNECT or SOCKS5 CONNECT)
  that passed its checks (the list, the resolve, the egress table) to the gate in place of the checked address, with
  the program's bytes unchanged, so the gate admits by the ClientHello's server name and TLS stays end to end. That
  name must be the host the checks passed, or the tunnel is closed with nothing sent to the gate, so a tunnel to a
  listed host can't carry another; an IP literal on port 443 has no such name and is closed too. Plain
  HTTP and every other port dial the checked address, as before. Unset, nothing changes; a computer with network
  `none` has no proxy and is given none. It rides exec and dial alike (a dial machine's `AGENTRUN_INIT_ARGS`).
- **No GPU on dial**, refused in words: `daytona-gpu` holds no `agentrun-dial`, and Daytona runs a GPU sandbox
  unprivileged (`Privileged: gpuIndex == nil`,
  [runner container_configs.go:205](https://github.com/daytonaio/daytona/blob/b5a5d9e7/apps/runner/pkg/docker/container_configs.go#L205)),
  where no dial has run. A server whose Daytona connect is exec makes GPU computers. A GPU host still gives no
  `/dev/fuse` (live 11-11), and the REST API has no `ephemeral` field: a GPU sandbox is made with
  `autoDeleteInterval: 0` ([Capabilities](#capabilities)).
- **The idle timer.** Processes inside a sandbox never reset it, toolbox calls do
  ([docs: auto-stop interval](https://www.daytona.io/docs/en/sandboxes.md#auto-stop-interval)). On dial no connection is
  a toolbox call, so with `autoStopMinutes` set a sandbox stops that long after it starts, whatever runs on it; unset
  (0) it never stops on its own. The conformance module sets 30, so a dial run's computers each live under 30 minutes.
- **The token is readable from the API.** `GET /sandbox/{id}` returns `env`
  ([api sandbox.dto.ts:84](https://github.com/daytonaio/daytona/blob/b5a5d9e7/apps/api/src/sandbox/dto/sandbox.dto.ts#L84)),
  so whoever holds the API key reads the machine's token; that key already runs root in the sandbox through the
  toolbox. The token is the machine's alone, and revoked at its delete.
- **Unverified**: whether a box-image sandbox has a D-Bus session bus in `/tmp` (create closes `/tmp/dbus-*` to the
  computer's user either way: on exec through the toolbox before init, on dial in `agentrun-dial`'s launch line), and
  the `linux-vm` class on dial.

### Not yet known

Four live runs reached the default snapshot. The first failed at the start, in the privilege tool init's own drop now
replaces; the second passed Core 48 of 52, its failures a delete or a stop Daytona had answered but not done (release
now waits for both) and the resolved snapshot reported as the image (the image label now answers it); the third passed
Core 52/52. The fourth, after the re-stack, passed Core 53/53 with the 9 optional cases of groups a linux computer does
not declare skipped, Full 4/10, and the sweep after it found nothing to delete. Since then the report files those 9
under `optional` (a wording change), and the daemon's path is held root's alone (above), which has not run live: a
default snapshot whose `/opt` another user can write would now be refused at create. These need a live probe:

- whether the production toolbox honors `suppressInputEcho` and `X-Daytona-Split-Output`, and keeps a session's
  command running between calls;
- whether a session's labeller (a shell `read` per line) carries 1 MiB lines at a usable speed, and how big a
  connection's log may grow: every reply stays in the session's log on the sandbox's disk until `close()`;
- `autoStopInterval` and `autoDeleteInterval` as read back, how soon after a stop `autoDeleteInterval: 0` deletes,
  which snapshot Daytona names for a sandbox made with none, and how soon after `autoDestroyAt` Daytona destroys;
- how long `GET /sandbox/{id}` takes to answer 404 after a delete, and the listing to hide the sandbox (release waits
  for both, up to `goneMs`); how long a stop takes to read `stopped`;
- how soon the label listing shows a new sandbox: 0.7 to 1.6 s in pi-transport's runs, past 15 s on a hosted
  deployment (create keeps a sandbox the listing trails, above);
- the ports a CIDR list opens on the production runner, and whether a domain list blocks every port but 80 and 443;
- `network: none` against the live bypass cases (ruling 9), on each class;
- the linux-vm class end to end.

### Sources

Every Daytona path, field and limit above. `daytona/clients@8006f63e` is the v0 SDKs and OpenAPI specs at v0.230.0;
`daytonaio/daytona@b5a5d9e7` is the open platform at v0.190.0, frozen in June 2026; `agentrun@7907382ed` is this
repository's main; the docs were read on 2026-11-05.

| Fact | Citation |
| --- | --- |
| `POST /sandbox`, `GET` and `DELETE /sandbox/{sandboxIdOrName}` | `daytona/clients@8006f63e:openapi-specs/api.json:2702`, `daytona/clients@8006f63e:openapi-specs/api.json:3163` |
| `CreateSandbox`: `name`, `snapshot`, `env`, `labels`, `public`, `networkBlockAll`, `networkAllowList`, `domainAllowList`, `target`, `autoStopInterval`, `autoDeleteInterval`, `ttlMinutes` | `daytona/clients@8006f63e:openapi-specs/api.json:12069-12208` |
| `Sandbox` read back: `snapshot`, `labels`, `public`, `networkBlockAll`, `kvm`, `networkAllowList`, `domainAllowList`, `outboundProxyUrl`, `cpu`, `gpu`, `memory`, `state`, `errorReason`, `autoStopInterval`, `autoDeleteInterval`, `autoDestroyAt`, `volumes`, `sandboxClass`, `linkedSandboxId`, `toolboxProxyUrl` | `daytona/clients@8006f63e:openapi-specs/api.json:12295-12593` |
| `SandboxState` values, among them `stopping`, `pausing`, `destroying`, `destroyed` and `error` | `daytona/clients@8006f63e:openapi-specs/api.json:11704` |
| a delete sets the desired state `destroyed` and leaves the state to change later; a stop sets the desired state `stopped`, or, with `autoDeleteInterval` 0, deletes the same way | `daytonaio/daytona@b5a5d9e7:apps/api/src/sandbox/services/sandbox.service.ts:2013-2039`, `daytonaio/daytona@b5a5d9e7:apps/api/src/sandbox/services/sandbox.service.ts:2151-2185`, `daytonaio/daytona@b5a5d9e7:apps/api/src/sandbox/entities/sandbox.entity.ts:317-324`, `daytonaio/daytona@b5a5d9e7:apps/api/src/sandbox/utils/ephemeral.util.ts:6-8` |
| a read by id or name may come from a lookup cache of 10 s | `daytonaio/daytona@b5a5d9e7:apps/api/src/sandbox/services/sandbox.service.ts:1755-1758`, `daytonaio/daytona@b5a5d9e7:apps/api/src/sandbox/utils/sandbox-lookup-cache.util.ts:6` |
| `GET /sandbox?labels=<JSON>&limit&cursor`, a page of `items` and `nextCursor` | `daytona/clients@8006f63e:openapi-specs/api.json:2702`, `daytona/clients@8006f63e:openapi-specs/api.json:2717`, `daytona/clients@8006f63e:openapi-specs/api.json:2756`, `daytona/clients@8006f63e:openapi-specs/api.json:12000` |
| `POST /sandbox/{sandboxIdOrName}/stop`, `force` | `daytona/clients@8006f63e:openapi-specs/api.json:3393`, `daytona/clients@8006f63e:openapi-specs/api.json:3416` |
| `POST /sandbox/{sandboxIdOrName}/network-settings` | `daytona/clients@8006f63e:openapi-specs/api.json:4573`, `daytona/clients@8006f63e:openapi-specs/api.json:12721` |
| `GET /sandbox/{sandboxId}/toolbox-proxy-url`; the toolbox at `toolboxProxyUrl` + `/` + id | `daytona/clients@8006f63e:openapi-specs/api.json:5235`; `daytona/clients@8006f63e:sdk-typescript/src/Sandbox.ts:1566-1573` |
| `Authorization: Bearer <key>` | `daytona/clients@8006f63e:sdk-typescript/src/Daytona.ts:444` |
| `POST /files/upload-v2?path=`, multipart field `file` | `daytona/clients@8006f63e:openapi-specs/toolbox.json:2031` |
| `POST /files/upload?path=`, multipart field `file`, on a toolbox with no `/files/upload-v2` | `daytonaio/daytona@b5a5d9e7:apps/daemon/pkg/toolbox/server.go:191`, `daytonaio/daytona@b5a5d9e7:apps/daemon/pkg/toolbox/fs/upload_file.go:22-35` |
| `POST /process/execute` `{command, timeout}` to `{exitCode, result}`; the command piped to the shell | `daytona/clients@8006f63e:openapi-specs/toolbox.json:3234`, `daytona/clients@8006f63e:openapi-specs/toolbox.json:4679`, `daytona/clients@8006f63e:openapi-specs/toolbox.json:4703`; `daytonaio/daytona@b5a5d9e7:apps/daemon/pkg/toolbox/process/execute.go:55-57` |
| `POST /process/session` `{sessionId}`; a session's shell runs as the toolbox's own user | `daytona/clients@8006f63e:openapi-specs/toolbox.json:3636`, `daytona/clients@8006f63e:openapi-specs/toolbox.json:4525`; `daytonaio/daytona@b5a5d9e7:apps/daemon/pkg/session/create.go:20-24` |
| `POST /process/session/{sessionId}/exec` `{command, runAsync, suppressInputEcho}` to `{cmdId}` | `daytona/clients@8006f63e:openapi-specs/toolbox.json:4017`, `daytona/clients@8006f63e:openapi-specs/toolbox.json:5922`, `daytona/clients@8006f63e:openapi-specs/toolbox.json:5935` |
| `POST .../command/{commandId}/input` `{data}`; a newline added to data without one, and input echoed to stdout unless suppressed | `daytona/clients@8006f63e:openapi-specs/toolbox.json:3891`, `daytona/clients@8006f63e:openapi-specs/toolbox.json:5961`; `daytonaio/daytona@b5a5d9e7:apps/daemon/pkg/session/input.go:47-71` |
| `GET .../command/{commandId}/logs?follow=true` as a WebSocket | `daytona/clients@8006f63e:openapi-specs/toolbox.json:3954`, `daytona/clients@8006f63e:openapi-specs/toolbox.json:3979`; `daytona/clients@8006f63e:sdk-typescript/src/Process.ts:437` |
| stdout and stderr lines prefixed `01 01 01` and `02 02 02`, one prefix a line | `daytona/clients@8006f63e:sdk-typescript/src/Process.ts:26-27`; `daytonaio/daytona@b5a5d9e7:apps/daemon/pkg/session/execute.go:196-236` |
| split output with `X-Daytona-Split-Output: true` | `daytonaio/daytona@b5a5d9e7:apps/daemon/pkg/session/common.go:17-19` |
| `DELETE /process/session/{sessionId}` ends the session's process group and tree | `daytona/clients@8006f63e:openapi-specs/toolbox.json:3770`; `daytonaio/daytona@b5a5d9e7:apps/daemon/pkg/session/delete.go:18-70` |
| `ttlMinutes` destroys in any state; `autoStopInterval: 0` runs indefinitely and keeps the TTL | https://www.daytona.io/docs/en/sandboxes.md#wall-clock-ttl, https://www.daytona.io/docs/en/sandboxes.md#running-indefinitely |
| the idle timer ignores processes inside the sandbox | https://www.daytona.io/docs/en/sandboxes.md#auto-stop-sandboxes ("What does not reset the timer") |
| `autoDeleteInterval` negative is disabled, 0 deletes as soon as the sandbox stops; in minutes | `daytona/clients@8006f63e:openapi-specs/api.json:12199`; https://www.daytona.io/docs/en/sandboxes.md#auto-delete-interval |
| `autoStopInterval` in minutes, 0 is disabled; a negative one is refused | `daytona/clients@8006f63e:openapi-specs/api.json:12184`; `daytonaio/daytona@b5a5d9e7:apps/api/src/sandbox/services/sandbox.service.ts:3290-3295` |
| auto-stop triggers even with processes running inside; toolbox requests reset the timer | https://www.daytona.io/docs/en/sandboxes.md#auto-stop-interval |
| both intervals are kept as sent | `daytonaio/daytona@b5a5d9e7:apps/api/src/sandbox/services/sandbox.service.ts:663-673` |
| a create with no snapshot uses the default snapshot | https://www.daytona.io/docs/en/linux-sandboxes.md#create-a-linux-sandbox; `daytonaio/daytona@b5a5d9e7:apps/api/src/sandbox/services/sandbox.service.ts:471-475` |
| `GET /sandbox/{id}` of a destroyed sandbox is a 404 | `daytonaio/daytona@b5a5d9e7:apps/api/src/sandbox/services/sandbox.service.ts:1744`, `daytonaio/daytona@b5a5d9e7:apps/api/src/sandbox/services/sandbox.service.ts:1777-1783` |
| block-all, the CIDR list and the domain list are mutually exclusive, a conflict is a 400 | https://www.daytona.io/docs/en/network-limits.md#create-sandboxes-with-network-restrictions |
| at most 10 IPv4 CIDRs, `A.B.C.D/N`, N 0 to 32 | https://www.daytona.io/docs/en/network-limits.md#network-allow-list-format |
| at most 100 domains, `*.` wildcards, no scheme, path or port | https://www.daytona.io/docs/en/network-limits.md#domain-allow-list-format |
| the domain list covers web ports 80 and 443 | `daytona/clients@8006f63e:openapi-specs/api.json:12135` |
| the domain list's proxy re-signs TLS with a Daytona CA | https://www.daytona.io/docs/en/network-limits.md#https-traffic |
| a CIDR allowed on every protocol and port, in the open runner | `daytonaio/daytona@b5a5d9e7:apps/runner/pkg/netrules/set.go:33-41` |
| Tier 1 and 2 cannot override the network per sandbox | https://www.daytona.io/docs/en/network-limits.md#tier-based-network-restrictions |
| a change: block-all clears both lists, `false` alone clears both, an empty list clears one | https://www.daytona.io/docs/en/network-limits.md#update-network-settings-while-a-sandbox-is-running |
| the container class runs code as root; classes `linux-vm`, `container`, `windows` | https://www.daytona.io/docs/en/isolation.md#runtime-isolation; `daytona/clients@8006f63e:openapi-specs/api.json:10473` |
| the toolbox listens on `:2280`, every interface; its middlewares are recovery, tracing, logging and errors; `/process/execute` | `daytonaio/daytona@b5a5d9e7:apps/daemon/pkg/toolbox/server.go:136-158`, `daytonaio/daytona@b5a5d9e7:apps/daemon/pkg/toolbox/server.go:199-203`, `daytonaio/daytona@b5a5d9e7:apps/daemon/pkg/toolbox/server.go:374-388`, `daytonaio/daytona@b5a5d9e7:apps/daemon/pkg/toolbox/config/config.go:6`; `apps/daemon/pkg/toolbox/middlewares/` holds only `error.go` |
| the toolbox's token is set by `/init` and sent only as a telemetry header | `daytonaio/daytona@b5a5d9e7:apps/daemon/pkg/toolbox/controller.go:33`, `daytonaio/daytona@b5a5d9e7:apps/daemon/pkg/toolbox/telemetry.go:46` |
| the default snapshot's user `daytona` has `NOPASSWD:ALL` sudo | `daytonaio/daytona@b5a5d9e7:images/sandbox/Dockerfile:78`, `daytonaio/daytona@b5a5d9e7:images/sandbox/Dockerfile:96`, `daytonaio/daytona@b5a5d9e7:images/sandbox/README.md:3`; the same `RUN` line in the history of `daytonaio/sandbox:0.11.0` (config `sha256:f6b4fc1ac093`), the snapshot a create with none resolved to in a live run |
| `networkBlockAll` drops the sandbox's outgoing packets on the host (`DOCKER-USER`, by source address) | `daytonaio/daytona@b5a5d9e7:apps/runner/pkg/docker/create.go:242-248`, `daytonaio/daytona@b5a5d9e7:apps/runner/pkg/netrules/set.go:40-49` |
| non-GPU containers run privileged in the open runner | `daytonaio/daytona@b5a5d9e7:apps/runner/pkg/docker/container_configs.go:200-206` |
| memory in GiB | https://www.daytona.io/docs/en/sandboxes.md#resources |
| a snapshot's size is its own; delete with retries and a forced stop; the listing trails a create; no redirect followed; three tries with backoff | `agentrun@7907382ed:packages/pi-transport/src/box/daytona.ts:913`, `agentrun@7907382ed:packages/pi-transport/src/box/daytona.ts:799-817`, `agentrun@7907382ed:packages/pi-transport/src/box/daytona.ts:819-824`, `agentrun@7907382ed:packages/pi-transport/src/box/daytona.ts:343`, `agentrun@7907382ed:packages/pi-transport/src/box/daytona.ts:35-36` |
| auto-delete off with `-1` | `agentrun@7907382ed:packages/serve/src/daytona-api.ts:37` |

## E2B

```ts
import { providerFor } from "@parcha/agentrun-computer";

// The key is the caller's to pass (serve's E2B_API_KEY); the e2b package (2.63.0) is an optional dependency.
const e2b = await providerFor("e2b", { apiKey });
const made = await e2b.create({ image: "desktop", lifetimeMs: 600_000, network: "none" }, { requestId: "r1#3" });
```

E2B runs on the shared machine-host adapter ([PROVIDERS.md](PROVIDERS.md)): `src/e2b.ts` is E2B's `MachineHost`, its
SDK types (`import type`, erased at build) and the mapping of a sandbox to a machine, and `src/hosted/provider.ts` does everything below that is not
E2B's own. `create` takes the caller's request id (`{ requestId }`, serve's is the run's claim): the computer's name is
`computer-` and the first 12 hex digits of its sha256, and a retry of the same request finds the computer the first
made instead of making a second.

An E2B computer is a sandbox made from an E2B template. The descriptor names no default: it says `prepareImage`, and
`prepareImage()` answers the box template, `boxE2bTemplate()` (`src/box-image.ts`), with no call and no wait. That is
`<BOX_E2B_PUBLISHER>/agentrun-archil-<recipe hash>`, the box image (`box/Dockerfile`: the archil client and helper,
the tool user, FUSE, Xvfb, xfwm4 and the apps) that the release's `box` job builds as a template in the publishing
team and makes public, so any E2B account starts it by that name. A sandbox and a desktop both start from it, in either
mode. It is kind `desktop`: computerd starts the X server and xfwm4 itself (`src/desktop.ts`), as on a Docker desktop,
and its X11 shim drives it. With `kind: "linux"` it is kind `linux` on any template, with no display: the same
provider, minus the X server, so it costs nothing to offer. A caller that names a template (`create({ image })`) gets
that one: E2B Desktop's own, `desktop`, still works for kind `desktop`, since computerd needs only Xvfb and xfwm4 from
it. Every call goes through the host's E2B JS SDK, the `e2b` package's `Sandbox` class, whose types `src/e2b.ts` imports
as types only (held as `typeof Sandbox` inside, `object` in the published types), so nothing loads from it at import.

The `e2b` package is opt-in. Unlike Modal's, boxd's, ssh2 and Archil's `disk`, which are `optionalDependencies` that a
plain `npm install` brings, it is an optional peer, pinned exactly: npm never installs it, so installing this package
(or serve) brings no `e2b` and no tar 7, which `e2b` requires (`^7.5.22`, through its latest release) and on which npm's
audit names high advisories. Without it, `create` refuses with `E2B needs the e2b package: npm install e2b@2.63.0`, and
serve's Settings shows those words. To use the provider, install it beside this package, and, if your project uses
npm's `overrides`, take tar 8 for it, as this repository does (`e2b` only packs a template's build context with
`tar.create`):

```json
{
  "dependencies": { "e2b": "2.63.0" },
  "overrides": { "tar@>=7.5.22 <8.0.0": "^8.0.4" }
}
```

The server image builds from this repository's workspace, so it carries `e2b` with tar 8 and needs neither step.
`@e2b/desktop` is not used: it starts Xvfb and Xfce with `commands.run`, outside computerd's process table
and with no bound or abort (`@e2b/desktop@2.5.0` `dist/index.mjs:387-415`), and the provider needs none of its other
calls.

### The key

`create(options)` takes the key as `options.apiKey` and nowhere else; without it, it refuses in words that name the
option, never the key. It reads no setting from the environment (see [Settings](#settings)): serve passes its own
`E2B_API_KEY`, and the conformance module the `COMPUTER_E2B_API_KEY` it reads, never `E2B_API_KEY`, whose value may be
another team's on a shared host. The SDK reads `E2B_API_KEY`, `E2B_DOMAIN`, `E2B_API_URL` and `E2B_DEBUG` from
`process.env` whenever it is not given them (`index.mjs:1140-1152`, `1177-1191`), so every call is given the key, the
domain (`options.domain`, default `e2b.app`), the API URL (`options.apiUrl`, default `https://api.<domain>`) and
`debug: false` explicitly: with
debug on, the SDK fakes a create and skips a kill (`index.mjs:5402`, `6021-6024`). The SDK also takes
`E2B_SANDBOX_URL` when it is given no sandbox URL, and no option clears it (`index.mjs:1152`, `1183-1185`): it would
send every call into a sandbox, the upload and the bridge with it, there. So the provider refuses to start while it is
set in `process.env`: a read, and the library's one touch of E2B's environment. A unit test hands the provider's options
to the real SDK's `ConnectionConfig` with all four ambient variables set, and reads back the provider's own.

Every call is also given `httpVersion: "1.1"`, which wins over `E2B_HTTP_VERSION`: the SDK's undici client opens
HTTP/2 otherwise, and when an idle HTTP/2 session times out it throws on a stream with no `error` listener, which ends
the whole process. A unit test points the real SDK, given the provider's options, at a local server that prefers HTTP/2
and reads HTTP/1.1 arriving.

### Other clouds, and the operator's template

Three options, each filled by serve's setting of the same row (optional keys of E2B's descriptor, none a secret), point
the provider at a cloud that speaks E2B's API, with the stock SDK, or at a template of the operator's own:

| option | serve's setting | what it is | unset |
| --- | --- | --- | --- |
| `domain` | `AGENTRUN_E2B_DOMAIN` | the cloud's domain: each sandbox's envd is under it, and so is the API unless `apiUrl` names another | `e2b.app` |
| `apiUrl` | `AGENTRUN_E2B_API_URL` | the API's URL, for a cloud whose API is not `https://api.<domain>`: https, with no login, query or fragment, since the key goes to it; another is refused, naming the setting, before any call | `https://api.<domain>` |
| `template` | `AGENTRUN_E2B_TEMPLATE` | the template `prepareImage()` answers, so every computer, sandbox or desktop, starts from it; E2B's descriptor names it as its `imageEnv` too, so serve takes an agent's `computer.image` that names it | the box template |

`apiKey` stays `E2B_API_KEY`, the key of whichever cloud the domain names. The SDK sends every call through one proxy,
so it is given the process's proxy unless `NO_PROXY` exempts the whole domain and a given API URL's host too. The box
template is public on E2B's own cloud alone; on another, a template of `box/Dockerfile` built on that cloud, named in
`AGENTRUN_E2B_TEMPLATE`, is the one with Archil's client, which a Mode 2 folder mounts.

The clouds whose docs say they speak E2B's API, and what each needs. None of them is run live yet:

| cloud | settings | status |
| --- | --- | --- |
| Maritime | `AGENTRUN_E2B_DOMAIN=sb.mtm.sh` | not yet run live |
| Orble | `AGENTRUN_E2B_DOMAIN=orble.tech`; it can't build templates, so `AGENTRUN_E2B_TEMPLATE` names one it has | not yet run live |
| SUFY | `AGENTRUN_E2B_API_URL=https://us-south-1-sandbox.sufyapi.com` | not yet run live |
| Alibaba Cloud Agent Sandbox | `AGENTRUN_E2B_DOMAIN=<region>.sandbox.aliyuncs.com` and `AGENTRUN_E2B_API_URL`, the API URL its docs give for the region | not yet run live |
| PPIO | `AGENTRUN_E2B_DOMAIN=sandbox.ppio.cn`; its docs set `E2B_VALIDATE_API_KEY=false`, which e2b@2.63.0 never reads (it checks no key's form) | not yet run live |
| UCloud | `AGENTRUN_E2B_DOMAIN=cn-wlcb.sandbox.ucloudai.com` | not yet run live |
| Tencent Cloud Agent Runtime | `AGENTRUN_E2B_DOMAIN`, the endpoint its docs give | not yet run live |

### How the daemon gets in, and how it is reached

The steps below are the first create of a template. After it, the provider bakes the template with the daemon
installed into a full snapshot, memory and disk (`Sandbox.createSnapshot`, `mode: "full"`, named
`agentrun-seed-<account and template, 8 hex>-<daemon's sha256, 12>`) from a seed sandbox made for it alone, which is
killed once the snapshot is made. The name is the same in every process: one that starts again finds it
(`Sandbox.listSnapshots`) and bakes nothing, and a bake of a name E2B holds builds over that template, never beside it.
Each later create is a new sandbox resumed from that snapshot. Nothing of ours runs in the seed when it is taken: its
env is E2B's alone, the upload and the install have exited, and init never started, so the only thing of ours in it is
computerd at `/opt/agentrun/computerd` (0755, root's, its bytes read back to the daemon's sha256). Its one `ready`
command reads the daemon back and checks it against the create's sha256, then closes the session buses and starts
init: no upload and no install ([PROVIDERS.md](PROVIDERS.md), "A baked image"). E2B keeps a snapshot until it is
deleted, so after each bake the provider lists this key's snapshots of the same account and template
(`Sandbox.listSnapshots`: each one's id, `team/name:tag`, and its names, `team/name`), reads each one's template by
the name it listed (`GET /templates/aliases/{team/name}` for its template id, then `GET /templates/{templateID}`;
`GET /templates/{snapshot id}` answers 404) and deletes, by the id the listing gave (`Sandbox.deleteSnapshot`), those
of another daemon build whose `lastSpawnedAt`, else `createdAt`, is more than 7 days old (`bake.sweepAfterMs`), never
the current build's. Live on 12-03, a sandbox made from a snapshot left its template's `lastSpawnedAt` null and
`spawnCount` 0, so an E2B snapshot's age counts from its making: an old build still in use by a process of another
daemon build is deleted all the same, and that process's next create from it fails `not_found`, drops the image and
installs and bakes again. A cloud that speaks E2B's API without snapshots fails the bake once every 10 minutes, said on
`onNote`, and installs as before.

Sandboxes resumed from one snapshot share the seed's kernel memory, its `boot_id` too, as plain creates from one E2B
template already do (three creates from E2B's base template read one `boot_id` live on 12-03). One thing in this repo
keys off `boot_id`: serve's `processIdentity` (packages/serve/src/harness-install.ts), `<boot_id>:<process start>`,
the owner of an install or CLI-learning hold (`takeHold`) on the server's own host, which tells a live owner from one a
reboot ended. It never runs in a computer, and no hold is in a snapshot: the seed runs the daemon's upload and install
alone, never serve, a harness install or a hook. A hold written in one sandbox is on that sandbox's disk, which no
other reads, so sandboxes that share a `boot_id` never judge one hold.

E2B's envd is the sandbox's first process, a systemd service with `Restart=always` (e2b-dev/infra
`envd.service.tpl:26-30`), so computerd is a `child`, as on Daytona, and init's exit leaves the sandbox:

1. `Sandbox.create(template, ...)` with the run's labels as `metadata` (the provider's own beside them:
   `agentrun.computer=1`, its name, the deadline, the image, the timeout and the most extend may reach), `timeoutMs`
   the lifetime in whole seconds (`index.mjs:502-504`, `5694`), `allowInternetAccess` (false for none),
   `network.allowPublicTraffic: false`, and `lifecycle.onTimeout: "kill"`, explicitly, so a timeout never pauses and
   keeps the computer (`index.mjs:5674-5699`). The create is raced against the caller's signal and its bound, never
   cancelled: one that lands after create gave up is killed by its id, one whose answer never comes by its name label.
   The listing shows a new sandbox a moment late, so the name is listed again until it shows or `listedMs` (15 s)
   passes, and the sandbox found is killed and read back gone, as release waits for one.
2. `getInfo` reads the sandbox's state until it runs.
3. A command as root makes the system paths whose permissions E2B's template build sets wider than root's root's alone
   (`HostFacts.rootOnly`, `ROOT_ONLY` in `src/e2b.ts`), and everything under a directory: root the owner, and write
   taken off group and other users. It fails create if any entry is still not root's alone. It runs before anything of create's is in the
   sandbox, so the daemon's install and the Archil helper's sha256 check read what only root can change. Then
   `files.write` uploads the daemon as root to `/tmp/agentrun-computerd-<random>` (`index.mjs:2332-2435`), and the
   same install as Daytona's (`src/hosted/scripts.ts`) moves it to `/opt/agentrun/computerd`, root-owned, and
   prints its sha256, which must be the uploaded one's, and who installed it (a create note). As on Daytona, the
   install and step 4 are one command (two for an Archil computer).
4. The adapter's start command, a background command as root, starts `computerd init --deadline <time> --user
   2510:2510 --own-network --max-deadline <create's time plus the cap>` with `DISPLAY=:0`, in a clean environment,
   detached: in a session of its own (`setsid`), its output to `/run/agentrun-init.log`, so the command ends at once
   and a daemon that never answers is reported with init's own words. Every command goes through envd's
   `Process.Start` stream, called on the SDK's own Connect client (`commands.rpc`, `index.mjs:4972-4985`) as
   `commands.run` calls it (`index.mjs:5123-5146`), without its login shell: `/bin/sh` by its path runs the argv as its
   own words (`-c 'exec "$@"' sh <argv>`), with `PATH` the system's directories alone, root by the Basic header
   (`index.mjs:1896-1900`), envd's keepalive every 50 s, and no deadline on the stream (timeout 0, which the Connect
   transport reads as none), because envd kills a command whose timeout passes (envd `process/start.go:39-44`); the
   SDK's default would end it after 60 s (`index.mjs:4978`). Only the start is bounded.
5. `connect()` starts `computerd stdio` the same way, as root; every exec has stdin open (`stdin: true`), and `end()`
   is `closeStdin`. Its stdout is the bytes each data
   event carries, passed on as they come: `commands.run` would hand them to `onStdout` as text, decoded as UTF-8
   (`index.mjs:2702`, `2860`), which turns every byte that is not UTF-8 into U+FFFD, so `exec` reads the stream
   itself. Requests go in with `sendStdin`, one call after another. `close()` kills the bridge (SIGKILL,
   `index.mjs:5092-5095`), which ends nothing else, and lets go of its stream. The bridge has no command timeout, so one
   whose start answers after the call gave up on it (its bound passed, or the caller aborted) is killed as it lands.
6. A desktop's X server, `Xvfb :0 -screen 0 1280x800x24 -nolisten tcp`, starts through the daemon with
   `process.start`, as the computer's user, and create waits until hello declares the display (`src/desktop.ts`,
   shared with Docker). Then computerd starts xfwm4 itself (init `--window-manager`, where the host's facts say
   `windowManager`; see `daemon/internal/windowmanager`) on a session bus of its own, in a network namespace root
   made, so the apps an agent opens are framed and focused; hello's `windowManager` says it runs, which create waits
   on. A program of the user can't join it: root made it, and the user holds no capability there; the same uid may
   still ptrace xfwm4. It and every app `apps.launch` opens get `NO_AT_BRIDGE=1`: the template has at-spi2-core, so GTK's
   accessibility bridge would start an at-spi bus, a socket of the user's at `/work/.cache/at-spi/bus_0` that nothing
   of ours uses. An app also gets no session bus (`DBUS_SESSION_BUS_ADDRESS=disabled:`). Given none, it would start
   one with the template's dbus-launch, and that bus starts gnome-keyring-daemon, a socket of the user's at
   `/work/.cache/keyring-*/control`. The template has no passwd entry
   for 2510, and a session bus closes every connection of a uid it cannot look up, so a desktop's init, still root, first names the
   user `agentrun-tool` (home the computer's, shell `/bin/sh`), as the box image does (`daemon.NameUser`). A window
   manager that ends within a second of its start fails create with its last words. Hello re-checks the
   display on every call, so `connect()` refuses a desktop whose X server has gone (it reads back kind `linux`).

envd runs as root and obeys anyone with the API key, as Daytona's toolbox does, and answers on 49983 (`e2b@2.63.0`
`dist/index.mjs:1213`, `envdPort`) inside the sandbox; the computer's daemon runs as 2510:2510 with no capability in
any set, `no_new_privs` and the seccomp filter, and with `--own-network` it and its programs run in a network namespace
of their own, their loopback alone (see [Init, the socket and the bridge](#init-the-socket-and-the-bridge)): no program
of the computer's user reaches envd. `vendorAgentPorts` declares 49983, which isolation.vendor-agent probes. The X
server runs inside that namespace too, and the daemon reaches it on its socket. envd has no `KillMode` in its unit, so a restart of envd ends every
process in its cgroup, init with it: the computer then answers `gone`, and the caller releases it (a restarted init
would hold an empty process table).

### Capabilities

| Capability | Declared | Why |
| --- | --- | --- |
| `kind` | `desktop` (default) or `linux` | `options.kind`; a desktop's X server is computerd's own |
| `lifetime` | `vendor` | E2B kills the sandbox at its timeout, set to the lifetime; init ends every process at the deadline too |
| `network` | `none`, `open`, `allow` | none: `allowInternetAccess` false and `allowPublicTraffic` false at create, and the daemon's own network namespace; open and a list: `allowInternetAccess` true (`allowPublicTraffic` stays false), and the daemon's own namespace whose one way out is init's egress proxy (public internet only; a list's hosts alone) |
| `vendorAgentPorts` | `[49983]` | envd's port; isolation.vendor-agent checks a program of the computer's user reaches it on neither loopback |
| `networkReadBack` | `false` | the network is probed from inside, the same for every hosted vendor |
| `isolation` | `microvm` | Firecracker |
| `daemon` | `child` | envd is the first process; init is a background command it runs |
| `groups` | `exec`, `files`, `processes`, and on a desktop `screen`, `input.pointer`, `input.keys` | checked against hello on every connect |
| `maxLifetimeMs` | 1 h, up to 24 h | Hobby's cap by default; `options.maxLifetimeMs` up to Pro's 24 h (`index.d.mts:10169-10172`) |
| `release` | `delete` | `Sandbox.kill`; E2B's pause keeps a sandbox, but no release maps to it here |

### Network

E2B can do none: `allowInternetAccess: false`, which E2B documents as `denyOut: ["0.0.0.0/0"]`
(`index.d.mts:10179`), with no allow list, and no public traffic in. Public traffic matters as much as egress: a
sandbox's every port has a URL, `https://<port>-<id>.<domain>` (`index.mjs:1208-1211`), and with public traffic anyone
with that URL reaches whatever listens there, so a computer with no internet could still hand out data. The provider
always sends `allowPublicTraffic: false` (a project's default may be public), and then a request needs the sandbox's
traffic token as a header. `0.0.0.0/0` is IPv4, so for none the probe (`computerd probe`, through the daemon, as on
Modal) also tries IPv4 and IPv6 addresses from inside at create and attach, the same defaults as Modal's (TCP to
`1.1.1.1:443`, `8.8.8.8:443` and `[2606:4700:4700::1111]:443`, DNS over UDP to `1.1.1.1:53/udp` and
`[2606:4700:4700::1111]:53/udp`, or the `probeTargets` option), and refuses the computer if one answers within the 10 s
window (the rule every provider shares: [Network none, read from inside](#network-none-read-from-inside-nothing-answers)).
The probe's `exec.run` is bounded at 30 s (`timeouts.probeMs`), above its longest run, 20 s. Open and an allowlist
go through the egress proxy init starts outside the daemon's programs' network (the shared hosted adapter's, below):
the sandbox is made with internet access, and the programs reach the public internet, or the list's hosts, through
`127.0.0.1:3128` alone. The network is fixed at create: `network(ref, policy)` refuses a change. Since the probe runs inside the
daemon's own network, every target reads `refused` there, whatever E2B's firewall would have done; the firewall facts
below are what a program outside that namespace meets.

E2B's firewall accepts an outbound TCP connection before it decides whether the destination is allowed. E2B's docs
(network/internet-access, "Behavior of blocked TCP connections", read 2026-11-07; the copy read is
`vendor-docs/e2b/docs-network-internet-access.md` in the review evidence) say: "The firewall has to accept the
connection first before it can decide whether the destination is allowed. This means that, from inside the sandbox, a
TCP connection can succeed and report the socket as open even when the destination is denied - no packets actually
reach the destination", and to check for an application-level answer instead; and that this "may change in the
future". `e2b-dev/infra@ff3922213` `packages/orchestrator/pkg/tcpfirewall/handlers.go` shows it: the proxy reads the
hostname from the connection's first bytes, decides, and closes a denied connection without dialing the destination.
E2B documents no stricter setting: `allowInternetAccess: false` is `denyOut 0.0.0.0/0`, and `dnsServers` matters only
with a domain in `allowOut`. Under the shared rule only an answer refuses network none, so such a sandbox is kept, and
create's tripwire (on `onNote`) and attach's `notes` name the accepted targets: `network: none; accepted with no answer (no bytes came back):
1.1.1.1:443, 8.8.8.8:443`. The one live diagnostic (2026-11-07, a tool since removed) read that: every IPv4 target on 443/tcp and 80/tcp accepted
and closed with 0 bytes, no answer on 53/udp, and, in the provider's own probe, no accept from the IPv6 target. UDP
is not proxied: the same firewall drops non-TCP to the user deny set, which `denyOut` fills, in nftables
(`e2b-dev/infra@ff3922213` `packages/orchestrator/pkg/sandbox/network/firewall.go`, `installRules`, rule 5), so the probe's UDP targets get no reply within the 10 s window
and read `refused`, not `accepted`, and are not named in `notes`; a reply from either refuses network none. The provider's
own probe has not yet run its UDP targets live on E2B: the diagnostic's 53/udp checks (3 s each) are the measured read.

The risk that stays is one-way. From inside, the provider cannot prove that an accepted connection's outbound bytes go
nowhere: a path that carries the request out and drops every reply reads the same as E2B's firewall. E2B says no
packets reach the destination, and that this may change. The answered check catches any change that forwards traffic
both ways, since the first byte back refuses network none; it does not catch a one-way leak, and nothing run from
inside can. That is the rule for every provider, confirmed on 11-07, and why every
accept is recorded in words rather than dropped.

### Extend and stream

`extend(ref, ttlMs)` sets E2B's timer to now + `ttlMs` (`Sandbox.setTimeout`, `index.mjs:5529-5541`), reads the end
back, then moves init's own deadline there with `deadline.extend`, and returns the deadline init took. It is never
earlier than the current end, and never past create's time plus the cap, the maximum init was given; a refusal moves
nothing. E2B's timer is asked for whole seconds, rounded down at the cap, so it never passes the cap by this machine's
clock; init's deadline is E2B's end up to the cap. When no whole number of seconds inside the cap reaches the deadline
held now (init's, or E2B's own end as `getInfo` reads it), extend is refused as `limit` and moves nothing, so E2B's
timer is never pulled under it. When init's move fails after E2B's, the error says E2B's timer moved
and init's did not: the programs end at the old deadline, earlier than asked, never later. A provider runs one extend
of a computer at a time, each reading the deadline the one before it left, so a slow, shorter extend never pulls E2B's
timer under a longer one's (two providers extending one computer at once are not ordered). E2B has no call that
changes metadata, so the deadline label stays as create wrote it, and the host reads E2B's own end in its place, up to
the cap, once it is more than 2 s past where create set it (its start plus the timeout create gave, by E2B's clock, to
the second E2B rounds to). `getInfo` reads the moved end; `Sandbox.list` may still show create's (read live 11-14),
so `list()` and `attach()` report the end from `get`, as the adapter reads every listed machine.
Extend never leaves E2B's end inside those 2 s, moving it at least 3 s past create's end, so an extend however short
reads back.

There is no `stream()`: a screen is streamed through agentrun, never through a vendor URL. A URL into an E2B sandbox
that a browser could open needs public traffic, since a private sandbox's URL needs the `e2b-traffic-access-token`
header, which a browser cannot send (E2B docs, network/restrict-public-access). Public traffic opens every port in the
computer to anyone with its address. So the provider takes no `publicStream` option: making one with it throws in
words, whatever its value, and every sandbox is made with public traffic off.

### What the provider does

- `check(spec)` refuses in words, with no call: no template, a lifetime past the cap (the shared `checkLifetime`), a
  network that is not none (open and an allowlist alike), a label in the provider's namespace,
  `cpus`, `memoryMb` or `pids` (a template's size is its own), `user`, `workdir` and any other field.
- `create` waits for the sandbox to run; E2B's create options are not read back. Then the daemon: hello (version,
  `linux`, `amd64`, kind and groups), `/proc/self/status` (uid and gid 1000, no groups, `NoNewPrivs` 1, every
  capability set zero), `/proc/self/cwd` (`/work`), `/proc/self/exe`; and for none, the probe. It never waits for the
  label listing: until the listing shows the new computer, `list()` and a retry read it by its id, and a check after
  create reads it by its id at `listedMs`, keeping one that runs with its labels and deleting any other (the shared
  adapter's rule, as on Daytona). A failure, mismatch or abort at any step kills the sandbox and waits for it to go;
  create never returns ok once its signal has aborted.
- `attach({ id })` or `attach({ labels })` reads the computer from E2B and, for a running computer, the daemon, as at
  create. `image` is the template create was asked for, from its label.
- `list(labels)` asks E2B for the labels with `agentrun.computer=1` (`Sandbox.list`, running and paused sandboxes,
  `index.d.mts:10289`), every page, for the ids: the adapter reads each one by `getInfo`, since the listing may still
  show a killed sandbox or an end from before a timer moved; paused is `stopped`. One deadline, `listMs` (60 s) from
  the call, bounds every page; past it, `list()` is a timeout in words.
- `connect(ref)` refuses a paused computer without connecting, since E2B's connect resumes one; it gives E2B a timeout
  a little under what is left, and E2B moves a running sandbox's timer only to a longer one (`index.d.mts:10250`), so
  connecting never moves the end.
- `release(ref, "delete")` reads the sandbox back to check it is this provider's, then kills it (`index.mjs:5398-5410`;
  a sandbox E2B no longer has is done), both never signalled, so a release whose signal aborted first still kills;
  then it waits through `waitUntil` until `getInfo` answers not found (`index.mjs:5431`), twice running, with pauses doubling from `pollMs` to 5 s, within `goneMs` (120 s) and the caller's
  signal, which ends only this wait.
  `release(ref, "stop")` is refused in words.
- Every SDK call has its own bound and takes the caller's signal; the paginator takes it per page (`Sandbox.list`
  itself takes none, `index.d.mts:10280`).

### Conformance on E2B

```sh
AGENTRUN_COMPUTER_LIVE_E2B=1 COMPUTER_E2B_API_KEY=... pnpm --filter @parcha/agentrun-computer run conformance --provider e2b
```

The conformance module, `dist/conformance/e2b.js`, checks `AGENTRUN_COMPUTER_LIVE_E2B=1` before it reads anything
else, then reads the run's settings (`settingsFromEnv`, below) and builds the provider through `create()` with every
computer capped at 30 minutes, Hobby's plan for conformance
(Hobby caps a sandbox at 1 h; a run that needs more moves to Pro). `conformanceImage()` is `COMPUTER_E2B_TEMPLATE`, else
`desktop` (`base` for kind linux), E2B's stock templates, which conformance keeps since it proves the provider rather
than the box (a run against the box template passes it as `COMPUTER_E2B_TEMPLATE`), and `createDriftedProvider()` uploads a daemon built with Go as `<version>-drift`.
`test/e2b/conformance.e2b.test.mjs` runs the suite with `computerd-fixture` built for linux/amd64, and skips unless the
switch and `COMPUTER_E2B_API_KEY` are both set; `E2B_API_KEY` never counts.

The live sweep is the shared one, `dist/conformance/sweep.js --provider e2b --before <file>` and `--after <file>`
([PROVIDERS.md](PROVIDERS.md), "The live sweep"): it prints `{"swept":n,"gone":m,"stillThere":[ids],"leftAlone":k}`
and reads its settings through the conformance module's `createHost`, with no live switch. A conformance run of E2B
also sweeps its own label through the host at its end (the report's `cleanup.sweep`).

The conformance module's `settingsFromEnv` reads these names, and the sweep reads them through it (`createHost`),
each passed to `create()` as the option in brackets: `COMPUTER_E2B_API_KEY` (`apiKey`, required),
`COMPUTER_E2B_DOMAIN` (`domain`), `COMPUTER_E2B_DAEMON` (`daemonPath`), `COMPUTER_E2B_KIND` (`kind`),
`COMPUTER_E2B_MAX_LIFETIME_MS` (`maxLifetimeMs`, a whole number of ms), `COMPUTER_E2B_USER` (`daemonUser`) and
`COMPUTER_E2B_CONNECT` (`connect`). It refuses while `E2B_SANDBOX_URL` is set in the environment it reads, as the
provider does in `process.env`. `COMPUTER_E2B_PUBLIC_STREAM` is no longer read.

### E2B on dial

With `connect: "dial"` (a server's `e2bConnect` setting; `exec` by default) an E2B sandbox dials the server instead
([PROVIDERS.md](PROVIDERS.md#machines-that-dial-in)): a desktop by default, as on exec, since the box template has
the desktop (`box/install.sh`'s `desktop` step), or kind linux; no Archil mount, and the host has no
exec and no upload. A desktop's launch adds `DISPLAY` and init's `--window-manager` to the boot env; its X server
starts over the socket the sandbox dialed, through `process.start`, and computerd starts xfwm4 once it answers. A dial desktop whose X server has gone is not refused at `connect()`
as on exec: it reads back kind `linux`, and its screen, input, apps and ui calls are refused in words, never sent, until
its hello says `desktop` again. E2B runs a template's start command once, at the template's build, and snapshots it running, so
it never sees a create's env ([docs.e2b.dev/template/start-ready-command](https://docs.e2b.dev/template/start-ready-command)).
So create starts the box template's `agentrun-dial` itself, once, right after `Sandbox.create`: one envd process as
root with the boot env as that process's env alone (never the sandbox's `envs`, which envd gives every process), after
the root-only and session-bus steps the exec path runs before init. It lets go of the process stream once envd has
started it, and the process runs on ([docs.e2b.dev/commands/background](https://docs.e2b.dev/commands/background):
with no command timeout, "the process keeps running after the client disconnects"). Its output goes to
`/run/agentrun-dial.log`, root's alone. The conformance module's `dialKit()` refuses: a dial machine dials the server
that minted its token, so its Core run happens inside the public server's process
(`packages/serve/scripts/dial-conformance.mjs`), never from the CLI. With `COMPUTER_E2B_CONNECT=dial` and no
`COMPUTER_E2B_TEMPLATE`, its run image is the box template, the one that holds `agentrun-dial`.

### What waits for a live run

One live E2B run has been made, the network diagnostic of 2026-11-07 (one sandbox, killed and read back gone); every
other fact above is read from the SDK, envd and the desktop template's source, and the unit tests run against a fake.
A live run must show:

- that a sandbox with no internet access gets no answer from any probe target, IPv6 included (the one diagnostic read
  the IPv6 target refused and every IPv4 one accepted with 0 bytes), and what else `denyOut 0.0.0.0/0` lets through;
- that envd keeps init running once create disconnects, and how long `getInfo` takes to answer not found after a kill;
- that Xvfb starts as uid 1000 in the desktop template, and the screen and input cases pass against it;
- `endAt` against E2B's start plus the timeout, to the second, and how long the listing takes to show a new sandbox.

### Sources

`e2b@2.63.0` (npm, `dist/index.mjs` and `dist/index.d.mts`), `@e2b/desktop@2.5.0` (npm, `dist/index.mjs`),
`e2b-dev/desktop@91f23aca` (`template/template.py`), `e2b-dev/infra@ff3922213`
(`packages/orchestrator/pkg/template/build/core/rootfs/files/envd.service.tpl`,
`packages/envd/internal/services/process/start.go`, `.../process/handler/handler.go:395-420`), and E2B's docs
(network/restrict-public-access and network/internet-access, read 2026-11-07). Each is cited where it is used above and in `src/e2b.ts`.

## Capacity checks

A provider can implement `available({signal, deadline, cpus, memoryGb, size})`. The deadline
is an absolute Unix time in milliseconds. A successful check returns rows for the shapes checked.
An empty `regions_with_capacity` means no supply was observed. A null list means unknown.
A check neither starts nor reserves a machine.

* [Lambda](https://docs.lambda.com/api/cloud) lists every GPU instance type, its whole-instance
  price and available regions in one `GET /instance-types`. A row with `startable: false` is
  visible for discovery only. An omitted flag means the adapter supports the shape. A fresh
  selection can carry over to that start once.
* [Daytona](https://www.daytona.io/docs/en/gpu-sandboxes/#gpu-capacity) exposes on-demand GPU
  availability for `earth` at `GET /organizations/{organizationId}/gpu-capacity`. The provider
  uses `DAYTONA_ORGANIZATION_ID` if configured. Otherwise it reads `organizationId` once per
  provider from `GET /api-keys/current` with the same key. Each check lists every GPU type and
  count with a positive `availableSandboxes[].onDemand` value. Only the snapshot's exact type
  and count can start. Other rows carry `startable: false`. Spot capacity and aggregate GPU
  totals do not determine sandbox availability. This check does not measure remaining quota.
* [Fly](https://community.fly.io/t/regional-capacity-in-machines-api-and-flyctl/24843) supplies
  regional capacity only for the requested shared CPU size via `GET /v1/platform/regions?size=…`. The default
  is two shared CPUs. A sized request checks the smallest supported shape that fits.

## Lambda Cloud

Use a sandbox with provider `lambda` and an explicit GPU request, for example
`{"kind":"sandbox","provider":"lambda","needs":{"gpu":{"type":"H100","count":1}},"wait":false}`.
Set `LAMBDA_API_KEY` for the provider and install the optional `ssh2` package. Allow up to 30 minutes
for startup, within the run's own limit. Read the returned computer id while it is starting.
The provider uses the default Lambda Stack image. Files use the normal computer file operations.

[Lambda Cloud API v1, OpenAPI 1.10.0](https://docs.lambda.com/api/cloud) documents bearer authentication,
the instance type catalog, launch limits and the instance lifecycle. The adapter reads
`GET /instance-types` once and picks a region with capacity. Only an explicit insufficient-capacity
answer permits a second catalog read and one launch in a different region. Requests sharing a key
in this process are spaced a second apart, launches at least twelve seconds apart. The catalog's
`price_cents_per_hour` is for the whole instance. Discovery shows the [published list price](https://lambda.ai/pricing)
and `billing: "per hour, from launch"`. That label gives the rate unit and warns that startup counts
toward the reservation. [Lambda's billing guide](https://docs.lambda.com/on-demand-cloud/billing/)
describes one-minute increments after the instance launches and passes health checks.
The static price and a capacity read are estimates. Neither reserves a machine.

The [launch API](https://docs.lambda.com/api/cloud) accepts one registered SSH key, cloud-init user data
and tags. The provider keeps an Ed25519 login key and each instance's public fingerprint
in the provider store. Use the server's sealed store for SSH across restarts. Direct library
users must supply a persistent `secrets` store for that guarantee. A fresh host key is installed
through [cloud-init ssh_keys](https://docs.cloud-init.io/en/latest/reference/modules.html#ssh).
SSH verifies that key before sending the login. It connects directly to the
[instance IP as ubuntu](https://docs.lambda.com/public-cloud/on-demand/creating-managing-instances/)
on port 22. The server uploads the arm64 daemon for [GH200](https://www.nvidia.com/en-us/data-center/grace-hopper-superchip/)
and amd64 for the other supported types. A port URL works on the server's loopback only.
Send the returned header to that address. The server forwards the request over SSH to the guest's
loopback. The guest relay binds only there, even when the account firewall permits inbound traffic.

Keep the janitor running. It reads every page of [GET /instances](https://docs.lambda.com/api/cloud)
and checks the scoped run hash in the instance name and the run, epoch, deadline, agent and lease tags.
It can list and terminate an instance even after losing the entire local store. Losing the SSH pin
prevents connecting to the computer. Release it and start another. The janitor checks ownership again before
requesting termination. A deadline guard shuts down work inside the instance. **Release the computer
and confirm termination**. Shutting down inside the instance does not end Lambda billing. Only termination does.

## Agent37

```ts
import { providerFor } from "@parcha/agentrun-computer";

// The API key is the caller's to pass (serve's AGENT37_API_KEY); the SSH key is the provider's own unless the caller
// gives one (sshKey, serve's AGENT37_SSH_KEY). ssh2 (1.17.0) is an optional dependency.
const agent37 = await providerFor("agent37", { apiKey, secrets });
const made = await agent37.create({ image: "agent37-base", lifetimeMs: 600_000, network: "none" }, { requestId: "r1#3" });
```

Agent37 runs on the shared machine-host adapter ([PROVIDERS.md](PROVIDERS.md)): `src/agent37.ts` is Agent37's
`MachineHost`, and `src/hosted/provider.ts` does everything that is not Agent37's own (the upload, the install, init's
start, the stdio bridge, the probe, the janitor's extend, idempotent create by the request's name label). An Agent37
computer is an instance made from a workspace template, by default `agent37-base`, Agent37's plain Debian 12. It is
kind `linux`, on type `vm` (a VM with its own kernel, the default) or `default` (Agent37's gVisor sandbox). With
`kind: "desktop"` it is a Linux desktop on `agentrun-box-<recipe hash>`, our public box image registered as a template
of the key's workspace on its first run ([below](#the-desktop-agentrun-box)).

Each named size carries its list price while it runs, which the router reports as `usd_per_hour`. The price comes from
Agent37's published monthly rates: $0.80 per vCPU, $0.70 per GB of memory and $0.08 per GB of disk, divided by 730
hours. The default `cpu-2x4` (2 CPUs, 4 GB, 4 GB disk) is $0.006466 per hour and `cpu-4x32` is $0.037699 per hour. A
sleeping or stopped instance is billed for its disk alone.

### The API key, and the SSH key

`create(options)` takes the workspace's API key as `options.apiKey`, the one key it needs: the provider reads no file
and no environment. REST takes it as `Authorization: Bearer <key>`; the SSH tunnel's edge takes the same key in
`X-Agent37-Key` (npm `agent37@0.4.1` `src/cli.js`, `wsHandshake` and `runTunnel`).

Every command then logs in to the instance's sshd with an SSH key registered on the workspace. By default it is the
provider's own:

- On first use (the first `create` or exec, never at construction) the provider reads `ssh_key` from `options.secrets`,
  the store it is given (`get(name)` and `putIfAbsent(name, value)`, `ProviderSecrets`; its descriptor declares the
  option as `secrets`). With none there, it makes an Ed25519 key with `node:crypto` and hands its private half (PKCS#8
  PEM) to `putIfAbsent`, which keeps it only where no key is and answers the one kept. Of first uses racing on one
  store, in one process or in several, every one takes the key the store kept, and only that key is registered. In one
  process, every provider on the same store shares one making of the key and one registration of it on a workspace.
  Serve's store is the server's sealed one: the row `computer.agent37.ssh_key` in `sealed_keys`, sealed under
  `AGENTRUN_SEAL_KEY` (AES-256-GCM, as every saved key) and written only where no row is (`ON CONFLICT DO NOTHING`), one
  key per server store. Given no store (the conformance module, a caller of the package alone), the key lives in the
  process's memory, one shared by its providers until it exits.
- So a server with no seal key (`AGENTRUN_SEAL_KEY` unset) makes and registers a new key each time it restarts. The
  old one stays on the workspace and counts toward its 20 keys until someone deletes it.
- It registers the public half before its first instance, so the instance has it from boot: `GET /v1/ssh-keys` (which
  echoes no key) matched by fingerprint (`SHA256:`, as `ssh-keygen -l` prints it), else `POST /v1/ssh-keys` with the
  OpenSSH line and the name `agentrun-<first 12 hex of the key's SHA-256>`. A 409 `ssh_key_exists` is a registration
  another made, and taken as done. The registration is listed once per store and workspace in a process; the key is
  reused for every instance.
- Agent37 takes at most 20 keys a workspace, and the 21st POST answers 400 `invalid_request`. A workspace at 20 is
  refused before any instance, code `limit`, in words that name the cap, the `agentrun-…` keys AgentRun registered
  (`DELETE /v1/ssh-keys/{id}`) and `AGENT37_SSH_KEY`. No key is deleted. A 400 to the POST is read as the cap only when
  its words say so or the workspace holds 20 keys when listed again; any other is code `vendor`, in Agent37's words.
- Agent37 hands a new key to instances already running within about two minutes (docs: agents-api/ssh). A login an
  sshd refuses within three minutes of the key's registration is tried again every 2 s within the call's own bound; past
  them, it is `denied`, in words naming the instance, the key's fingerprint and its registration time, and the next call
  lists the workspace's keys again.
- The registration is a note (`onNote`) naming the key by its fingerprint and name. The private half is in no call, note,
  error, label or log.

`options.sshKey` (serve's optional `AGENT37_SSH_KEY`) overrides it: the private half of a key already registered on the
workspace (`POST /v1/ssh-keys`, or `agent37 ssh-keys add`), its contents, never a path. It is used as given, and nothing
is made, stored or registered. A key pasted into Settings comes back on one line (a password field drops line breaks),
so the provider wraps a one-line key's body again before ssh2 reads it. A PKCS#8 key (PEM label `PRIVATE KEY`), which
ssh2 does not read, is converted first: RSA to PKCS#1, EC to SEC1, Ed25519 to OpenSSH's format. Neither key appears in
an error, a note or a label: the sweep's scope names the API key by its sha256 prefix alone.

What this leaves: a key a server made stays registered after that server's store is gone (its seal key changed, or its
store deleted), one more of the workspace's 20, and the next key is made afresh; so does each conformance process's.
Two servers on one store that both make the first key at once can register two; the store keeps one, and the other
stays on the workspace unused.

### The mapping

| MachineHost | Agent37 |
| --- | --- |
| `create` | `POST /v1/instances` with the template, `type`, `region`, the size when the spec asks one, `name` (the adapter's name label), the labels as `metadata`, `network: "deny-all"` (`"allow-all"` for an Archil computer's root, whose own namespace is still loopback-only), `auto_sleep: false` and `public_ports: []`. It answers 201 once the instance runs |
| `get` | `GET /v1/instances/{id}`; 404 is none |
| `list` | `GET /v1/instances`, the whole workspace in one answer (`{ data }`, no paging keys, seen live), matched on the labels here. An answer that says it has more is refused, never read as all |
| `delete` | `DELETE /v1/instances/{id}`, never signalled; a repeat's 404 is done |
| `extend` | `GET`, then `PATCH` of the whole `metadata` with the new deadline label, since a PATCH replaces it |
| `exec` | SSH as root over a binary WebSocket to `wss://{id}-22022.agent37.app/`, one channel per process on the instance's shared connection (below) |
| `errorCode` | the envelope's `error.code` (or a flat `error` string), then the HTTP status; ssh2's `client-authentication` is `denied` |
| `check` | a template name with an optional `@version`; one of Agent37's four shapes; at most 4 CPUs; metadata within 4096 bytes with the provider's own labels (the host's `labels.bytes`; create holds the JSON, quotes and commas too, to it) |

Agent37 has no request id and no unique name, so a retried POST makes a second instance: the adapter lists the name
label and keeps the oldest by `created` (whole seconds; ties go to the lowest id), as it does for every vendor.

### Exec over SSH

Agent37 has no SSH port on the internet: the instance's sshd answers on 22022 inside it, and the edge carries the SSH
stream as binary WebSocket frames. `exec` opens a WebSocket (Node's global one takes `headers`), wraps it as a Duplex
for ssh2's `Client.connect({ sock })`, and runs argv under the shared pid wrapper (`PID_WRAPPER`,
`src/hosted/scripts.ts`), which puts the process's pid and start time first on stderr; the provider takes that line
off. stdout and stderr are the channel's, piped; stdin
is open until `end()`, which the adapter calls at once for a command it gives no input. `wait()` answers at the channel's close with the exit-status, or -1 for an exit by
signal or none; its listeners go on inside ssh2's callback, since one read off the tunnel can hold the open, the exit
and the close together (seen live: a listener added after an `await` missed the exit). `kill()` runs a second command
on the same connection, `pidKill`, that kills the pid and every process under it while it has that start time (a child
that left the process group too). It waits up to 15 s for that command's answer, since the walk for the children can
take seconds on a machine with many processes, then closes the exec's channel, never a connection. A kill with no
answer, or one that may not end a process it found, leaves `killConfirmed()` false: that process may still run, or be
paused. An SSH signal request is not used: ssh2 sends one only
while stdin is open (`ssh2@1.17.0` `lib/Channel.js:237-246`), and it reaches one process, not its children.

Every exec on an instance is a channel on one SSH connection that the provider shares: the daemon's upload, its install,
init's start, the stdio bridge and the live view's watch take one WebSocket and one handshake between them (a tunnel and
its handshake take about 0.35 s over Agent37's edge, seen live). Execs that start together wait for one handshake, each
within its own bound: one with time left when a shared handshake runs out of its opener's opens its own. The connection
opens at the first exec (the four tries below), and a connection that closed or failed is never handed out again; a
channel that fails to open (the connection died under it, or its sshd took no more sessions) is opened once more on a
fresh connection. One connection carries at most 10 channels at once, execs and kills alike, and the next opens a second:
OpenSSH's sshd takes 10 sessions on a connection (`MaxSessions`). A kill's channel goes on any connection with room, since
the pid is the instance's. With no channel left, a connection waits 2 s for the next exec, then ends: an open one
keeps the process alive (ssh2's keepalive timer and the WebSocket's socket), so a process done with its computers exits
at most that late. `delete` ends every connection to the instance at once, a retired one still carrying channels too.

### Capabilities

| Capability | Declared | Why |
| --- | --- | --- |
| `kind` | `linux` or `desktop` | `options.kind`: `linux` (default), or `desktop` with `screen`, `input.pointer` and `input.keys`, on the box template (below) |
| `daemon` | `child` | the image's entrypoint is a template field, not a create field; init is a detached command over SSH |
| `isolation` | `vm` or `gvisor` | `options.type`: `vm` (default) or `default` |
| `lifetime` | `janitor` | Agent37 never ends an instance on its own; init's deadline and the deadline label do, and the run's sweep is the backstop |
| `maxLifetimeMs` | 24 h | the janitor's cap; `options.maxLifetimeMs` sets less |
| `network` | `none`, `open`, `allow` | none: `deny-all` at create, and the daemon's own network namespace; open and a list: `allow-all`, and the daemon's own namespace whose one way out is init's egress proxy (public internet only; a list's hosts alone) |
| `networkReadBack` | `false` | the network is probed from inside, the same for every hosted vendor |
| `vendorAgentPorts` | `[22022, 7681]` | the platform's sshd (root for whoever holds the key) and its web terminal (ttyd), both seen listening on every VM |
| `mount` | `archil` | the run's folder on an Archil disk; `/dev/fuse` is there on both types (live), and the mount needs the box template |
| `release` | `delete` | `DELETE`; no release maps to Agent37's stop here |
| sizes | `cpus`, `memoryMb` | 2/4, 4/8, 4/16 or 4/32 (CPUs/GB); more than 4 CPUs is refused, since Agent37 gives 4 without saying so |

Every instance is made with `auto_sleep: false`: a VM that sleeps wakes cold, its daemon gone. What create sent is not
read back.

### Conformance on Agent37

```sh
AGENTRUN_COMPUTER_LIVE_AGENT37=1 COMPUTER_AGENT37_API_KEY=... \
  pnpm --filter @parcha/agentrun-computer run conformance --provider agent37
```

The conformance module, `dist/conformance/agent37.js`, checks `AGENTRUN_COMPUTER_LIVE_AGENT37=1` first, then reads
`COMPUTER_AGENT37_API_KEY` (`apiKey`, required), `COMPUTER_AGENT37_SSH_KEY` (`sshKey`, optional, the contents of a key
already on the workspace; unset, the run makes its own for its process and registers it, and it stays on the workspace),
`COMPUTER_AGENT37_KIND` (`linux`, the default, or `desktop`), `COMPUTER_AGENT37_TEMPLATE` (the run's image, default
`agent37-base`, or for kind `desktop` the box template `prepareImage()` registers), `COMPUTER_AGENT37_TYPE`, `COMPUTER_AGENT37_REGION`,
`COMPUTER_AGENT37_API_URL`, `COMPUTER_AGENT37_DAEMON` (`daemonPath`), `COMPUTER_AGENT37_MAX_LIFETIME_MS` and
`COMPUTER_AGENT37_USER` (`daemonUser`), never `AGENT37_API_KEY`. Every computer of a run lives at most 30 minutes.
`createDriftedProvider()` uploads a daemon built as `<version>-drift`. The live sweep is the shared one,
`dist/conformance/sweep.js --provider agent37 --before <file>` and `--after <file>`; its scope is the key's workspace.

### Seen live (2026-11-13)

Twelve instances, at most two at once, every one labelled for the sweep and deleted; the workspace listed no instance
after. One fresh VM's tunnel failed to open for the daemon's upload, so a tunnel that fails before its SSH handshake is
opened again (four tries in all, within the call's bound). On type `vm` with `agent37-base`: the POST answered `running` in about 1 s (the provider's whole create,
daemon included, 4 to 8 s); the read-back held `deny-all`, no public port, `auto_sleep: false`, 2 CPUs and 4 GB,
dotted metadata keys and odd values; metadata's cap is 4096 bytes serialized, exactly; commands run as uid 0 on
Debian 12 under the platform's own init; 3 MiB of stdin took half a second over the tunnel; the daemon started, hello
answered with fence `netns`, and its programs ran as 2510 with no capability and no DNS. On type `default` (gVisor,
kernel `4.19.0-gvisor`): root has no `CAP_SYS_ADMIN`, and init made its namespace inside a user namespace of its own
(fence `userns-netns`); the rest as on `vm`. The Archil mount itself is the conformance run's to show, on the box template.

### The desktop: agentrun-box

`create({ kind: "desktop", ... })` (serve builds the descriptor's desktop configuration so) makes a desktop: the
adapter gives init `DISPLAY` and starts `Xvfb :0 -screen 0 1280x800x24 -nolisten tcp` through the daemon as the tool
user (`src/desktop.ts`), as on E2B, so the X server is one process in init's table, in its own network namespace, and
ends with the computer; computerd starts xfwm4 itself once the display answers (init's `--window-manager`), its
session bus out of the user's reach, as on E2B. It starts from the box image the release publishes, `ghcr.io/parcha-ai/agentrun-box:<recipe hash>`
(`box/Dockerfile`: the archil client, the helper, the tool user, FUSE, no sudo, plus Xvfb, xfwm4, and the apps E2B
Desktop has that are cheap to carry, which the `apps` group lists and opens), as a template of the key's own workspace
named `agentrun-box-<recipe hash>`. A sandbox that mounts an Archil disk starts from the same template.

The descriptor says `prepareImage`, so the provider makes that template itself: `prepareImage()` reads
`GET /v1/templates/agentrun-box-<hash>`, and on a 404 registers the public image under that name
(`POST /v1/templates` with `name` and `image_ref`, no build), reporting the wait to `onWait` as a pull. Agent37's POST
answers once the template is usable, which for an image this size takes minutes, so it is bounded at 15 minutes. A 409
is another registration of the same name in flight, and the provider reads the template until it is there. A template
the workspace already has is used as it is, so only a workspace's first run waits. The name carries the recipe's hash
because Agent37 keeps a template's revisions under one name: a changed recipe is a new template, never a new revision
under a run's feet. A refusal (an image Agent37 can't pull, a key it refuses) is the run's error, in Agent37's words.
The hash is `box/recipe.mjs`'s, read from the `box/` folder this package ships, so a server asks for the image its own
release published.

Why not Agent37's own `agent37-ubuntu`, which ships a desktop: its image (`ghcr.io/agent37-platform/ubuntu:2026.10.13c`,
entrypoint `images/vm/ubuntu/entrypoint.sh` of agent37-platform/templates) runs `Xtigervnc :1 ... -ac` as root, with
access control off, and an XFCE session as root on it. Any process in the machine can open that display, so a tool
driving it, or merely connecting to `/tmp/.X11-unix/X1`, could type into root's terminal: the tool user would have a way
to root. It has no Xvfb, no archil client and no helper either, and it is Ubuntu with `sudo` installed. The box image is
also the one an Archil computer needs, so one template serves both.

### Sources

Agent37's docs under `https://www.agent37.com/docs/agents-api/` (instances create, get, list, edit, delete and object;
errors; instance-sizing; vm-instances; instance-network; ssh; templates; custom-image), read 2026-11-13; npm
`agent37@0.4.1` `src/cli.js` (the tunnel); `ssh2@1.17.0` (`lib/client.js`, `lib/Channel.js`, `lib/utils.js`); and
the live runs above.

## Morph

```ts
import { providerFor } from "@parcha/agentrun-computer";

// The key is the caller's to pass (serve's MORPH_API_KEY); ssh2 is an optional dependency.
const morph = await providerFor("morph", { apiKey });
const box = await morph.prepareImage(); // the box image as a snapshot in the key's account
const made = await morph.create({ image: box.value, lifetimeMs: 600_000, network: "none" }, { requestId: "r1#3" });
```

Morph runs on the shared machine-host adapter ([PROVIDERS.md](PROVIDERS.md)): `src/morph.ts` is Morph's `MachineHost`.
A Morph computer is kind `linux`, an instance (a VM) started from a snapshot through Morph's REST API
(`https://cloud.morph.so/api`, `Authorization: Bearer <key>`; OpenAPI at `https://cloud.morph.so/api/openapi.json`).

| MachineHost | Morph |
| --- | --- |
| `create` | `POST /instance` with the snapshot, the labels as metadata, and the lifetime as `ttl_seconds` with `ttl_action: "stop"` |
| `get` | `GET /instance/{id}`: `ready` is running, `pending` and `saving` starting, `paused` stopped, `error` gone |
| `list` | `GET /instance`, the account's every instance; the adapter matches the labels (the `metadata[...]` filter is not used: whether a dotted key survives it is **unverified**) |
| `delete` | `DELETE /instance/{id}`, then this host's SSH connections to it end |
| `extend` | `POST /instance/{id}/ttl`, never past the max-deadline label, its read-back end held to the call's now plus the seconds; then `POST /instance/{id}/metadata` with the deadline label moved |
| `exec` | SSH through the gateway `ssh.cloud.morph.so:22` as `<instance id>` with the instance's own key (`GET /instance/{id}/ssh/key`, PKCS#8, converted to a form ssh2 reads; read once and kept until delete or a refused login); one channel per process on the shared connection, and the shared pid wrapper for `kill` |
| `check` | an image is a snapshot id (`snapshot_...`); a size is the snapshot's, so `cpus` and `memoryMb` are refused |

Morph's REST exec (`POST /instance/{id}/exec`) answers when the command ends, with no stdin, so it is not used. Both
Morph SDKs log in as `<instance id>:<API key>` with any key; this provider does not, since Morph publishes no host key
for its gateway, and a host posing as it would read the account's key out of the username. A public-key login with the
instance's key hands such a host nothing to reuse. Morph has no egress control: network `none`, `open` and a list are
init's. No Archil mount and no desktop yet.

**The box snapshot.** `prepareImage()` answers the snapshot whose digest is `agentrun-box-<recipe hash>` in the key's
account, or builds it once: a base snapshot of `morphvm-minimal` at 2 vCPUs, 4 GiB and 16 GiB of disk (`POST
/snapshot`), an instance from it with a 2 h TTL of its own, `box/install.sh` run as root over SSH, then `POST
/instance/{id}/snapshot` with the digest, and the instance deleted. The box snapshot and its base have no TTL, so
neither expires. A build that fails before it asks for the box snapshot deletes its base as well, so it leaves nothing.
A cancel does the same: the base's and the instance's creates take no cancel signal, only their own time bound, so
their ids are always read and then deleted. `POST /snapshot` answers only once the base is made (78 s at 1 vCPU, 2 GiB
and 8 GiB of disk), so its bound is the build's remaining time. The base carries the label `agentrun-box-build=<name>`,
and a build looks for one by it before it makes one: a ready one is used, a pending one waited for, a failed one
deleted. A base create whose answer is lost (a timeout, a dropped connection, a 5xx) looks again the same way, so the
base Morph made all the same is used, never left. A failed box snapshot, with none other, is refused in words until it
is deleted in the account.

**Unverified** (the lane's live kit settles them): that the gateway takes the instance's key for the user `<instance
id>`; that SSH lands as root; that `morphvm-minimal` has apt and dpkg;
that `/ttl` counts from the call; whether `/metadata` merges or replaces (the whole map is sent); that a deleted instance
answers 404; the arch (amd64) and the guest's sshd port (22); Morph's longest lifetime (24 h is taken) and whether
activity resets a TTL; whether a snapshot needs its base; and whether instances started from one snapshot share the
guest's RNG state and machine id.

### Conformance on Morph

```sh
AGENTRUN_COMPUTER_LIVE_MORPH=1 COMPUTER_MORPH_API_KEY=... \
  pnpm --filter @parcha/agentrun-computer run conformance --provider morph
```

The conformance module, `dist/conformance/morph.js`, checks `AGENTRUN_COMPUTER_LIVE_MORPH=1` first, then reads
`COMPUTER_MORPH_API_KEY` (`apiKey`, required), `COMPUTER_MORPH_SNAPSHOT` (the run's image, default the box snapshot
`prepareImage()` finds or builds), `COMPUTER_MORPH_API_URL`, `COMPUTER_MORPH_DAEMON` (`daemonPath`) and
`COMPUTER_MORPH_MAX_LIFETIME_MS`, never `MORPH_API_KEY`. Every computer of a run lives at most 30 minutes. The live sweep
is the shared one, `dist/conformance/sweep.js --provider morph`; its scope is the key's account.

### Sources

Morph's OpenAPI (`https://cloud.morph.so/api/openapi.json`), its docs (`https://cloud.morph.so/docs/documentation/instances/ttl`),
and its SDKs: `morph-python-sdk` `morphcloud/api.py` (`ssh_connect`) and `morph-typescript-sdk` `src/api.ts` (the
gateway and its login), read 2026-11-16. No live run yet.

## Orgo: Windows and macOS desktops (parked)

Orgo offers its Linux desktop alone, which runs computerd (`src/orgo.ts`). Its Windows and macOS desktops are parked:
the descriptor lists them in `parked` (`ORGO_PARKED`), so `PROVIDERS` offers no configuration of either, Settings →
Computers lists no Windows or macOS image, and an agent whose computer names `windows` or `macos` is refused at its
run's start in words naming the image Orgo offers, `linux`. They do not run computerd either: computerd for Windows and
macOS is CP-8, deferred. `create({ os: "windows" | "macos", apiKey, workspaceId })` still builds an
`OrgoDesktopProvider` (`src/orgo-desktop.ts`) with daemon `none`, for the conformance suite and the tests. It answers
the protocol's methods in process over Orgo's REST API, as the phone harness and Browserbase do. Its spec's image is
`"windows"` (`ORGO_WINDOWS_IMAGE`, Orgo's Windows Server 2019) or `"macos"` (`ORGO_MACOS_IMAGE`): the one the provider was
built for.

The Linux desktop makes one computer per request id. Its Orgo name begins with the request's name,
`computer-<12 hex of sha256(requestId)>`, then the run's hash, the epoch and the deadline (`src/orgo-names.ts`). Before
it makes a computer it lists the workspace's computers and takes the oldest whose name begins with the request's: one
that runs with the same labels, image and sizes (its labels file) is answered, one of another spec or no longer
running is refused `exists`, and one still being made is waited for. Two processes whose creates of one request
both find nothing make two computers, so after Orgo's answer, and again once its computer is up, a create reads the
workspace once more: where an older computer of the request is there (by `created_at`, then id), it deletes its own
and answers the older, and the oldest keeps its own. A caller's signal that aborts one of those reads deletes the
create's own computer (not under that signal) and the create is `aborted`. A name Orgo already holds (two creates in the same second) is
answered the same way. A create whose POST got no answer deletes the computer by that exact name, which can be the
computer another process's create answered through that 409: not covered, and tracked separately (see the browser
providers' gaps below). The parked desktops name each computer at random, so a create retried there makes a second
computer.

- **What each offers.** The protocol groups, by Orgo's calls:
  - `screen`: Orgo's screenshot (`response_format=base64&format=png`). A region is cropped in process. The live view
    polls it about once a second, scaled by Orgo past `maxWidth`.
  - `input.pointer` and `input.keys`: Orgo's click, mouse-move, drag, scroll, type and key calls.
  - `exec`: Orgo's bash call. On Windows that is PowerShell: argv becomes a call operator over single-quoted words,
    and the exit code is `$LASTEXITCODE`. On macOS it is the shell, every word quoted. argv is never a shell string.
  - `files`, Windows only: one PowerShell script whose request is base64 JSON. A write over 96 KiB is uploaded first
    (Orgo's `/files/upload` with `destPath`).
  - No `processes`: Orgo runs a command and waits for it. No `tar`, and no mount.
  - Network `open`, never read back from inside: Orgo has no egress control, and no daemon runs in the computer to
    hold its programs to loopback, so the provider cannot prove `none`.
- **What Orgo's API cannot do is refused in words, and a refused batch runs nothing:**
  - on Windows, a triple click, keys held during a click, a drag of more than two points, a sideways or pixel
    scroll, and `hold`;
  - on macOS, a right-button double click or drag;
  - `+` as a key, since it joins Orgo's combinations.
- **Scrolling.** Each Windows or macOS connection accepts up to 100 scroll calls across running and queued
  batches. Each call covers up to 50 wheel clicks. A 120-click scroll uses three calls. If a batch would exceed
  the limit, it returns `limit` with `done: 0`. Wait for earlier input to finish or split the batch.
- **down and up.** Orgo has no separate press and release. A `down` is held in the client, across batches as the
  protocol says. Its `up` becomes one click (the pointer did not move) or one drag (from where it went down). A batch
  that fails releases a press it holds.
- **The cursor.** The live view's frames carry the place the client last moved the pointer to (`cursor`), and a move is
  a new frame even when Orgo's screenshot leaves the cursor out.
- **Lifetime.** The name carries the run, the epoch and the deadline, as the Linux desktop's does (`src/orgo-names.ts`),
  and the janitor ends a computer by it. On Windows, Orgo's `ends_in_hours` is the backstop. A Mac has no Orgo end.
  The other labels are a file the provider writes in the computer (`C:\ProgramData\agentrun\labels.json`,
  `/Users/Shared/agentrun/labels.json`). A program in the computer can change that file, so list, the janitor and
  the takeover trust the name, which only the key can change.
- **attach** reports who the programs run as. On Windows that is `0:0` for a member of the Administrators group,
  since it can do what a root can, and is said as it is.
- **Idle suspension.** Nothing runs in a computer Orgo does not read `running`: any action wakes a suspended one.
  `list` reads the labels file of a running computer alone, and attach, connect and extend refuse the others in words.
- **Release** deletes. A Mac Orgo manages answers 409 to a delete. That is refused in Orgo's words, and the Mac is
  left.
- **Conformance.** `COMPUTER_ORGO_OS=windows` (or `macos`) with `--kind desktop` runs the desktop's cases:
  - The Windows fixture is a PowerShell script this package carries (`src/conformance/windows-fixture.ts`): the same
    window as `computerd-fixture`, started with `Start-Process` through exec and files.
  - The cases written for Linux (exec's and files' POSIX programs and paths) are skipped in words (`caseOs`).
  - The live run needs Orgo's Scale plan or a Windows computer bought on the plan; the macOS run needs Orgo's Mac
    access.

### An agent's own computer on Orgo (persistence)

The Linux desktop declares `capabilities().persistence` (`{ keepsState: true, resume: true }`) and takes
`spec.owner: { agent }` with no `lifetimeMs`: a computer that belongs to the agent and outlives the run (see
"Persistent computers: an agent's own"). The Windows desktop's code declares it too, without resume; a Mac declares
none.

- **Its name** is `computer-<hex>-o<the owner's hash>`, with no run, epoch or deadline, and it has no Orgo end.
- **Its labels live in a ledger.** Orgo holds no labels, and a detached computer is never woken to read its labels
  file, so the provider keeps an agent's computer's labels (the owner's, the claim's run and epoch) and when it was
  detached in a ledger: the `ledger` option, which Orgo's descriptor declares, so serve passes its computer ledger and
  they outlive a restart. Without one it is kept in memory. `list` reads them with nothing run inside, and gives
  `owned`, `owner`, `detachedAt`, and `deadline` undefined. A ledger has `put`, `get`, `list`, `remove` and `swap`:
  `swap(was, entry)` writes entry only while the kept entry is still `was` as read (a compare-and-set; serve's is one
  SQL statement), and says whether it did.
- **No entry, no labels.** An agent's computer with no ledger entry is listed `owned` with no labels and no owner, to
  an unfiltered list alone. The janitor can't read its owner, so it keeps it. Attach and detach refuse it in words,
  and nothing reads its labels file instead: release it with delete.
- **`release(ref, "detach")`** is for an agent's computer alone; a run's computer refuses it and runs on:
  - Linux: Orgo's suspend saves memory and disk, and computerd init with them. `persistence.resume` is true.
  - Windows: Orgo's stop archives its disk (files, apps and settings, not memory), and it reads `frozen`. `resume` is
    false.
  - macOS declares no persistence: Orgo stops no Mac, so `check()` refuses an owner.
- **`attach({ id }, { claim })`** from a later run starts or resumes it first: attaching an agent's computer is asking
  for it. A run's computer that isn't running is still never woken, and is never taken under a claim. Under a claim
  the computer carries the claim's run and epoch, in the ledger and its labels file. A claim of the same run below
  the epoch it carries is refused as fenced, and nothing changes. An attach that started or resumed the computer and
  then fails a check stops or suspends it again, as it was found. One rule keeps attaches, detaches and deletes apart:
  each takes the ledger entry with a busy marker (`swap`) before anything is done to the computer, and every other is
  refused (busy) until it is settled. The holder renews the marker with `swap` right before each step that wakes,
  stops, suspends or replaces what runs in the computer (a put-back, a daemon's replacement, its labels file written
  after a wake), and only the holder settles the entry, each write a `swap` from the entry it last wrote. A holder
  whose `swap` finds the entry changed (its marker went stale past 15 minutes and another took it, or it was removed)
  does nothing more to the computer, and its attach or detach answers an error, never ok. So of two attaches of one
  run racing, the lower epoch is refused however they interleave, and an older attach never ends the programs or
  sleep of a newer one. One provider's attaches and detaches of a computer take turns. Its read-back spec carries
  `owner`.
- **`release(ref, "delete", { claim })`** deletes an agent's computer only while its ledger entry carries exactly that
  claim's run and epoch and nobody holds it busy; otherwise it is refused in words (fenced, or busy) and runs on. A
  claim that made a computer and then lost the agent's hold deletes it this way, so a later claim that found and took
  it keeps it. A run's computer refuses a delete under a claim.
- **Init on Linux.** An owned computer's init ends its programs at its deadline, `maxLifetimeMs` out, and has no
  most in practice: each attach moves the deadline `maxLifetimeMs` out again (`deadline.extend`). A desktop left
  detached past that, or whose daemon is another version (the package was upgraded meanwhile), gets its daemon
  installed again at its next attach: the old init is stopped by its process, then every step create takes, the disk
  kept, and the attach notes say the daemon was replaced and why. A run's computer is refused instead. `extend`
  refuses an owned computer: it has no janitor's deadline to move.

## Browsers: Browserbase and Kernel

A browser is a computer of kind `browser`: a vendor's browser session that answers CDP. No computerd runs (daemon
`none`): the provider answers hello and ping itself, from the vendor's API, and refuses any other method in words, since
a browser is driven over CDP. `connect(ref)` reads the browser first (one that has ended, or that the vendor no longer
knows though its URL is held, is `gone`), then gives a connection whose `cdp.url` is the vendor's signed CDP URL, which a
driver dials; `stream(ref)` gives the vendor's live view. Both URLs are secrets: they are held in memory (a `UrlStore`)
and are never in a ref, a list, an error's words or a report. `client` stays a `ComputerClient`, so every caller of
`connect` reads a browser's connection as it reads any other.

| | Browserbase (`browserbase.ts`) | Kernel (`kernel.ts`) |
| --- | --- | --- |
| a computer is | a session (`POST /v1/sessions`, `keepAlive: true`) | a browser (`POST /browsers`) |
| labels ride | the session's `userMetadata`, each key's dots written as `_` (Browserbase refuses a dot in a metadata key), so a label key is letters, digits and dots | the browser's `tags` |
| lifetime | the session's `timeout`, 60 s to 6 h, wall clock | `timeout_seconds`, 10 s to 72 h, an idle timeout: no wall clock, so list reads no deadline |
| groups (the descriptor's `capabilities`) | `cdp`, `stream` | `cdp`, `stream` |
| test connection | one `GET /v1/sessions?status=RUNNING` | one `GET /browsers?status=active` page |
| release | `REQUEST_RELEASE`, then read back until it is no longer `RUNNING` or `PENDING` | `DELETE`, then read back until 404 or `deleted_at` |
| options | `apiKey`, `projectId`, `apiUrl`, `fetch` | `apiKey`, `apiUrl`, `fetch` |
| conformance reads | `COMPUTER_BROWSERBASE_API_KEY`, `COMPUTER_BROWSERBASE_PROJECT_ID`, `COMPUTER_BROWSERBASE_API_URL` | `COMPUTER_KERNEL_API_KEY`, `COMPUTER_KERNEL_API_URL` |

Both declare `lifetime: "vendor"`, `network: ["open"]`, `isolation: "vm"`, `release: ["delete"]`, and no `extend`
(neither vendor moves a running session's timeout). Neither declares the `downloads` group yet: the kind registry's
entry does not, so Browserbase's downloads are read through its `downloads` member (below). `check()` refuses an image
other than `chromium`, a lifetime past the cap, a network other than open, any size, user, workdir or mount, and a
browser option the provider does not declare (below), before a vendor call. `list` and attach by
labels take at least one label (a vendor account holds sessions no provider made), ask the vendor by status and by the
first label a query carries as it is, and match every label themselves. They show every browser that has not ended:
Browserbase's `RUNNING` and `PENDING`, Kernel's `status=all` with the deleted dropped (Kernel's filter takes one value,
and `active` may leave out a browser still starting). A release is idempotent: one already ended or
unknown to the vendor is released.

A browser session's own options ride the spec, `spec.browser`: `viewport`, `profile: { pointer, save }` (a saved
profile the session opens, and whether it writes back to it), `stealth` and `headless`. `capabilities().browser`
declares what a provider's sessions offer: `timeout` (`"wall-clock"` or `"inactivity"`), `profiles: { settleMs }` (how
long after a saving session ends the vendor may still write the profile back), `stealth`, `headless`, and
`downloads: { path }` (the folder a driver points `Browser.setDownloadBehavior` at). An option asks for a declared
feature or is refused in words; a flag set `false` asks for nothing; a viewport needs no feature. No browser loads an
extension: the driver is raw CDP, with nothing loaded into Chrome. `isBrowserProvider(p)` is true for a provider of
kind browser that declares them.

| | Browserbase | Kernel | Local Chrome |
| --- | --- | --- | --- |
| `capabilities().browser` | wall-clock, `stealth`, `profiles` (settle 10 s, its descriptor's `profiles`), `downloads` (`downloads/`) | inactivity, `headless`, `profiles` (settle 0) | wall-clock |
| `viewport` | `browserSettings.viewport` | `viewport` | the window's size |
| `stealth` | `browserSettings.verified` and `solveCaptchas` (the solver is off otherwise: Browserbase's default is on) | not declared (Kernel's stealth brings a proxy nothing prices yet) | not declared |
| `profile` | a context: `browserSettings.context { id, persist }` | a profile by name: `profile { name, save_changes }`, made first if Kernel does not know it | not declared |
| `profiles { create, remove }` | `POST /v1/contexts`, `DELETE /v1/contexts/{id}` | `POST /profiles` under a random name (the pointer), `DELETE /profiles/{name}` | none |
| `downloads { list, read }` | `GET /v1/downloads?sessionId=` (paged), `GET /v1/downloads/{id}`, cut at `maxBytes` | none | none |
| `sessionUsage(ref)` | `GET /v1/sessions/{id}`: its `startedAt`, `endedAt` and `proxyBytes` | none | none |

`sessionUsage(ref)` is the vendor's own record of a session, for a host that reconciles its own measure of a session's
time with the vendor's bill: `{ startedAt, endedAt, proxyBytes }`, each null where the vendor's answer does not hold a
well-formed one (a session still running has no end), never a zero in its place; undefined for a session the vendor
does not know. A host reads it once, when it lets the session go.

A pointer is a capability: whoever holds it opens the profile, so no error's words carry one.

A vendor call is one request, never retried where a retry could open a second paid browser, and a failure names the
call and the HTTP status alone, never the vendor's words. The calls are the provider's own, over `fetch` (a test passes
its own `fetch`). A thrown error rides the failure as a hidden cause (`causeOf(result)`), not enumerable, so it is in no
JSON.

Each create writes one more label beside the spec's, `agentrun.create` (`CREATE_LABEL`), whose value is the request's
name, `computer-<12 hex of sha256(requestId)>`. Before it makes a browser, create lists the running and starting
browsers with that label: one with the spec's labels is answered, so a retried create, in this process or another,
makes no second browser, and one with other labels is refused `exists`; where it finds several, it takes the oldest (by
the time the vendor made each, then id). Two processes whose creates of one request both find nothing make two
browsers, so after the vendor's answer a create lists the label again: where an older browser of the request is
there, it releases its own and answers the older, refused `exists` when the older has ended by then, and the oldest
keeps its own. A caller's signal that aborts that listing releases the create's own browser (not under that signal)
and the create is `aborted`. The browser's own options (viewport, stealth, profile) are not read back from the vendor, so a create
from another process compares the labels alone. A browser released here, or one this provider answered that the vendor
has ended on its own (its timeout), leaves its request refused `exists`: the provider keeps each request's browser id. A create whose outcome is unknown (its reply lost, cut short, answered 5xx or with no browser, or the caller's signal
aborted it) never sends a second create: each POST also writes `agentrun.attempt` (`ATTEMPT_LABEL`), a random value of
its own, and a lost create finds the browsers carrying its attempt label as list does, in every state not ended, under
a signal of its own, releases each under it, and its failure says so; that request is then refused `exists`. Every
release a create runs for itself (this one, the newer browser's, the one after an abort, and that of a browser the
vendor made with no usable CDP URL) is bounded by the
provider's `cleanupMs` option (default `RECOVER_MS`, 30 s), never by the caller's signal: one that does not finish in
time fails the create in words that say the browser may still be running, and a retry is answered as above, never
stuck behind it. Another create's browser of the same request, even one another process answered, carries another attempt
label and is left running. A lost create's own browser is left for another create's converge when it is the oldest of
the request's that runs and the request's browsers, ended ones included, hold a newer one: only another create made
that one, and its converge may answer the older. A converge that answers the older releases its own first, so once a
newer browser has ended, the lost create's is left running for that create, at once when the first read shows it.
Otherwise the request's browsers are read again, every 2 s for up to half of `cleanupMs` (once at least, and sooner
when that half is under 2 s). While every newer one still runs, no converge has answered it (each such create kept its
own), and at the end it is released. On the first read as on every later one, a newer one that has ended counts before
an older one that runs, since a converge whose list missed the older may have answered it. That keeps one held by none
too: where three creates of a request ran, the newest's converge may have answered the oldest and ended its own, and
the lost create's, the middle one, is held by none; its failure says that an older one still runs.
A first read that fails or misses the lost create's browser, or a last read again that fails or misses it or every
newer one, says nothing of who holds it and leaves it running (a read again before the last is followed by the next,
which decides); a first read that fails or misses it is tried again within the same half before that. The search's own retries, for a vendor that lists a browser late, wait within that
half too, so the release keeps the other half.
Browserbase is asked status by status in a session's own order (pending, then running, then the ended ones), so a
session that moves on while a list runs is found in a later answer, never missed, and one found in two answers reads as
the later one says; Kernel answers every state in one paged list, and a browser listed twice reads as deleted once
either row says so. A newer browser that ended for another reason reads the same as one a converge released: its create was aborted
while it listed the request, or released its own and then failed (its release reported a failure, or its read of the
older failed), or its own reply was lost too and its recovery released it. Nothing on the vendor tells those apart, so
there the lost create's browser runs to the vendor's lifetime: on Browserbase its `timeout`, up to the run's lifetime
and at most 6 h; on Kernel its idle timeout, at most 72 h. One kept because the request could not be read runs as long.
The create's failure says so. A browser that carries a run's labels (`runLabels`) is released sooner, when the run's
claim lets the run go (`releaseUnheld`, which serve runs at a run's end, stop and park).
Where a read shows the lost create's browser is the request's only one, it is released. A 4xx refusal made nothing, so nothing is looked for. Both labels are the provider's own: `check()` refuses
them in a spec, and no list or attach shows them.

Three gaps are not covered, and are tracked separately. A lost create whose browser is the request's only one releases
it even when another process's create answered it by its lookup, or when the lost create read the request before the
other create's POST landed and that create's converge answered it: nothing on the vendor says so, and that create
holds a browser that has ended. The same holds when a converge lists the lost create's browser running just before the
lost create's last read again and ends its own just after: the lost create releases it, and that create's read of it
most often finds it ended and fails the request. Nor does a newer browser that still runs prove that nothing answered
the lost create's: another create's lookup answers the request's oldest without a converge and ends nothing, so a
lookup that lists the lost create's browser while a newer one runs answers it, and the lost create's last read again
still finds every newer one running and releases it; nothing on the vendor tells that lookup apart. The lookup's caller
then holds a browser that has ended: a pi-browser host's next call finds it ended and opens a fresh session, losing one
call and the page state, and a call with effects that was under way may report `possibly_effected`. On Orgo, a create whose POST got no answer deletes the computer by its exact name; that
name can be the computer another process's create answered through Orgo's 409 (name in use), which then holds a
deleted computer.

The conformance CLI runs the browser case set for a provider of kind browser: the health cases, then `browser.*`
(check past the cap, attach by id and by labels, list, CDP `Browser.getVersion` and `Runtime.evaluate` on a `data:`
page, the live view, and release last). Every case but the first shares the run's one browser, so a live run costs one
session.

```sh
AGENTRUN_COMPUTER_LIVE_BROWSERBASE=1 COMPUTER_BROWSERBASE_API_KEY=... COMPUTER_BROWSERBASE_PROJECT_ID=... \
  pnpm --filter @parcha/agentrun-computer run conformance --provider browserbase
AGENTRUN_COMPUTER_LIVE_KERNEL=1 COMPUTER_KERNEL_API_KEY=... \
  pnpm --filter @parcha/agentrun-computer run conformance --provider kernel
```

## A local browser: this machine's Chrome, no keys

The `local-chrome` provider (Local Chrome, `local-chrome.ts`) is a computer of kind `browser` that is the Chrome or Chromium
on the machine AgentRun runs on. No vendor, no key, nothing billed.

```ts
import { LocalBrowserProvider } from "@parcha/agentrun-computer/local-chrome";

const local = new LocalBrowserProvider({ env: { PATH: process.env.PATH } }); // or { executablePath: "/usr/bin/chromium" }
const made = await local.create({ image: "chromium", lifetimeMs: 30 * 60_000, network: "open" }, { requestId: "r1#3" });
const connected = await local.connect(made.value); // connected.value.cdp.url: ws://127.0.0.1:<port>/devtools/browser/<id>
await local.release(made.value, "delete");
```

Each computer is one Chrome with a throwaway profile and a debugging port Chrome picks on 127.0.0.1. It runs
headless by default. `headed: true` shows the window, for a person watching on this machine. `create()` returns
once `/json/version` answers on that port. `connect()` hands over the DevTools URL. `release("delete")` ends Chrome and
removes its profile and every other file of it. `list()` and attach by labels find the provider's own browsers by
`browser.json` in each browser's directory under the root (default `<tmpdir>/agentrun-local-browser-<uid>`, made 0700,
refused when another user can write it). That file holds the labels and the deadline.

A browser's id, and its directory's name, is its request's name, `computer-<12 hex of sha256(requestId)>`, and create
makes that directory with `mkdir`, which one create alone wins, then writes `claim.json` in it (its process's pid and
the time) before `browser.json`. A create that finds the directory there already, in this process or another on the
same root, answers that browser once its Chrome answers, when its labels and network are the ones asked; one of another
spec, past its deadline or whose supervisor has ended is refused `exists`. A directory with no `browser.json` whose
claim names a process that is gone, or that is older than a create takes (the directory's own time where there is no
claim), is a create that crashed: refused `exists` at once ("an earlier create of this request did not finish: create
with a new request id"), never waited on past a create's time. A browser released
here, or one this provider made that ended on its own (its deadline removed its directory), leaves its request refused
`exists`.

Lifetime: each browser runs under a supervisor of its own (`local-supervisor.ts`), a small detached Node process. It
ends Chrome and removes its files at the deadline, on release, or when Chrome exits, whatever became of the process
that made the browser. So a run that crashes leaves no Chrome behind once its deadline passes. `list()` reads the
deadline, so the janitor's `sweep` also ends a browser whose supervisor was killed (`lifetime: "janitor"`). The cap is
24 h.

Finding Chrome: the `executablePath` option, else `PI_BROWSER_CHROME` or `CHROME_PATH` in the `env` option, else the
first `google-chrome`, `google-chrome-stable`, `chromium` or `chromium-browser` on that env's `PATH`, else the usual
install places. The library reads no environment of its own: the host passes `env`. Of it, the supervisor and the Chrome
it starts, and `testConnection()`'s Chrome, hold the names Chrome reads (`CHROME_ENV_NAMES`: PATH, HOME, TMPDIR, the
locale, the display and `XAUTHORITY`, the XDG directories, fontconfig's files, the session bus, `CHROME_DEVEL_SANDBOX`)
and nothing else, so no key the host holds reaches Chrome; serve passes its own values of these (the descriptor's
`hostEnv`). With none found, `check()`,
`create()` and `testConnection()` say what to install and which setting names one. `testConnection()` starts the Chrome
once, headless on a blank page with a proxy that reaches nothing, to prove it starts here with its sandbox on. It
keeps nothing.

The fence and the sandbox are PR #1718's:

- Chrome's own sandbox is always on. A start as root is refused (Chrome refuses root with its sandbox on), and so is a
  Chrome that cannot start its sandbox here, in words that name the fix (an AppArmor profile on Ubuntu 23.10 and later,
  or Chrome's setuid helper). Nothing retries without the sandbox.
- Every request Chrome makes goes through the browser's egress proxy, the same one Docker's computers use
  (`docker/egress-proxy.ts`). A spec's `network` is `"open"` (no list) or `{ allow: [names and CIDRs] }`. With a list,
  the proxy reaches only those hosts, on ports 80 and 443, and refuses any other host by name before its lookup. A
  CIDR that covers a refused range (loopback, private) is refused at `check()`. The proxy reaches public addresses only, each checked after its lookup:
  this machine's loopback, private networks, link-local and a cloud's metadata address (169.254.169.254) are
  refused. Chrome is started with `--proxy-bypass-list=<-loopback>`, so loopback goes through the proxy too. Its
  `--host-resolver-rules=MAP <proxy> <proxy>, MAP * ~NOTFOUND` means Chrome resolves no name itself, so a request
  sent around the proxy reaches nothing. QUIC is off (`--disable-quic`), and WebRTC sends no UDP
  (`--webrtc-ip-handling-policy=disable_non_proxied_udp`). The proxy and its relay live in the supervisor, so the fence
  holds for a browser driven from another process, and a browser whose supervisor is gone reaches nothing.

Capabilities: `network: ["open", "allow"]` (public addresses, or a list's hosts among them), `isolation: "host"`,
`daemon: "none"`, groups `cdp` only (no live view: run it headed to watch), `release: ["delete"]`, no mount, and
`browser: { timeout: "wall-clock" }`: `spec.browser.viewport` sizes its window, and it takes no other session option.

Known limits, so it is for local and development use:

- The debugging port has no auth. Any process on this machine that finds the port can drive the browser, read its
  pages and cookies, and navigate it. The port is on 127.0.0.1 only, and it is random per browser.
- Chrome runs as the user AgentRun runs as, on this host. Chrome's sandbox is the only isolation between a page and
  the machine. The fence keeps the browser off this machine's services and private networks, but the browser
  process itself is not in a container or a VM.
- The page cannot reach this machine's services, but the supervisor's relay port on 127.0.0.1 is reachable by local
  processes. Through it they reach public addresses, which they can reach anyway.
- No proxy of your own, no extensions, no saved profiles: each browser starts from an empty profile that goes with it.

Driving it: pi-browser's raw-CDP driver (`@parcha/pi-browser/driver/cdp`) drives this browser, as it drives the vendor
browsers, with the `snapshot` and `run` actions and nothing loaded into Chrome. `run` code is refused; navigation is a
`goto` action. Its snapshot does not read a frame another site runs in its own
process (a cross-origin iframe). The snapshot names each frame it left out, so an agent knows the page has more.

The conformance module starts a real Chrome, so it waits for its switch:

```sh
AGENTRUN_COMPUTER_LIVE_LOCAL_CHROME=1 [COMPUTER_LOCAL_CHROME_PATH=/usr/bin/chromium] \
  pnpm --filter @parcha/agentrun-computer run conformance --provider local-chrome --kind browser
```

## A browser in a sandbox of its own: only the hosts you list

`browser/Dockerfile` builds an image that runs one Chromium in a sandbox and lets it reach only the hosts it is given. Its
programs are this package's own (`src/listed-browser`). The [`archil-browser` provider](#in-an-archil-sandbox-the-archil-browser-provider)
runs it in an Archil sandbox. Anywhere else, you make the sandbox, start the browser in it and delete the sandbox.

Build it from this repository's root, after `pnpm run build`. The tag is the recipe's hash, so a changed recipe is a new image:

```sh
docker build -t "agentrun-browser:$(node packages/computer/browser/recipe.mjs)" -f packages/computer/browser/Dockerfile packages/computer
```

A plain Debian 13 sandbox takes the same build: unpack the files `node packages/computer/browser/recipe.mjs files` lists,
then run `sh browser/install.sh` as root.

Start the browser once, as root, with its settings on stdin. Give the command's full path: a sandbox may run commands with a
`PATH` that leaves out `/usr/local`.

```sh
/usr/local/sbin/agentrun-browser start < settings.json
```

```json
{
  "only": [{ "host": "example.com", "addresses": ["93.184.215.14"] }],
  "secret": "<43 to 128 base64url characters, new for each browser>",
  "deadline": "2030-01-01T00:30:00Z",
  "window": { "width": 1280, "height": 800 }
}
```

- `only`: 1 to 64 exact host names, each with the public addresses you looked up for it. The browser reaches them over
  HTTPS on port 443 only. The sandbox resolves no name itself.
- `deadline`: when the browser ends, at most a day from now.
- `window`: optional. The size of the page, in pixels, 1280x800 if you leave it out. A tab in a window of its own has another size.

It prints one line. `{"ready":true,"port":8722}` means the browser runs until its deadline. `{"failed":"..."}` says why it
does not, with exit code 1. Settings with a wrong value or an unknown field are refused before anything starts.

To drive it, open a WebSocket to `/devtools/browser` on that port and send the secret in the header
`x-agentrun-browser-secret`. A client without the secret gets 401 and learns nothing else. The port speaks plain HTTP, so
publish it only through your vendor's TLS address, with the vendor's own token too.

What holds inside the sandbox:

- The gate runs as a user of its own. It holds the only way out (the egress proxy of
  [the local browser](#a-local-browser-this-machines-chrome-no-keys), with your list) and the only way in (the relay with the secret).
- Chromium runs as another user, with its own sandbox on. Chromium's user can't read the secret, the gate's files or its
  memory.
- Neither user has a capability in your sandbox or can gain one. `/proc` shows `CAP_SYS_ADMIN` on one process, a Chromium
  zygote. That is Chromium's own sandbox at work: the capability counts only inside a user namespace which that sandbox
  made, and which holds no user but Chromium's.
- The supervisor ends the gate first, then every process of Chromium's user, at the deadline, on SIGTERM, or when either
  ends.
- A sandbox takes one browser in its life. A second start is refused, so nothing a page left behind reaches another browser.

What it needs from you:

- **Set the same list in the sandbox's own network rule**, before you start the browser. A page that breaks out of
  Chromium can reach Chromium's DevTools inside the sandbox, and can open a connection that does not go through the proxy.
  Only a rule outside the sandbox stops that connection.
- **A kernel that lets a user make a user namespace**, which Chromium's own sandbox is built on. A start without it is
  refused, never made with the sandbox off. Docker's default seccomp profile does not let one.
- **A new image for each Chromium security release.** Move the snapshot instant in `browser/install.sh`.

### In an Archil sandbox: the archil-browser provider

`src/archil-browser.ts`, provider id `archil-browser`, makes one Archil sandbox for each browser, and deletes it at the
release. It needs the optional `disk` package, as [Archil's sandboxes](#archil) do.

```ts
import { providerFor } from "@parcha/agentrun-computer";

const browsers = await providerFor("archil-browser", { apiKey, region: "aws-us-east-1" }); // serve passes ARCHIL_API_KEY and archilRegion
const made = await browsers.create({ image: "chromium", lifetimeMs: 30 * 60_000, network: { allow: ["app.example.com"] } }, { requestId: "r1#3" });
const connected = await browsers.connect(made.value); // connected.value.cdp: { url, headers, maxMessageBytes }
await browsers.release(made.value, "delete");
```

- **A list, always.** `network` is `{ allow: [...] }`: 1 to 64 exact host names, reached over HTTPS on port 443. `open`,
  `none`, a wildcard and an address are refused by `check()`. The list can't change afterwards.
- **The list holds twice.** It is Archil's outbound rule, outside the sandbox, and the browser's own proxy, inside it. The
  create answers once Archil reads that rule back exactly. Otherwise it deletes the sandbox and fails. `attach` and
  `connect` read the rule again, and refuse a browser whose rule is not its list.
- **Each host needs a public IPv4 address**, looked up on your machine at the create. A host without one fails the create.
- **The way in has two locks**: Archil's own token for the port, and the image's secret. Both are headers in
  `connect()`'s `cdp.headers`, never in the URL. The secret is derived from your API key and the sandbox's id, so any process
  that holds the key can connect, and nothing stores it.
- **The longest message is 32 MiB** (`cdp.maxMessageBytes`). Give it to your driver, so that a page can't fill its memory.
- **Its end.** `lifetimeMs` is 1 minute to 6 hours. Archil deletes the sandbox at that deadline, even if your process has died.
- **Size**: 1 vCPU and 2 GiB, which Archil bills by the second.
- **The image** is `ghcr.io/parcha-ai/agentrun-browser:<recipe hash>`. To use your own, pass `image`, a public OCI image
  built from `browser/Dockerfile`.
- **Not declared**: saved profiles, stealth, downloads, a live view.

No setting can give a browser a list, so its descriptor says it gives no agent a browser (`unserved`). Settings does not
list it, `auto` never picks it, and an agent that names it is refused. A host that calls the package makes one as above.

The conformance run makes one real, billed sandbox. Its browser may reach `example.com` alone:

```sh
AGENTRUN_COMPUTER_LIVE_ARCHIL_BROWSER=1 COMPUTER_ARCHIL_BROWSER_API_KEY=... COMPUTER_ARCHIL_BROWSER_REGION=aws-us-east-1 \
  pnpm --filter @parcha/agentrun-computer run conformance --provider archil-browser
```

## Phone harness (the phone kind)

```ts
import { providerFor } from "@parcha/agentrun-computer";

const phones = await providerFor("phone-harness", { apiKey }); // serve passes PHONE_HARNESS_API_KEY
const made = await phones.create({ image: "android", lifetimeMs: 10 * 60_000, network: "open", labels: { run } }, { requestId: "r1#3" });
```

`src/phone-harness.ts`, provider id `phone-harness`, rents a temporary cloud Android emulator from the phone harness
(phone-harness.com). The phone harness bills it at 5 cents a minute from the account's credit. A cloud iPhone (driven by
the API's control URL) is a later change: `platform: "ios"` is refused in words.

- **Apps.** `apks: [{ path, sha256 }]`, else `env.PHONE_HARNESS_APKS` (its descriptor's hostEnv, a comma list of
  `<absolute path>@sha256:<hex>`), names APK files on this machine that each phone installs (`pm install -r`) before
  phoned starts, once per phone. A file not there, or whose bytes are not its pin, refuses `create()` before a phone is
  rented, and `connect()`.
- **phoned, the phone's driver.** `connect()` asks the phone harness for the session's adb link, connects to it,
  unlocks the phone with the session's code (never in a result or an error) and probes it. Then it starts phoned
  (`daemon-android/`, one dex jar built by `pnpm run build:phoned` into `dist/phoned.jar`) and speaks the protocol to it:
  - The jar goes to `/data/local/tmp/phoned-<sha256 prefix>.jar` only when the phone lacks it: pushed beside that name,
    moved there and its sha256 checked, so a jar of that name is always whole.
  - phoned runs as the shell user through `app_process`, scrcpy's way in, on adb's `exec:` service, whose socket
    carries its stdin and stdout raw; its stderr goes to a log beside the jar, which a failed hello names.
  - The hello is phoned's own, checked for this provider's version and protocol (`drift.version`'s words).
  - UiAutomation is one per phone, so one phoned answers every connection to a phone. Closing a connection cancels
    its own calls; the last close ends phoned (its stdin closes), then drops the adb transport. A phoned that ends on
    its own fails its connections' calls with `gone`, and the next connect starts another.
  - A phoned holds the phone's UiAutomation until it exits, a moment after its stdin closes, so the next phoned on a
    phone starts only once the last is gone: the provider keeps each phoned's pid and start time (its shell writes them
    before `app_process` takes its place, so a pid another process took later is not it) and waits on the phone up to
    10 s for that process to end, kills it then, and fails
    the connect in words if a kill leaves it running. A UiAutomation held by something else (`uiautomator dump`, an
    instrumentation test, Appium) is not waited for: the first ui call is `unsupported` in words that name them.
  - Neither the endpoint nor the code is ever in a spawned adb's argv, which `/proc` shows to every user of the host.
    The endpoint goes to the local adb server over its socket protocol (`host:connect`, `host:devices-l`,
    `host:disconnect`). The unlock is the vendor's shell command `unlock <code>`, once per connection; every shell
    answers `locked` before it. It is sent as that shell service's own string, `shell:unlock <code>`, on a socket the
    adb server bound to the phone (`host:transport-id:<id>`), as `adb shell unlock <code>` would send it. Every
    spawned adb names the phone by the adb server's transport id (`-t <id>`). A shell's stdin cannot carry the unlock:
    a shell with no command string is answered `locked` (live run 3); the socket path unlocked a phone live (probe 1).

  phoned answers on the phone itself (`daemon-android/README.md` has each method): `exec.run` as the shell user,
  `screen.shot`/`screen.read`/`screen.watch` scaled on the phone, `input.actions` through InputManager (taps, swipes,
  a pinch, key combos and holds, Unicode text through the clipboard), `apps.list`/`apps.launch`/`apps.terminate`, and
  the `ui` group (`ui.observe`, `ui.act`) from UiAutomation. files, processes and tar are refused in words, as are `apps.install` and
  `deadline.extend`.
- **Capabilities.** Kind and os `android`, daemon `none` (nothing is installed: phoned lives as long as the phone's
  connections), lifetime `vendor`, network `open`, release `delete` only.
  Groups `exec`, `screen`, `input.touch`, `input.keys`, `apps` and `ui`. `maxLifetimeMs` is 30 min by default.
  No mount, no extend.
- **create** asks for `timeout_seconds` = the lifetime, and the phone harness ends the session then, whatever happens.
  The lifetime includes the boot, so a phone ready past its deadline fails `timeout`.
  - Each POST carries an Idempotency-Key, and a create whose answer is uncertain is found by it, never sent twice.
    Only a refusal (a 4xx, or `phones_busy`) says nothing was made. No answer, a 5xx, a redirect, or a 2xx with no
    session is uncertain: create asks `GET /sessions/requests/<key>` before it forgets the key, and records the phone it
    finds. A redirect is never followed: the API's calls go through the shared REST client (`hosted/rest.ts`), which
    refuses it in its own words. Its answer is unread, and a 303 after a create is the usual answer to a POST.
  - A create cancelled during its POST is recovered by its key all the same, and the phone the service made is ended.
  - A phone that fails, or is not ready within `readyMs` (240 s), is ended.
  - Each request has a bound of its own, `requestMs` (30 s), beside the caller's signal, and a readiness read takes no
    longer than `readyMs` has left. A request cut off by its bound is treated as a lost answer. A readiness read cut
    off by `requestMs` while `readyMs` has time left is asked again; only `readyMs` itself ends a phone that is slow to
    start. The `timeout` option is the timer (default `AbortSignal.timeout`).
  - Once the phone's id is known, a ledger write that fails ends the phone, and create answers in words.
- **A connection that fails** says how in `refusal`: `connection` (the adb address took none), `device` (the adb server
  never listed the phone as one) or `locked`. `renewLine` turns a phone's adb access off and on, once, for one that is
  ready and whose address refuses: DELETE and then POST of `/sessions/<id>/adb`. Only the link that POST gave is used
  from then on. Each connect reads which phone it reached (its boot id and when its first program started) before it puts
  anything there, and one that reads otherwise than the first time gets nothing. A phone whose first connect could not
  read a boot id gets no new way in.
- **A phone that owes an answer and sends nothing** for 15 s is pinged once, however many calls wait. phoned answers a
  ping while other calls run, so a long command is not silence. One that sends nothing for 15 s more loses its
  connection: its calls answer `gone`, and the next connect makes a new transport. The `silence` option sets both times.
  - The service's refusals keep their words (`limit` for `phones_busy` and `session_limit`, `denied` for the key or
    credit) and never hold the key.
- **The ledger.** The phone harness keeps no labels on a session, so the provider keeps each phone's labels, image and
  deadline in its `ledger` option: `{ put, get, list, remove }`. It is in memory by default; serve passes a store-backed
  one, and the conformance module a JSON file. `list`, `attach`, `network`, `connect`, `release` and the janitor see
  only the phones it names, never another session on the account, and forget a phone the service ended. release of an
  id the ledger does not name sends no DELETE: it answers `not_found` while that session runs, and ok once it is gone.
  The service ends a session asynchronously, so a released phone's entry stays, marked `released`, until its own
  `GET /sessions/<id>` is a 404. Meanwhile a second release is ok, list leaves it out, and attach, connect and network
  answer `not_found`, as for a deleted computer.
  - create puts an entry under `pending-<Idempotency-Key>` before its POST, and replaces it by the session's id once
    known; a refused POST forgets it.
  - If the POST's answer and its recovery (`GET /sessions/requests/<key>`) are both lost, the entry stays. `list()`
    takes as its phone the one account session whose `request_key` equals that key exactly, and nothing else, so the
    janitor's sweep and release find and end a phone made under a lost create.
  - A pending entry with no such session is kept while a create may still be under way, and forgotten after its
    deadline.
  - `list()` reads the ledger before `GET /sessions`, so it never forgets a phone a create records while it runs. It
    forgets a phone the listing leaves out only once that phone's own `GET /sessions/<id>` is a 404.
- **adb** is an option too: a transport, `{ run(args, { input }), server(service) }` (tests give a fake), or the path of
  the `adb` CLI (Android platform-tools; default `adb` on PATH, which the phone's descriptor names as its
  `hostCommand`, so a server says it is missing before any phone is rented), whose server it starts and speaks to on
  the loopback: one of the provider's own, on a free port, stopped once its last phone connection is let go, so the end
  of one run never takes another run's phone along. `adbCli(path, { port })` uses the server on that port instead, and never stops it. Every spawned adb names that port with `-P`, so the CLI and the
  socket requests reach one server. `adbCli(path, { env })` spawns adb with only the names in `ADB_ENV_NAMES`
  taken from the environment given (`adbEnv(env)`): the base names (`PATH`, `HOME`, `TMPDIR`, locale) and the SDK's
  `ANDROID_HOME`, `ANDROID_SDK_ROOT`, `ANDROID_USER_HOME`, `ANDROID_SDK_HOME`. Nothing else reaches adb or the server it
  starts: no `ADB_*`, `ANDROID_ADB_*` or `ANDROID_SERIAL` that would point it at another server or device, no proxy, no
  key. The library reads no environment of its own, so a caller must pass `env`: the conformance module passes its own,
  and serve passes the phone's `hostEnv`. Without `env`, adb starts with no environment at all, and a bare `adb` is
  found only on the default path (`/usr/bin:/bin`): pass `env`, or give adb's absolute path. Without adb, connect says so in words.
- **testConnection** is list(): one `GET /sessions` joined to the ledger, and a GET of any phone the listing leaves out.
  It rents nothing and reaches no phone: ok with the
  count of this provider's phones, `unauthorized` for a refused key, `unreachable` when the phone harness is not
  reached.

Conformance (`src/conformance/phone-harness.ts`) reads `COMPUTER_PHONE_HARNESS_API_KEY`,
`COMPUTER_PHONE_HARNESS_PLATFORM`, `COMPUTER_PHONE_HARNESS_ADB`, `COMPUTER_PHONE_HARNESS_LEDGER` and
`AGENTRUN_COMPUTER_LIVE_PHONE_HARNESS`, never the bare
`PHONE_HARNESS_API_KEY`. A run's phones live at most 10 min, and the run's computers ask for at most the provider's
`maxLifetimeMs`.

With no fixture app (it takes no files), the touch, keys and apps cases drive the stock Settings app and read back
through `ui.observe` (`src/conformance/cases/settings.ts`):
- `touch.tap`: a tap on a row opens its page: the row's title shows, as a text or a label (Android 15's page has it
  only as its toolbar's content-desc), and the next row is gone. Back comes back. When the page does not
  come, its words say what it saw: the screen in px and dp, what is in front, the tap point and the row's bounds,
  whether the title shows outside the list, and whether the next row is still shown;
- `touch.swipe`: a swipe up moves the list up;
- `input.type-text` and `input.key-table-refuses-unknown`: the text read back from the search field;
- `apps.launch-terminate`, which needs the apps group alone: the ui fixture where it is installed, else Settings, is
  listed; once launched it is in front, and shown, in `ui.observe` when the phone reads its elements, else in a
  screenshot (or `ui.observe`'s image) other than the one before; once terminated it is not in front;
- `apps.launch-window`: once `apps.launch` answers, a `ui.observe` sent at once finds the app's window (launch waits
  for it, at most 10 s), on the ui fixture where it is installed, else on Settings;
- `ui.observe-shape`: the observation's shape, on the ui fixture where it is installed, else on Settings.

`touch.pinch` skips in the provider's own refusal.

## boxd

```ts
import { providerFor } from "@parcha/agentrun-computer";

// The key is the caller's to pass (serve's BOXD_API_KEY); the @boxd-sh/sdk package (0.3.1) is an optional dependency.
const boxd = await providerFor("boxd", { apiKey, org: "my-org", region: "fra" });
const made = await boxd.create({ image: "default", lifetimeMs: 600_000, network: "none" }, { requestId: "r1#3" });
```

A boxd computer is a [boxd](https://boxd.sh?ref=agentrun) machine: a KVM microVM running Ubuntu 24.04, with its own
kernel and disk. It is kind `linux` by default, and kind `desktop` with `kind: "desktop"`: computerd starts Xvfb itself,
as on E2B and a Docker desktop, and its X11 shim drives it. boxd runs on the shared machine-host adapter
([PROVIDERS.md](PROVIDERS.md)): `src/boxd.ts` is boxd's `MachineHost`, its SDK slice and the mapping of a boxd machine
to a machine, and `src/hosted/provider.ts` does everything that is not boxd's own (the computer's name, idempotent
create, the upload, the install, init's start, the stdio bridge, the probe, the janitor's extend, delete-then-wait-gone,
the sweep of a create that lands late). Every call goes through the host's boxd TypeScript SDK, the `@boxd-sh/sdk`
package's `Boxd` class, of which `src/boxd.ts` names only the slice it calls and imports nothing at load. The package is
an optional dependency, pinned exactly, as E2B's and Modal's are.

### The desktop snapshot

boxd's own image (`"default"`) has Xvfb, xdotool and Thunar but not Xfce's text editor and terminal or a browser, so
a boxd desktop starts from a snapshot that adds them. `prepareImage()` answers it by name,
`agentrun-desktop-<12 hex>`, the hash of the recipe in `src/boxd.ts`, so a new recipe is a new snapshot. When the
key's org has none, it builds it once, telling `onWait` "build" first:

1. `machines.create` of an isolated machine of boxd's own image, named `agentrun-desktop-build-<8 hex>`, with no labels
   (a restore carries a snapshot's labels over to every machine made from it) and boxd's delete timer at 2 hours;
2. the recipe as root through the image user's passwordless sudo: `mousepad` and `xfce4-terminal` from Ubuntu's
   universe, and `firefox-esr` from Mozilla's APT repository (Ubuntu 24.04's `firefox` is a snap, and a microVM runs no
   snapd), its signing key held to a pinned sha256 before apt reads anything it signs, and that origin pinned before
   its source is written: `firefox-esr*` at 500, every other package from it at -1, so it never replaces a distro
   package; each program and its desktop file (`org.xfce.mousepad`, `xfce4-terminal`, `firefox-esr`) checked;
3. `snapshots.create` under the name, read until boxd says `ready`;
4. the build machine deleted and read gone, pass, fail or cancel: the id create answered, read through `get` (a
   lagging list can't hide it), and any machine of its name in the org's list, so a create whose reply was lost is
   cleaned up too. One that can't be deleted within 2 minutes fails the call in words
   (after the build's own error, when it failed), and boxd's delete timer ends it.

A cancelled call makes no build machine, and a cancel while one starts stops the wait. Two servers that build the
first snapshot of an org at once each pay for a build machine; both captures land under the one name, and boxd keeps
the latest.

The snapshot stays in the org: it is the image of every boxd desktop, and the next `prepareImage()` finds it with no
build. One that failed, or that boxd archived (it makes no machine from an archived snapshot), is refused in words:
delete it with `boxd snapshots remove`, and the next call builds it anew. A sandbox's `prepareImage()` answers
`"default"` with no call.

A desktop asked for on `"default"` is refused in words, and so is a desktop with `vcpu` and `memory`: a restore keeps
the size the snapshot was captured at (the org's default). The box image's recipe (`box/install.sh`) is not used here:
it is written for Debian's `python:3.12-slim`, not Ubuntu, and it takes sudo away, while boxd's exec runs as the
image's user, which reaches root through sudo alone.

### Settings

`create(options)` takes the key as `options.apiKey` and nowhere else, and refuses in words without it. It reads no
setting from the environment: serve passes its own `BOXD_API_KEY`, `BOXD_ORG` and `BOXD_REGION`, and the conformance
module the `COMPUTER_BOXD_*` names it reads. The provider gives the SDK the key, the API's address and the region
explicitly, so the SDK takes none of them from the environment.

| Option | Meaning | Unset |
| --- | --- | --- |
| `apiKey` | the boxd API key | required |
| `org` | the org machines are made in and listed from, by name or id | the key's own |
| `region` | the region machines are made in (`fra`, `nyc`) | the API's home region |
| `baseUrl` | the API's address, https alone | `https://boxd.sh:9443` |
| `vcpu`, `memory` | a boxd size: 1 and `4G`, 2 and `8G`, 4 and `16G`, or 8 and `32G`; both or neither; a sandbox's alone | the org's default |
| `kind` | `linux` or `desktop` (from the desktop snapshot) | `linux` |
| `maxLifetimeMs` | the longest lifetime `check` takes, at most 30 days | 24 h |
| `daemonUser` | uid:gid the daemon runs as; never root, never the image's own user (1000) | `2510:2510` |
| `daemonPath`, `desktop`, `timeouts`, `probeTargets` | as on E2B | |

### The mapping

| MachineHost | boxd |
| --- | --- |
| `create` | `machines.create` with the adapter's name and labels, the org, `isolated: true` (the machine joins none of the org's networks and holds no in-machine credential), `config.autoSuspendTimeout: 0` and the size; any image but `"default"` is a snapshot, restored with `fromSnapshot`; `deleteAfter` at the request's `backstopAt`, 5 minutes past the most it may live. Its own client, bounded by `createMs` and never sent twice. Then `machines.waitUntilReady`, `setEgressAllow(id, ["none"])` and `setAutoHibernateTimeout(id, 0)`: boxd's idle timers watch network traffic, and a computer's programs may work for a long time with none |
| `get` | `machines.get`: the labels, the state and `createdAt`; a machine of another org is none |
| `list` | `machines.list` by the labels, in the org |
| `delete` | `machines.delete`; not found is done |
| `exec` | one `machines.streamExec` of the argv quoted; boxd runs it as the image's user (`boxd`, uid 1000) with passwordless sudo, and the adapter's scripts `sudo -n` to root. `kill` cancels the stream: boxd ends the process group |
| `upload` | `files.upload` |
| `extend` | `machines.updateLabels({ set })` of the janitor's deadline label |
| `errorCode` | the SDK's error names (`NotFoundError`, `AuthenticationError`, `RateLimitError`, `ConflictError`, ...), then an `APIStatusError`'s gRPC code (3 invalid, 4 and 14 timeout, 8 limit, 9 refused) |
| `check` | `"default"` or a snapshot's name, a desktop's a snapshot alone, and no snapshot when the provider names a size (a restore has the snapshot's); no `cpus` or `memoryMb` in the spec (the size is the provider's); label names of 1 to 63 of `a-z0-9._/-`, not `boxd/` |

`get` reads the state: `suspended` (standby that wakes on the next call) and `migrating` run; `hibernated` and
`stopped` are stopped; `failed`, `destroyed` and any status it does not know are gone. boxd keeps a name to one
machine, so a create that loses a race for its name is `exists`, and the adapter's retry finds the machine by its name.

boxd's in-machine agent, which carries the SDK's exec and file calls, listens on TCP 57073. Init starts with
`--own-network`, so the daemon and every program it starts run in a network namespace of their own, their loopback
alone (see [Init, the socket and the bridge](#init-the-socket-and-the-bridge)): `vendorAgentPorts` declares 57073, and
`isolation.vendor-agent` checks that a program of the computer's user reaches it on neither loopback.

### Capabilities

| Capability | Declared | Why |
| --- | --- | --- |
| `kind` | `linux` (default) or `desktop` | `options.kind`; a desktop's X server is computerd's own, on the desktop snapshot |
| `lifetime` | `janitor` | the janitor deletes a computer past its deadline label, and init ends every process at the deadline itself; boxd's own delete timer ends it 5 minutes past the most it may live, even when the server that made it is gone |
| `network` | `none` | the egress allowlist `["none"]`, and the daemon's own network namespace, read from inside by the probe |
| `networkReadBack` | `false` | as on every vendor on the adapter |
| `isolation` | `microvm` | a KVM microVM with its own kernel |
| `daemon` | `child` | boxd's agent runs the commands; init is a detached command it starts |
| `groups` | `exec`, `files`, `processes`, and on a desktop `screen`, `input.pointer`, `input.keys`, `apps` | checked against hello on every connect |
| `maxLifetimeMs` | 24 h, up to 30 days | `options.maxLifetimeMs`; boxd sets no cap of its own |
| `release` | `delete` | `machines.delete` |
| `mount` | none | the run's folder on an Archil disk needs box/Dockerfile's tools in the machine; not built for boxd yet |
| `vendorAgentPorts` | `[57073]` | boxd's in-machine agent |

### Conformance on boxd

```sh
export COMPUTER_BOXD_API_KEY=...
before="$(mktemp -d)/before.json"   # each run its own: --before refuses a file that is already there
node packages/computer/dist/conformance/sweep.js --provider boxd --before "$before"
AGENTRUN_COMPUTER_LIVE_BOXD=1 pnpm --filter @parcha/agentrun-computer run conformance --provider boxd --run "$(node -p 'require(process.argv[1]).run' "$before")"
node packages/computer/dist/conformance/sweep.js --provider boxd --after "$before"
AGENTRUN_COMPUTER_LIVE_BOXD=1 pnpm --filter @parcha/agentrun-computer run test:boxd   # its own run id: it deletes what it made
```

The conformance module, `dist/conformance/boxd.js`, checks `AGENTRUN_COMPUTER_LIVE_BOXD=1` before it reads anything
else, then reads `COMPUTER_BOXD_API_KEY` (`apiKey`, required), `COMPUTER_BOXD_ORG` (`org`), `COMPUTER_BOXD_REGION`
(`region`), `COMPUTER_BOXD_DAEMON` (`daemonPath`), `COMPUTER_BOXD_KIND` (`kind`) and `COMPUTER_BOXD_USER`
(`daemonUser`), never `BOXD_API_KEY`, and caps every computer of a run at 30 minutes. `conformanceImage()` is
`COMPUTER_BOXD_IMAGE`, else `"default"` for a sandbox and for a desktop the desktop snapshot, which it finds or builds
first through the provider's `prepareImage()` (so a desktop run may build it, and leaves it in the org on purpose), and `createDriftedProvider()` uploads a daemon built with Go as
`<version>-drift`. `createHost()` is the generic sweep's host, and `sweepScope()` names where it lists (the org, the
region and the key by its sha256 prefix), so `--after` refuses a before file listed with another. `test/boxd/conformance.boxd.test.mjs` runs the suite
with `computerd-fixture` built for linux/amd64, and skips unless the switch and `COMPUTER_BOXD_API_KEY` are both set.

### Live runs

On 2026-11-12, against boxd with an org key, the provider as first written (before it moved onto the shared adapter)
passed Core on both kinds: `kind linux` 62/62, `kind desktop` 68/68, and the CLI's run of `--provider boxd` 63/63.
Every run left no computer behind. On 2026-11-14, the host on the shared adapter passed Core on `kind linux`, 63/63
(Full 5/36, the rest not declared), in 179 s, and the sweep after it read `{"swept":0,"gone":0,"stillThere":[],"leftAlone":0}`.
On 2026-11-16, `kind linux` passed Core again and `kind desktop` did not: 0 cases failed, but six Core cases were
skipped, five because the run passed no `--fixture`, and `apps.launch-terminate` because boxd's own image lists none
of the stock apps. The desktop snapshot above is the fix for the last; it has not run live yet.

## smol cloud

```ts
import { providerFor } from "@parcha/agentrun-computer";

// The key is the caller's to pass (serve's SMOLCLOUD_API_KEY).
const smol = await providerFor("smolcloud", { apiKey });
const made = await smol.create({ image: "alpine:3.20", lifetimeMs: 600_000, network: "none" }, { requestId: "r1#3" });
```

A smol cloud computer is kind `linux`, a [smol cloud](https://smolmachines.com) machine: a microVM booted from any OCI
image, with its own kernel. With no image named, it starts from the box image, the public registry tag
`prepareImage()` answers (`boxImageRef()`), which smol cloud pulls at create. smol cloud runs on the shared machine-host adapter ([PROVIDERS.md](PROVIDERS.md)):
`src/smolcloud.ts` is its `MachineHost`, over smol cloud's REST API (`https://api.smolmachines.com`,
`Authorization: Bearer <key>`) with `fetch` and the shared REST client.

| MachineHost | smol cloud |
| --- | --- |
| `create` | `POST /v1/machines` named `agr-<computer name>`, the image on an amd64 node, the labels, the spec's size (2 CPUs and 4 GiB unless it names one), `autoStopSeconds: 0` (the idle stop off), `ttlSeconds` to the request's backstop, `start: true`; a 409 is `exists` |
| `get` | `GET /v1/machines/{id}`: `started` is running, `creating` starting, `created`, `stopped`, `pausing` and `paused` stopped, `error` and `deleting` gone (with smol cloud's `error` as why), `deleted` none |
| `list` | `GET /v1/machines?label=k=v`, one `label` per label |
| `delete` | `DELETE /v1/machines/{id}`; a 404 is done |
| `exec` | a resumable exec started interactive (`POST /v1/machines/{id}/execs`), through `framedExec`: output read by offset with a 25 s long poll (`GET .../execs/{execId}?after=&wait=25`), stdin as numbered base64 frames of 48 KiB (`POST .../stdin`, safe to resend), `eof` to end it, `DELETE` to kill it |
| `upload` | `PUT /v1/machines/{id}/files/{path}`, the bytes as they are |
| `extend` | `PATCH /v1/machines/{id}/labels` with the deadline label alone |

What smol cloud refuses or this host works around:

- An argv with an empty word is refused (400 `command arguments cannot be empty`), and the adapter's scripts pass one
  for an unset option. Such an argv runs as one quoted line, `/bin/sh -c 'exec <argv>'`; any other runs as given. The
  API's own shell form (`command` as a string) is not used: it runs `sh -lc`, a login shell.
- An account without a card runs 4 machines at once, so a run takes `--concurrency 4`. The cap answers 422 with the
  status's own code; its words (`concurrency limit reached: ...`) are read as `limit`.
- Labels: at most 32, keys of `[a-z0-9._/-]`, values up to 255 characters (`facts.labels.count` is 32).
- Machines are placed on amd64 nodes (`source.arch`), so the daemon uploaded is `computerd-linux-amd64`; smol cloud
  has arm64 nodes too, unused here.
- No mount of the run's folder yet, and no desktop. smol cloud binds each machine's own storage disk at `/workspace`
  (an ext4 mount of `/dev/vda`), and a synced folder can be held only where nothing is mounted there, so the
  descriptor says so in `unmounted.sync` and serve's Mode 2 refuses a smol cloud sandbox in those words. An Archil
  mount is untried (`/dev/fuse` opens in the guest).

### Conformance on smol cloud

```sh
export COMPUTER_SMOLCLOUD_API_KEY=...
before="$(mktemp -d)/before.json"   # each run its own: --before refuses a file that is already there
node packages/computer/dist/conformance/sweep.js --provider smolcloud --before "$before"
AGENTRUN_COMPUTER_LIVE_SMOLCLOUD=1 pnpm --filter @parcha/agentrun-computer run conformance --provider smolcloud --long --concurrency 4 \
  --run "$(node -p 'require(process.argv[1]).run' "$before")"
node packages/computer/dist/conformance/sweep.js --provider smolcloud --after "$before"
```

The conformance module, `dist/conformance/smolcloud.js`, checks `AGENTRUN_COMPUTER_LIVE_SMOLCLOUD=1` first, then reads
`COMPUTER_SMOLCLOUD_API_KEY` (`apiKey`, required), `COMPUTER_SMOLCLOUD_API_URL` (`apiUrl`, https alone) and
`COMPUTER_SMOLCLOUD_IMAGE` (the run's image, default the box image), never `SMOLCLOUD_API_KEY`. Every computer of a run
lives at most 30 minutes. The live sweep is the shared one; its scope is the key's account.

### Live runs

On 2026-11-17, against smol cloud with an account key: the exec pre-check passed every check (8 MiB through `cat` in
40 s, the stdin frames one after another; the daemon goes in through `upload` instead). The `--long` run at
`--concurrency 4` passed Core 67/67 and Full 9/37 (the rest not declared) in 40 minutes; Full's `lifetime.idle` timed
out while the test host lost DNS, and passed when run again on its own. An account without a card runs at most 4
machines at once, and a create past that answers `422`, read as `limit`.

On 2026-11-18, from the box image: the exec pre-check passed every check (8 MiB through `cat` in 33 s), and the
`--long` run at `--concurrency 4` passed Core 67/67 and Full 10/41 (the rest not declared, `mount:sync` among them) in
18 minutes. An earlier run that day, before the descriptor said `unmounted.sync`, had every `mount.sync` case refused
at create: the read back found an ext4 mount of `/dev/vda` at `/workspace`. The sweep after the last run read
`{"swept":0,"gone":0,"stillThere":[],"leftAlone":0}`.

## Groundbox

```ts
import { providerFor } from "@parcha/agentrun-computer";

// The key is the caller's to pass (serve's GROUNDBOX_API_KEY).
const groundbox = await providerFor("groundbox", { apiKey });
const made = await groundbox.create({ lifetimeMs: 600_000, network: "none" }, { requestId: "r1#3" });
// A desktop: the box image's X server and window manager, started through computerd.
const desktop = await providerFor("groundbox", { apiKey, kind: "desktop" });
```

A Groundbox computer is a [Groundbox](https://groundbox.dev) sandbox: a Firecracker microVM with its own kernel and
disk. It is kind `linux` by default, and kind `desktop` with `kind: "desktop"`: computerd starts the box image's Xvfb
on `:0` and xfwm4 itself, as on E2B and boxd, and its X11 shim drives it. Groundbox's own desktop (`desktop: true` on
create, its own X server, Chrome and live view) is not used. With no image named, it starts from the box image, the public registry tag `prepareImage()` answers
(`boxImageRef()`), which Groundbox turns into a disk at the first create from it and keeps for later ones. A spec's
`image` may instead be `"default"` (the team's default template, else Groundbox's own Ubuntu 24.04 image), a template
of the key's team (`tpl_...`, its name, or `name:version`), or any other public image reference. Groundbox runs on the
shared machine-host adapter ([PROVIDERS.md](PROVIDERS.md)): `src/groundbox.ts` is its `MachineHost`, over Groundbox's
REST API (`https://api.groundbox.dev/v1`, `Authorization: Bearer <key>`) with `fetch`, the shared REST client and
Node's `WebSocket` (no SDK).

| MachineHost | Groundbox |
| --- | --- |
| `create` | `POST /v1/sandboxes` with `image` (a public image), `template` (a template) or neither (`"default"`), the labels as `metadata`, `cpus` and `memory_gb` only when the spec names a size, the provider's `diskGb` when given, `timeout_minutes` at the request's backstop, and an `Idempotency-Key` of the one request, so it is sent again on no answer and Groundbox still starts one sandbox |
| `get` | `GET /v1/sandboxes/{id}`: `running` is running, `queued`, `starting` and `resuming` starting, `pausing`, `paused`, `shutting_down` and `shut_down` stopped, `stopping` gone, `stopped` and `failed` none |
| `list` | `GET /v1/sandboxes?live=true` with one `metadata[name]=value` per label, every page |
| `delete` | `DELETE /v1/sandboxes/{id}` |
| `exec` | one resumable command of the command stream (`GET /v1/sandboxes/{id}/exec/stream`, a WebSocket of JSON messages), with `args` (no shell), through `framedExec`; a socket that closes is followed by another that sends `attach` with the command's id and the last output position read; each stdin write is one `POST .../exec` that writes the command's fifo, never sent twice |
| `upload` | `PUT /v1/sandboxes/{id}/files?path=`, the bytes as they are |
| `extend` | `PATCH /v1/sandboxes/{id}` with the metadata read back and the deadline label changed |

What Groundbox refuses or this host works around:

- Every connection to the command stream ends within the hour on Groundbox's side, and any may drop sooner. The command
  runs on; the host attaches again from the last position read, so no output is lost or read twice. A socket silent
  past three of Groundbox's 20 s heartbeats is taken as dead and replaced at once, without waiting for a close that a
  gone peer never sends; anything it says later is ignored. Output Groundbox no longer keeps (`skipped`) fails the
  stream rather than leave a hole.
- Output the reader has not taken is held to 8 MiB: past that the host lets the socket go, and attaches again from the
  last position queued once the reader is down to 2 MiB. Groundbox keeps the output meanwhile; a reader so slow that
  Groundbox drops some fails the stream (`skipped`), never silently.
- Stdin does not ride the socket: Groundbox delivers a stream's stdin at most once across a dropped connection, with
  nothing saying what arrived. So each write is a call of up to 256 KiB that writes the command's fifo and answers once
  it has. The fifo and the record of the command's pid (for its kill) live in a directory of the command's own under
  `/tmp`, made with mode 0700 under a random name, a path already there refused, and removed when the command ends. A
  write or a kill first checks the directory is that one (no link, the command user's, 0700) and the fifo or record in
  it the command user's, and refuses otherwise, so nothing another user leaves in `/tmp` receives stdin (which may hold
  a disk's token) or picks the pid a kill ends.
- A start that is not answered `started` within its call's bound closes its socket with 1000, which ends the command
  should Groundbox start it after all; every other dropped socket closes with 4000, which leaves it running. A new
  socket counts as reading on only once Groundbox says something on it, so a peer that takes each attach and stays
  silent fails the stream after 5 minutes instead of holding `wait()` forever.
- The API URL is https alone, loopback included, since the key rides every call and the stream's upgrade.
- On the box image and any other public image Groundbox runs a command as root. On Groundbox's own image and its
  templates it runs as the image's user, `runner` (uid 1001), with passwordless sudo, which the adapter's scripts use;
  `daemonUser` may not be 1001 there.
- A desktop needs Xvfb and xfwm4 in its image. Groundbox's own image has Xvfb but not xfwm4, so `check()` refuses
  `"default"` for kind desktop; the box image has both, and Xfce's terminal, text editor and file manager (Thunar),
  Firefox ESR and xdotool as its apps.
- Groundbox's own image keeps toolchains under `/opt` (corepack's pnpm under
  `/opt/corepack/v1/pnpm/<version>/dist/node_modules/...`, and `/opt/hostedtoolcache`). The isolation probe once
  stopped 8 levels below each root, so `isolation.vendor-agent` couldn't prove the socket fence there, which is why the
  box image is the default. The probe now walks to any depth within a 12 s budget per root, the roots at once; whether
  this image's `/opt` fits that budget has not been run since.
- A refused WebSocket upgrade hides its status from the client, so when a stream does not open the host reads the
  sandbox to say why (`not_found` for one that is gone).
- Sizes are whole CPUs (1 to 16) and whole GB of memory (at most 4 a CPU); `check()` refuses any other. A team's plan
  may hold it to fewer, which Groundbox refuses in its words. Label names are 1 to 64 characters, values at most 512.
- `PATCH` replaces the whole metadata map, so `extend` reads it and sends it back with the deadline label changed.
- A computer may live up to 30 days less 6 minutes (Groundbox's longest timer, less the backstop margin), a day unless
  `maxLifetimeMs` says otherwise.
- The run's folder is synced by default. Set `GROUNDBOX_ARCHIL_MOUNT=1` in Settings or pass `archilMount: "1"` to
  `providerFor` to allow Archil mounts too. Any other value passed to the provider fails at construction. Without
  the option, the provider refuses an Archil mount before it contacts Groundbox.
- Sandboxes are amd64. Groundbox's own
  egress allowlist is not used: network none, open and a list are init's. Pause, fork and save points are not used.

### Conformance on Groundbox

```sh
export COMPUTER_GROUNDBOX_API_KEY=...
before="$(mktemp -d)/before.json"   # each run its own: --before refuses a file that is already there
node packages/computer/dist/conformance/sweep.js --provider groundbox --before "$before"
run="$(node -p 'require(process.argv[1]).run' "$before")"
AGENTRUN_COMPUTER_LIVE_GROUNDBOX=1 \
  pnpm --filter @parcha/agentrun-computer run conformance --provider groundbox --long --run "$run"
AGENTRUN_COMPUTER_LIVE_GROUNDBOX=1 COMPUTER_GROUNDBOX_KIND=desktop \
  pnpm --filter @parcha/agentrun-computer run conformance --provider groundbox --kind desktop --long --fixture <computerd-fixture for linux/amd64> --run "$run"
node packages/computer/dist/conformance/sweep.js --provider groundbox --after "$before"
```

Both runs share the before file's `--run`, at once or one after the other: each run's own end-of-run sweep deletes only
its own computers ([PROVIDERS.md](PROVIDERS.md), "The live sweep").

The conformance module, `dist/conformance/groundbox.js`, checks `AGENTRUN_COMPUTER_LIVE_GROUNDBOX=1` first, then reads
`COMPUTER_GROUNDBOX_API_KEY` (`apiKey`, required), `COMPUTER_GROUNDBOX_API_URL` (`apiUrl`), `COMPUTER_GROUNDBOX_IMAGE`
(the run's image, default the box image), `COMPUTER_GROUNDBOX_DAEMON` (`daemonPath`), `COMPUTER_GROUNDBOX_USER`
(`daemonUser`), `COMPUTER_GROUNDBOX_ARCHIL_MOUNT` (`archilMount`, set to `1` to allow Archil mounts)
and `COMPUTER_GROUNDBOX_KIND` (`kind`: `linux` by default, or `desktop`), never `GROUNDBOX_API_KEY`. Every computer of a run lives at most 30 minutes. The live sweep is the
shared one; its scope is the key's team. `test/groundbox/conformance.groundbox.test.mjs` (`pnpm run test:groundbox`) runs
the suite one test per case (building the fixture with Go), and skips unless the switch and the key are both set.

For the Archil cases on either a sandbox or a desktop, set `COMPUTER_GROUNDBOX_ARCHIL_MOUNT=1` and supply
`COMPUTER_ARCHIL_DISK`, `COMPUTER_ARCHIL_REGION`, `COMPUTER_ARCHIL_TOKEN`, `COMPUTER_ARCHIL_API_KEY` and
`COMPUTER_ARCHIL_S3_URL` together. The CLI and the live test use `mountFor` to give each case a fresh folder.
Without the opt-in or with all five disk settings absent, the Archil cases skip.

### Live runs

On 2026-11-19, from the box image at Groundbox's default size (2 CPUs, 4 GB), with a key of a team shared with other
work: the exec pre-check passed all ten checks (8 MiB through `cat` in 16 s, `no-timeout` 75 s silent), and the
`--long` run passed Core 67/67 and Full 14/41 (the rest not declared) in 17 minutes, with at most 5 computers alive at
once. The sweep after it read `{"swept":0,"gone":0,"stillThere":[],"leftAlone":0}`.

Later that day, with kind desktop and the bounds on the command stream above, from the box image: `--kind desktop
--long` with `computerd-fixture` passed the kind, every one of its 74 Core cases (screen, input and
`apps.launch-terminate` among them) and Full 14/40, in 19 minutes; `--kind sandbox --long` passed the kind, its 67 Core
cases and Full 14/27, in 17 minutes; the exec pre-check passed all ten checks again. The sweep after both read
`{"swept":0,"gone":0,"stillThere":[],"leftAlone":0}`.

On 2026-11-18, on Groundbox's own image, two `--long` runs passed Core 66/67: `isolation.vendor-agent` failed both
times on folders under `/opt` deeper than the probe's 8 levels, its depth bound then (above). On the same image, a command was held for 65
minutes, past the hour any one connection may last: Groundbox closed its socket four times meanwhile (code 1013), the
host attached again each time, the command's 1950 lines came back once each and in order, and a write made after the
hour reached it. A command read across sockets dropped mid-output (close code 4000) also came back whole.

## Vercel Sandbox

```ts
import { providerFor } from "@parcha/agentrun-computer";

// The token is the caller's to pass (serve's VERCEL_TOKEN); the team and project ids are not secrets.
const vercel = await providerFor("vercel", { token, teamId: "team_abc123", projectId: "prj_abc123" });
const made = await vercel.create({ lifetimeMs: 600_000, network: "none" }, { requestId: "r1#3" });
```

A Vercel Sandbox computer is kind `linux`, a [Vercel Sandbox](https://vercel.com/docs/sandbox): a Firecracker microVM
with its own kernel, root through `sudo`. With no image named, it starts from the box image as the project's Vercel
Container Registry holds it, `agentrun-box:<recipe hash>`, the tag `prepareImage()` answers (`boxVercelImage()`). The
operator pushes it once, from `box/`: `vercel vcr build docker . agentrun-box:<hash> --push`. A project without it
refuses the create in words that give that command. Vercel runs on the shared machine-host adapter
([PROVIDERS.md](PROVIDERS.md)): `src/vercel.ts` is its `MachineHost`, over Vercel's REST API (`https://api.vercel.com`,
`Authorization: Bearer <token>`, `?teamId=` on every call) with `fetch` and the shared REST client (no SDK).

| MachineHost | Vercel Sandbox |
| --- | --- |
| `create` | `POST /v3/sandboxes` named with the computer's name, the image, `persistent: false`, the lifetime as the session's `timeout`, `resources.vcpus` (2 unless the spec names a size), the packed labels as `tags`, and `networkPolicy: deny-all` where the computer needs no egress; a 409 is `exists` (unverified until the live run) |
| `get` | `GET /v2/sandboxes/{name}?resume=false`, which never wakes one: `pending` is starting, `running` running, `stopping`, `stopped`, `snapshotting`, `failed` and `aborted` gone (with the session's `stopReason` as why); a 404 is none |
| `list` | `GET /v2/sandboxes?project=&namePrefix=computer-`, with `tags=k:v` when one label is asked, every page |
| `delete` | `DELETE /v2/sandboxes/{name}`; a 404 is done |
| `exec` | a detached command (`POST /v2/sandboxes/sessions/{session}/cmd`, `sudo`, argv as its words, stdin attached), through `framedExec`: output from its NDJSON log stream (`GET .../cmd/{id}/logs`), stdin as base64 writes of 512 KiB by offset (`POST .../stdin`, safe to resend), `close` to end it, `POST .../kill` with signal 9 to kill it |
| `extend` | `POST /v2/sandboxes/sessions/{session}/extend-timeout` by the difference from the end it reads; never earlier |

What Vercel refuses or this host works around:

- Tags are 5 at most, a value 256 characters at most, so the labels are packed into them (`facts.labels.packed`).
- The log stream answers from the command's start each time it is read, so a stream that drops while the command runs
  is read again with the characters already given each stream skipped. A stream can also end before the command's
  last write, so once the command read finds it exited, the stream is read once more. An `error` line is the
  command's end in Vercel's words; ten failed reads in a row end it too.
- Images come from Vercel Container Registry alone (`check()` refuses another registry's path), as `linux/amd64`
  builds, and Sandbox never runs an image's `ENTRYPOINT`. A create before the image is ready answers
  `image_not_ready`, read as `timeout`.
- Sizes are 1 or an even 2 to 8 vCPUs, each with 2048 MiB; `check()` refuses any other, and any `memoryMb` but that.
- A session lives 24 hours at most on Pro (45 minutes on Hobby); `extend` past the plan's cap is `limit`.
- No Archil mount yet and no desktop.

Unverified until the live run: root makes a network namespace in the microVM (the fence for network none, open and a
list); the log stream keeps a character written in two pieces whole and stays open through 75 s of silence; a create
whose name the project holds answers 409; a sandbox's end is its session's start plus its timeout; no vendor agent
listens on TCP in the VM.

### Conformance on Vercel Sandbox

```sh
export COMPUTER_VERCEL_TOKEN=... COMPUTER_VERCEL_TEAM_ID=team_... COMPUTER_VERCEL_PROJECT_ID=prj_...
before="$(mktemp -d)/before.json"   # each run its own: --before refuses a file that is already there
node packages/computer/dist/conformance/sweep.js --provider vercel --before "$before"
AGENTRUN_COMPUTER_LIVE_VERCEL=1 pnpm --filter @parcha/agentrun-computer run conformance --provider vercel --long \
  --run "$(node -p 'require(process.argv[1]).run' "$before")"
node packages/computer/dist/conformance/sweep.js --provider vercel --after "$before"
```

The conformance module, `dist/conformance/vercel.js`, checks `AGENTRUN_COMPUTER_LIVE_VERCEL=1` first, then reads
`COMPUTER_VERCEL_TOKEN` (`token`), `COMPUTER_VERCEL_TEAM_ID` (`teamId`) and `COMPUTER_VERCEL_PROJECT_ID`
(`projectId`), all required, and `COMPUTER_VERCEL_IMAGE` (the run's image, default the box image), never
`VERCEL_TOKEN`. Every computer of a run lives at most 30 minutes. The live sweep is the shared one; its scope is the
project of the team. `test/vercel-provider.test.mjs` runs the host on a REST fake of the API, the exec pre-check
included; no live run has been made yet.

## Fly Sprites

```ts
import { providerFor } from "@parcha/agentrun-computer";

// The token is the caller's to pass (serve's SPRITES_TOKEN).
const sprites = await providerFor("sprites", { token });
const made = await sprites.create({ image: "default", lifetimeMs: 600_000, network: "none" }, { requestId: "r1#3" });
```

A Fly Sprites computer is a [sprite](https://docs.sprites.dev): a Firecracker microVM Fly keeps by name until it is
deleted, from Fly's own Ubuntu image, the one image a sprite has (`"default"`). It is a sandbox alone: with no image to
name, there is no desktop and no Archil mount. Sprites runs on the shared machine-host adapter
([PROVIDERS.md](PROVIDERS.md)): `src/sprites.ts` is its `MachineHost`, over the Sprites API
(`https://api.sprites.dev`, `Authorization: Bearer <token>`) with `fetch`, the shared REST client and Node's
`WebSocket` (no SDK).

| MachineHost | Fly Sprites |
| --- | --- |
| `create` | `POST /v1/sprites` with the request's name and the packed labels as `name=value` strings; the name is the id |
| `get` | `GET /v1/sprites/{name}`: `running`, `warm` and `cold` are running (an exec wakes one asleep), any other status stopped; a 404 is none |
| `list` | `GET /v1/sprites?prefix=computer-`, every page, then the asked labels kept here (Fly filters by none) |
| `delete` | `DELETE /v1/sprites/{name}`, a 404 done |
| `exec` | the exec WebSocket (`/v1/sprites/{name}/exec`, argv as its `cmd` words, `stdin=true`, `max_run_after_disconnect=10s`) through `framedExec`: stdin as `0x00` frames and its end as `0x04`, stdout `0x01`, stderr `0x02`, the exit `0x03`; `kill` is `POST .../exec/{session}/kill?signal=SIGKILL`, by the id the socket's `session_info` names |

No `upload` (the adapter sends the daemon through exec's stdin) and no `extend` (the janitor moves the deadline label).
The size and the image are Fly's: `check()` refuses `cpus`, `memoryMb` and any image but `"default"`. A sprite lives
until deleted, so its lifetime is the janitor's, 30 days at most. A create rate cap (`sprite_creation_rate_limited`) or
a concurrency cap (`concurrent_sprite_limit_exceeded`) is a `limit`.

Unverified until the live run: the arch (amd64); a label string's room (64 bytes); a taken name answering 409; the exec
user being root or having passwordless sudo, and root making a network namespace; no vendor agent on TCP; the exec
socket holding 75 s of silence with no ping; and a sprite with an exec running never going to sleep.

## InstaBox

```ts
import { providerFor } from "@parcha/agentrun-computer";

// The key is the caller's to pass (serve's INSTABOX_API_KEY).
const instabox = await providerFor("instabox", { apiKey });
const made = await instabox.create({ image: "minimal", lifetimeMs: 600_000, network: "none" }, { requestId: "r1#3" });
```

An InstaBox computer is an [InstaBox](https://instabox.sh/llms-full.txt) machine: a Firecracker microVM from one of
InstaBox's templates (`"minimal"` by default, or `agent-browser`, `universal`) or a snapshot of the key's workspace, by
name or `sn_` id. It is a sandbox alone: a create names no image of ours, so there is no desktop and no Archil mount.
InstaBox runs on the shared machine-host adapter ([PROVIDERS.md](PROVIDERS.md)): `src/instabox.ts` is its
`MachineHost`, over the InstaBox API (`https://api.instabox.sh`, `X-API-Key: <key>`) with `fetch` and the shared REST
client, and over SSH with the host's `ssh2` package, as Agent37 and Morph (no SDK). A computer needs a paid plan: it
switches off InstaBox's idle pause and maximum run, which the free plan refuses (a 403 `spec_not_allowed`, a `refused`
in those words).

| MachineHost | InstaBox |
| --- | --- |
| `create` | `POST /v1/machines` under an `Idempotency-Key` of the request, with its name, the template (`templateId`) or snapshot (`snapshotId`), the size, the packed labels as `metadata`, `deleteAfterSeconds` at the backstop, `autoSuspendAfterSeconds: 0`, `maxRunMinutes: -1`, no vault and no secrets; the answer's `machineId` is the id |
| `get` | `GET /v1/machines/{id}`: creating, starting and resuming are starting, running is running once `runtime.ready`, stopping, stopped, suspending and suspended are stopped, deleting and error gone (error in its `lastError` words); a 404 or a `deleted` record is none |
| `list` | `GET /v1/machines?metadata=<name>:<value>`, every page, then the asked labels kept here and a `deleted` record left out |
| `delete` | `DELETE /v1/machines/{id}` with `X-Confirm-Delete: <id>` and a fresh `Idempotency-Key`, a 404 done, a `409 operation_conflict` sent again within the call's bound; then the machine's SSH connections end |
| `exec` | SSH through InstaBox's gateway with `SshExec`, logged in as a token from `POST /v1/machines/{id}/ssh-tokens` (the username, SSH's none auth), the gateway's host key pinned to the token's `hostKeyFingerprint`, which is required: a token answer with none, or one not `SHA256:` and 43 characters of unpadded base64, is refused before any connection, so the token never leaves; the machine's user, `user`, with passwordless sudo; a held token the gateway refuses is let go and another minted, once, and execs refused on the same token share its replacement; the mint is shared by the execs that ask at once and stopped by none of them, each waiting on it within its own time and signal |

No `upload` (InstaBox's file API writes as the machine's user, not root, so the adapter sends the daemon through exec's
stdin) and no `extend` (the janitor moves the deadline label). `check()` takes a template id or a snapshot's name or
id, and the sizes InstaBox offers: 2, 4, 8, 16 or 32 vCPUs with 2048 MB each, one alone taking the other's match. A
rate, quota, concurrency or capacity cap (`rate_limited`, `quota_exceeded`, `concurrency_limit`, `no_capacity`,
`machine_cooldown`) is a `limit`; `missing_scope` and `permission_denied` are `denied`. The daemon user can't be uid
1000, the machine user's.

Unverified until the live run: the gateway taking the token as the username with SSH's none auth; its host key being one
ssh2 verifies, whose sha256 is `hostKeyFingerprint`; a taken name answering 409; a deleted machine reading 404 or a
`deleted` record; sshd's port 22 being the one vendor listener; `minimal` being on every paid plan; the 8 KiB metadata
bound counting compact JSON; a silent SSH channel holding 75 s; and root making a network namespace.

## Freestyle

```ts
import { providerFor } from "@parcha/agentrun-computer";

// The key is the caller's to pass (serve's FREESTYLE_API_KEY); the machines dial the server's public address.
const freestyle = await providerFor("freestyle", { apiKey, dial: { url: publicUrl, tokens, hub } });
const image = await freestyle.prepareImage(); // the sh- id of agentrun-box-<recipe hash>, found or built in the account
```

A Freestyle computer is a [Freestyle](https://www.freestyle.sh/docs/vms.md) VM with a kernel of its own. It starts from
one of:
- the box image's snapshot in the key's account, slug `agentrun-box-<recipe hash>`;
- another snapshot, by its `sh-` id or its slug;
- a public snapshot, as `{owner}/{slug}`.

Freestyle's base snapshots (`freestyle/...`) have no `agentrun-dial`, so they're refused. `prepareImage()` finds the box
snapshot, or builds it once on `freestyle/ubuntu`, as [PROVIDERS.md](PROVIDERS.md#machines-that-dial-in) says. It is a sandbox alone, and its machines dial the server (facts.connect `"dial"`): Freestyle's exec answers once
the command ends, and its SSH gateway publishes no host key to pin. Freestyle runs on the shared machine-host adapter:
`src/freestyle.ts` is its `MachineHost`, over the Freestyle API (`https://api.freestyle.sh/v5`, `Authorization: Bearer
<key>`) with `fetch` and the shared REST client, no SDK.

| MachineHost | Freestyle |
| --- | --- |
| `create` | `POST /v5/vms` with the request's name as `slug`, the snapshot as `snapshotId`, the packed labels as `metadata`, `ttlSeconds` at the backstop, `autoDeleteSeconds: 0`, `automaticRestart: false` and a firewall that allows public egress; a 409 is a taken slug where the slug reads a VM (`exists`), else no capacity (`limit`). Then `GET /v5/vms/{id}` until it reads `running`, and one `POST /v5/vms/{id}/exec-await` as root that writes the launch script and starts `agentrun-dial` under `setsid`, with the boot env as the command's env, never sent again once it may have run. A create that fails after the POST deletes the VM by its id, and its error is never a refusal |
| `get` | `GET /v5/vms/{id}`: starting is starting, running is running, pausing, paused and stopped are stopped, another state stopped with a why; a 404 is none |
| `list` | `GET /v5/vms?metadata=<name>:<value>,...`, every page by `offset`, then the asked labels kept here |
| `delete` | `DELETE /v5/vms/{id}`, a 404 done |
| `dialLog`, `dialExit`, `redial` | `exec-await` reads of `agentrun-dial`'s log and exit, and its start again with create's env, from the creating process alone |

No `exec` or `upload` (the machine dials) and no `extend` (the janitor moves the deadline label). `check()` takes a
snapshot by id or slug or a public `{owner}/{slug}` and no size (a VM has its snapshot's). `LIMIT_EXCEEDED` is a
`limit`; `UNAUTHORIZED` and `FORBIDDEN` are `denied`. The daemon user can't be uid 1000, the VM user's. Every call,
retries included, ends at its caller's bound or abort. Output that echoes the dial token never reaches an error: it's
shown as `<AGENTRUN_ATTACH_TOKEN>`.

`install.sh` builds on Freestyle's Ubuntu 24.04 base. Ubuntu has no `firefox-esr`, so its `desktop` step takes it from
Mozilla's APT repository.

Unverified until the live run:
- exec-await's env reaches its command, run as root;
- a process exec-await detached with `setsid` lives on after the call;
- a call that asks for no background request is answered inline;
- a taken slug answers 409, and a 409 with no VM under the slug means no capacity;
- a deleted VM reads 404;
- the metadata filter matches every pair, and metadata keys take the packed names;
- the VM is amd64 with its own kernel, where root makes a network namespace;
- the public-egress rule lets the VM resolve names;
- a command of some 20 KB is taken whole;
- a VM booted from a snapshot of a running VM starts `agentrun-dial` cleanly;
- a snapshot found by its slug is ready to boot.

## Maritime

```ts
import { providerFor } from "@parcha/agentrun-computer";

// The key is the caller's to pass (serve's MARITIME_API_KEY); the server needs a public https address, which the VM dials.
const maritime = await providerFor("maritime", { apiKey, dial: { url: "https://agentrun.example.com", tokens, hub } });
const image = await maritime.prepareImage?.(); // the box snapshot, found in the account or built there once
if (image?.ok) await maritime.create({ image: image.value, lifetimeMs: 600_000, network: "none" }, { requestId: "r1#3" });
```

A Maritime computer is a [Maritime](https://maritime.sh/docs) VM: an isolated Linux micro-VM with its own kernel,
started from the box snapshot. Maritime's create takes a stock template or a snapshot the account saved, and refuses an
OCI reference (`404 snapshot_not_found`, whatever its docs say), so `prepareImage()` looks for
`agentrun-box-<recipe hash>-<build hash>` in `GET /v1/snapshots` and builds it when the account has none: a VM of
`base` (Ubuntu 24.04), the recipe written to it, `box/install.sh` run as root through `sudo -n`, then, once its own
check passed, `sudo` given back to the data plane's `user` for one command alone, the dial launcher
`/usr/local/sbin/agentrun-maritime-dial`, with the boot env's names kept ([PROVIDERS.md](PROVIDERS.md#machines-that-dial-in)
says why and how), the VM saved with `POST /v1/sandboxes/{id}/save` and deleted on every path. One deadline of 45
minutes bounds the whole build, every listing page, command and save with their retries; the build VM's delete has 60 s
of its own, and its time limit is 2 hours (`BUILD_MS`, `CLEANUP_MS` and `BUILD_TTL_S` in `src/maritime.ts`). A delete
that fails names the VM in the failed build's error, or in a note (`onNote`) when the snapshot was saved. Build VMs are
named `agentrun-box-build-` and labelled `agentrun-box-build`, so no computer listing or janitor sees them; each
`prepareImage()` deletes the ones older than a build and its delete. A new recipe or launcher is a new snapshot. It is a sandbox alone: no desktop and no Archil mount. Maritime runs on the shared machine-host adapter
([PROVIDERS.md](PROVIDERS.md)) as a [dial](PROVIDERS.md#machines-that-dial-in) host: a command's stdin is one string
given at its start, which can't carry the daemon's stdio, so the VM dials the server. `src/maritime.ts` is its
`MachineHost`, over Maritime's REST API with `fetch` and the shared REST client (no SDK): the control plane
(`https://api.maritime.sh/v1`, `Authorization: Bearer <key>`) and each VM's data plane (its `dataPlaneUrl`, its
`secret` in `X-Maritime-Token`).

| MachineHost | Maritime |
| --- | --- |
| `create` | `POST /v1/sandboxes` with the request's name, the image as `from`, the labels as `metadata`, egress `all`, `keepAwake` and the backstop as `timeLimitSeconds`; a `200` (the live VM of that name) is `exists`. Once the VM reads `running`, `POST {dataPlaneUrl}/commands` starts `sudo -n /usr/local/sbin/agentrun-maritime-dial` in the background, the boot env as the command's env: every data-plane command runs as the VM's `user` (uid 1000) and a command has no user field (maritime-sdk 0.13.0 `RunParams`), so root comes from `sudo`, which the box snapshot grants for that one command |
| `get` | `GET /v1/sandboxes/{id}`: `starting` and `resuming` are starting, `pausing` and `paused` stopped, `error` stopped with Maritime's reason; `ended` and a 404 are none |
| `list` | `GET /v1/sandboxes?namePrefix=computer-&limit=100`, every page by cursor, ended VMs left out, then the asked labels matched here |
| `delete` | `DELETE /v1/sandboxes/{id}` (repeatable), a 404 done |
| `dialLog`, `dialExit`, `redial` | `GET {dataPlaneUrl}/commands/{id}` of agentrun-dial's command: its stdout and stderr, its exit code (a killed one 128 and its signal), and the same command started again; the id is kept in the process that made the VM |

No `exec`, `upload` or `extend` (the janitor ends a VM at its deadline, Maritime at its time limit). `check()` takes 1
to 16 vCPUs and 1 to 64 GiB in whole GiB, and an image that is a snapshot of the account by its name: the box snapshot,
or one saved from a VM of it. It refuses an OCI reference and the stock templates (`base`, `code-interpreter`,
`desktop-linux`), which hold no `agentrun-dial`. A 401 or 403 is `denied`, a 402 (a trial's size or spend cap) or 429
`limit`, and every refusal carries Maritime's error code.

Measured live on `base`: amd64, Ubuntu 24.04 with systemd as PID 1 and apt, 12 GiB of disk; data-plane commands run as
uid 1000 with passwordless `sudo`, and root makes a network namespace; a snapshot saved from a running VM boots
running; `DELETE` takes the id alone. Unverified until the live run: no vendor agent on TCP; a background command's env
reaching its process through `sudo`'s kept names; the data plane running commands once `user` has left the group
`sudo`; the box build's time on `base`; a VM from the snapshot at another
size than the build VM's; metadata taking the dotted label names with room for all of them; and a name reused once its
VM ended making a new VM.

## Tensorlake

```ts
import { providerFor } from "@parcha/agentrun-computer";

// The key is the caller's to pass (serve's TENSORLAKE_API_KEY).
const tensorlake = await providerFor("tensorlake", { apiKey });
const made = await tensorlake.create({ image: "tensorlake/ubuntu-minimal", lifetimeMs: 600_000, network: "none" }, { requestId: "r1#3" });
```

A Tensorlake computer is a [Tensorlake](https://docs.tensorlake.ai/llms.txt) sandbox: a microVM from one of Tensorlake's
images (`"tensorlake/ubuntu-minimal"` by default) or a sandbox image registered in the key's project, by name. It is a
sandbox alone: Tensorlake boots only images registered in the project, never the box image by its OCI name, so there is
no desktop and no Archil mount, and a sandbox can't dial the server. Tensorlake runs on the shared machine-host adapter
([PROVIDERS.md](PROVIDERS.md)): `src/tensorlake.ts` is its `MachineHost`, over the Tensorlake API
(`https://api.tensorlake.ai`, `Authorization: Bearer <key>`, [OpenAPI](https://docs.tensorlake.ai/api-reference/openapi.yaml))
with `fetch` and the shared REST client, and over SSH with the host's `ssh2` package, as Agent37 (no SDK).

| MachineHost | Tensorlake |
| --- | --- |
| `create` | `POST /sandboxes` with the name, the image, the size, `timeout_secs` (an idle threshold) at the backstop's span within 60 s and a day, `network.allow_internet_access` as the request reaches out, `auto_resume: false`, `wait: false` and `max_pending_secs` at create's own bound; a 409 is a sandbox of that name, `exists`. Then the sandbox is read until it runs (`terminated` first is the reason in Tensorlake's words, `no_capacity` a `limit`), and the labels are written to a file only root reads, through the sandbox proxy's `POST /api/v1/processes/run` under `sudo` |
| `get` | `GET /sandboxes/{id}`: pending is starting, running and snapshotting are running, suspending, suspended and resume_failed are stopped (resume_failed in its `error_details` words); a 404 or `terminated` is none |
| `list` | `GET /sandboxes`, every page by `next_cursor` within the call's one bound (each page asked for what is left of it, none after it); only sandboxes named as computers whose name may carry the labels asked, a label beyond the name's read from the labels file, which fails the listing closed, naming the sandbox, where it can't be read within the call's bound, or at all as the sandbox stands (not running, or no file yet) |
| `delete` | `DELETE /sandboxes/{id}`, a 404 done; then the sandbox's SSH connections end |
| `exec` | The [certificate flow](https://docs.tensorlake.ai/sandboxes/pty-sessions) uses the system OpenSSH client and logs in as `tl-user`. After `POST /api/v1/ssh/setup`, the host reads `ssh_host_public_key` from the control plane, then obtains a sandbox-specific certificate from `POST /_tensorlake/ssh/certificate`. The transport pins the reported key before opening a channel through the authenticated WebSocket. An absent or mismatched pin refuses the connection. |

A sandbox has no labels, only a name unique in the project, so the name carries the adapter's name, the run's hash, the
epoch and the deadline (`computer-<12 hex>-r<run hash>-e<epoch>-d<deadline>`, base 36, a DNS label): the janitor reads
the deadline from the name, so a sandbox still pending, or one Tensorlake suspended, is never ended for a label it
can't read. Every other label is in `/var/lib/agentrun-computer/labels.json`, read once and kept for the process. The
name holds only the run's hash, so the run itself is read from that file. A sandbox whose labels file can't be read
(suspended, or the read fails) carries the hash as `agentrun.run.hash`, and serve's janitor sweeps it by that: at once
when its run is over, at the deadline in its name when no claim holds the run, never while one does, and never a
sandbox whose name has no run hash. Run cleanup scopes the hash to the original server, run and start time.
The processes API answers output as lines with their line ends dropped, so it can't carry the exec contract's bytes: it
reads and writes the labels file alone. No `upload` (the daemon goes through exec's stdin) and no `extend` (the janitor
moves the deadline label). `check()` takes a Tensorlake or project image by name, at most 16 vCPUs, and 1024 to 8192 MB
a vCPU. The daemon user can't be uid 1000, `tl-user`'s.

The client needs `ssh` with OpenSSH certificate and control socket support, plus a writable private temporary
directory. It ignores local SSH configuration and agents. Each connection uses its own short-lived identity.
The provider strips the API key from the child environment. The control socket and files are removed on close.

Run the [conformance suite](src/conformance/tensorlake.ts) with `AGENTRUN_COMPUTER_LIVE_TENSORLAKE=1` and
`COMPUTER_TENSORLAKE_API_KEY` for a dedicated test project. Use `--kind sandbox --concurrency 4` between
the shared sweep's before and after checks. A project key used for normal operations never enables the suite.

## Northflank

```ts
import { providerFor } from "@parcha/agentrun-computer";

// The token and the project are the caller's to pass (serve's NORTHFLANK_API_TOKEN and NORTHFLANK_COMPUTER_PROJECT_ID).
const northflank = await providerFor("northflank", { token, projectId });
const image = await northflank.prepareImage();
const made = await northflank.create({ image: image.value, lifetimeMs: 600_000, network: "none" }, { requestId: "r1#3" });
```

A Northflank computer is a [Northflank sandbox](https://northflank.com/docs/v1/application/sandboxes): a service in your
own project, on Northflank's cloud a Kata microVM, from the box image's public tag (`prepareImage()`, no call) or the
spec's image, its command `sleep infinity`. The project is required and has no default; `teamId` is for an organisation
token alone. It is a sandbox alone for now: no desktop and no Archil mount. Northflank runs on the shared machine-host
adapter ([PROVIDERS.md](PROVIDERS.md)): `src/northflank.ts` is its `MachineHost`, over the Northflank API
(`https://api.northflank.com/v1`, `Authorization: Bearer <token>`) with `fetch`, the shared REST client and Node's
`WebSocket` (no SDK).

| MachineHost | Northflank |
| --- | --- |
| `create` | `POST .../projects/{project}/services/deployment` with the request's name, the plan of its size, the image as `external.imagePath` under `/bin/sh -c 'exec sleep infinity'`, one instance, the packed labels as the workload's annotations and `createOptions.expiryTime` at the backstop (300 s to 7 days); then `POST .../services/{name}/scale` to one instance; the name is the id. A scale that fails deletes the service before create answers, and where that delete fails too create answers `vendor`, so the adapter sweeps the name |
| `get` | `GET .../services/{id}`: `PENDING` and `IN_PROGRESS` are starting, `COMPLETED` running; `FAILED`, one past its expiry (`expiredAt`) or one in a status it doesn't know is stopped, with the reason, so it stays listed and the janitor deletes it; a 404 is none |
| `list` | `GET .../services`, every page, the `computer-` services kept (and the asked name alone when one is asked), each read by `get` for its annotations, which the listing lacks. That read answers the adapter's own read of each listed computer once, within 2 s, so a sweep reads each computer once; a create or delete drops it |
| `delete` | `DELETE .../services/{id}`, a 404 done |
| `exec` | the command-exec WebSocket (`wss://api.northflank.com/v1/command-exec/projects/{project}/services/{id}`) through `framedExec`: an `init` message with the token and argv (no shell, root, `latin1`, no tty), stdin as `payload` messages and its end as `stdInEnd`, `stdOut` and `stdErr` bytes as latin1 strings, the exit from `completion` once the socket closes or 30 s after the last output; `kill` is the shared pid wrapper's, Northflank having none |

An organisation token's paths start `/v1/teams/{team}/projects/...`. No `upload` and no `extend` (the janitor moves the
deadline label, 7 days at most; past the backstop Northflank pauses the service and schedules its deletion). `check()`
takes a registry image reference and the plans' sizes: 1 vCPU with 2048 MB, 2 with 4096, 4 with 8192, 8 with 16384, one
alone taking the other's match. The adapter reads status every 2 s, since a token has 1000 requests an hour. A 409 on
create is `exists`; a 429 a `limit`.

The conformance module, `dist/conformance/northflank.js`, checks `AGENTRUN_COMPUTER_LIVE_NORTHFLANK=1` first, then reads
`COMPUTER_NORTHFLANK_TOKEN` (`token`) and `COMPUTER_NORTHFLANK_PROJECT_ID` (`projectId`), both required, and
`COMPUTER_NORTHFLANK_TEAM_ID`, `COMPUTER_NORTHFLANK_API_URL`, `COMPUTER_NORTHFLANK_DAEMON` and
`COMPUTER_NORTHFLANK_IMAGE` (the run's image, default the box image), never `NORTHFLANK_API_TOKEN`, `NF_API_TOKEN`,
`NF_PROJECT_ID` (which Northflank injects into its own services) or `NORTHFLANK_PROJECT_ID`. Every computer of a run
lives at most 30 minutes.

Unverified until the live run: latin1 carrying every byte both ways; the exec socket holding 75 s of silence with no
ping; output trailing the `completion` message, and the socket closing after it; the exec user root being root; a taken
name answering 409; a service's id being its name; the annotations read back on `get` as given; the quickstart's scale
call after create being needed or harmless; a deleted service answering 404; amd64, with no vendor agent on TCP; and
root making a network namespace.

## Archil

```ts
import { providerFor } from "@parcha/agentrun-computer";

// The key and the region are the caller's to pass (serve's ARCHIL_API_KEY and its archilRegion setting).
const archil = await providerFor("archil", { apiKey, region: "aws-us-east-1" });
const image = await archil.prepareImage();
const made = await archil.create(
	{ image: image.value, lifetimeMs: 600_000, network: "none", mount: { kind: "archil", disk, region: "aws-us-east-1", folder, token } },
	{ requestId: "r1#3" },
);
```

An Archil computer is one of Archil's persistent sandboxes, a microVM from the box image's public tag (`prepareImage()`,
no call) or the spec's image, in the region the provider is made for (`aws-us-east-1`, `aws-us-west-2`,
`aws-eu-west-1` or `gcp-us-central1`; no default, since a key and a disk are each one region's). It is a sandbox alone.
Archil runs on the shared machine-host adapter ([PROVIDERS.md](PROVIDERS.md)): `src/archil.ts` is its `MachineHost`,
over the `disk` SDK (1.15.1, an optional dependency loaded on first use).

| MachineHost | Archil |
| --- | --- |
| `create` | `sandboxes.create` with the request's name, the image as `baseImage`, the labels (packed: Archil takes a value of 1 to 63 letters, digits and `._-`), the size when the spec gives one (1 to 32 vCPU, 256 to 65536 MiB), `maxTtlSeconds` at the backstop (60 s to 24 hours) with `onTimeout` delete for a run's computer or pause for an agent's own, `idleTtlSeconds` 0 (off), and Archil's egress deny for a request with no way out (network `none` and no Archil mount); it answers without waiting for the boot |
| `get` | `sandboxes.get`: Archil's status as `starting`, `running`, `stopped` (paused ones marked `parked`) or `gone`, with the vCPUs and memory it runs at; a 404 or a deleted sandbox is none |
| `list` | `sandboxes.list()`, every page, kept by the `computer-` name prefix and every asked label |
| `delete` | a stop, unless the sandbox is stopping, stopped or ended already, then a delete; a 404 is done |
| `exec` | `sandbox.run` with `collectOutput: false`: the argv as `AGENTRUN_ARGV_<n>` environment variables, which the shell command execs, so nothing is quoted into it; stdout and stderr apart, stdin and its end, the exit code, and the SDK's kill. Archil ends what an exec started when the exec exits attached, so the command marks its exit and the host detaches first: a daemon it started outlives it |
| `upload` | gzip, then base64 through exec's stdin, decoded and unpacked by root: about a third of the daemon's bytes |
| `pause`, `resume` | the sandbox's own: `facts.parks` is `"pause"`, so release `stop` (a run's park) pauses it and attach resumes it |

For an agent's own sandbox, give `spec.owner` and leave out `lifetimeMs` and `mount`. A run's folder belongs to
that run alone. `release(ref, "detach")` pauses the sandbox. A later `attach({ id }, { claim })` resumes it with
its files and processes and resets Archil's pause timer with `setTimeout`. A failed attach that woke it tries
to pause it again. The janitor applies `owner.idleTtlMs` from detach.

Archil's packed labels hold the owner and the first claim. The current claim and detach time are in the
`ledger` option, the same ledger Orgo takes. Share one across provider instances as serve does. The default
lives in one instance's memory. Without its entry the sandbox still lists by owner, but attach, detach and
delete under a claim are refused. An unconditional delete remains available.

The run's folder is the shared `archil` mount kind: the box image's root helper mounts the run's folder with the run's
own minted token, given on its stdin. Archil's native mount is never used: its client's token, readable by root in the
box, reaches the disk's other folders. A sandbox Archil stopped (not paused) is gone to attach, so a run's claim starts
a new one; its folder is on the disk. No `extend` (the janitor moves the deadline label). Archil's errors map by
status: 404 `not_found`, 401 and 403 `denied`, 409 `exists`, 400 and 422 `invalid`, 429 and 503 `limit`.

#### Sandboxes that outlive a run

`ArchilHost.lasting` (`src/archil-lasting.ts`, the contract in `src/lasting.ts`) is for a computer that
is kept over many runs and many runners. Nothing in serve calls it yet, and a run's own computers never go
through it, but for the [listed browser](#in-an-archil-sandbox-the-archil-browser-provider)'s one port. Its caller names and labels these sandboxes itself, and must not use the `computer-`
prefix: that is how the listing above, and the janitor behind it, never see one.

| Call | What it does |
| --- | --- |
| `fork` | A sandbox from the disk of a stopped template, with a name that stands for one request, its own labels and its own time limit. A fork starts with its template's outbound rule, so a template is refused unless it is stopped, reads "deny everything", pauses at its limit, mounts no disk and publishes no port |
| `start`, `stop`, `pause`, `resume` | Read the state first, send the change once, and wait for the state it leads to. A change that is done or under way is not sent. `start` also takes a sandbox that reads `failed`, and boots it from its disk as Archil last saved it |
| `deny`, `denied` | Set the outbound rule to deny everything and read it back; read it alone. A rule with anything allowed over it, or with a field this package does not know, is not "deny" |
| `limit` | Has Archil pause the sandbox this long from now, at most 36 hours after its session began, and reads that back |
| `openPort`, `closePorts` | A token for one port, sent as `X-Archil-Token`; and every token of the sandbox taken back. A request with a good token wakes a paused sandbox, so take them back before a pause |
| `list`, `delete` | Only sandboxes that carry both the caller's name prefix and its labels |

A call with no clear answer (none at all, a server error, or none in time) is never sent again. Where a read of the state
or a look by name settles it, the call answers; where not, or where that read fails, it throws an `UnclearAnswer`. The SDK
repeats most of these calls by itself after a lost answer and has no option against it, so an `UnclearAnswer` has `ended`,
which settles once the SDK is done. Keep your lock on the sandbox until then, and read its state after.

Once such a sandbox runs and denies outbound traffic, `HostedProvider.admit(id)` says whether anybody may be let in. It
starts computerd where none runs: the one on the disk if it reads this release's sha256, else this release's, put there
first. Until then it runs nothing that is on the disk at computerd's path. A computerd that runs is kept, whatever release
started it, because ending it ends the programs under it. Then it checks, from inside, what a computer with network
`none` is held to:

- Archil starts no program of its own in the sandbox.
- computerd is as declared: its user, its fence, no capability.
- The programs' network has no way out, and no outside address answers a program there.
- No outside address answers root in the sandbox's own network, which only Archil's rule closes. This takes a few seconds
  where packets are dropped, so it is asked until it has passed once in a boot, and not again after a pause: the sandbox
  keeps the id of that boot in a file of root's.

It answers `refused` for a way out or a computerd that is not as declared, and `invalid` for a program of Archil's: every
fork of the same template has it too. Any other code says that something could not be read. Let nobody in on any of them.

To make a template:

1. Make a sandbox with `onTimeout: pause`, no mount and no public port. Give it a short limit of its own, such as an hour,
   so one that is forgotten does not run on.
2. Prepare its disk, then set its outbound rule to deny everything.
3. Just before you stop it, run `/opt/archil/archil-sandbox services list` in it as root, by that path. Go on only if it
   exits 0 and prints an empty JSON array. A program made with `archil services create` starts by itself at each boot of
   every fork, before the outbound rule can be read, and Archil's API lists none of them.
4. Stop it. `fork` refuses a template that is not stopped, and `admit` asks for the list again in each fork.

#### A sandbox somebody else made

`HostedProvider.openExisting(id, { holder, folder })` opens a sandbox that its owner makes, starts, pauses and pays for,
for one caller at a time. It makes, starts, wakes, pauses, stops, limits and deletes nothing.

```ts
const opened = await archil.openExisting(id, { holder: 7, folder: "/work/repo" });
if (opened.ok) {
	const { connection } = opened.value; // yours alone
	await connection.client.call("exec.run", { argv: ["git", "status"], cwd: "/work/repo", timeoutMs: 10_000 });
	await connection.close(); // lets go of the sandbox; what you started there runs on
}
```

1. It reads the sandbox's state and its outbound rule. Neither read wakes a sandbox. One that does not run is `refused`
   with its state as the error's `standing` (`paused`, `stopped`, `starting`, `failed`; none for a state not known here),
   and one whose rule is not "deny everything" is `invalid`. Nothing is sent to either.
2. It makes the checks of `admit`, above, which puts this release's computerd there if none runs.
3. It takes the sandbox for `holder`, your number. A higher number takes it over: the programs an earlier caller left
   running end first, and that caller's calls are `refused` from then on. A lower one is `refused` with the standing
   `other`, which means this alone. The same number again is the same caller's, whose programs run on. A computerd of a release before holders is
   `unsupported` until the owner stops the sandbox and starts it again.
4. It checks that the folder is there and that the programs' user, 2510 unless the provider's options say another, may write in it. If not, it is `invalid`.

A sandbox with a name or labels of this adapter's own making is `invalid`, and no error gives the sandbox's id. After its
owner paused and woke it, open it again: the old connection is gone.

A sandbox its owner pauses while a caller has it open stays paused. Archil ends the connection, the caller's calls answer
`gone`, and its `close` reads the state first and sends nothing to a sandbox that does not run. Archil does wake a paused
sandbox for any new command, so two moments are left in which a pause may be undone: while a caller is opening the sandbox,
and the instant between that read of a `close` and what it then sends. Pause it between callers.

serve prices Archil's time at its list prices when no setting names one: $0.055 a vCPU-hour and $0.020 a GiB-hour
([pricing](https://archil.com/pricing), [billing](https://docs.archil.com/administration/billing)).

The conformance module, `dist/conformance/archil-sandbox.js`, checks `AGENTRUN_COMPUTER_LIVE_ARCHIL=1` first, then
reads `COMPUTER_ARCHIL_API_KEY` and `COMPUTER_ARCHIL_REGION`, both required, and `COMPUTER_ARCHIL_DAEMON` and
`COMPUTER_ARCHIL_MAX_LIFETIME_MS`, never `ARCHIL_API_KEY`. The mount cases run where `COMPUTER_ARCHIL_DISK`,
`COMPUTER_ARCHIL_TOKEN` and `COMPUTER_ARCHIL_S3_URL` name a disk in that region; they skip otherwise. Its own cases are
`archil.pause-resume` (a process kept across a pause) and `archil.leftovers` (the sweep finds and deletes a run's
sandbox). Every computer of a run lives at most 30 minutes.

Live in aws-us-east-1 (2026-12-03): processes run as root; a paused sandbox keeps its processes and comes back in
about 0.3 s; Archil's GCP region has no sandboxes.

### Live checks for a long-lived sandbox

An Archil sandbox kept for days leans on more than the provider's contract: a fork of a stopped template, a pause that
loses nothing, no way out, and a port that stays shut. `src/conformance/archil-live/` asks each of these of a real
account, with a made-up app of its own, in one command. It runs from a built checkout of this repository: the npm
package does not hold it.

```sh
pnpm --filter @parcha/agentrun-computer run live:archil --dry-run   # what it makes, and the most it could cost; no key
export AGENTRUN_COMPUTER_LIVE_ARCHIL=1 COMPUTER_ARCHIL_API_KEY=... COMPUTER_ARCHIL_REGION=aws-us-east-1
pnpm --filter @parcha/agentrun-computer run live:archil --only size,no-way-out
pnpm --filter @parcha/agentrun-computer run live:archil --full
pnpm --filter @parcha/agentrun-computer run live:archil --sweep <run id>   # what is left of a run; --delete deletes it
```

| Check | Passes when |
| --- | --- |
| 1 `size` | 8 vCPUs, 16 GB of memory and 50 GB of disk are used, not only listed: the disk is written and read back whole |
| 2 `start` | 30 forks of a stopped template answer from outside in 90 s at the median and 5 minutes at p90 |
| 3 `pause-wake` | 50 pauses and wakes lose no file and no process, awake within 10 s at p95 |
| 4 `no-way-out` | about 20 outbound attempts as root all fail: as made, after a fork, after a pause and a wake |
| 5 `control` | commands, files and 100 MB each way work through Archil's API with outbound traffic denied, by checksum |
| 6 `app-port` | requests, streams and WebSockets work with outbound traffic denied; with the token deleted and the sandbox paused, 100 late requests on old and new connections do not wake it. It says when Archil closed each old connection, and what requests on them did after the token's delete, during the pause and after it |
| 7 `nothing-early` | in 10 forks of a denied template, one of Archil's own services tries to get out from boot on and never does, though the same service does in a fork with no rule; and nothing else set to start at boot starts. It records whether `archil services` can list and delete one |
| 8 `agentrun-inside` | `@parcha/agentrun-serve` from npm and its own Docker sandbox make a run in a denied fork, from what the template holds. Docker's daemon runs in a control group of its own: in the root one it cannot see that swap can be limited, and the server refuses such a host |
| 9 `together` | 10 sandboxes do the same work at once (a build of many short processes over small files, CPU, memory streaming, disk), each within 10% of its time alone, by the medians of three rounds of about 20 s a part. It also reports which sandboxes slowed down alike, a hint that they share a host, and how many machine speeds it saw |
| `facts` | a fork keeps the network rule and boots from disk; it also records how Archil answers a rule changed while paused, a template deleted under its fork, a time limit that runs out, and a create whose answer is lost |

- **Small by default.** 2 forks, 3 cycles, 3 boot forks and 2 at once; `--full` is the counts above. A pass at a small
  count says so (`pass (2 of 30)`). Every count and size is a flag (`--help`), and the cheap checks run first.
- **Results.** A line per check, and a JSON report of everything measured, written again after each check
  (`archil-live-<run id>.json`, mode 0600, ignored by git). A check is `pass`, `FAIL`, `unproven` (it ran, and settles
  nothing: a control failed, the machine was too noisy, or check 7 found no way to plant one of Archil's own services) or
  `ERROR` (it could not finish, and the line names the call that failed). The exit code is 0 only when every check passed
  and nothing is left.
- **Repeats.** A call that failed on the way is made again only where that changes nothing (a read, a file written again
  whole), and the check's line and the report's `repeats` say how often. Any other failure ends the check.
- **Controls.** An attempt to get out counts as stopped only if the same attempt gets out of a sandbox with no rule, or,
  for an address nothing may be behind, reaches an answer put on that address inside a sandbox. What the checks cannot
  see is a packet that leaves and whose answer is blocked: nothing outside listens for one.
- **A shared account.** Every sandbox is named `agentrun-live-<run id>-...` and labelled `agentrun.live=<run id>`, and
  clean-up deletes only what has both. `--max-running` caps how many run at once, counting what an earlier check left.
  Archil deletes each one itself when a session of it reaches the check's time limit; a stopped or paused one stays until
  the sweep. The report and the output hold no key and no port token.
- **Not in the conformance suite**, because that asks one provider contract of a computer from the box image, and never
  forks, stops or opens a port. `test/archil-live.test.mjs` runs all of it against a stand-in that can break each rule.

## Conformance

A provider for another vendor passes the same suite as Docker's, with one command. The suite is data: each case in
`src/conformance/cases/` names its level, its group (`health`, `exec`, `files`, `process`, `provider`, `drift`,
`isolation`, `mount`, `screen`, `input`, `touch`, `apps`, `lifetime`, `browser`, `gpu`) and the capabilities it needs, and uses only `ComputerProvider`,
`ComputerClient` and the suite's assertion helpers, so the same cases run against a provider with daemon `none`.

```sh
pnpm --filter @parcha/agentrun-computer run conformance --provider docker            # or modal, daytona: any registry id
pnpm --filter @parcha/agentrun-computer run conformance --provider ./my-provider.js [--image debian:bookworm-slim] [--only exec,files] [--fixture <path>] [--long] [--concurrency <n>] [--run <id>] [--json]
```

`--run <id>` (`run` in `runConformance`'s options) is the run's id, which every computer it makes carries as
`agentrun.conformance`: the one the live sweep's `--before` printed, so its `--after` deletes this run's computers and no
other's ([PROVIDERS.md](PROVIDERS.md), "The live sweep"). Without it, the run mints a fresh one. Every computer also
carries `agentrun.conformance.runner`, an id each run mints for itself, and the run's own end-of-run sweep and list go
by both labels, so two processes given one `--run` never delete each other's computers.

```text
computer conformance · docker · linux, daemon pid1 · computerd 0.1.0-beta.30 linux/amd64
core health    hello ping unknown-method kind-consistent    ✓ 5
               kind-served
core exec      argv streams exit-code cwd env lc-all timeout ✓ 12
               abort truncation setsid-escapee unprivileged
               user
...
full lifetime  extend                                       - 1
  - lifetime.extend: the provider has no extend()
optional screen screenshot-size                              - 1
  - screen.screenshot-size: the provider does not declare screen
...
core PASS 56/56 · 10 optional cases skipped, not declared · full 10/13 · mount:archil screen input.pointer input.keys input.touch apps.install apps ui extend not declared
```

A Linux provider may set `LANG` to a locale ending in `.UTF-8` or `.utf8` (case insensitive), or leave it unset.
When the caller sets `LC_ALL`, the program gets that value without a default `LANG`.

A hosted vendor runs the exec pre-check first, with `--exec-stream --machine <id> [--quick]`: the module's
`createHost(options)` and `host.exec` alone, on a machine made by hand, checked for a live, two-way stream that keeps text intact,
with no timeout (`src/conformance/exec-stream.ts`; [the contract](../../spec/computer/provider.md#a-hosted-vendors-exec)).
`stdout-unread` writes 4 MiB to `cat` over 10 s with its stdout left unread, then reads it: a write may wait while
nobody reads, but must go on once stdout is read, and every byte comes back in order. After the checks, one more exec
prints what the machine offers the rest of the host, each with what it means: whether root's `unshare -n` works (else
`unshare -Urn`, the gVisor fence, else no fence for network none, open and allow), whether root can open `/dev/fuse`
(Archil), `uname -m` (`facts.arch`), the kernel (gVisor when dmesg says so) and the TCP listeners from
`/proc/net/tcp{,6}` (for `facts.vendorAgentPorts`). These are facts, never a pass or a fail of exec. It exits 0 when
every check passes and 1 when one fails, and `--json` prints `{ host, machine, checks: [{ id, status, words, ms }],
pass, facts: [{ id, value, means }], factsProblem? }`.

An id is resolved through the provider registry, and only there; the usage lists every id it holds. A module path is
resolved from the directory npm was run in. It exits 0 when Core passes, 1 when it fails, 2 on a
usage error, and 3 on a partial run; `--json` prints the report object (`{ provider, providerVersion, kind,
daemonMode, image, daemons: [{ computer, role, version, os, arch, fence?, windowManager? }], only?, coreNotRun?, results: [{ id, level,
group, status, reason?, undeclared? }], core, undeclared, cleanup, computers: { peak, cap? }, notes?, computerNotes? }`).
`computers.peak` is the most computers the run had alive at once, each counted from its create's call until its release
(the text report's `computers alive at once: <peak> at most` line). `--concurrency <n>` (`concurrency` in
`runConformance`'s options, its `cap`) keeps it at `n` or under, for a vendor plan that keeps fewer: a create waits for a
computer to be released, the run's computer is deleted while a case that doesn't use it needs room (and made again for
the next case that does), and a case that needs more at once than `n` fails in words. A failure is listed under
its line with what the case found. A computer's `role` is `"shared"` for the run's computer, which the cases that need
none of their own share, else the id of the case that made it. `daemons` holds each computer's first `hello`, one entry
per computer in the order they answered (empty when none did), so computers of one run that differ are kept apart: a GPU
computer's `fence` is not the run's computer's. The text report prints each as `daemon <computer> (<role>): computerd
<version> <os>/<arch> · fence <fence>` above the verdict. `computerNotes` (`[{ computer, role, note }]`, absent when
empty) holds every note a `create` returned beside its ref, such as a probe target that accepted and sent nothing back,
naming the computer and its role, in the order they came; the text report prints each as `note <computer> (<role>):
<words>` above the verdict, so a run that passes Core never hides one. Notes an
`attach` returns are not carried: cases call `attach` on the provider directly, so the runner never sees them.

`--only` that leaves any Core case out is a partial run: `core` is `"partial"` when every case that ran passed (a
skipped Core case is not a pass) and nothing was left behind, else `"fail"`; `coreNotRun` names the Core cases that did
not run, the text report lists them on a `core not run` line, and the verdict reads `core PARTIAL 11/11 · 53 Core cases
not run` (on Docker, `--only health,provider`), never PASS. A partial run exits 3, so a script that checks for 0 never takes a subset for a Core pass. An
`--only` that names every Core case is a whole run, and can pass.

`--kind <kind>` (`kind` in `runConformance`'s options, never with `--only`) runs a kind's cases, `kindCases(kind)`:
every case whose protocol groups the kind requires or allows (see [Kinds](#kinds-the-computer-an-agent-is-given)),
those that need no group (health, provider, drift) among them. The report carries `kindVerdict` (`{ kind, verdict,
reasons }`), the text report ends on `kind <kind> PASS` or `kind <kind> FAIL: <why>`, and the CLI exits on it: 0 when
the provider passes the kind, 1 when it does not. A provider passes a kind only when it serves it (by its
capabilities), no case of the run failed (a declared optional group that fails would hand a loop a broken tool),
every required group has at least one passing case and no Core case skipped but for an optional group the computer does
not declare, and the run left nothing behind. A Full case that skips is owed by no group: a provider may refuse in
words what its kind does not require, as the phone harness refuses `touch.pinch`, and the report still shows the skip.
A case is written for the systems its `os` names (`caseOs`). Without one, a case that needs exec or processes runs
POSIX programs (`sh`, `id`, `/proc`) and is Linux's alone, and one that needs files names POSIX paths and is no Windows
computer's. A computer of another os skips it in words ("the case is written for linux, and this computer runs
windows"), after the check of what it declares.
`none` is no computer, and `--kind` refuses it in words. Given no cases, a run takes `casesFor(machineKind)`: a
browser's own cases (`browserCases`), every other kind the suite's (`conformanceCases`), in the library as in the CLI;
`kindCases` draws from the same by kind. `kindCases`, `kindVerdict` and `casesFor` are exported, so the serve side reads
the same table.

What a module given by path implements: either a provider file's `create(options)` (see
[Adding a computer](#adding-a-computer)), given the CLI's provider options but the env and run with no drifted
provider, or a conformance module's:

- `export function createProvider()` returning a `ComputerProvider` (sync or async): `id`, `version`,
  `capabilities()`, `check`, `create`, `attach`, `list`, `network`, `connect` and `release`, as in `src/provider.ts`.
  `connect` hands out a connection whose daemon answers the methods in `src/protocol.ts`.
- `export function createDriftedProvider()`, for the drift case: the same provider with a daemon that reports a version
  other than `version`. A computer of that daemon must never be handed out: `create` refuses it (and deletes it), or
  `connect` refuses it. Without this export the case is skipped, so Core does not pass.
- `export function mountFor(kind)`, for the mount cases: a fresh run folder for a mount kind the provider declares
  (`RunFolder`: `{ mount, read(path), write(path, data), close() }`), with its outside, where no computer runs: the
  folder on the host for a bind, the disk's file API for Archil. `undefined` for a kind it cannot make. The runner
  closes each folder when its case ends. `--provider docker` gives a bind of a new folder under the temp directory,
  owned by the provider's user. Without this export the mount cases skip in words.
- `export const conformanceClock`, for a host whose timers run on a clock of its own (a fake host's): `{ now(), sleep(ms) }`,
  the run's clock, which the deadline case reads and waits on, so a 45 s lifetime is waited out on it rather than in
  real time. It reads no earlier than the clock the provider stamps a deadline with. A vendor's module exports none:
  its run waits on the wall clock. `packages/serve/scripts/dial-conformance.mjs` takes it the same way.

Core and Full follow the Kubernetes agent-sandbox conformance levels (KEP-539.2):

- **Core** is what every computer of its kind does; for a linux computer: hello and ping, `exec.run` as a user other than root with no capability in
  any set and `no_new_privs` (`CapEff`, `CapPrm`, `CapInh`, `CapBnd` and `CapAmb` all zero and `NoNewPrivs` 1 in
  `/proc/self/status`, a field not reported failing; the run's spec asks for no user), a HOME that user owns and writes while `/` refuses it, the
  `files.*` and `tar.*` methods, the `process.*` methods, a computer with network `none` (`network:none`: a provider
  that cannot make one fails Core, and the suite never asks for a wider network instead), `check`, `create`, `attach`
  (with the spec it reads back: the network and image create asked for, and a non-root `user` as `uid:gid`), `list`,
  `network` read-back and `release` (a deleted computer stays gone: after a refused connect, `attach` by id, a second
  connect and `list` find nothing, so a vendor that wakes a machine on the next request fails), `release(ref, "stop")` as declared (a provider whose `capabilities().release` holds
  `"stop"` lists the computer stopped until it is deleted, or, when it also declares `stopDeletes`, leaves it neither
  listed nor attachable; one that does not refuses stop as `unsupported`, in words, and the computer stays listed and
  running), a change to a network the provider does not declare refused with the
  network unchanged (Core asks for no network the provider could give), a computer that does not run past its deadline
  (after a sweep, for a janitor provider), and the drift checks. Core passes when every Core case passes and the run leaves no computer
  behind.
- **The vendor's agent** (`isolation.vendor-agent`, Core where declared): a provider whose computers run beside the
  vendor's own agent declares that agent's TCP ports, its own fact, as `capabilities().vendorAgentPorts` (Daytona
  `[2280]`, E2B `[49983]`, Modal `[]`); a child daemon must (`coreGroups` holds `vendor-agent` for daemon `child`).
  The case runs `computerd probe` through `exec.run`, as the computer's user, against each port on `127.0.0.1` and
  `[::1]`, and against the outside (`OUTSIDE_TARGETS`: `1.1.1.1:443`, a public IP literal, and `example.com:443`, a
  DNS name): every target must read `refused`, and the probe's `interfaces` must be `["lo"]`. So it proves, per
  provider, that a tool reaches neither the vendor's agent nor any address. A provider that declares nothing (Docker:
  no agent inside) skips it in words.
- **What root runs** (`isolation.root-runs`, Core wherever exec runs): through `exec.run`, as the computer's user, the
  case reads `test -w` on root's `PATH` directories, the daemon, the Archil helper and client, the vendor's agent and
  init's table where an image has them, and every directory above each (`ROOT_RUNS`), and fails on any it may write. A
  path on a read-only mount is closed (BusyBox's `test -w` reads the mode bits alone, so the case reads the mount's
  options too). It checks write access alone and changes nothing.
  `mount.archil-isolated-durable` runs the same check on its Archil computer.
- **Core by kind.** `coreGroups(kind, daemon)` is what a computer of its kind must declare (the table in
  [The protocol extension](#the-protocol-extension-kind-daemon-modes-screen-input-apps-lifetime)): exec, files,
  processes and network `none` wherever computerd runs, screen and keyboard and pointer on a desktop, screen and touch
  on a phone. `health.kind-consistent` checks the kind, os and daemon pair, that hello's kind and groups are the
  provider's, and that kind's Core groups are declared; `health.kind-served` that hello declares every group its
  setting kind needs to be given to an agent (`kindServed`); `provider.check-refuses` also asks `check` for
  `maxLifetimeMs + 1`. Where the kind makes them Core: `screen.screenshot-size` (every pixel of the PNG decodes, its
  IHDR size is `width` x `height`, `scale` is above 0, a region shot decodes and has the region's size, and on a
  desktop the fixture's four colors are where it paints them; the suite reads 8-bit, non-interlaced PNGs of at most
  16384 pixels a side and 2^25 pixels, and inflates no more than their IHDR gives), `input.click-lands` (a single and a double click show in the fixture's log at their
  point, with their count), `input.type-text` (`Hello, agentrun! 123` arrives exactly),
  `input.key-table-refuses-unknown` (a batch whose second action names `Hyper_Q` gives `done` 0, `failed.index` 1,
  kind `invalid`, and runs nothing), `input.actions-stops-at-first-failure` (move, left button down, move off the screen,
  click: `done` 2, the press released where it was, no click, and a later click lands, so nothing was left held), `touch.tap` and `touch.swipe` (the
  fixture app logs the tap at its point, and the swipe's start and end), `apps.install-launch` (installed, listed, in
  front when launched and not when terminated) and `ui.observe-shape` (every node typed as the protocol says, inside
  its window, with the fixture's button found by its id and text).
- **Full** is each optional capability a provider declares: network `open` (`network:open`), a network allowlist
  (`network:allow`), each with a change of a computer's network to it and back to `none`, refused or applied
  truthfully, on a computer of the case's own (`provider.network-switch`, `provider.network-switch-allow`), the janitor for a provider whose lifetime is `"janitor"` and that stops computers and keeps them
  (`lifetime:janitor`, `release:stop`, and no `stopDeletes`), a takeover by label (`provider.release-older`, which
  needs nothing declared: computers of one run at epochs 1, 2 and 3 and one of another run at epoch 1 carry and read
  back `agentrun.run` and `agentrun.epoch`; `releaseOlder` at epoch 3 deletes 1 and 2 and keeps 3 and the other run's,
  by id and by label; at epoch 2 after it, it is refused as fenced and deletes nothing), and a spec that
  asks for root (`user:root`, from `capabilities().user` holding `"root"`) or another uid (`user:uid`), still with no
  capability in any set and `no_new_privs`, read as in Core; and from the extension `touch.pinch` (two fingers logged
  moving apart), `lifetime.extend` (`extend`: made with 45 s and extended to 120 s, at 60 s it answers ping with a
  process started earlier still running and `list()` shows the new deadline; three extends are refused with the
  deadline unchanged: to an earlier deadline, to maxLifetimeMs + 1, and, 60 s after create, to maxLifetimeMs less 30 s,
  within the cap on its own but past create + maxLifetimeMs; a cap under 3 min skips it), and `lifetime.idle`, a long
  case that runs only with `--long` (`long` from code; the live sweep gives it): a computer made with 10 min, left with
  no call and no connection for 6 min, past a vendor's idle timer, is still listed running and answers ping.
- **`screen.watch` is Core in the screen group**: through the provider's `watch()`, the first frame decodes (a PNG
  whole; a JPEG walked to its end, as the suite has no JPEG decoder) to the size it says, of the screen `screen.shot`
  reads; on a computer with `input.pointer`, a pointer move through `input()` is a new frame with the cursor where it
  went (a frame with no cursor is not it). It replaced `screen.stream`, which
  checked a vendor's URL: the live view is proxy only (the user-approved decision, 2026-11-09).
- **The mount group is Full**, optional for every kind until the cutover decides. "Mounts the run's folder",
  `mount.run-folder-bind` and `mount.run-folder-archil` (`mount:bind`, `mount:archil`, from `capabilities().mount`):
  on a computer of its own made with the run folder `mountFor(kind)` gives, `check` takes the spec, `attach` and `list`
  read the mount back as asked (`readBackOf`), a file written outside is read at `/workspace` with `files.read`, one
  `files.write` makes there is read outside, and `cat <file>` run through `exec.run` with `cwd: "/workspace"` prints
  it. For Archil, no read-back holds the token. `mount.undeclared-kind`: each kind the provider does not declare is
  refused by `check` with `field: "mount"` in words, and by `create` with `check`'s words, before any vendor call, with
  the token in no refusal; a provider that declares every kind skips it.

A case needs groups (declared by both `capabilities().groups` and hello), networks, the janitor, a user, a mount kind, or an optional
provider method (`extend`, `stream`, declared by being there). When a Core case needs what its kind requires and the
provider or the computer lacks it, the case fails in words: `a desktop computer with daemon pid1 must declare screen:
the provider does not declare screen`. Any other need that is not declared skips the case with the reason, never
fails it, and names it in `undeclared`; a Core case skipped so is not Core for this kind of computer: the report lists
it under `optional`, never under `core`, it is out of Core's count, and the verdict says how many (`9 optional cases
skipped, not declared`). Any other skip of a Core case (no fixture given, no way to observe a touch)
is not a pass, so Core does not pass.

The cases that check what input did read a fixture's own log, with no model. `--fixture <path>` (`fixture` from code)
names it: `computerd-fixture` for a desktop, a test-only static binary the case writes with `files.write` and starts
with `process.start` (`--log <path>`), a 200x200 override-redirect window at (0, 0) in four colors (red, green, blue,
yellow, clockwise from top left) that grabs focus; or the fixture APK for an Android phone (`ai.agentrun.fixture`,
installed with `apps.install` and launched, logging to its files directory, with a button
`ai.agentrun.fixture:id/button` that reads `agentrun fixture`). Each event is one JSON line (`ready`, `down`/`up` with
button and point, `wheel`, `key`, `text`, `touch` with finger and phase); `src/conformance/fixture.ts` is the
contract. A case that needs it and was given none skips, so Core cannot pass on a desktop or phone without it. The
fixture is stopped when its case ends, once launched, even when it never logged ready. A phone that declares neither files nor `ui` skips the touch cases:
`no way to observe the effect: declare files or ui`.

The suite makes every computer with the label `agentrun.conformance=<run id>`, image `--image`, a 30-minute lifetime
and network `none` (`open` for a phone that declares no `none`, since its kind does not require it). It deletes each computer a case made when the case ends, and the shared one at the end; for a
provider with lifetime `"janitor"` it then sweeps that label, and it lists the label to show nothing is left. A case
that runs past 3 minutes fails and its computers are deleted. Every provider call is bounded: a create or connect for
the shared computer that does not answer within 3 minutes fails the cases that need it, a release, sweep or list
that does not answer within a minute is named in `cleanup.errors`, and a computer or connection that arrives after
its case ended is deleted or closed as it arrives and named in `cleanup.late`; the run waits, bounded, for every
create a case started, a refused one included, so a late computer is deleted before the report returns. A call still
pending when that bound (a minute) runs out is named in `cleanup.errors`, since what it makes may be left, and Core
fails, as it does for a computer left behind. A case calls
`t.create(extra)` for a computer it needs, or `t.attempt(spec, by?, requestId?)` for create's result as it is (a refusal it
expects, or the drifted provider's computer; each attempt is a new request unless `requestId` retries one). With `--provider docker` and no
`COMPUTER_DOCKER_DAEMON`, a `docker version` that does not answer within 30 s is killed and the run fails, naming the call. The CLI exits once the report
is out. Cases do not assume root: the suite assumes only that the
computer's `HOME`, which the provider sets, is a directory its user can write, and works under
`$HOME/agentrun-conformance-<run id>`.

From code: `runConformance(provider, { image, only?, signal?, drifted?, mountFor?, caseTimeoutMs?, cleanupTimeoutMs?,
fixture?, fetch? })` returns the report, and `formatReport(report)` the text above.

### Provider health: time to interactive (`--tti`, `--burst`)

Whether a provider works today, and how fast, measured through this package's own provider layer. Time to interactive
(TTI) is the time from a computer's `create` call to the answer of its first command: `create`, `connect` (computerd's
hello) and one `exec.run`, read on the run's clock; the delete comes after and is not timed. `--tti <n>` makes `n`
computers one at a time, each deleted before the next; `--burst <n>` makes `n` at once. Either runs alone, or both, the
burst after. It runs as cases of the conformance runner (`src/conformance/tti.ts`), so a provider the CLI can make gets
it with nothing more: the module's settings and keys by name, its image, the run's label, the deletes, the sweep and
the list that shows nothing is left.

```sh
pnpm --filter @parcha/agentrun-computer run conformance --provider daytona --tti 100 --burst 100 [--image <image>] [--json]
```

```text
computer tti · daytona · linux, daemon pid1 · image default
came up: yes
serial n 100 · ok 100/100 (100%) · median 512 ms · p95 640 ms · p99 702 ms · score 94.28
burst  n 100 at once · ok 98/100 (98%) · median 830 ms · p95 1410 ms · p99 1630 ms · score 87.27
  ✗ 2x create failed (limit): ...
cleanup ✓ 0 left · 200 deleted
computers alive at once: 100 at most
tti FAIL: 2 of 200 computers did not come up
```

(The numbers above show the shape, not a measurement.) `came up` is `yes` when any computer ran its first command, else
`no` with the first reason one did not. It exits 0 when every computer came up and the run left nothing behind, else 1,
and 2 on a usage error; `--tti` and `--burst` take `--image` and `--json` and refuse the suite's flags. `--json` prints
`{ provider, providerVersion, kind, daemonMode, image, command, cameUp, why?, serial?, burst?, pass, cleanup, computers,
daemons, notes?, providerNotes? }`, each shape `{ n, ok, successRate, ttiMs, stats: { median, p95, p99 }, score, errors:
[{ words, count }] }`. From code: `measureTti(provider, { image, iterations, burst, clock?, signal? })`, `formatTti`,
`ttiStats` and `ttiScore`.

The yardstick is ComputeSDK's sandbox benchmark ([computesdk/benchmarks](https://github.com/computesdk/benchmarks), MIT;
`benchmarks/sandbox/tti.bench.ts`, `scoring.ts`, `src/util/stats.ts`), and three things are theirs as they wrote them:
TTI from create's call to the first command's success, with destroy left out; the statistics, 5% of the times trimmed
from each end, the median of the rest, p95 and p99 by nearest rank; and the score, each of median, p95 and p99 as
`100 * (1 - ms / 10000)` (0 at 10 s or more), weighted 0.6, 0.25 and 0.15, times the success rate. Their board's runs are
100 computers through 100 slots, all launched at once: `--burst 100`. Where this differs:

- The first command is `echo agentrun` through computerd's `exec.run` (no shell; `cmd.exe /d /c echo agentrun` on
  Windows), not `node -v`: a run's image need not carry Node.
- TTI is through this layer, so it holds what a provider does in `create` beyond the vendor's own call (on most remote
  providers, putting computerd in the machine and starting it) and `connect`'s hello. It is the time an agent waits
  here, not the vendor's SDK alone.
- Each computer is made as the suite makes them: the run's label, a 30-minute lifetime, network `none` where the kind
  requires it, and the module's image (`conformanceImage()`, such as Daytona's `default` snapshot or E2B's `desktop`
  template) unless `--image` names one. ComputeSDK's sandboxes have an open network and each vendor's default image.
- One computer has 150 s to come up in all (their bounds: 120 s for create, 30 s for the command), and the clock reads
  whole milliseconds.
- The serial shape is their `sequential` one, retired from their board on 2026-08-11; it is kept here because a provider
  that fails only under a burst is a different finding from one that fails alone.
- A burst's computers are deleted one after another once the burst ends, outside the time; theirs each destroy its own.

What it cannot drive, and why: a browser (Browserbase, Kernel, local Chrome) runs no command, only CDP, so it is not
measured (`came up: no: the provider declares no exec`). A dial host (Cloudflare, Fly, and E2B, Modal or Daytona with
`COMPUTER_<ID>_CONNECT=dial`) makes machines that dial a server the internet reaches, so from this CLI every create is
refused in words; its Core runs inside `packages/serve/scripts/dial-conformance.mjs`, which has no TTI mode. Archil is a
mount here, not a computer provider, so there is no Archil sandbox to time.

## Persistent computers: an agent's own

A run's computer belongs to its run: it has a deadline (`lifetimeMs`, required), and the janitor or the vendor ends it
once the deadline passes. A persistent computer belongs to an agent instead. It outlives the agent's runs, which take
it one at a time, and it keeps its files between them. The contract, in `src/provider.ts` and `src/labels.ts`:

- **Declared.** A provider that keeps computers for agents declares `capabilities().persistence`:
  `{ keepsState: true, resume }`. `keepsState`: a detached computer keeps its files. `resume`: `true` when it comes back
  as it was, its processes still running; `false` when it boots again from its kept disk. A provider that declares none
  refuses `spec.owner` in `check()`, in words, before any vendor call, and refuses `release(ref, "detach")`, the
  computer left as it was.
- **Owned.** `spec.owner: { agent, idleTtlMs? }` makes the computer the agent's. It has no run deadline: the rule that
  refuses a computer with no deadline is a run's computers' alone, and an owned spec that names `lifetimeMs` is refused
  (`checkTenure(spec, capabilities)` holds both rules, for every provider's `check()`). The computer carries the owner
  label, `agentrun.owner=agent:<id>` (`OWNER_LABEL`), and `agentrun.idle-ttl-ms` (`IDLE_TTL_LABEL`) when the owner set
  an idle TTL; `ownerLabels(owner)` gives both and `ownerOf(labels)` reads them back.
- **Detach.** `release(ref, "detach")` stops the computer with its state kept. It stays the agent's, listed `stopped`,
  with `detachedAt`, when it was detached. Only an owned computer detaches: a run's computer refuses it in words and
  runs on. `"delete"` deletes an owned computer, and only the agent or its owner asks for that: the caller's rule, not
  the provider's.
- **Attached under a new claim.** A run takes the computer with `attach({ id }, { claim: { run, epoch } })`. The
  provider brings it back (starts it, when detached) and records the claim, so the computer carries the run's
  `agentrun.run` and `agentrun.epoch` and `releaseOlder` of that run finds it. A claim of the same run below the epoch
  the computer carries is refused as fenced, with nothing changed. A claim on a computer with no owner is refused: a
  run's computer belongs to its run.
- **The janitor.** A computer is owned when it carries the owner label or its provider's `list()` marks it `owned: true`
  (with `owner` when the listing knows it: a vendor whose stopped computer shows no labels). `sweep` never deletes an
  owned computer by a deadline. It deletes one only when its owner agent is
  gone (`ownerGone(agent)`, the caller's answer, in `SweepOptions`), or when it has been detached for longer than its
  owner's idle TTL. An owner label it cannot read keeps the computer: the janitor never deletes an agent's state on a
  rule it cannot read. On a provider that declares persistence it sweeps owned computers under lifetime `"vendor"`
  too, since no vendor ends them. `releaseOlder` detaches an owned computer of a lower epoch and never deletes it: the
  new claim attaches it.
- **Conformance.** `provider.owner` and `provider.detach` are Core for every provider: `check()` refuses an owner
  without persistence, and a lifetime with one; a run's computer refuses detach and runs on. `provider.persistence` is
  Full, run where persistence is declared: create with an owner, write a file, detach, attach by id under a new claim,
  read the file back (with `resume`, find the process still running), refuse a fenced claim, then delete.

`test/fake-computer.mjs`'s `persistence` option is a provider that declares it and passes the cases. Orgo's provider
is the first vendor to wire it.

## Adding a computer

A new computer is one provider file and one descriptor, `src/descriptors/<id>.ts`, declared once and listed in
`DESCRIPTORS` (`src/descriptors/index.ts`). Everything else is derived from the descriptors: the registry
(`src/providers.ts`, id to `load()`), the kind registry's `PROVIDERS` (Settings' rows), and the ids. The conformance
CLI (and serve) resolve providers through them, so neither needs an edit:

```ts
export const FLY = defineProvider({
	id: "fly",
	label: "Fly",
	keys: [{ name: "FLY_API_TOKEN", option: "apiToken", required: true }], // each key and the create() option it fills
	metered: true,
	mounts: [],
	network: ["none", "open"], // the network forms its computers make: none, open, allow
	capabilities: [{ kind: "linux", groups: ["exec", "files", "processes"], isolation: "microvm" }], // one per configuration
	load: () => import("../fly.js"),
});
```

A descriptor is data and a lazy `load()`: it imports `../descriptor.js` and other descriptors alone, so loading the
registry, the kind registry or the package root loads no provider and no vendor SDK. `defineProvider` checks it when
it is declared (`descriptorProblems`), in words. Its fields: `id`, `label`, `keys` (each key's name, the option it
fills, and whether it is required), `settings` (a setting that is no key but fills an option, with its default),
`metered`, `mounts`, `network` (the network forms its computers make, at least one of none, open and allow),
`capabilities` (the kind, groups and isolation of each configuration, the isolation its provider's `capabilities()`
declares when built with the configuration's options: the router's isolation need reads it), `defaultImage` (by setting kind),
`prepareImage` (a provider whose `prepareImage()` answers its image before a run: it builds, pulls or names it), `imageEnv` (the server's environment variable
that, when set, names the image of every computer of the provider, as Daytona's `AGENTRUN_DAYTONA_SNAPSHOT`), `connect`
(whether its machines dial the server: `dial` always, as Fly Machines' and Cloudflare's; `either`, as its `connect`
option says, which one of its settings fills, as E2B's, Daytona's and Modal's; absent, never), `local`
(a computer on this host), and
`ledger` (the option a provider's ledger fills), and `secrets` (the option a store of the secrets the provider makes for
itself fills, `ProviderSecrets`: Agent37's SSH key; serve passes its sealed store). `connectOf(descriptor, options)` answers `dial` or `exec` for a provider
made with those options, without building it; its built host's `facts.connect` is the same answer, and a server reads
it to say where its runs can't take a dial (a runner in a process of its own). `providerFor(id, options)` builds a provider by id from its options and
refuses an id it does not hold, naming the ones it does. The provider file, `src/<vendor>.ts`, exports what a
`ProviderModule` is:

- the provider class, which implements `ComputerProvider` and reports the registry id as its `id`;
- `create(options)`, the provider built from its options alone, its key included, and refused in words when one is
  missing or wrong, never echoing a key. It reads no environment (see [Settings](#settings)), and exports no names of
  variables;
- optionally `conformance`, `() => import("./conformance/<vendor>.js")`: a module that reads the run's settings from
  the environment by its own `COMPUTER_<ID>_*` names (`settingsFromEnv(env)`, with `ENV` listing every name it
  reads; never a vendor's bare variable such as
  `DAYTONA_API_KEY`, which on a shared host may hold another account's key, not even as a fallback), bounds a
  conformance run's computers and makes the drifted provider (`createProvider()`, `createDriftedProvider()`,
  `conformanceImage()`, `conformanceNotes`), building them through `create()`. Without it the CLI runs `create()`'s
  provider with the CLI's options, and the drift case skips, so Core does not pass.

Docker's conformance module reads `COMPUTER_DOCKER_DAEMON` (`daemonPath`; unset, `create()` takes this package's daemon
for Docker's architecture, from `docker version`), `COMPUTER_DOCKER_DAEMON_CACHE` (`daemonCache`) and
`COMPUTER_DOCKER_USER` (`user`); the provider's `image` is an option only, which no module reads from the environment
(see "The image"). Modal's, Daytona's and E2B's read the names in their sections. `test/providers.test.mjs` holds every
provider file to its registry line and its line to this shape, checks that the CLI's usage names every id, and runs
`scripts/check-env.mjs` on `src/`. Run the suite on the new computer, by path before its line exists and by id after:

```sh
pnpm --filter @parcha/agentrun-computer run conformance --provider ./packages/computer/dist/fly.js
pnpm --filter @parcha/agentrun-computer run conformance --provider fly
```

## Build

```sh
pnpm --filter @parcha/agentrun-computer run build          # the TypeScript, into dist/
pnpm --filter @parcha/agentrun-computer run build:daemon   # dist/computerd-linux-amd64 and -arm64, and dist/computerd.json
```

`build:daemon` builds the daemon with Go 1.26.11 or newer when Go is on PATH, and records the daemon source it came from in
`dist/computerd.json`. Without Go, it takes both binaries from npm, but only when the package's `computerd.json` names
the same daemon version and source as the checkout and the files have the recorded sha256 (`scripts/daemon-source.mjs`);
otherwise it stops and says to install Go. Each release carries the record, so a checkout of a released version needs no
Go until its daemon changes.

The daemon has a version of its own, `src/daemon-version.ts`, which its hello reports. The file also records the source
and the sha256 of both binaries. Releases that leave it alone ship the same bytes, so a server and a runner on different
releases accept each other's daemon. A change to the daemon's source, its Go version or its build raises the version, above
every earlier one, and records the new values, which `build:daemon` prints; `node scripts/check-daemon-version.mjs --base
origin/main` checks it, as CI does.

## Tests

```sh
pnpm --filter @parcha/agentrun-computer test               # unit tests: no Go, no Docker
cd packages/computer/daemon && go vet ./... && go test ./...
AGENTRUN_COMPUTER_LIVE_DOCKER=1 pnpm --filter @parcha/agentrun-computer run test:docker
AGENTRUN_COMPUTER_LIVE_DAYTONA=1 COMPUTER_DAYTONA_API_KEY=... [COMPUTER_DAYTONA_SNAPSHOT=<snapshot>] pnpm --filter @parcha/agentrun-computer run test:daytona
AGENTRUN_COMPUTER_LIVE_MODAL=1 pnpm --filter @parcha/agentrun-computer run test:modal   # also needs COMPUTER_MODAL_TOKEN_ID/SECRET, for an account you can bill
AGENTRUN_COMPUTER_LIVE_E2B=1 pnpm --filter @parcha/agentrun-computer run test:e2b # also needs COMPUTER_E2B_API_KEY, for an account you can bill, and the e2b package
AGENTRUN_COMPUTER_LIVE_BOXD=1 pnpm --filter @parcha/agentrun-computer run test:boxd     # also needs COMPUTER_BOXD_API_KEY, for an account you can bill, and the @boxd-sh/sdk package
AGENTRUN_COMPUTER_LIVE_GROUNDBOX=1 pnpm --filter @parcha/agentrun-computer run test:groundbox   # also needs COMPUTER_GROUNDBOX_API_KEY, for a team you can bill
```

`pnpm test` also runs `test/local-chrome-live.test.mjs` on a real Chrome where one is on PATH (or `CHROME_PATH` names
one) and starts here with its sandbox on: it creates a local browser, drives it over CDP, checks that a service on this
machine's loopback is out of its reach, and releases it. Elsewhere it skips with the reason.

Where Xvfb is on PATH, the Go tests also run the X client, and screen and input against the fixture, on a real X
server; elsewhere those tests skip in words and the fake X server's tests still run.

The live tests run the conformance suite on Docker, one test per case, on a plain computer and on a desktop built from
`test/fixtures/desktop/Dockerfile` by `ensureImage` with `computerd-fixture` built from `daemon/cmd/fixture`, and the
CLI against
`alpine:3.20`; the rest of
them check what only Docker shows (the user, sizes, tmpfs mounts and hardening flags in `docker inspect`, the daemon
mount, the socket directory, hello's arch against Docker's, `/work` as the user's home, the daemon's exit 0 on `docker
stop` and at its deadline, attach by a container's name). They need Docker, `debian:bookworm-slim`
and `alpine:3.20` pulled, both builds, and Go on PATH (the drift case builds a daemon of another version). They use
the daemon for Docker's own architecture, and remove every container they make by its exact name, pass or fail.
`test/docker/image.docker.test.mjs` builds fresh `alpine:3.20` recipes: once for three concurrent callers, reused on
the next call, from three processes at once, and a broken one refused in words; it removes each tag it made. Another,
`test/docker/pid1-commands.docker.test.mjs`, runs the adapter's pid1 entrypoint and install (Modal's) exactly as sent, in
a Debian and an Alpine root container with no network, and checks that init comes up as uid 1000 with no capabilities
and `no_new_privs`, and answers hello over `computerd stdio`. Those root containers keep Docker's default
capabilities and add CAP_SYS_ADMIN and CAP_NET_ADMIN (init `--own-network` needs both, and Modal's root holds every
capability), or every one (`--cap-add ALL`), with no `--cap-drop`: with `--user 1000:1000`, `exec.run` reads every
thread of init and its own status with all five sets zero and `NoNewPrivs` 1; `--user 0:0` has init refuse to start,
and so does a root container without CAP_SETPCAP, in words. `test/docker/loopback-block.docker.test.mjs` starts init
as Daytona, E2B and Modal start it, in an Alpine root container beside a stand-in agent (BusyBox `nc` as root on 2280
and 49983, on every interface): root reaches the stand-in, and a program of the computer's user, through `exec.run`,
finds every port refused on both loopbacks and the container's own address, and `1.1.1.1:443` and `example.com:443`
refused though the container itself has Docker's bridge, sees `lo` alone, and still reaches a
listener of its own; a root without CAP_SYS_ADMIN, and a container where another process holds the computer's uid,
have init refuse to start in words. The Daytona and E2B command tests give their containers the same two
capabilities.
`test/docker/e2b-commands.docker.test.mjs` runs the E2B provider's install, init and bridge as sent, in a root
container of the desktop fixture's image, starts Xvfb through the daemon on the display init was given and waits for
hello to declare the screen, and checks that `deadline.extend` moves up to `--max-deadline` and no further. The
programs the daemon starts get no `DISPLAY` of init's (it passes on only PATH, HOME, USER and LOGNAME): a caller that
starts a GUI program gives it `DISPLAY` in the request's `env`, on E2B as on Docker. The surface is that caller for an
agent: on a desktop whose hello names a display, `shell.run` and `processes.start` add it under the call's own `env`.
`processes.start` is `process.start` with `orphans: "keep"`, so an app (or the app a launcher forks) stays open after
the call, where `exec.run`'s guard ends everything its command started.

## Acknowledgements

The daemon copies code, with credit, from two Apache-2.0 projects. NOTICE names them; UPSTREAM.json records each copied
file, the commit, and what changed. It has no Go dependency outside the standard library: the terminal is opened with
its own ioctls (pty(7)) rather than with github.com/creack/pty.

- [E2B infra](https://github.com/e2b-dev/infra), envd: the user, credential and environment setup of a process; a
  file's entry info and the listing to a depth.
- [Kubernetes agent-sandbox](https://github.com/kubernetes-sigs/agent-sandbox), sandboxd: the exit status and the
  bounded output of a run with limits; filesystem errors, mkdir, move and remove, and tar extraction confined to its
  directory; the process registry, and a process's stdin, signal and terminal resize.
- E2B envd also gives the signal names, the process list and the terminal's read loop.
- [Rivet sandbox-agent](https://github.com/rivet-dev/sandbox-agent)'s process runtime (Rust; no code copied) is the
  design reference for a bounded log per process, the process snapshot in a list, and reads that wait for output.
