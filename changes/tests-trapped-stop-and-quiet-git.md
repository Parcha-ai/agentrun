---
packages: repo
kind: ci
---
Two serve tests that failed in the merge queue for nothing the pull request changed now wait for what they depend on.

- `claude-login`'s turn-off test sent its stop as soon as the sign-in answered "waiting". That answer comes once the stand-in CLI is started, which can be before the CLI has trapped its stop. A stop sent then ended it at once, and the test waited 10 s for a `stopping` mark that never came. The stand-in now leaves a `holding` mark once its stop is trapped, and the test sends the turn-off only after it.
- `source-snapshot`'s fixture repositories no longer run Git's automatic maintenance after a commit. Newer Git runs it detached by default, so it could still be writing under `.git/objects` while the export read and re-checked them, and the export refused with "Git objects changed during export".
