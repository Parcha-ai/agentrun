---
packages: @parcha/agentrun-dsl, @parcha/agentrun-serve
kind: feature
---
`@parcha/agentrun-dsl` exports `formatPointerWarning(code, pointer, message)` and `parsePointerWarning(text)`, the one definition of the `CODE at <pointer>: <message>` warnings `validateWorkflow` gives when it checks references against the input schema's keys: the validator writes them with the first, and a reader takes `{ code, pointer, message }` back with the second (`null` for any other warning). A `:` or `%` in the pointer, which a route branch's name can put there, is now written `%3A` or `%25`, so the text splits one way. The console's workflow editor draws each such warning on the node its pointer names, where before it listed it only for the whole workflow.
