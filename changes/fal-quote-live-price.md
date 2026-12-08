---
packages: @parcha/agentrun-serve
kind: feature
---
Hosted fal jobs are now priced from fal's own prices, with no price list to keep by hand.

`POST /v2/fal/quote` answers the price of one fal job at a fal unit price you read from fal's pricing API: send `{"endpoint", "input", "price": {"unit", "unit_price"}}` and get back `{"usd", "unit", "units", "words"}`, or `{"unpriceable"}` with the reason when the price can't be worked out from the input. It uses the same rules the server holds a job by on its own `FAL_KEY` (sizes, counts, a Kling or Veo duration, Veo's audio and resolution rates), so a backend that charges for fal jobs and this server agree to the cent. Only the server's own token reaches it: a key made in the console, the console's session, or a request in a workspace is refused (403). A malformed body is 400. It holds no fal key, stores nothing, and is served in the API-only profile.

On the model gateway (`AGENT_MODEL_BASE_URL`), the `fal` tool no longer needs `AGENT_FAL_PRICES`. Each job is held at fal's list price for its input, read through the gateway at `GET <gateway>/fal-pricing?endpoint_id=<model>` on the run's model key and kept 5 minutes. A job whose price can't be read or worked out is refused unsent. `AGENT_FAL_PRICES` still works for one more release: where it names a model, that price is held as before; a list that does not read still refuses every job. When the gateway's answer states what it charged (`x-litellm-response-cost`), the job is booked at that figure; otherwise at its hold. The job stays on the run's model key, so it is not counted twice.

The `fal` tool now submits a job on the model gateway at `POST <gateway>/fal-submit/<model>` and reads its status and result at `<gateway>/fal-requests/<owner>/<app>/requests/<id>`. For one release, a gateway whose `/fal-submit` answers 404 still works: the submit is sent once more to `/fal-queue/<model>` and the job is read there, charged once.
