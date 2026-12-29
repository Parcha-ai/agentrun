## Draw an image

Pass `frame` with `wat` and emit `[4, 1]` exactly once. Generate a 128 by 64
image as 8192 binary digits, rows top to bottom, left pixel first, `1` lit.
A frame uses 1024 bytes plus its section header. Use JavaScript to rasterize
shapes, icons or lettering. This example draws a disk.

```javascript
const frame = Array.from({ length: 8192 }, (_, i) => {
  const x = i % 128 - 64, y = Math.floor(i / 128) - 32;
  return x*x + y*y <= 18*18 ? "1" : "0";
}).join("");
const wat = `(module
  (import "board" "emit" (func $emit (param i32 i32)))
  (func (export "run") (result i32)
    (call $emit (i32.const 4) (i32.const 1))
    (i32.const 1)))`;
return await tools.computer_wasm_run({ wat, tool: "disk", frame });
```
