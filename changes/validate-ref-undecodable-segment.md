---
packages: @parcha/agentrun-serve
kind: fix
---
An agent whose input schema holds a `$ref` with a segment that does not decode (a stray `%`, as in `#/%ZZ`, or a cut UTF-8 sequence, as in `#/%E0%A4%A`) inside a part the schema check does not compile, such as `x-own-fields`, is now refused with 422 `input_invalid` and a `bad_format` issue at that field, the same answer as a `$ref` that names nothing there. Before, `POST /agents` answered 500 `internal` "URI malformed" with `retryable: true`, so a client retried a definition that could never be saved. A `$ref` whose segments decode, such as `#/$defs/a%20b`, is resolved as before.
