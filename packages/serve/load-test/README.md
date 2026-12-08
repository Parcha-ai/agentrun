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

## Reading the report

A route's figures are the median over the rounds of each round's p50 and p95. The rows about the server show the median
and the range. Trust a difference that is larger than the range between rounds of one arm. The host's load average is in
the report: a busy machine slows every arm, so repeat a run whose arms started under different loads.

The data is made up, and the defaults are round numbers, not a measurement of a real server. The runs hold no secrets, so
the cost of cutting held values out of what is served is not measured. No runner, computer or workspace file is in it.
