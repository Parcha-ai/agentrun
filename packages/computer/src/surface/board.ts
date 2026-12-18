// Keep the instruction sequence byte-identical to the reviewed examples/board guests.
export function boardWat(clip: 1 | 2 | 3, peak?: number): string {
	return `(module
		(import "board" "emit" (func $emit (param i32 i32)))
		${peak === undefined ? "" : '(import "board" "mic_peak" (func $peak (result i32)))'}
		(func (export "run") (result i32)
			${peak === undefined ? "" : `(if (i32.ne (call $peak) (i32.const ${peak}))
				(then (return (i32.const 0))))`}
			(call $emit (i32.const 1) (i32.const 255))
			(call $emit (i32.const 2) (i32.const -45))
			(call $emit (i32.const 2) (i32.const 45))
			(call $emit (i32.const 2) (i32.const -45))
			(call $emit (i32.const 2) (i32.const 45))
			(call $emit (i32.const 2) (i32.const 0))
			(call $emit (i32.const 3) (i32.const ${clip}))
			(i32.const 1)))`;
}
