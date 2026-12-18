(module
  (import "board" "mic_peak" (func $peak (result i32)))
  (func (export "run") (result i32)
    (call $peak)))
