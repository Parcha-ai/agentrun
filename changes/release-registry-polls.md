---
packages: repo
kind: ci
---
The release's registry waits ask every 5 seconds while npm has not listed a version, its tarball, or a packument yet, instead of backing off to every 30: each wait now ends within 5 seconds of npm, where the launcher's wait for its pins ended 25 to 30 s late and the tarball check up to 28 s late. A packument once listed is not asked again. A registry in trouble (429, 5xx, no answer, a body it can't read) still gets the backoff.
