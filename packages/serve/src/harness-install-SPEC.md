# An image's harness install with no link in the data: the spec

Status: proposal, not implemented. Written 2026-12-10 against `main` at f14ca68b2f.

This page specifies the permanent fix for one failure: on a server whose image holds its harness installs
(`AGENTRUN_BAKED_HARNESSES`, laid by the build's `AGENTRUN_BAKE_HARNESSES`), a container platform's permission rewrite
of the data volume follows the data's link into the image, and the server then refuses the image's install for the
container's whole life. It is for whoever implements the fix and whoever reviews that pull request. The code it governs
is [harness-install.ts](harness-install.ts) and its callers. The pull request that implements it rewrites this page into
the as-built contract, as [learn/SPEC.md](learn/SPEC.md) is for learning, or deletes it.

## Decisions at a glance

| # | Question | Recommendation |
| --- | --- | --- |
| 1 | Keep a link to the image in the data? | No. Where the image holds a usable install at the pin, that install counts as installed, with nothing in the data. Every server, API-only or not. A start sweeps the links earlier versions left. |
| 2 | Resolve links with lstat-only semantics everywhere? | For writes, yes: no chmod, chown or recursive remove of ours goes through a link. Reads keep resolving a link to check where it leads. |
| 3 | How loud is a failed warm-up on an API-only server? | `warn`, once per process per harness and refusal. A run's claim still fails in the refusal's words, as today. |
| 4 | Name the cause when an install's modes changed? | Yes. The refusal says the permissions changed after the image's build sealed it, apart from "a folder above it". |

## The failure

A reproduction that needs no hosted deployment:

1. Build an image with `AGENTRUN_BAKE_HARNESSES=codex`. The build lays `/opt/harnesses/codex@<version>-<platform>`,
   seals it (`sealBake`) and leaves it mode 555, root's.
2. Start the server API-only (`AGENTRUN_API_ONLY=1`) with a persistent data volume. Save an agent on Codex. The save
   starts the warm-up install (`saveable` in [server.ts](server.ts) calls `HarnessInstall.ensure`). `npmInstall` finds the
   image's install (`bakedLook`) and calls `linkBaked`, which leaves
   `<data>/harnesses/codex -> /opt/harnesses/codex@<version>-<platform>`.
3. Change the image's `USER` and deploy it on a platform that regroups a persistent volume when it mounts it for an
   image whose user changed. The rewrite works like an `fsGroup` setting: files become group-writable and folders setgid.
   The walker that does it follows symbolic links, so it rewrites the link targets inside the image's root filesystem
   too. The image's install folders become 2775.
4. `bakedLook` now fails `heldAlone(at)` and returns `NOT_HELD_ABOVE`. That refusal is correct: a folder that a group
   can write is not an install the server can trust.
5. For the container's whole life, every `installLacking` and `npmInstall` of that harness fails. Each agent save logs
   `harness_install_failed` at level `error`, and each run's claim fails.

Observed: the link targets were 2775, while a baked install that no link named stayed 555. A restart with no rewrite
restores the image's modes, because the image's root filesystem is fresh for each container.

The link is the whole cause. Nothing on the server ever loads an install through it (the next section), so the fix is to
stop making it.

## What reads `<data>/harnesses/<id>` today

| Reader | What it does with the data's folder when the image holds a usable install at the pin |
| --- | --- |
| `installLacking` | Requires `dir` to be a link whose real path is the image's install. A folder in its place, or no link, is "lacking". This is the only reader that needs the link. |
| `HarnessInstall.needed` / `settle`, `installSettled`, `claimSettled`, `installForClaim` | Call `installLacking`. A missing link sends them to `npmInstall`, which makes it. |
| `harnessInstalled` ([adapters.ts](adapters.ts)) | Calls `installLacking`. Capabilities show `installs: "on_first_use"` until the link exists ([harness.ts](harness.ts)). |
| `npmInstall` | Makes the link (`linkBaked`). |
| `installRoot`, `loadSdk`, `claudeCliOf`, Codex's adapter | Load from the image's own path (`bakedLook`'s `at`), never through the link. |
| `cli-run-spec.ts` (claim) | Uses the claim's look (`bakedCheck`, or the runner's look in a run's own process) and passes its `at` as `AdapterNeeds.installRoot`. Reads `realpath(dir)` only when the image holds no install. |
| `heldWithoutOwners`, `rootAlone`, `bakedHolds` ([runner/harness-look.ts](runner/harness-look.ts)) | Walk `seen.at`, the image's path. Never the data's folder. |
| `shareInstall` (run-child-host.ts, after a claim's install) | Follows the link with `realpath` and makes the target readable by all when its top folder is not. On a usable image install this is a no-op, but it writes through the link when it acts. |
| `pane-drivers.ts`, the Claude login (server.ts) | `claimSettled`, then `claudeCliOf(dir, pins)`, which goes through `installRoot` to the image. |
| Codex's state seed, `reachableBySlots` | Use `<data>/harnesses/codex-state-seed` and the `harnesses` folder itself. Not the install's folder. |

So the link is a marker that one function checks. Removing it changes what `installLacking` accepts and nothing that loads.

## Decision 1: no link to the image in the data

### Options

- **A. Keep the link (today).** Every mount that rewrites permissions and follows links breaks the server until a
  restart without a rewrite. Rejected: the server cannot stop a platform's walker, and the walker only reaches the
  image through our link.
- **B. No link on an API-only server only.** Fixes the observed case. Leaves two install shapes for the same image,
  chosen by a switch that has nothing to do with links, and the same hazard on any other server with a persistent
  volume.
- **C. No link on any server whose image holds an install at the pin.** Recommended. `installRoot` already ignores
  the link on every server, and "a server whose image holds one installs no other" already holds on every server. B is
  the fallback if review wants the smaller change first.

### The rule, as `installLacking` states it

1. The image holds no install at the pin (`bakedLook` is undefined): `dir` is the data's install from npm, checked by
   `entry.lacking(dir, pins)`. Unchanged.
2. The image holds one that does not hold (`{ why }`): lacking, in the look's words. Unchanged.
3. The image holds one that holds (`{ at }`): installed. `dir` is not looked at.

`npmInstall`, given a usable image install, returns at once: no link, no fetch. It removes a link it finds at `dir`
(the sweep below). The guard against linking the image's install over itself goes, since nothing is linked.

`HarnessInstall.settle` then finds the harness installed at its first `installLacking`, writes no install, and the
warm-up `saveable` starts is a look and nothing more. Capabilities stop showing `installs: "on_first_use"` for a baked
harness, which is correct: nothing will be installed.

### The security reasoning, kept in the code comments

The implementation keeps these statements beside `installLacking`, `installRoot` and `npmInstall`:

- A folder in the data is never trusted. Anyone who can write the data (a run of the server's own user among them) can
  lay one there.
- Where the image holds an install at the pin, the image's install is the only source. Every load goes to its own path
  (`installRoot`, the claim's look), checked whole, held alone and as sealed, at each claim.
- Nothing is loaded from `<data>/harnesses/<id>` while the image holds one, so whatever is there (a folder, a link, an
  old install from npm) is neither an install nor a refusal. It is ignored, and the start's sweep removes a link.
- Where the image holds none, the data's install from npm is the server user's folder, checked by `lacking`, as today.

The existing test that plants a folder at `dir` while the image holds one keeps its point (that folder loads nothing).
It no longer expects the link to be put back.

### Migration: links left on existing volumes

Volumes written by earlier versions hold `<data>/harnesses/<id>` as a link into the image, and may hold
`.<id>-link-<uuid>` leftovers of a link cut short.

- **When:** at each start, in the look that `HarnessInstall.needed` already runs for every install (server.ts), under the
  install's hold (`takeHold`), as `sweepLeftovers` is. Also in `npmInstall` before it returns for a usable image install.
- **What:** `lstat(dir)`. If it is a symbolic link, `unlink` it. Never `realpath`, `stat` or a recursive remove: unlinking
  a link never touches its target. Any link at `dir` goes, whatever it names (the image's root, an old pin, elsewhere):
  no version of the server writes anything but a link to the image there, and the new rule reads nothing there.
- **Not removed:** a real folder at `dir` (an install from npm made before the image held one). It is the server user's,
  unused while the image holds an install. Leave it, so a later image that holds none can use it as today.
- **Leftovers:** `sweepLeftovers` already removes `.<id>-link-<uuid>`. `removeLeftover` calls `writable`, which uses
  `lstat` and skips links, and `rm`, which removes a link and not its target. No change.

Two limits to state in the changes fragment:

- The platform's walker runs at mount, before the server starts. The first start after the upgrade, on a volume that
  still holds links, may already find the image's install rewritten, and refuses it (in Decision 4's words). The sweep
  removes the links, so the next start is clean. One restart, at most once per volume.
- An earlier server or runner on the same data re-makes the link on its first use. The new server ignores it and sweeps it
  at its next start. Rolling back needs no step: the earlier version's `installLacking` finds no link and `npmInstall`
  makes it.

## Decision 2: links resolved with lstat-only semantics

The platform's walker is not ours, and only Decision 1 stops it. This decision keeps our own walkers from doing the same
thing to whatever a link names.

### Inventory

| Code | Follows a link? | Writes through it? |
| --- | --- | --- |
| `writable`, `removeLeftover`, `sweepLeftovers` | No (`lstat`, skips links; `rm` removes a link only) | No |
| `heldWalk`, `heldTree` | `realpath` on a link inside the install, only to check it stays inside | No |
| `heldAlone` | No (`lstat`) | No |
| `aboveHeld`, `inTree`, `fileInPackage` | `realpath` / `stat`, to read | No |
| `shareInstall` | Yes (`realpath(dir)`, then `writable(target, false)`) | Yes, when the target's top folder is not readable by all |
| `reachableBySlots` | `statSync` and `chmodSync` on `<data>/harnesses`, which follow a link put there | Yes, when that folder is a link to a folder of the server's user |

### Options

- **A. lstat-only for every call.** Rejected: `aboveHeld` must check the real path's folders, and `heldWalk` must check
  where a link inside the install leads. Those reads are the security checks.
- **B. lstat-only for every write.** Recommended. The rule: a chmod, chown, write or recursive remove of ours never goes
  through a symbolic link. Reads may resolve a link to check where it leads.
- **C. A source test that fails any `chmod` after a `realpath`.** Rejected for now: it reads text, not meaning, and would
  need exceptions. Two call sites are fewer than a lint.

### Changes under B

- `shareInstall(dir)`: `lstat(dir)`. A link is left as it is (an image's install is the build's to share; with
  Decision 1 there is none in the data). A folder is made readable as today.
- `reachableBySlots(dir)`: `lstatSync`. A link at `<data>/harnesses` is refused with an error that names the folder's
  role, not its path; a folder is handled as today.
- A comment at the top of the module states the rule, so new code follows it.

## Decision 3: a failed warm-up on an API-only server

A save that starts a warm-up does not fail when the warm-up fails, and no run fails because of it. The run's claim makes
its own look and fails in the refusal's words (`HarnessUnavailable`, `"install"`). Today each save logs the same refusal
at `error`, so one broken install floods the log and pages on every save.

### Options

- **A. `error` on every save (today).** Rejected: an `error` line should mean a caller's request failed, and the save
  succeeded.
- **B. `warn` on every save.** Quieter, still one line per save.
- **C. Once per process per harness and refusal, at `error`.** Stops the flood. Still pages for a condition that has not
  failed any run yet.
- **D. Once per process per harness and refusal, at `warn`.** Recommended.

### The rule under D

- The server keeps, per process, the last refusal words it logged for each harness. A warm-up failure with the same words
  logs nothing. New words log once at `warn`. A successful warm-up clears the entry, so a later failure logs again.
- A failure while the server stops keeps no level, as today.
- The run path is unchanged: every claim refused for this reason fails its run in the refusal's words, and whatever the
  server logs for a failed run, at its level, stays.
- The condition does not disappear from view: Decision 4 names it, and the run's failure carries it.

This applies on every server, not only an API-only one. A non-API-only server's warm-up that fails at `npm ci` is the
same kind of event (no run failed). If review wants it narrower, apply it only where `runtimeFetchRefused` is true.

## Decision 4: say that the install's modes changed after its seal

`sealBake` seals only an install that `heldTreeDigest` holds: no entry writable by group or other. So any group or other
write bit on the install's folder or an entry in it was added after the image's build sealed it. The seal does not need
to record modes for the server to say so.

### The words

Split `bakedLook`'s refusal (and `bakedHolds`', which repeats the check for a run's process):

| Check that fails | Words (no path, as today) |
| --- | --- |
| `heldAlone(root)` or `aboveHeld(at)` | `NOT_HELD_ABOVE`, unchanged: someone other than root or this server's user can write to a folder above it, or it is a link |
| `heldAlone(at)` or a `heldWalk` entry, because of a group or other write bit, owner still root or this user | New: its permissions changed after the image's build sealed it (`<n>` entries are now writable by group or others). Something rewrote them after the image was built, such as a platform's permission rewrite of a mounted volume that followed a link into the image. A restart clears it. |
| `heldAlone(at)` or a walk entry, because of the owner | New: its owner changed after the image's build sealed it |
| `at` is a link | `NOT_HELD_ABOVE`, unchanged |

The count costs nothing: the walk already `lstat`s every entry. Counting needs the walk to go on past the first bad entry
when the reason is a mode, which it does not do today. The walk still returns "not held".

### A standing signal

The refusal reaches whoever reads a failed run or the warm-up's `warn` line. A server whose image holds an install it
refuses could also say so where an operator looks first: the harness's entry in `GET /v2/capabilities`, beside
`installs`. That is a public API change, so it is a follow-up with its own changes fragment, not part of this fix.
There is no `doctor` command in serve today, so none is proposed.

## Test plan

Each test fails before the change and asserts what a caller depends on. The suites are in `packages/serve/test/`. Most
belong in `runtime-harness-fetch.test.mjs` and `sealed-bake.test.mjs`, which already build sealed installs in a
temporary root.

1. **A link target chmodded g+w after the seal.** Seal an install in a temporary baked root. `chmod -R g+w` it and
   `chmod g+s` its folders. Expect: `installLacking` and `installRoot` refuse in Decision 4's words, with the entry count,
   not `NOT_HELD_ABOVE`. The words name no path. A second case makes only a folder above the root `g+w` and expects
   `NOT_HELD_ABOVE`.
2. **An API-only save with no data link.** A server with `AGENTRUN_API_ONLY=1`, a sealed baked root and a fake npm that
   fails if started. Save a Codex agent and wait for the warm-up. Expect: `lstat(<data>/harnesses/codex)` is `ENOENT`,
   no `harness_install_failed` line, npm never started, capabilities without `installs: "on_first_use"` for Codex, and
   a faux run's claim loads the binary from the image's path.
3. **A volume left with stale links.** Before the server starts, lay `<data>/harnesses/codex` as a link to the image's
   install, a second harness's link to an old pin, and a `.codex-link-<uuid>` leftover. Record each image entry's stat
   line. Start the server. Expect: no links and no leftover remain, every image entry's stat line is unchanged (no write
   went through a link: a chmod would move its change time), and a real folder at a third harness's `dir` is left.
4. **A folder planted in the link's place.** Rewrite the existing test ("a claim loads the image's install at the pin from
   its own path..."): a folder at `dir` while the image holds the install. Expect: installed, the claim loads the image's
   files, the folder is untouched and loads nothing, and no link is put back.
5. **The warm-up's log.** An image install refused (Test 1's setup). Three saves on one server. Expect: one `warn` line
   with the refusal's words; no `error` line; a run's claim still fails in those words. Then a fourth save after the
   refusal's words change: one more `warn` line.
6. **No write through a link.** `shareInstall` on a link to a folder of mode 0500: the target's stat line is unchanged.
   `reachableBySlots` on a link: refused, the target unchanged.
7. **A link made mid-life by an earlier version.** With the server running, lay the link as an earlier server would.
   Expect: claims ignore it and load the image's install; the next start removes it.
8. **Existing tests that assert the link.** In `runtime-harness-fetch.test.mjs`, the tests that expect a link (an image's
   install linked into the data's folder; an install from npm replaced by the link; a linked install looked at again;
   a data folder linking elsewhere; an image that no longer holds the linked install, on a server that fetches and on an
   API-only one; a folder in the link's place; the link swapped after a claim's look) are rewritten to the new rule. Each
   keeps the property it guards: an install changed after its seal is refused at the next claim, a data folder is never
   loaded, and an image that no longer holds the install is handled as an image that holds none.

The change touches no workflow semantics and no recovery hook, so no Lean or TLA+ model moves.

## Rollout

- One pull request for Decisions 1, 2 and 4, with Tests 1-4 and 6-8. Decision 3 can ride along or follow, with Test 5.
- A `changes/` fragment for `@parcha/agentrun-serve`, kind `fix`: a server whose image holds its harness installs keeps
  no link to them in its data folder, removes the ones earlier versions left, and says when an install's permissions
  changed after its seal. It states the one-restart limit and that rollback needs no step.
- No store migration, no image rebuild, no change to the seal's format.

## Open questions

1. Option C of Decision 1 covers servers that are not API-only. Is there a deployment that reads the data's link from
   outside the server (a script, a backup check)? None in this repository does.
2. Decision 3 at `warn`, or at `error` once (Option C)? The recommendation assumes an operator watches failed runs. If the
   warm-up line is the only alert some operators have, Option C is safer.
