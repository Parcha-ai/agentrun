---
packages: repo
kind: ci
---
More test files can have one test run by name (`node --test --test-force-exit --test-name-pattern=NAME`): 15 files loaded a module, read a file or made a folder with a top-level `await` below their first tests, and on Node 24 a test below that `await` could be cancelled, or left out with exit 0. They now do it above their first test (#3776).
