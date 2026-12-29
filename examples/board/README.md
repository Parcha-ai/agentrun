# Virtual Board

Pair a simulated M5Stack StackChan K151 with AgentRun on the same machine. The example speaks the embedded computer protocol over HTTP and WebSocket. It executes reviewed Wasm programs in Node and reports their requested effects. It has no hardware access.

## Run a dance

The driver needs Node 24.22.3 or newer and the [checkout and pnpm setup](../../docs/examples.md#run-the-support-example) through `pnpm install --frozen-lockfile`. To start a server from the checkout, continue through `pnpm run build`, then run `pnpm exec agentrun-serve` and open the link it prints. A live dance needs a model key. For a scripted dance without a key, see [Verify a whole job](#verify-a-whole-job).

1. Use a local, unscoped AgentRun server with the runner in the same process. As the operator, open **Settings → Computers → Pair a computer** to get a one-use code.
2. In another terminal at the repository root, run the following command. Change the port if needed.

   ```sh
   node examples/board/virtual.mjs http://127.0.0.1:7340
   ```

3. Enter the code at the prompt. Leave the process running. It prints the agent's `computer` setting as JSON with `kind` set to `embedded` and `provider` set to the paired computer ID.
4. Select that computer and set `definition.tool_settings.embedded.permission` to `"allow"` on the agent. Pass the contents of [dance.wat](./dance.wat) as the `wat` string in Code Mode. For a scripted run, inline the source with `JSON.stringify` when constructing the script.

   ```js
   const receipt = await tools.computer_wasm_run({ wat, tool: "dance" });
   ```

5. Check the Timeline for a completed receipt with result `1`, LED intensity `255`, pan angles `-45, 45, -45, 45, 0` and clip `2`. The tool receipt includes `simulated: true` and `effectsApplied: false` and omits `screenRendered`. Press Ctrl+C to disconnect and remove the offline computer in Settings.

For a simulated mail notification, submit [mail.wat](./mail.wat) with the label `mail`. It requests the same light and pan sequence with clip `1` as a placeholder for a local cue. The simulator plays no audio and the cue contains no mail speech.

## Use in a local test

Put this in a test file (`.mjs`) in the repository root. Set `server` to the local server URL and `code` to a fresh pairing code before calling `startVirtualBoard`. The CLI above already used its code.

```js
import { startVirtualBoard } from "./examples/board/virtual.mjs";

const board = await startVirtualBoard({ server, code });
try {
  const computer = { kind: "embedded", provider: board.computer };
  const tool_settings = { embedded: { permission: "allow" } };
  // Include computer and tool_settings in the agent definition and await the run here.
} finally {
  await board.close();
}
```

`server` accepts the local HTTP origin or its `/v2` URL. Only IPv4 or IPv6 loopback is allowed. The driver maps `localhost` to `127.0.0.1`. It waits for the server to accept the connection before returning. The promise `board.closed` resolves to the socket close code. The pairing token stays in memory. For reconnects, keep the object returned by `enrollVirtualBoard({ server, code })` and call its `connect()` method. The CLI keeps its enrollment through runner handoffs and transient disconnects. It retries the socket with jittered backoff from one to 60 seconds, resetting after a minute online. A rejected identity, revocation, protocol mismatch or Ctrl+C stops it. It never retries the pairing POST or resends events. The receipt sequence continues across sockets. If `startVirtualBoard` pairs successfully but cannot attach, use `error.enrollment.connect()` to try attaching again. Exiting the process loses the pairing. Check the run record before repeating a call whose reply was lost.

For a reserved board on a local API-only server, use a code from the workspace backend and set
`server` to `http://127.0.0.1:7340/v2/embedded-device`. The driver pairs, attaches and sends
events under that path. Use the same URL as the CLI argument to connect without sending events.

## Simulate a double clap

Create a `device` trigger for `board.double_clap` on the paired computer. Put the snippet below inside the local test's `try` block, after creating the trigger and before closing the board. Only the local test can arm the virtual microphone. The Wasm guest cannot arm it.

```js
const id = "0123456789abcdef0123456789abcdef"; // Choose a fresh ID per event.
board.arm();
const { status, body } = await board.doubleClap({ id, gap_ms: 350, peak: 2000 });
```

One gesture allows one event within 12 seconds. Supply 32 lowercase hexadecimal digits for `id`, an integer gap of 140–750 milliseconds and an integer peak of 500–32768. The driver sends only those fields and `type: "board.double_clap"` to `POST /v2/computers/events` (or `POST /v2/embedded-device/events` for a reserved board) using the paired device's authorization header. No microphone or audio samples are involved.

Invalid input, a missing or expired gesture, and a disconnected socket reject locally. The driver returns the HTTP status and body even for a refusal. Empty replies, replies over 65,536 characters and replies echoing the device token have a `null` body. It never follows redirects or retries delivery. If the connection fails during submission, check the trigger history before sending another event.

After HTTP 202, submit [mic.wat](./mic.wat) with the same ID in the tool's `event` field to read the synthetic peak. It expires 90 seconds after detection or immediately on the next `arm()`. A matching request waits for the event response. If the connection drops or the server returns a 5xx error, a subscription may already have started. Only a call with the matching event ID can still read that peak. Check the job history before sending another event. Cancelling it during that wait stops the guest before execution. With `enrollVirtualBoard`, the reading and its original expiry survive a runner handoff. A denied, mismatched, replayed or stale event reads zero. Use a new ID for each gesture. The driver refuses a reused ID before sending, even if the first reply was lost. The simulator remembers up to 4096 distinct IDs per pairing, then requires a new pairing. Omitting `event` reads only a peak acknowledged with HTTP 202.

For any allowed peak, use `{ preset: "clap", event: id, peak }` with the exact reported value. For the local trigger test, pass [clap.wat](./clap.wat) as `wat` and the triggering ID as `event`. This guest uses a **fixed test peak of 2000**. It reads `board.mic_peak()` before requesting any effects. Exactly `2000` produces the original dance with clip `2` and result `1`. Any other reading returns `0` with an empty effects list. This fixture assumes a synthetic input and does not detect claps from audio.

## Execution limits

The simulator checks the decoded program before instantiation. It compares the SHA-256 of the whole program except for the clap preset, where it checks the peak separately and hashes every other byte. Only the reviewed binaries for the dance, clap response, mail cue, constant and microphone probes, and two fault cases can execute. These are short programs without memory, loops or recursion. Different compiler output or another program yields a rejected receipt. Each call gets a fresh instance. A trap or invalid effect discards the entire list of requested effects.

Run the offline protocol and CLI tests from the repository root with `node --test examples/board/virtual.test.mjs`.

## Verify a whole job

After building the workspace packages, run these tests from the repository root. Each starts a temporary local server, uses a scripted model and checks the actual Code Mode and device receipts.

```sh
node --test --import=./packages/serve/test/fixtures/sqlite-guard-register.mjs packages/serve/test/virtual-board.test.mjs
node --test --import=./packages/serve/test/fixtures/sqlite-guard-register.mjs packages/serve/test/board-triggers.test.mjs
node --test --import=./packages/serve/test/fixtures/sqlite-guard-register.mjs packages/serve/test/board-workspace.test.mjs
```

The first recovers from a guest trap. The second posts a signed synthetic mail notification and a native clap, checking that mail redelivery and a reused clap ID create no second job. The third pairs a reserved board on an API-only server and checks the clap handoff. It also runs workspace jobs with and without a separate runner.

For a workspace subscription, see [Use a physical device in a job](../../docs/physical-devices.md).
On an API-only server the workspace backend needs a launch hook. With a single grant, the agent receiving
a clap must have the board assigned. With device profiles, a clap can start a report without assigning
any computer. The report alone gives the agent no control over the board.

For the native trigger, use the following source on a local operator agent and replace the example computer ID with the one printed by the driver.

```json
{"kind":"device","computer":"cmp-abcdefghijkmnpqr","event":"board.double_clap"}
```
