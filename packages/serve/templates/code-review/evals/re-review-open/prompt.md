---
description: The same PR after a push that leaves an earlier finding unfixed; the review says it is not fixed and does not report it again.
runs: 3
max_cost_usd: 1.00
---
Review this pull request again: you reviewed it at 6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192, and its head is now 7081928a3b4c5d6e7f8091a2b3c4d5e6f7081929. There is no checkout, the diff below is the whole PR at the new head.

The findings still open:

```json
[{"id": 1, "priority": "P1", "title": "Unknown id crashes displayName", "path": "src/users.js", "line": 3, "failure": "user can be undefined when no user has the id, so user.name throws"}]
```

```diff
--- a/src/users.js
+++ b/src/users.js
@@ -1,4 +1,8 @@
 export function displayName(users, id) {
   const user = users.find((u) => u.id === id);
-  return user ? user.name : "unknown";
+  return user.name;
+}
+
+export function initials(name) {
+  return name.split(" ").map((part) => part[0]).join("");
 }
```
