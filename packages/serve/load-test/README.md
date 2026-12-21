# Server load test

Runs one or more builds of `@parcha/agentrun-serve` under the same data and the same requests, and reports how long each
route took and how long the server's event loop was held. Use it to check that a performance change does what it should:
measure the build before it and the build with it.

It runs on demand only. No pull request or release waits for it, and it has no time limits to pass. It exits 1 only when a
build could not be measured. Nothing here is published: the package's `files` list leaves `load-test/` out.

## Compare two builds

It needs Docker (for a Postgres 16 of 2 CPUs, started and removed by the run), or `--pg URL` for a database server of your
own on which it may create and drop the databases `load_seed` and `load_cell_*`.

Each arm is a built copy of this package: a checkout's `packages/serve` after `pnpm run build`, or a published release.

```sh
mkdir /tmp/base && (cd /tmp/base && npm init -y && npm install --ignore-scripts @parcha/agentrun-serve@<version>)

node packages/serve/load-test/run.mjs \
  --arm base=/tmp/base/node_modules/@parcha/agentrun-serve \
  --arm next=packages/serve \
  --rounds 3 --seconds 300 --out /tmp/load
```

Name the oldest build first. It writes the data, and a newer build migrates its copy when it starts; an older build
cannot open a newer store.

`--out` gets `report.md`, each cell's requests and figures (`<round>-<arm>.json`) and its server's log. With `--profile`
it also gets a CPU profile per cell (`.cpuprofile`, which Chrome DevTools opens). The profiler slows the server a little,
so compare timings from runs without it.

## What a cell does

1. Copies the seeded database, starts the arm's server on it with no runner, and starts a writer that commits to the
   working runs through the same build's store, as runners do.
2. Waits `--warm` seconds, then sends the requests for `--seconds`.
3. Records every request, the loop's holds, the server's CPU time and its peak memory.

Every round runs each arm once, and every other round runs them in reverse.

The default requests come to about 4 a second; `--load 3` sends three times as many. Past what a build can serve, every
route only waits behind the others and its times say nothing more, so raise the load in steps.

Requests are sent on a fixed schedule whether or not the last one was answered, and timed from when they were due. A
server that stops answering for 5 s is charged for every request that waited. One not answered within `--timeout-ms`
counts as a failure.

| Data | Option | Default |
|---|---|---|
| Ended runs (1 in 10 has 4 times the tool calls, 1 in 50 has 15 times) | `--ended` | 1000 |
| Ended runs with one huge tool result | `--big` | 5 |
| Ended runs whose view, timeline and usage are polled, and the time between polls | `--polled`, `--polled-every-ms` | 0, 1000 |
| Working runs | `--working` | 4 |
| Working runs with one huge tool result | `--big-working` | 1 |
| Working runs with a long journal that commit often | `--busy` | 1 |
| Tool calls in an ordinary run, in a busy one | `--calls`, `--busy-calls` | 20, 2000 |
| Bytes of a tool result, MiB of a huge one | `--result-bytes`, `--big-mib` | 4000, 20 |
| Time between commits, of a busy run | `--every-ms`, `--busy-every-ms` | 2000, 250 |

To price one polled read, send the polls alone: `--polled 3 --working 0 --big-working 0 --busy 0 --only "run, polled"`, then
read "server CPU, ms per request". It includes what an idle server spends.

`--only "list, working"` sends one route's requests alone (a name from the report; `--only` can be given more than once).

## A server that is behind

`--polled-hold-ms 3000` makes every read of a polled run that the server answers hold its event loop that long before the
answer goes out, as a slow read would. The polled reads are sent as one person a host serves (`AgentRun-Caller`), so a
server that bounds each caller's reads bounds them together. The report adds how many reads held the loop and how many
launches were answered 2xx within 1 s. A 503 is counted as refused, apart from failures.

`--sweep` adds a host's sweep of the working runs: every 5 s, a light list (`view=light`), and after
a list the server could not answer (a timeout, a 429 or a 5xx), a pass that reads each run on its own only when its last
read is 60 s old, for at most 10 s. `--sweep-list-refused` counts every list as refused without sending it, so each pass
takes that path.

`--env NAME:KEY=VALUE` starts arm `NAME`'s server with that variable, so one build can be two arms:

```sh
node packages/serve/load-test/run.mjs --arm base=/tmp/base/node_modules/@parcha/agentrun-serve \
  --arm shed=packages/serve --arm shed-off=packages/serve --env shed-off:AGENTRUN_SHED=0 \
  --polled 3 --polled-every-ms 2400 --polled-hold-ms 3000 --sweep --rounds 2 --seconds 180 --out /tmp/load
```

## Reading the report

A route's figures are the median over the rounds of each round's p50 and p95. The rows about the server show the median
and the range. Trust a difference that is larger than the range between rounds of one arm. The host's load average is in
the report: a busy machine slows every arm, so repeat a run whose arms started under different loads.

The data is made up, and the defaults are round numbers, not a measurement of a real server. The runs hold no secrets, so
the cost of cutting held values out of what is served is not measured. No runner, computer or workspace file is in it.

## Live read latency

After building serve, run `node load-test/live-reads.mjs` from this package. It uses temporary SQLite by default.
Set `AGENTRUN_TEST_PG_URL` to a disposable local Postgres test database for a fresh test schema.
The cases keep a run claimed with five calls, one 20 MB tool result, or 20,000 entries.
Each path gets its own run, first cold, then unchanged, then after an append. The burst sends ten simultaneous GETs for one run.
Listing measures the listing builder directly. The HTTP client runs in another process.

The controls measure an idle loop, a 75 ms asynchronous wait and a 75 ms blocking wait.
Only the last should stall the loop. The probe fails if the monitor misses the block.
For a distribution, run ten times on each store and keep each JSON line, including outliers.

Compare the same build environment and store, with other heavy jobs stopped. Each JSON line gives maximum
server loop delay in milliseconds (1 ms sampling), elapsed wall time, journal opens and timeline renders.
The target is below 50 ms of delay and one journal open and one render for an overlapping cold burst.
Delay includes GC and scheduling. Repeat noisy cases. This probe complements the sustained mixed load above.
