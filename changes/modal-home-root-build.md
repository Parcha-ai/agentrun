---
packages: @parcha/agentrun-computer
kind: fix
---
A computer on Modal no longer starts with a cache folder in its home that belongs to root. A program that keeps its cache under the home folder, such as `uv`, can write there.
