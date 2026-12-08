---
packages: @parcha/agentrun-computer
kind: breaking
---
`e2b` is now an optional peer of `@parcha/agentrun-computer`, no longer an optional dependency, so installing the package (or `@parcha/agentrun-serve`) brings no `e2b` and no tar 7. `e2b` requires tar `^7.5.22` through its latest release, and npm's audit names high advisories on every tar 7. Who breaks: a project that installs the packages with npm and uses the E2B provider. There, `create` (and serve's Settings test of the E2B keys) now refuses with `E2B needs the e2b package: npm install e2b@2.63.0`. What to do: add `e2b@2.63.0` to your own dependencies, and, if you use npm's `overrides`, take tar 8 for it (`"tar@>=7.5.22 <8.0.0": "^8.0.4"`), as this repository does. The server image builds from the workspace and already carries `e2b` with tar 8, so it is unchanged. No other provider changes.
