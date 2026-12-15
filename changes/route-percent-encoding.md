---
packages: @parcha/agentrun-serve
kind: fix
---
Malformed percent escapes in route IDs, held computer process IDs and workspace disk file paths now return HTTP 400 instead of a retryable 500. Disk file paths report `invalid_file_path`, and other affected parameters report `bad_request`.
