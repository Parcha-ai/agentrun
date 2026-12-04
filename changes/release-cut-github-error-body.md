---
packages: repo
kind: ci
---
A cut that GitHub refuses now says why. When GitHub refuses a write that makes the release commit or its tag (any answer but a 2xx), the error carries GitHub's `message` and each of its `errors`, for example `GitHub answered 422 for POST repos/…/git/trees: <message>`, instead of the status alone. Retries are unchanged: a 5xx or no answer is still tried 3 times, 10 seconds apart.
