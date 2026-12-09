---
packages: @parcha/agentrun-dsl
kind: fix
---
`validateWorkflow` now reports a child workflow's warnings at the parent. Before, the reachability findings that only warn (a state path read past a map or a loop, or checked against derived input keys) appeared when you validated the child on its own, but were dropped when you validated the parent. Now they appear among the parent's warnings, at the child's place in the parent (`<invocation>/workflow<pointer>`, as the child's errors already are), with "(<label>) child:" in the message. A grandchild's warning reaches the top the same way. They are still only warnings: neither the parent's save nor its run is refused. The console marks them on the node they point to.
