## Time the lights

`[5, ms]` waits on the board for 1 to 1000 ms per pause, up to 2000 ms
total. Motion and audio need their own time. Each pause uses one effect.

```javascript
const wat = `(module
  (import "board" "emit" (func $emit (param i32 i32)))
  (func (export "run") (result i32)
    (call $emit (i32.const 1) (i32.const 180))
    (call $emit (i32.const 5) (i32.const 300))
    (call $emit (i32.const 1) (i32.const 0))
    (i32.const 1)))`;
return await tools.computer_wasm_run({ wat, tool: "pulse" });
```
