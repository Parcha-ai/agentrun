---
packages: repo
kind: ci
---
A host model login test that searches the server's folders for a planted token no longer fails when a file is removed between being listed and being looked at. Every other error still fails it.
