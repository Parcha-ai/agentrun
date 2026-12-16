# Reading run files

A request for one image should cost the same on the first and last turn of a run.
Adding unrelated files should leave the work for that image unchanged. One client
closing a gallery should free its download capacity for the next reader.

## Request path

```text
GET or HEAD /v2/runs/{id}/files/{path}
  check workspace, run row and purge state
  check output visibility
  open the run's read-only workspace
  resolve one file
  send a range, stream the file, or return metadata for HEAD
```

### 1. Separate visibility from rendering

Both the file list and an individual file need the same visibility decision.
Check the scoped run row for existence. Read the same cut as the run view, including
the sign-in, sealed launch data and person text. Recheck it with `underCut` so a
changing cut fails closed. Never cache a positive access decision. A new request
must observe a purge, a key change or a sign-in that can no longer be read.

An absent or out-of-scope run returns 404. A purge returns 410, including a disk
failure during purge. Withheld output returns 403. A transient failure to compute
the cut remains retryable. A cut text response still checks the census and rereads
the cut around redaction. No caller gets raw bytes as a fallback.

For ordinary live and ended runs, list, GET, HEAD and cut reads must open zero
journals and render zero timelines. Imported runs still need their journal to find
person text. The number of follow-up messages can still affect the cut. Removing
either dependency requires publishing the same redaction inputs at write time.

### 2. Resolve one file

On Archil, look up the complete object key under the run root. Accept only an exact
match. A directory, a similarly named object or a missing path cannot supply bytes.
The disk lists by prefix, so a miss can still page through longer names with that
prefix. The workspace root check is separate. For ten distinct images in a wide
folder, expect ten root checks and ten full-key listings when each fits one page.
Use the size for HEAD and range validation. A raw GET reads the first chunk before
committing headers. Keep the local permission check and recording filters.
Explicit list requests retain their own traversal, ordering and truncation rules.

### 3. Stop abandoned work

Keep response backpressure and the existing chunk size. Check for a closed
response between asynchronous stages and before each subsequent range. A closed
client should initiate no more work once the outstanding operation settles.
Already issued operations can still finish. Never share an abort signal between
independent readers.

## Further isolation

These are separate rollout decisions because they change storage or admission
semantics. First measure concurrent streams, bytes in flight, storage wait, queue
time, cancellations and control request latency without logging paths or file data.

* **Admission.** Reserve byte capacity before a ranged read and release it on
  drain, failure or close. Bound pending work per process, workspace and run.
  Schedule fairly across workspaces. Reuse the existing retryable busy response
  when full. Choose limits from memory headroom and measured throughput. Keep
  health, cancellation and run control independent of download capacity.
* **Publication.** A runner stages immutable bytes and verifies length and digest
  before committing a scoped manifest indexed by workspace, run, generation and
  normalized path. Publish the generation atomically under the current claim.
  Reject stale writers and make retries idempotent. Invalidate the current
  generation on reopen. Live or mutable folders keep the workspace path until a
  trustworthy snapshot exists. A missing object in a published generation is a
  storage failure. Avoid falling back to a different generation.
* **Delivery.** A streaming gateway can serve a verified generation after checking
  current visibility and purge state. Bind each read to a single generation and
  keep cut text on the redaction path. Retire access before reclaiming objects.
  Test interrupted uploads, cross-workspace reads, overwrites, revocation, purge
  during streaming, and recovery on another server before switching readers.

## Reproduce

Build serve and run `node --expose-gc packages/serve/load-test/run-files.mjs`.
Use an environment with no store URL. The fixture uses SQLite, a loopback HTTP
client in another process and an in-memory Archil disk. It checks every response.
Allow two seconds for the background end notice after seeding an ended run.
That notice can still affect process-wide samples on a slow host. Only the
journal and render counters are scoped to the requests.
The 64 KiB images stay the same while the journal grows from five to 9,999 tool
pairs or the folder grows from 64 to 10,000 files. Compare one and ten readers
after warmup, using the median of three trials per case.

Elapsed time covers the whole batch. CPU is process-wide. Peak heap is the
largest sampled V8 heap increase over the pre-request baseline, a lower bound
when synchronous work delays the sampler. Retained heap is measured after forced
GC. Neither measures external buffers. Keep filesystem and journal call counts
as deterministic regression tests. Wall time depends on the host, and the fake
disk excludes network latency and provider-side work.
