---
packages: @parcha/agentrun-serve
kind: fix
---
A run's model requests on serve's model gateway now also name their attempt as a LiteLLM request tag (`x-litellm-tags: agentrun_attempt:<n>`), beside the spend-logs metadata header they already carry. LiteLLM writes a failed request's row on its Responses and Messages routes without the spend-logs metadata, but with the request's tags. A stream the provider ended part way is such a row, and it has spend, so before this its attempt was lost and a host splitting a cut attempt's spend from the turn's could not split that turn. The tag goes only to the gateway's origin, never to a vendor's own endpoint, and only where the claim names an attempt.
