---
packages: @parcha/agentrun-serve
kind: fix
---
Malformed percent escapes in route parameters now return HTTP 400 instead of a retryable 500. Workspace disk file paths report `invalid_file_path`. IDs and names, including nested parameters such as revision and process IDs, report `bad_request`.
