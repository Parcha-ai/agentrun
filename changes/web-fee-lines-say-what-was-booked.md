---
packages: @parcha/agentrun-web, @parcha/agentrun-serve
kind: fix
---
web: a fee line says what the cap booked. A keyed provider's request answered with a 4xx other than a 408 is booked at $0, and its receipt line now says $0 too, `not billed (Parallel answered 400, which it does not bill)`, where it kept the request's price. A Firecrawl scrape whose hold buys not one page now tells the model `the run's cap had too little left for one Firecrawl request: it held $0, and Firecrawl's scrape costs at least $0.00099`, where it said Firecrawl's fetch answered 400; its try fails `refused`/`CAP_REFUSED`, not `HTTP_400`. A `Sent` for an answer its provider does not bill may carry `why`, the line's words for it.
Who sees it: a web call's receipt (`receipt.cost`, and the try of a scrape the cap could not hold); the server's `web_receipt` log lines (a 4xx call's `cost_usd` is 0, such a scrape tries `firecrawl:error/CAP_REFUSED`); and the model's text for that scrape. What the cap books, and so `GET /runs/{id}/usage`, is unchanged.
