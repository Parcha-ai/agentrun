---
packages: repo
kind: ci
---
The refused-OTLP-endpoint test (`packages/serve/test/otel-endpoint-refused.test.mjs`) gives its endpoint a unique path and counts only requests that carry its own path, query parameter, or Basic sign-in. Foreign requests that arrive on a reused ephemeral port from another concurrent test's exporter no longer fail the test with `nothing was sent to the endpoint`.
