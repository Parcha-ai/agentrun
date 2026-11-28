---
packages: @parcha/agentrun-serve
kind: fix
---
`POST /v2/runs/{run_id}/start` and `POST /v2/runs/{run_id}/computer/release` take a request with no body, as their spec says (`requestBody.required: false`). The server refused one with 415 `unsupported_media_type`, so `agentrun runs computer-release RUN_ID` and `agentrun runs start RUN_ID` never worked without `--body '{}'`. `computer/call` still needs its JSON body.
