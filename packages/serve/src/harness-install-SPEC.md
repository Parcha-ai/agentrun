# Loading a harness from the image

[Harness installation](harness-install.ts) uses the image's own verified Claude Code or Codex install at the
adapter's pin. A persistent volume may have its permissions rewritten on mount. A walker that follows links
from that volume into the image can make a sealed install group-writable before the server starts.

## Decision 1. Use the image directly

Every server follows the same rules. The build lays the pins selected by `AGENTRUN_BAKE_HARNESSES`.
The image's root file takes precedence over `AGENTRUN_BAKED_HARNESSES`.

| What `bakedLook` finds at the pin | First use and claim |
| --- | --- |
| A verified install | `installLacking` reports installed immediately. `npmInstall` returns without linking or fetching. Capabilities omit `installs: "on_first_use"`. |
| A refused install | Keep the refusal. Neither a data install nor an npm fetch can replace it. |
| No install | Check the data install with `entry.lacking`. If needed, install with the shipped lock where fetching is permitted. An API-only server never fetches a harness. |

OpenCode is an image's alone (`IMAGE_INSTALLS`): the same bake, seal and look, and no first use. With no install at the
pin, an API-only server refuses it and any other runs the one beside the server. A refused install is refused on both. An
API-only server also refuses it unless `AGENTRUN_SERVE_HARNESSES` names it. A runner of its own takes API-only from the
store (`hostsWorkspaces`) as well as its environment, and goes by its own image and list. For Claude Code and Codex it goes
by its environment alone, so it needs `AGENTRUN_API_ONLY` too.

Anyone who can write the data could plant a folder or link there. While the image holds the pin, a claim
ignores that path. [The runner](runner/cli-run-spec.ts) checks the image again at each claim and passes
the checked path to the adapter. A separate run process checks its runner's observation with `bakedHolds`.
Other loads use `installRoot`. They all use the image's own files.

### Upgrading an existing volume

At each [server start](server.ts), `cleanInstallLinks` runs for each first-use harness, including when its
image install is missing or refused. Cleanup does not depend on a save, a run or a successful install.

1. Check the harnesses parent and take the install hold. Under the hold, check the parent again and list
   candidates. Remove only symbolic links at `<data>/harnesses/<id>` and `.<id>-link-<uuid>` beside it.
   This includes dangling links and old pins. Leave real directories and link targets untouched.
2. Scan again under the same hold and release it in `finally`. If reading or removing the hold fails,
   retain its token and retry release before taking another hold. A missing or replaced hold is no longer
   ours. Only confirmed absence of links and successful release earn `harness_links_clean` for that harness.
3. A busy hold, unsafe parent, filesystem error or remaining link produces `harness_links_pending` with
   the harness and a reason code. Retries start after 250 ms and double up to 30 seconds. Shutdown
   cancels the wait and makes one last attempt to release any outstanding hold. A later start checks again.

Stop older servers and runners that can recreate links. Confirm cleanup for every harness with those writers
gone. If this mount already damaged the image, one fresh container start then restores service. Restarting
the process in the damaged container leaves the changed permissions in place. Another mount while cleanup
is pending or older writers remain can repeat the failure. An older version recreates its link on first use
after rollback. No store migration, image rebuild or seal format change is required.

## Decision 2. Keep writes off link targets

Reads may resolve links to validate where they lead. The install and cleanup paths check the harnesses
parent with `lstat`. `shareInstall` skips a link and shares a real directory as before. In
[adapters.ts](adapters.ts), `reachableBySlots` refuses a linked harnesses parent before changing permissions.
The npm staging sweep leaves temporary image link names to the startup migration.

## Decision 3. Warm-up logging remains a separate change

A save starts a warm-up and can succeed even when that warm-up fails. Each failed warm-up still logs
`harness_install_failed` at the existing level. A claim makes its own check. Before changing the log to
one warning per harness and reason per process, confirm that failed runs independently trigger alerts.
A successful warm-up would reset that harness's warnings. No new capability field is part of this change.

## Decision 4. Explain a refusal without paths

`bakeLocation` distinguishes an unsafe ancestor or linked install root from a change inside the install.
`heldWalk` checks ownership before classifying each entry. A changed owner has its own refusal. Every
internal link must resolve inside the install. Dangling and escaping links fail. The seal still covers
link destinations, file contents and the shipped lock.

A group or other write bit on a file or directory, including the install directory, refuses the install.
The diagnostic names the permission change after sealing and a possible volume rewrite. A complete walk
counts each affected entry once, even with both bits set. A link's own mode never counts. The walk checks
its target at the target's entry. If another failure interrupts the walk, the refusal omits the count.

## Regression coverage

- [Runtime fetch](../test/runtime-harness-fetch.test.mjs) covers both server profiles, npm fallback only
  with no bake, planted data, changed files, internal links and writable counts.
- [Codex first use](../test/codex-first-use.test.mjs) exercises an API-only inline save, the executable the
  claim runs, an older writer, a refused mount and recovery with the same data.
- [Startup sweep](../test/harness-install-sweep.test.mjs) covers competing holds, release failures, failed unlink, a link
  appearing during cleanup, a linked parent and shutdown.
- [OpenCode](../test/opencode-bake.test.mjs) covers its bake, each refusal, and the pinned binary started from the bake with
  no network, by a run of a user of its own.
- [Seal](../test/sealed-bake.test.mjs), [runner](../test/harness-look.test.mjs) and
  [claim](../test/harness-look-claim.test.mjs) check ownership, refusals and the path used by the adapter.
