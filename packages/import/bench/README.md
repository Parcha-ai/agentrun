# Import benchmark kit

Times `parseHome` on a synthetic session home that anyone can make again from a seed, and checks every run's totals
against the known answers the generator wrote. Use it to measure a change to the importer's speed or memory: build
the base and the change, then run both against the same home.

Nothing here is published: the package's `files` list leaves `bench/` out.

## Make a home and compare two builds

Each arm is a built package entry that can load its own dependencies (it prices with `@earendil-works/pi-ai`). A
copy of `dist` alone, outside a checkout, can't: Node resolves its imports from where the copy sits. Build the base in a
checkout of its own, with its dependencies installed:

```sh
git worktree add ../agentrun-base <base commit>
(cd ../agentrun-base && pnpm install --frozen-lockfile && cd packages/import && npm run build)

cd packages/import
npm run build
node bench/run.mjs --dir /tmp/bench --make --seed 1 --sessions 2000 --median 160k \
  --arm base=../../../agentrun-base/packages/import/dist/index.js \
  --arm next=dist/index.js \
  --pairs 5
```

A copy kept inside this package (`cp -r dist dist-base` before checking out the change) also works, since its imports
then resolve from this checkout's `node_modules`. It is untracked; delete it when done.

`--make` writes `<dir>/home` (the sessions), `<dir>/answers.json` (each session's known totals) and `<dir>/made.json`
(the options and bytes). Leave `--make` out to reuse a home. Each `--arm NAME=ENTRY[,threads=N]` is a package entry and,
optionally, a thread count (a whole number, 1 or more); with no `threads` the package picks its own default. Each arm
needs its own name. Comparing one build at two thread counts
works the same way:

```sh
node bench/run.mjs --dir /tmp/bench --arm one=dist/index.js,threads=1 --arm pool=dist/index.js --pairs 5
```

It prints each arm's median wall time, CPU time (user + system) and peak RSS, each also as a ratio to the first arm.
`--json` prints the same as one JSON line, with every run. It exits 1 when any run's totals differ from the known
answers or from another run's, 2 on a bad argument.

## What the home holds

`bench/home.mjs` writes Claude Code, Codex and pi sessions in each tool's own layout, from a seeded generator (the same
seed and options make the same bytes). Every word, id and count is made up. It is shaped to take the importer's slow
paths:

- Session sizes are log-normal (`--median`, and `sigma` in `DEFAULTS`): most sessions are small, a few are tens of
  times the median, up to `most` bytes. A small share of messages carry one long line (64 KiB to 2 MiB), as a tool's
  output does.
- Some Claude Code sessions are resumed: they open with an earlier session's records in the same project, so dedup finds
  records another file holds. These count in the earlier session, the way the importer counts them.
- Some Claude Code sessions have subagents beside them.
- Some Codex rollouts are compressed to `.jsonl.zst`, as Codex compresses older ones.

The shares are in `DEFAULTS` and can be passed to `makeHome` directly. The defaults are made-up round numbers, not a
measurement of any real home.

## Timing well

- Each run is its own process, so each starts with a cold heap. One untimed run first warms the page cache, and the
  arms alternate (A B, then B A) so drift on the machine falls on both.
- Wall time depends on the machine's load and page cache. On a shared or busy machine, compare CPU time and peak RSS,
  and use more pairs. Make the home on a fast local disk or tmpfs.
- A larger home (`--sessions`, `--median`) shows the read pool's gain better: on a small one, starting the workers is
  a large part of the run.
