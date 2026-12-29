# phoned, the phone's driver

phoned answers the computer protocol (`spec/computer/`, version 0.2) on an Android phone. It is one dex jar,
`dist/phoned.jar`, which the phone harness provider (`src/phone-harness.ts`) pushes to the phone and starts as the shell
user:

```sh
adb push dist/phoned.jar /data/local/tmp/phoned.jar
adb exec-out 'CLASSPATH=/data/local/tmp/phoned.jar app_process / ai.agentrun.phoned.android.Main 2>/data/local/tmp/phoned.log'
```

Then it reads JSON-RPC lines on stdin and writes replies on stdout (`spec/computer/stdio.md`). Closing its stdin ends it,
and the requests still running are cancelled. This is scrcpy's way in: `app_process` runs a Java main as the shell user,
which may inject input, read the screen and connect UiAutomation without an installed app. Parts of the Android layer
are adapted from scrcpy; `NOTICE-scrcpy.md` lists each file.

## Build

Plain Java 17, no Gradle. `pnpm run build:phoned` compiles against the pinned platform's own `java.base` and
`android.jar`, so a `java.*` call a phone lacks fails at build time, then runs d8 with `--min-api 30`: phoned runs on
Android 11 and later, and a call newer than that needs a `Build.VERSION.SDK_INT` check. The pin is `ANDROID` in
`scripts/android-sdk.mjs`, shared with the ui fixture's build: `platforms;android-35` and `build-tools;35.0.0`. It
needs:

- a JDK 17 or newer: `JAVA_HOME_17_X64`, `JAVA_HOME_17_arm64` (what `actions/setup-java` sets), `JAVA_HOME`, else
  `PATH`;
- an Android SDK (`ANDROID_HOME` or `ANDROID_SDK_ROOT`) with that platform and those build tools. phoned reads three
  files of it, `android.jar`, `core-for-system-modules.jar` and `d8.jar`, which the server image's build stage and
  CI's `phoned` job (`.github/actions/android-toolchain`) take from Google's zips pinned by sha256.

When one is missing the build stops with one sentence naming it and where it looked. `pnpm run check:phoned` then
checks the jar where it was built: a dex jar stamped with this package's version, or one sentence and exit 1.

The jar is reproducible for a given pin: the same sources, version and build tools give the same bytes. Another
build-tools version's d8 writes other bytes, so moving the pin changes the jar's sha256 (a frozen live run pins it).
Its version is this package's, so the provider refuses a phone whose phoned reports another (`drift.version`).

`pnpm run build:ui-fixture` builds the conformance suite's ui fixture (`src/conformance/ui-fixture.ts`) as an Android
app from `../fixture-android/` with the same pin: one Activity of plain views in a 320 by 320 point window, no
resources, linked by aapt2 and signed by apksigner with a debug key made for that build, at `dist/ui-fixture.apk`. A
conformance run on the phone harness installs it on each phone (the provider's `apks` option) so the Full ui cases run.

`pnpm run test:phoned` runs the JVM tests (`src/test`), with the host JDK alone, and then the TypeScript client against
phoned's real core over a scripted phone (`src/fake`, `test/phoned/`).

## Layout

- `src/core`: the protocol and every method's rules, pure Java with no Android class. The phone is behind the
  interfaces in `device/` (`Device`: its facts and display, accessibility, input, screen and apps).
  - `Wire`: JSON-RPC lines, one thread per request, `$/cancelRequest`, and the 1 MiB line limit.
  - `Phoned`: hello and the method table. `UiDriver` and `Outline`: `ui.observe` and `ui.act`. `Actions`:
    `input.actions`. `Shots`: `screen.shot`, `screen.read`, `screen.watch`. `Exec`: `exec.run`. `Settle`: when a
    screen is still.
- `src/android`: the phone itself through hidden APIs (`Hidden`, `Workarounds`, `FakeContext`): UiAutomation (`Ax`,
  `Node`), InputManager (`PhoneInput`), the clipboard, the screen (`PhoneScreen`), and the activity and package
  managers (`PhoneApps`). `Main` is the entry point.
- `src/fake`: a scripted phone for the tests (a launcher; Settings with its scrolling list, search field and Internet
  page; Chrome; the ui fixture; a permission question), and `FakeMain`, phoned's core on stdio over it, which the TypeScript tests, the
  conformance suite (`test/phoned/phone-conformance.test.mjs`) and the live probe's dry run start in a phone's place.

## What it answers

- `hello`: protocol 0.2, the package version, `os` and `kind` `android`, `osVersion` (`"15 (API 35)"`), `arch` (Go's
  names: `arm64`, `amd64`), `device` (`maker`, `model`), the groups `exec`, `screen`, `input.keys`, `input.touch`,
  `apps` and `ui`, `screen` in points with its scale, and `features`, each on or off with the reason.
- `ui.observe`: the window in front (or the app or window named) straight from UiAutomation, connected with
  `FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES` so a screen reader the phone runs keeps running. A clickable row with no
  name of its own is named from its children's texts, the rest of them its `desc`. Zero-size elements are dropped. A
  ref stays the same while its element lives. An element's `id` is its resource id without the package
  (`recycler_view`), its `value` a text field's text or else the app's state description (a count, "On"). Bounds are
  in window points, cut to the window: one scrolled out (`offscreen`, in a full observe) is a line on the edge it
  left by.
- `ui.act`: steps by ref through accessibility actions (`semantic`), or through injected input (`foreground`): a
  point, a key, a drag, or an element without the action (a canvas). Injected input reaches the focused display
  directly, so phoned reports it as `foreground`, and a call without `foreground: true` gets it refused `denied`. A
  step is `verified` only when the window, read back, differs from before it: an event or a frame alone verifies
  nothing. A scroll without `foreground` that the element accepts and that moves nothing is tried once more with the
  element's other action for the same direction (`ACTION_SCROLL_FORWARD` after `ACTION_SCROLL_DOWN`, and so on), unless
  it also scrolls the other way; still nothing, and it answers unverified. A step after which another app is in front (Settings' search opens Settings Intelligence's page) is read
  against that app's window once it shows. The `expect` is checked after the last step.
- `input.actions`: taps, long presses, swipes and paths, a two-finger pinch, buttons (back, home, app switch), keys and
  combos, holds, and text: typed by the key map when every character has a key, else pasted through the clipboard,
  which is put back after.
- `screen.shot`, `screen.read`, `screen.watch`: the display read on the phone, scaled there to `maxWidth`. A watch
  reads the screen at most every 200 ms and only while a `screen.watch` call waits, so a phone with no viewer is not
  read; a read whose pixels are the last one's (`Bitmap.sameAs`) is neither scaled nor encoded.
- `apps.list`, `apps.launch` (an app id, a deep link, or both), `apps.terminate`. A launch that ends in a `timeout`
  with Android's permission screen in front says that the app was started and a question waits: look with `ui.observe`
  and answer it. phoned never answers it itself.
- `exec.run`: a program as the shell user, with a minimal environment, killed with its whole process tree at its
  timeout or cancel.

A window marked secure (`FLAG_SECURE`) is refused `denied` with the reason, never sent as a black image. files,
processes and tar are not phoned's: a phone has no files group.
