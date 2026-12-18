## React to a double clap

A person taps the screen to listen for up to 12 seconds. The device reports
a `board.double_clap` event. A job can read its peak with `board.mic_peak`.
Only a person can arm listening. Raw samples stay on the board.

On a double clap from this board, pass `event` and compare the peak inside
the program before any effects. Copy only the exact lowercase 32-digit hex
payload id and integer peak from 500 to 32768 into `EVENT_ID` and `PEAK`.
Stop if either is missing or invalid. Customize the effects after the check.
A new listening window clears the old reading. A result of 0 here means no
match. Stop without retrying or running a manual fallback.

```javascript
const event = "EVENT_ID", expected = PEAK;
if (!/^[0-9a-f]{32}$/.test(event) || !Number.isInteger(expected) ||
    expected < 500 || expected > 32768) throw new Error("Invalid clap");
const wat = `(module
  (import "board" "emit" (func $emit (param i32 i32)))
  (import "board" "mic_peak" (func $peak (result i32)))
  (func (export "run") (result i32)
    (if (i32.ne (call $peak) (i32.const ${expected}))
      (then (return (i32.const 0))))
    (call $emit (i32.const 2) (i32.const -18))
    (call $emit (i32.const 2) (i32.const 18))
    (call $emit (i32.const 2) (i32.const 0))
    (i32.const 1)))`;
return await tools.computer_wasm_run({ wat, tool: "clap-turn", event });
```
