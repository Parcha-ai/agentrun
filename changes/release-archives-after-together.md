---
packages: repo
kind: ci
---
The merge queue now also packs a third cut of its commit: the commits before it since the last release released together first, then the commit. It does so when that cut is a tree of its own: two or more of those commits carry a fragment, or one does and a commit after it changes a Python project with none (released together, the project's version moves once; released alone first, it moves again with the commit). That is the release a commit gets when the commits before it reached main before its own push, as beta.177 did. The queue had packed only the cut with every commit and the cut after each was released alone, so beta.177 built its own archives. The third cut is signed and smoked like the other two, under its own tree's name.
