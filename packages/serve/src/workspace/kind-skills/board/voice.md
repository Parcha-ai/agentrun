## Play a voice

For a requested voice, supply `voice_file` with `wat` and emit clip 3 once.
Use the exact basename of the authorized file in `inputs/` or
`inputs/input_files/`. The name before `.wav` starts with a letter or digit
and uses 1–80 ASCII letters, digits, underscores or dashes. Accept mono
PCM16 WAV at 8000 or 16000 Hz, up to two seconds and 66,000 bytes. Budget
about 8000 bytes per second in the final binary. Aim for 1.8 seconds or less
when combining with an image.

An approved fal or ElevenLabs export can be converted to this format and
attached to the run. Never send a URL or provider key. If the cue is unavailable
or too large, ask for a compatible file. Never substitute a built-in sound.
Replace `mail.wav` below with the requested name.

```javascript
const wat = `(module
  (import "board" "emit" (func $emit (param i32 i32)))
  (func (export "run") (result i32)
    (call $emit (i32.const 3) (i32.const 3))
    (i32.const 1)))`;
return await tools.computer_wasm_run({ wat, tool: "announce", voice_file: "mail.wav" });
```
