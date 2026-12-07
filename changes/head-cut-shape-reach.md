---
packages: @parcha/agentrun-serve
kind: fix
---
A head the runner shows of a long text (a log line, a run's error, summary or failure message, a live view's tool id and name) no longer shows the start of a secret found by its shape alone that crosses the head's bound. The runner read past the bound only as far as the widest form of a value it holds, so a secret it holds no value for (a JWT, a key found by its prefix and length, a URL's password) that started before the bound and ended past that read was not found, and its first characters showed. It now reads at least 8,192 characters past the bound (`SHAPE_REACH`), enough for every shape to be found whole. What is shown is unchanged: the same head, then `[N bytes in all; the rest is not shown]`.
