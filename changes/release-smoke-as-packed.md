---
packages: repo
kind: ci
---
The merge queue's smoke job now cuts its commit again on the release the archive job cut it on. It deletes, in its own checkout, the release tags made since. Before, a release tagged between the two jobs changed the smoke's cut, so the smoke stopped at its first tree check and smoked neither of the queue's cuts. The release then built its own archives, even when the queue had packed its exact tree.
