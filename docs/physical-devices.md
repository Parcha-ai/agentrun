# Use a physical device in a job

An agent can receive an event, operate a device, or do both. Grant those capabilities separately.
A room thermometer can start a report without giving the agent control of any hardware.

| Goal | Trigger | Computer assigned to the agent |
| --- | --- | --- |
| Report a temperature crossing | Thermometer reading | None |
| Display a number when asked | None | A paired StackChan K151 |
| Show the room temperature when it rises | Thermometer reading | A paired StackChan K151 |
| Report a double clap | StackChan double clap | None |

These examples use an API-only server with [device profiles and a launch hook](../packages/serve/README.md#multiple-reservations-and-event-only-devices).
All event triggers use the `device` source. A single-device grant requires the agent to have the reporting board assigned.

## Try it without a board

Follow the [checkout and pnpm setup](examples.md#run-the-support-example) through `pnpm run build`. Stay in the repository root.
Run the following offline checks. They need no provider key.

```sh
node --test examples/thermometer-bridge.test.mjs examples/board/virtual.test.mjs
node --test --import=./packages/serve/test/fixtures/sqlite-guard-register.mjs --test-concurrency=1 packages/serve/test/device-events.test.mjs packages/serve/test/embedded-computer.test.mjs
```

The example tests check the [sensor bridge](../examples/thermometer/README.md) and [virtual board](../examples/board/README.md).
The server tests check crossings across retries and restarts, signed delivery, permissions, the device manual and Code Mode.
The virtual board accepts a fixed set of programs. Use hardware or a driver with a Wasm interpreter for custom programs.

## Start a report

For live reports the server needs a model key.

1. Have the installation operator reserve one `thermometer.v1` device in your workspace. Configure the same grants on the server and runners. Pair the bridge using its own one-use code.
2. Have the workspace backend create one disabled temperature trigger on a saved agent with no computer. Choose **above 85 °F**, set `max_active_runs: 2` so the second job can start while the first runs, set a small per-run budget and ask the agent to report the reading. Check the target before enabling it. Each crossing can start a billable run.
3. Run the six-line sample in the [bridge example](../examples/thermometer/README.md#try-it) with that pairing and trigger. With one new subscription, readings of 84, 85, 86, 87, 85 and 86 °F should fire on the third and sixth readings. The first reading sets the baseline. Equality arms the next crossing.
4. Compare the firings with run history. Check both jobs for a reported value and zero device calls. Disable the trigger after the test.

A source reports data. Treat every event as untrusted input. A clap carries a short identifier, timing and peak level.
Keep raw microphone samples on the device.

## Use Code Mode for the action

Reserve and pair a `board.v1` output in the same workspace. Assign its provider to the agent as an
[embedded computer](../packages/computer/README.md#paired-embedded-devices) and allow embedded tools.
The agent receives instructions selected from its device's capabilities. Ask it to calculate a value first,
then give it a specific display task. Check the device receipt after each call.

On a K151 that supports named programs, this JavaScript for Code Mode converts a sample to whole degrees Celsius.
For a live task, replace the sample with the numeric reading. Only the checked integer enters the program.

```javascript
const fahrenheit = 95;
if (!Number.isFinite(fahrenheit) || fahrenheit < -100 || fahrenheit > 250) {
  throw new Error("Invalid temperature");
}
const degrees = Math.round((fahrenheit - 32) * 5 / 9);
if (degrees < 0) throw new Error("This display example uses unsigned values");
const wat = `(module
  (import "board" "emit" (func $emit (param i32 i32)))
  (func (export "run") (result i32)
    (call $emit (i32.const 0) (i32.const ${degrees}))
    (i32.const ${degrees})))`;
return await tools.computer_wasm_run({ wat, tool: "room-celsius" });
```

Expect result 35 and one display request for 35. Check the program digest, `effectsApplied` and `screenRendered`
before reporting hardware success. A simulated receipt describes a simulation. If the connection drops after
submission, inspect the original run and device before deciding whether to repeat anything.

## Connect a different device

- **Same measurements.** For a temperature probe on USB serial, Bluetooth or Wi-Fi, write a small local reader. Feed one fresh Fahrenheit number per line into the [existing bridge](../examples/thermometer/README.md#replace-the-sample-with-a-real-sensor). Keep its pairing credential on the bridge.
- **Different capabilities.** A new profile requires server and driver support. Define [the grant](../packages/serve/src/workspace/embedded-grant.ts), handshake, units, bounds and event or program contract. Give it its own identity. Validate reports and exercise duplicate, delayed, revoked and disconnected cases.
- **Programmable output.** Expose a bounded device operation that runs code. Supply a trusted [manual](../packages/serve/src/workspace/kind-skills.ts) with supported imports, limits, an example and the fields that confirm execution. Advertise only implemented capabilities. Keep model credentials, network addresses and device credentials outside the program.

Before switching connections, stop the input source, turn off the trigger, wait for activity to finish and detach the output.
Disconnect the driver. Revoke a pairing when retiring it. Re-enrollment after revocation needs a fresh provider ID.
