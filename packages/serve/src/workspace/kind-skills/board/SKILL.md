---
name: board-wasm
description: Write and run WebAssembly on the paired M5Stack StackChan K151 to move its head, set its lights, display a value or compute a result.
---

# Board on-device tools

Call `codemode` with JavaScript in its `script` argument. Inside the script,
call `tools.computer_wasm_run` even when the device method is absent from
the top-level tool list. If `codemode` offers only Python, use your harness's
JavaScript mode. Without JavaScript, call `computer_wasm_run` directly if listed.

For a standard dance or a new mail alert, pick one reviewed program. For each
requested performance call the tool once, await the receipt and report what
it confirms.

- Standard dance lights up, turns four times, centers and requests clip 2.
  `return await tools.computer_wasm_run({ preset: "dance" });`
- A new mail alert makes the same moves with clip 1.
  `return await tools.computer_wasm_run({ preset: "mail" });`

A preset sets the program and tool name. Omit wat, module and tool when using
a preset. Never use a manual dance in response to a sensor event. Follow the
event-specific instructions when present.

## Custom programs

Supply WebAssembly text in `wat` for a custom action. In Code Mode, call
`await tools.computer_wasm_run({ wat, tool })` and return the receipt. If Code Mode
is unavailable, call `computer_wasm_run` directly. Give each call a short `tool`
label for the display and Timeline. Use 1–40 ASCII letters, digits, dots, dashes or
underscores, starting with a letter or digit. AgentRun compiles the text and Board
runs the module.

Export only `run() -> i32`. Use constants for inputs. Each invocation starts fresh
with up to 128 KiB of memory and 10,000 instructions. Keep both the source and the
compiled module within 16 KiB each.

Import `board.emit` with `(import "board" "emit" (func $emit (param i32 i32)))`
to stage up to eight effects. The first argument selects the effect and the second
sets its value.

- Kind 0 displays an integer from 0 to 9999.
- Kind 1 sets light intensity from 0 to 255.
- Kind 2 requests a turn from -45 to 45 degrees. The K151 driver limits each turn
  to 26 degrees either way. Finish with 0 to center the head.
- Kind 3 plays one built-in clip numbered 0 to 2 on sound-enabled firmware.

Await each receipt before the next call. Report the result or rejection reason,
and check `screenRendered` and `effectsApplied` before claiming a display update
or movement. Rejection discards staged effects. If the connection drops or the
call times out, the action may already have happened. Check before repeating it.

## Standard dance in WebAssembly

When asked for the actual WAT, call `codemode` with `language` set to
`javascript`. Pass the complete JavaScript block below as `script`, including the
backticks around the WAT string. Some simulators accept only reviewed binaries. This routine lights up, turns four times, centers and requests
clip 2. Use it only when those effects are wanted. For a microphone event use
the event-bound instructions instead. A completed receipt with
`effectsApplied: false` confirms execution only. Never retry it to force motion.

```javascript
return await tools.computer_wasm_run({ tool: "dance", wat: `(module
  (import "board" "emit" (func $emit (param i32 i32)))
  (func (export "run") (result i32)
    (call $emit (i32.const 1) (i32.const 255))
    (call $emit (i32.const 2) (i32.const -45))
    (call $emit (i32.const 2) (i32.const 45))
    (call $emit (i32.const 2) (i32.const -45))
    (call $emit (i32.const 2) (i32.const 45))
    (call $emit (i32.const 2) (i32.const 0))
    (call $emit (i32.const 3) (i32.const 2))
    (i32.const 1)))` });
```
