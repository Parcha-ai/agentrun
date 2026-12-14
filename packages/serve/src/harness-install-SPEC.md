# An image's harness install with no link in the data: the spec

Status: proposal, not implemented. Written 2026-12-10 against `main` at f14ca68b2f.

This page specifies the permanent fix for one failure: on a server whose image holds its harness installs
(`AGENTRUN_BAKED_HARNESSES`, laid by the build's `AGENTRUN_BAKE_HARNESSES`), a container platform's permission rewrite
of the data volume follows the data's link into the image, and the server then refuses the image's install for the
container's whole life. It is for whoever implements the fix and whoever reviews that pull request. The code it governs
is [harness-install.ts](harness-install.ts) and its callers. The pull request that implements it rewrites this page into
the as-built contract, as [learn/SPEC.md](learn/SPEC.md) is for learning, or deletes it.

## Decisions at a glance

| # | Question | Decision |
| --- | --- | --- |
| 1 | Keep a link to the image in the data? | No. Every server uses a verified baked install at the pin directly. Startup removes stale links even if verification fails. |
| 2 | May writes follow links? | No. Reads still resolve links to validate their targets. |
| 3 | How loud is a failed warm-up? | In a separate change, warn once per process per harness and reason, only after confirming failed runs trigger alerts. |
| 4 | How should a refusal describe changed permissions? | Distinguish the install from its ancestors. Count writable files and directories only. |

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

A baked install with no link from the volume keeps its original modes. A fresh container restores the image's
modes, but the next mount can change them again while a link remains on the volume.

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
- **C. No link on any server with a verified baked install at the pin.** Chosen. `installRoot` already uses the
  image's path directly. Whether a server may fetch from npm has no bearing on how it loads a baked install.

### The rule for every server

1. **No image install at the pin.** When `bakedLook` returns `undefined`, keep checking the npm install with
   `entry.lacking(dir, pins)`. If it is missing, keep the existing npm path where permitted. An API-only server
   (`runtimeFetchRefused`) never fetches at runtime.
2. **Refused image install.** When `bakedLook` returns `{ why }`, `installLacking` reports that reason.
   Neither a data directory nor a fetch from npm can replace a refused install.
3. **Verified image install.** When `bakedLook` returns `{ at }`, `installLacking` reports installed without
   inspecting `dir`. `npmInstall` returns without linking or fetching. Remove `linkBaked` and its self-link guard.

`HarnessInstall.settle` then finds the harness installed on its first check. The warm-up that `saveable` starts
needs no install. The existing capabilities response stops showing `installs: "on_first_use"` for that harness.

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

Earlier versions may have left a link at `<data>/harnesses/<id>` or a temporary `.<id>-link-<uuid>` link beside it.
The platform can follow either link before the server starts, so the first validation after an upgrade may already
refuse the install. Keep that refusal in force for the damaged image.

At every server start, schedule cleanup for **each harness regardless of validation**, including a refused or
missing image install. Today `HarnessInstall.needed()` calls `swept()` only after `installLacking` reports success.
That best-effort sweep can skip a busy hold and suppress errors. Neither it nor a successful `npmInstall` can be
the migration's only trigger.

1. Check the harnesses parent as in Decision 2. Acquire the install's hold with `takeHold(dir)` before inspecting
   or removing links. Release it in `finally` with `releaseHold`.
2. Under the hold, list the temporary link names and use `lstat` on each candidate and on `dir`. Use `unlink`
   only for symbolic links, including dangling links and links to old pins. Never resolve or modify a target.
   Leave real directories and their contents alone, including a previous npm install at `dir`.
3. Confirm under the hold that no matching links remain. Absence is success. The existing `sweepLeftovers`
   swallows errors, so its return alone cannot confirm cleanup.
4. On a busy hold or a failed scan or unlink, report the harness and reason without paths, leave cleanup pending
   and retry with bounded backoff until success or shutdown. Report completion once confirmed. A later start
   checks again. Neither contention nor an error may hide the original refusal or cause a fetch.

**Restart condition.** Stop all older servers and runners that can recreate links on the volume. Once cleanup
is confirmed for every harness with those writers gone, one fresh container start suffices to recover from this
mount rewrite. Restarting the process in the damaged container cannot restore the image. While cleanup is pending
or old writers remain, another mount can repeat the failure. Rollback needs no manual step because an older
version recreates its link on first use.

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
- **B. lstat-only for every write.** Chosen. The rule: a chmod, chown, write or recursive remove of ours never goes
  through a symbolic link. Reads may resolve a link to check where it leads.
- **C. A source test that fails any `chmod` after a `realpath`.** Rejected for now: it reads text, not meaning, and would
  need exceptions. Two call sites are fewer than a lint.

### Changes under B

- `shareInstall(dir)`: `lstat(dir)`. A link is left as it is (an image's install is the build's to share; with
  Decision 1 there is none in the data). A folder is made readable as today.
- `reachableBySlots(dir)`: `lstatSync`. A link at `<data>/harnesses` is refused with an error that names the folder's
  role, not its path; a folder is handled as today.
- A comment at the top of the module states the rule, so new code follows it.

## Decision 3: a failed warm-up (separate follow-up)

First confirm that a run failed by an install refusal triggers an alert independently of the warm-up log.
Until then, keep the current logging on every server.

A save that starts a warm-up does not fail when the warm-up fails, and no run fails because of it. The run's claim makes
its own look and fails in the refusal's words (`HarnessUnavailable`, `"install"`). Today each save logs the same refusal
at `error`, so one broken install floods the log and pages on every save.

### Options

- **A. `error` on every save (today).** Rejected: an `error` line should mean a caller's request failed, and the save
  succeeded.
- **B. `warn` on every save.** Quieter, still one line per save.
- **C. Once per process per harness and refusal, at `error`.** Stops the flood. Still pages for a condition that has not
  failed any run yet.
- **D. Once per process per harness and refusal, at `warn`.** Chosen once failed-run alerts are confirmed.

### The rule under D

On every server, keep the set of refusal reasons logged for each harness in this process. Log a new reason once
at `warn`, even if saves overlap. A repeated reason stays quiet even after a different refusal. A successful
warm-up clears that harness's set. Shutdown stays quiet. Each refused claim still fails its run with the original
reason and the same failed-run logging and alerts.

## Decision 4: say that the install's modes changed after its seal

`sealBake` requires `heldTreeDigest` to accept the install. In `heldWalk`, the group or other write-bit check
(`0o022`) applies to regular files and directories, including the install directory itself. A symbolic link such
as an internal npm `.bin` link normally has mode `0777`. **Skip symlinks for both the mode check and the count.**
Keep the existing owner checks, including those on links, and require each link to resolve inside the install.
Check the target at its own entry. A dangling or escaping link still fails validation.

### The words

Split `bakedLook`'s refusal (and `bakedHolds`', which repeats the check for a run's process):

| Check that fails | Words (no path, as today) |
| --- | --- |
| `heldAlone(root)` or `aboveHeld(at)` | `NOT_HELD_ABOVE`, unchanged: someone other than root or this server's user can write to a folder above it, or it is a link |
| A file or directory in the install, including `at`, has a group or other write bit and passes the owner check | Permissions changed after the image build sealed the install. The group or others can now write to `<n>` files or directories. A volume permission rewrite may have followed a link into the image. |
| The install or an entry fails the owner check | Its owner changed after the image's build sealed it |
| `at` is a link | `NOT_HELD_ABOVE`, unchanged |

For a mode failure, continue the walk to count each affected entry once, even when both bits are set or the
top directory itself fails `heldAlone(at)`. Never descend through a link to count its target. Keep the refusal
even if another check stops the walk early, and omit the count if the walk was incomplete.

### A standing signal

The refusal reaches whoever reads a failed run or the warm-up log. A server whose image holds an install it
refuses could also say so where an operator looks first: the harness's entry in `GET /v2/capabilities`, beside
`installs`. That is a public API change, so it is a follow-up with its own changes fragment, not part of this fix.
There is no `doctor` command in serve today, so none is proposed.

## Test plan

Each test fails before the change and asserts what a caller depends on. The suites are in `packages/serve/test/`. Most
belong in `runtime-harness-fetch.test.mjs` and `sealed-bake.test.mjs`, which already build sealed installs in a
temporary root.

1. **Count only changed files and directories.** Seal an install with a normal `0777` npm `.bin` symlink to an
   internal executable. Verify the unchanged install passes both `bakedLook` (via `installLacking`) and
   `bakedHolds`. Make just the executable group-writable. Expect a count of one. Also make the install directory
   writable by both group and others. Expect exactly two. Check the path-free refusal through `installLacking`,
   `installRoot` and the claim check. Separately verify that a writable ancestor still gives `NOT_HELD_ABOVE`,
   an escaping link is refused and an invalid owner still fails the owner check.
2. **An API-only save with no data link.** A server with `AGENTRUN_API_ONLY=1`, a sealed baked root and a fake npm that
   fails if started. Save a Codex agent and wait for the warm-up. Expect: `lstat(<data>/harnesses/codex)` is `ENOENT`,
   no `harness_install_failed` line, npm never started, capabilities without `installs: "on_first_use"` for Codex, and
   a faux run's claim loads the binary from the image's path.
3. **A stale link and an already refused image.** On a persistent test volume, link `<data>/harnesses/codex` to
   the sealed install. Add a `.codex-link-<uuid>` link, a second harness's link to an old pin and a real npm directory
   for a third harness. Simulate a mount that follows links and makes the first install group-writable **before**
   startup. Record the targets' and real directory's contents, modes and change times after the rewrite.
   - Start API-only. Verify the image is refused, the claim fails for that reason and npm never starts. Without
     a successful install or warm-up, expect confirmed removal of all three links. Verify every recorded entry
     is unchanged, including the refused target.
   - Repeat with a competing hold, then with an unlink failure. Expect a visible pending reason and no premature
     success. Release the hold or clear the failure and verify retry completes under the hold.
   - With no older writers, remount the same volume against a fresh copy of the sealed image, running the same
     permission rewrite. The first fresh start passes validation and a claim loads the baked executable without
     a link or a fetch.
4. **A folder planted in the link's place.** Rewrite the existing test ("a claim loads the image's install at the pin from
   its own path..."): a folder at `dir` while the image holds the install. Expect: installed, the claim loads the image's
   files, the folder is untouched and loads nothing, and no link is put back.
5. **The warm-up log (follow-up only).** For one harness, repeat a refused save, change the reason, then repeat
   the first reason. Expect one warning per distinct reason. Check a second harness logs independently and a
   successful warm-up resets only its own warnings. A refused claim still fails its run and triggers the alert.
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

- Implement Decisions 1, 2 and 4 together with Tests 1–4 and 6–8. Include a `fix` fragment for
  `@parcha/agentrun-serve` describing direct use of verified baked installs, stale link removal, the new refusal
  and rollback. State the one-restart limit only after confirmed cleanup with no older writers.
- Keep Decision 3 and Test 5 in a separate change gated on failed-run alert coverage. Defer any extension to
  `GET /v2/capabilities`.
- No store migration, image rebuild or seal format change is required.
