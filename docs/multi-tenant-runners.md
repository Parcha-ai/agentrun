# Threat model: a runner shared by many customers

This page is for an operator who runs AgentRun runners that hold many customers' runs at once. It says what keeps one
run from another and from the operator's network, what does not, and what to set. Written 2026-11-20 against
`main` at the commit this page landed in; each control names the code or test that holds it.

**The rule:** a run reaches only its own folder, its own box (sandbox) and its own grants.

## Who attacks what

| Actor | Can | Wants |
| --- | --- | --- |
| A customer's agent, steered by a page, an email or a file it read (prompt injection) | Call the tools its agent was granted, with any arguments | Another customer's files, keys or memory; the operator's network (cloud metadata, internal services) |
| A customer's code in its box | Anything inside the box | The same, from the box |
| Another run on the same runner | The same as the first | The same |

The operator, the runner's image and the store are trusted. A runner that is itself compromised reaches every run it
holds and, because the runners of one server share its store, is not limited to those: nothing below defends against
that. Runs that must be kept from each other even then need servers and stores of their own.

## Controls

| Boundary | Control | Where it is held |
| --- | --- | --- |
| Run ↔ run, on one runner | Each run is a process of its own, as a uid of its own (slot `s` is uid and gid `1001 + s`), in its own group alone, no capability, `no_new_privs`. The runner's user is in one group (its own) and in no slot's. While a run holds its slot, its folders are the slot's uid's and the runner's group's (`2770`, setgid), so no other slot can enter them. At the run's end every process of the uid is killed, its files in the shared temporary folders removed, and its folders given back to the runner, so the slot's next run cannot enter them. | `packages/serve/runas` (`own`, `reap`, `run`), `runner/run-child-host.ts`; `runas/privileged_test.go` (real helper, as root in CI); `docker/image-custody.sh` (the built image) |
| Run ↔ store | A run's process reads and writes the store only over a channel to its runner, each call checked against its claim (its own run, its own agent). The store URL, seal key and API token stay in the runner. | `runner/run-child-host.ts` (`storeCall`), `test/run-isolation.test.mjs` |
| Run ↔ runner's tools and spend | A run's process reaches its MCP servers and its computer through its runner, which holds their credentials. The runner holds each MCP call to the run's tool settings again (a deny or a pin refuses it; an ask needs a person's approve command for that call's id and arguments, spent once). The runner admits each paid step it makes for the run (a priced MCP call, a computer's time) on a ledger of its own before the run's ledger is asked. That ledger reads the cap from the run's launch and raises, and keeps what the runner spent in a store row the process can neither read nor write. | `runner/held-mcp-gate.ts`, `runner/runner-ledger.ts`, `test/run-child-runner-checks.test.mjs` |
| Run ↔ keys | A run's process is handed its own keys on a pipe; secrets are never in an environment or a command line. | `secrets.ts`, `image-custody.sh` (canaries) |
| Run ↔ runner's disk | Shell and the coding tools run in the run's box. Claude's own built-in tools are off; Claude's file tools are the host's (`mcp__hands__read`, `write`, `edit`, `bash`), which act on the box. | `run-adapters-claude-agent/test/tool-off.test.mjs`, `serve/test/claude-box-files.test.mjs` |
| Run ↔ operator's network, by URL | `web_fetch` and `web_save` refuse loopback, private ranges, carrier-grade NAT (100.64/10), link-local (169.254/16, cloud metadata), unique-local and multicast addresses, by name (`localhost`, `*.local`, `*.internal`) and by every address a name resolves to; each redirect hop is checked again and the connection is dialled at the address checked, so a second DNS answer is never used. Ports 80 and 443 only. | `pi-browser/src/core/public-fetch.ts`; `pi-browser/test/public_fetch.test.mjs`; `serve/test/runner-web-guard.test.mjs` (on a runner apart from its server) |
| Run ↔ operator's network, by MCP server or calendar | Same address check, https only. An owner may allow named private-network hosts (Settings → MCP servers). **On a shared runner set `AGENTRUN_PRIVATE_HOSTS=none`**: no owner's list is then read or saved, so an owner cannot point an MCP server or a calendar at the operator's private network. A range list (`10.20.0.0/16`) narrows the allowance instead. Loopback, link-local and the machine's own addresses stay refused either way. | `serve/src/mcp-private-hosts.ts`, `serve/test/mcp-private-hosts.test.mjs` |
| Session's model key ↔ another process of the same user | The model proxy checks who holds the client's socket, read from `/proc`: only the exact process the session's machine spawned (its pid and start time), never its children or the host. A child of that process holds a copy of its socket from fork until exec closes it, so while every other holder is such a child, still running that process's own program (not exec'd yet), the check looks again for about a second; a child that still holds it then, or one that has exec'd, is refused. It refuses such a process with a 403 and logs it (with the session and the reason, never a key). `AGENTRUN_MODEL_PROXY_PEER_CHECK=log` admits it and only logs what it would refuse (`would_refuse`); `off` checks nothing. On Linux, a host whose `/proc` can't be read starts no proxy unless one of those is set. A connection it can't attribute (no holder readable, and another process of the user hides its files too) is admitted under either `enforce` or `log` and logged `unattributed`. | `run-adapters/src/host/peer.ts`, `run-adapters/test/proxy-peer.test.mjs` |
| Claude CLI on its host's model login ↔ network | Off unless `AGENTRUN_LOGIN_EGRESS=required`. The CLI holds the login's token and calls Anthropic itself. With the setting, the kernel (Landlock and seccomp, through `agentrun-jail`) holds the CLI and what it starts to one loopback TCP port: no other connection, no UDP or DNS, nothing listening. That port is a forwarder in the run's own process, on a key made for that CLI alone. It takes a connection only from the CLI's process (read from `/proc`), only for `api.anthropic.com:443`, and only to a public address it looked up itself. The key used by another process, another host, a private address or the forwarder's end ends the turn. A runner that can't hold this refuses the run; none starts the CLI on the forwarder alone. | `run-adapters-claude-agent/src/host/egress.ts`, `serve/runas/jail/pane_network.go`; `run-adapters-claude-agent/test/login-egress.test.mjs`, `serve/test/login-egress.test.mjs` |
| Codex on its host's ChatGPT login ↔ network | Off unless `AGENTRUN_LOGIN_EGRESS=required`. Codex never has the login's token: the run's own process adds it to each request, and Codex has a key for that session alone. With the setting, the same jail holds Codex and what it starts to one loopback TCP port, that process's model proxy: no other connection, OpenAI's hosts included, no UDP or DNS, nothing listening. A runner that can't hold this refuses the run; none starts Codex without the jail. | `run-adapters-codex/src/host/egress.ts`, `serve/runas/jail/pane_network.go`; `run-adapters-codex/test/login-egress.test.mjs`, `serve/test/login-egress.test.mjs` |
| OpenCode on its host's OpenCode Go login ↔ network | Off unless `AGENTRUN_LOGIN_EGRESS=required`. OpenCode never has the login's key: the run's own process adds it to each request, and OpenCode has a key for that session alone. With the setting, the same jail holds OpenCode and what it starts to two loopback TCP ports, that process's model proxy and its tool server: no other connection, no UDP or DNS. OpenCode's one listener answers only connections the jail signs for that process (TCP-MD5). A runner that can't hold this refuses the run; none starts OpenCode for a run on such a login without the jail. The server's own check of its install, at its start and again if the binary changes, is outside the jail: it compares the pinned binary's sha256, then runs its `--version` in an empty temporary home, with no key and nothing of a run. | `serve/src/harness-opencode/host/egress.ts`, `serve/runas/jail/pane_network.go`; `serve/test/opencode-egress.test.mjs`, `serve/test/login-egress.test.mjs` |
| Box ↔ operator's network | The box's own egress policy: Daytona's network policy, or `AGENTRUN_BOX_ALLOW` for a Docker box. The URL guard above does not apply to code in a box. | The box provider; the operator's network policy |
| Run ↔ computer account keys | Computer, browser and Archil account keys stay with the server and the runner. The runner issues the Archil mount credential for the run. | `serve/src/run-secrets.ts` (`SERVER_ONLY`) |
| Runs on a shared vendor account | Each run computer and browser session carries the server ID and run start. The runner uses both when attaching or cleaning up resources. Render and Orgo use the same scope in provider names. Cleanup never ends a computer of another server, or one it can't tell is its own: those past their deadline are counted in the log (`computers_left`, `computers_without_server`). | `serve/src/workspace/computer-for-claim.ts`, `serve/src/browser-computer.ts`, `serve/src/workspace/computer-janitor.ts`, `computer/src/render.ts` |

## What is not covered

- **Tool keys the whole account shares** (monid and Parallel) reach a run's process when its revision binds the tool that
  reads them.
- **A copied store.** A store restored or copied into a second deployment keeps the original's server id, which names its
  run computers, its agents' own computers and its Archil disks, and its agents' disk rows name the original's disks. A
  copy serves on computer and Archil accounts of its own, never the original's.
- **One kernel.** Runs on a runner share the kernel and the process table: a run sees that other processes exist and
  their command lines (never a secret: the custody check holds that), not their memory, environment or descriptors.
  There is no VM boundary between runs.
- **A folder a run shuts.** A run that does `chmod 700` on one of its folders drops its setgid bit (the runner's group is
  not the run's), so the runner cannot read that folder until the run ends and the folder is given back.
- **Docker boxes (Mode 1) are on the runner's disk.** A Docker box's `/workspace` is a bind of the run's folder under the
  runner's data directory. A shared runner should run boxes in a sandbox provider on a remote folder (Mode 2), never
  Docker boxes beside the runner.
- **Skills are read on the runner.** Claude's `Skill` tool and `read_skill_file` read the run's own copy of its agent's
  skills on the runner, read-only and by the names the skill lists.
- **System V IPC objects** remain in the runner's IPC namespace. Before and after each run or pane, the helper reads
  `/proc/sysvipc/{shm,sem,msg}`. If the slot's uid owns or created a remaining object, or the check fails, the runner
  retires the slot. A restart checks the slot again. This check does not isolate concurrent users in separate IPC
  namespaces.
- **A same-user process can drive the session's own process.** The model proxy's peer check refuses a key used from
  any other process, but a process of the same user can trace a dumpable session process (when Yama's
  `ptrace_scope` is 0) or write into a pipe it reads (`/proc/<pid>/fd`), and make it ask. Only a session process that is
  not dumpable (an unreadable binary) closes that. A socket of the user the host names as the session's run user
  (`peers.runUid`, when that is another user) is admitted on the key alone; any other user's is refused.
- **Session processes that hide their open files.** Exec-only harness binaries hide their open files, so the check can't
  see which of them holds a socket. With a second such process of the user (another session's harness, Codex's
  code-mode host, a pin's own child), the check can't name the caller: it admits the connection and logs it
  `unattributed`, under `enforce` too. There the check adds little: a process that is not dumpable already keeps every
  other process of the user out of its environment, where the key is. Where the harness's programs are readable, the
  check reads the holders and `enforce` refuses on them.
- **What `AGENTRUN_LOGIN_EGRESS` leaves open.** It holds the network of the login's CLI, not its files: the CLI reads what
  its user can read. Below Landlock ABI 6 (Linux 6.12) it can also signal other processes of its user.
  - It limits where the CLI connects, not what it sends there. The CLI can still send anything it can read to
    `api.anthropic.com`, and the forwarder can't see it: it passes the CLI's TLS on unopened.
  - The CLI starts `git` for itself, in its working folder and with the token in its environment, to read the remote and
    whether a settings file is tracked (hooks, `fsmonitor` and the `ext` transport off). What it starts is held to the
    same port, where the forwarder refuses it.
  - The jail's own process carries the forwarder's key in its environment, which another process of the run's user may
    read. The key reaches Anthropic's host alone, and its use by any process but the CLI is refused and ends the turn.
  - Where the CLI's binary may be run and not read (the server's image), the forwarder can't see which process holds a
    socket. It then takes the connection as the CLI's only when every other process of the user that hides its files was
    started by the run's own process. Any other ends the turn.
  - Codex can still send anything it can read to OpenAI, inside a model request, and OpenCode to OpenCode Go. Their model
    proxies check the request's shape and model, not what the text says.
  - An OpenCode Go key is long-lived, up to 90 days. Whoever takes over the run's own process can use it until the person
    revokes it.
  - The run's own process, which holds the token, the forwarder or model proxy, and the run's tools, is not in the jail.
- **Spend the runner does not meter itself.** A browser session the runner opens on its keys is booked by the run's
  process alone. A computer's time past the cap is refused a further hold and booked on the runner's ledger, but the
  pause that follows is the run's process's: the runner does not stop the computer itself.
- **Noisy neighbours.** CPU, memory and disk are shared; `AGENTRUN_MAX_RUNS` bounds the count, not the size.

## What to set on a shared runner

1. Keep per-run users on: leave `AGENTRUN_RUN_USER` unset, and let the platform keep the image's file capabilities
   (no `no-new-privileges`, Kubernetes `allowPrivilegeEscalation` not false). The runner refuses to claim, in words,
   when it cannot switch users.
   With `AGENTRUN_RUN_USER=same`, Grok Build and OpenCode are not offered in the image: both need a user of their own for
   each run.
2. Hold at most the helper's 256 slots: `AGENTRUN_MAX_RUNS` ≤ 256 (minus `AGENTRUN_RUN_SLOT_FIRST`).
3. Set `AGENTRUN_PRIVATE_HOSTS=none` on the server and on every runner. Each process reads its own environment.
4. Leave `AGENTRUN_MCP_ALLOW_LOOPBACK` and `AGENTRUN_WEBHOOK_PRIVATE_TARGETS` unset.
5. Run agents in a sandbox place on a remote folder (Mode 2), not in Docker boxes beside the runner.
6. Where a host supplies model logins (`model_access`), set `AGENTRUN_LOGIN_EGRESS=required` and
   `AGENTRUN_SCRIPT_JAIL=required` on every runner, then `AGENTRUN_LOGIN_EGRESS=required` on the server. It needs Linux
   6.7 or newer, and for an OpenCode Go login also x64 and a kernel with `CONFIG_TCP_MD5SIG`.
7. Give the runner a network policy that reaches only its real destinations: the store, the model gateway, the box
   provider and the remote folder.

`GET /v2/capabilities` lists the switches the server started with under `switches`, and says `run_isolation: "uid"` when
per-run users are on.
