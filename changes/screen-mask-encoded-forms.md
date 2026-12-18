---
packages: @parcha/agentrun-serve
kind: fix
---
A pane's live views now mask a granted value when a command prints it encoded. Before, the masks on a command's output, a terminal pane's screen and pi's RPC lines matched a value as written and inside a JSON string only, so base64 or hex output of a granted key reached the CLI, its model and the person's screen. Now each view also matches the value's standard and URL-safe base64 (standalone, with its padding, and at each byte alignment inside a longer blob, as the journal's redactor does) and its hex in either case, as `*`s of the encoded text's length, across chunk splits. When pi's editor opens a file whose prefill held a masked form, the answer gets back the exact text that was hidden, so saving the file keeps its bytes.
