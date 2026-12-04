# @parcha/agentrun-web

Web search and web fetch for agents. You list the providers each tool asks, in order. Each provider has its own
breaker, a run's pages are cached and read in parts, and a page is fetched directly only through a public-host guard
you pass in. AgentRun's server answers `web_search` and `web_fetch` with one `createWeb` per run, set up as below.

```sh
npm install @parcha/agentrun-web @parcha/pi-browser    # add @parcha/agentrun-jev to rank results with Jev
```

`@parcha/pi-browser` (0.1.0-beta.118 or later) provides the guard. Any guard of the same shape works.

## Search and fetch, no keys

```js
import { createWeb } from "@parcha/agentrun-web";
import { publicCheck, publicFetch, readPage } from "@parcha/pi-browser";

const web = createWeb({
  order: { search: ["firecrawl-keyless", "exa-keyless"], fetch: ["firecrawl-keyless", "direct"] },
  guard: { fetch: publicFetch, check: publicCheck, html: readPage },
});
const { answer, receipt } = await web.search({ objective: "How AgentRun resumes a workflow after a restart", queries: ["agentrun durable workflows"], n: 5 });
const page = await web.fetch("https://example.org/", { part: { maxChars: 20_000 } });
```

When a provider errs or its breaker holds it, the next one is asked. `direct` is the guarded direct fetch: an order
without it never fetches a page itself, and with no `guard` a fetch sends no URL anywhere. `guard.check` decides which URLs a
provider may be sent, so it must refuse every URL `guard.fetch` would refuse.

## With Jev, as AgentRun ships it

Jev scores each search result for how likely it is to hold what the search needs. The results are reordered, most
relevant first, and each is labelled with its `relevance` (0 to 1). None are dropped. A fetch that asks to `find` an
objective returns the page's chunks most likely to hold it, in page order, instead of a part read from the top.

```js
import { createWeb, jevWebDecider } from "@parcha/agentrun-web";
import { JEV_PUBLISHED_PRICING, jevProvider } from "@parcha/agentrun-jev";
import { publicCheck, publicFetch, readPage } from "@parcha/pi-browser";

const jev = jevWebDecider({ key: process.env.TYPESAFE_API_KEY, jevProvider, price: JEV_PUBLISHED_PRICING });
const web = createWeb({
  order: { search: ["firecrawl-keyless", "exa-keyless"], fetch: ["firecrawl-keyless", "direct"] },
  guard: { fetch: publicFetch, check: publicCheck, html: readPage },
  judge: { decider: jev.decider }, // ranks search results; add drop: true to remove the unlikely ones instead
});
const search = await web.search({ objective: "Where Widgets, Inc. is registered", queries: ["widgets inc delaware"] });
// search.answer.results: [{ url, title, snippet, relevance: 0.9 }, ...], most relevant first
const page = await web.fetch("https://example.org/", { find: "the company's registration number", fallback: { maxChars: 20_000 } });
// page.answer.found: [{ offset, relevance, text }, ...], up to 8 chunks; fetch { part: { offset } } to read on from one
```

`jevWebDecider` sends the pinned model `JEV_MODEL` (`jev-1.14.0`), the version the thresholds were read on. Each
answer's `sift` line tells the model what was done. If Jev fails or runs out of time, the results come back unsifted
and the line says why; a fetch's `find` that cannot run answers its `fallback` part instead. `judge: { decider, drop:
true }` removes the results Jev scores unlikely to be needed and keeps the provider's order. `judge.rank.trim` shows
each result past the first `keepWhole` only its first or most relevant `chars`; `judge.find.chunks` sets how many
chunks a `find` returns (8 by default).

## What a receipt says

Every call returns its `answer` (what the model reads) and a `receipt` (what happened):

```json
{
  "op": "search", "asked": "Where Widgets, Inc. is registered", "queries": ["widgets inc delaware"],
  "provider": "exa-keyless",
  "tries": [{ "provider": "firecrawl-keyless", "outcome": "error", "error": "..." }, { "provider": "exa-keyless", "outcome": "ok", "ms": 812 }],
  "classifier": { "provider": "jev", "ran": true, "items": { "in": 10, "kept": 10 }, "dropped": [], "model": "jev-1.14.0",
                  "requests": 1, "cost": { "usd": 0.0001, "basis": "reported" }, "scored": [{ "id": "https://...", "score": 0.9 }] },
  "cost": { "usd": 0.0001, "lines": [{ "name": "jev's decision", "by": "jev", "usd": 0.0001, "basis": "..." }] },
  "unsifted": "the text the model would have read with no Jev step"
}
```

- `tries`: each provider asked, in order, with its outcome (`ok`, `empty`, `error`, or `held` by its breaker).
- `classifier`: the Jev step's record, with every item's score (`scored`). It is `"off"` with no decider.
- `cost`: one line per paid request sent: a keyed provider's, and each Jev request.
- `unsifted`: what the step changed, as the text the model would have read without it.

## Everything else

- Keyed providers (`parallel`, `exa`, `firecrawl`), their settings, what each sends and what it costs:
  [docs/providers.md](https://github.com/Parcha-ai/agentrun/blob/main/packages/web/docs/providers.md). Pass keys as `keys: { parallel, exa, firecrawl }`.
- A spending cap: `pay(fee, send)` holds a request's fee and calls `send(heldUsd)` when it fits, and throws
  `PaidRefused` when it does not. `send` answers what the request said (a `Sent`: `{ billed, cost? }`, or `{ unbilled: why }`),
  and `pay` answers what the cap did with it (a `Charge`); `settledUsd` and `settledCharge` are the rule a cap settles by.
  Each call's receipt lines are one `FeeLedger`, passed to whatever sends its paid requests. A cap books a 4xx other
  than a 408 at nothing, and its line says so: `not billed (<provider> answered <status>, which it does not bill)`.
  A keyed Firecrawl scrape whose hold buys not one page is not sent, and the call says the run's cap had too little
  left for one Firecrawl request.
- A per-host budget or robots.txt check: `admit(host, url)` returns words to refuse a read. A redirect to another
  host is admitted before it is followed, so the guard's fetch must honour `beforeRedirect`, as pi-browser's does from
  0.1.0-beta.118. With a guard that ignores it, a page the fetch ends on at a host never admitted is refused, unread.
- The page guard (`judge: { decider, pageGuard: true }`) asks the decider whether a fetched page is a wall or holds instructions aimed
  at an AI reader, and warns the model. It never drops the page.
- The tools' descriptions and JSON Schemas for a model: `WEB_SEARCH_DESCRIPTION`, `WEB_SEARCH_PARAMETERS`,
  `WEB_FETCH_DESCRIPTION`, `WEB_FETCH_PARAMETERS`.

Each `WebConfig` field is documented where it is declared (`dist/web.d.ts`). The package entry holds what a caller of
`createWeb` names. The pieces `createWeb` is built from, and the bounds, prices and helpers AgentRun's server uses, are
in `@parcha/agentrun-web/server`; a caller of `createWeb` needs none of them.
