# Start a job when a room warms up

Turn any local program that prints temperatures into a thermometer bridge.
It uses one pairing, sends readings and answers presence checks. It never
runs commands. A job can still use a different, explicitly assigned device.

See [Use a physical device in a job](../../docs/physical-devices.md) to display a reading
on a separate board after a crossing.

## Try it

Use Node 24.22.3 or newer. Follow the [checkout and pnpm setup](../../docs/examples.md#run-the-support-example) through
`pnpm install --frozen-lockfile`. To use just the example in an empty private
folder, copy `bridge.mjs` there and run `npm install ws@8.23.4`. Skip the `cd` below in that case.

1. Ask the installation operator to enable a `thermometer.v1` reservation
   as described in [the server guide](../../packages/serve/README.md#multiple-reservations-and-event-only-devices).
   Use its computer ID, the device API address and a fresh pairing code.
2. Run the commands below through `node bridge.mjs pair`. Paste the code at the hidden prompt. A successful pairing
   saves a bearer in the current user's private home directory. Keep the file
   out of shared folders, repositories and logs. If pairing stops after you submit
   the code, the service may have used it. Check Settings and revoke any incomplete
   pairing before requesting a new code.
3. Have the workspace backend create and enable the device trigger in the server guide. It needs a launch hook and a deployed agent with a small spending limit.
   Use the paired thermometer's ID and `above: 85` in Fahrenheit. Set
   `max_active_runs: 2` at the top level of the trigger so the two sample jobs can overlap. Give the job
   a task such as “Report the room temperature in one sentence.” Each live report needs a model key and can incur costs. Leave device control off for this test.
4. Run the final `printf` command below once. Watch job history as well as the bridge.
   A firing is an accepted event for one subscription. Check the job's final
   state to see whether the task finished.

```sh
cd examples/thermometer
device=cmp-cccccccccccccccc
node bridge.mjs pair https://devices.example.org "$device"
printf '84\n85\n86\n87\n85\n86\n' | node bridge.mjs stream "$device"
```

Replace both example values. The device origin uses HTTPS and the
`/v2/computers` relay. To address a native installation directly supply
`https://server.example.org/v2/embedded-device`. An isolated local server
can use `http://127.0.0.1:7340/v2/embedded-device`.

With one fresh subscription, expect `0 0 1 0 0 1` firings. The first sample
sets a baseline. A reading at or below 85 arms the next crossing. Another
high reading, even after restarting the bridge, leaves it high. Each run
sees a typed, untrusted event. Never interpret a sensor string as instructions.

## Replace the sample with a real sensor

Pipe a live producer into `node bridge.mjs stream "$device"`. Write one plain
decimal Fahrenheit value per line, from -100 to 250 with up to eight decimal
places. Use `C * 1.8 + 32` for a Celsius probe. Flush on every measurement and
pace the producer. One reading every 30 seconds gives 2,880 readings a day,
within the 5,000 event keys each trigger can retain for a day. Send diagnostics
to standard error. Discard cached readings. The bridge timestamps each complete
line as it arrives, even during a slow upload. It stops if a buffered reading
is over two minutes old or the clock moves backwards.

Run one bridge per pairing. The bridge saves the latest attempted timestamp
beside the pairing file in a separate `.time` file before each upload. Keep
the two files together. If the clock goes backwards between streams, correct
it and wait until it passes the saved time before sending fresh measurements.

The bridge waits for a ping from the service after admission before reading input.
On disconnect it aborts a pending upload. An event may already have been accepted.

The bridge reports only `events.temperature_f`. It can read a serial line, a
Bluetooth notification or a local measurement through a separate producer.
Keep credentials in the bridge. A sensor needs no cloud token or model key.

Stop the producer or press Ctrl-C to disconnect. A malformed line, lost
connection or uncertain POST stops the bridge. Inspect job history before
restarting with fresh readings. Disable the subscription and revoke the
pairing when finished. Local credentials are under
`~/.agentrun/thermometers/<computer-id>.json`. Removing that file alone
does not revoke a pairing.

Run `node --test examples/thermometer-bridge.test.mjs` from the repository
root for an offline check of the CLI, pairing, presence and event wire format.
The local test endpoint returns scripted acknowledgements. The server's
device tests exercise real crossing state and launches.
